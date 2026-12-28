(() => {
  const boot = window.__GUARD_BOOT__ || {};
  const TOKEN = boot.token || "";
  const sandboxed = window.origin === "null";

  let state = {
    version: boot.version || "0.1.0",
    config: null,
    runtime: null,
    health: null,
    catalog: { subscriptionProviders: [], models: [] },
  };

  let toastTimer = null;
  let sse = null;
  const dirty = { policy: false, notify: false };
  let channelsInitialized = false;
  let eventFilter = "all";

  const EYE_OPEN_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
  const EYE_OFF_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>`;

  function setDirty(which, isDirty) {
    dirty[which] = Boolean(isDirty);
    const hint = $(`#${which}-dirty-hint`);
    const saved = $(`#${which}-saved-hint`);
    const footer = $(`#${which}-footer`);
    if (hint) hint.classList.toggle("hidden", !dirty[which]);
    if (saved) saved.classList.toggle("hidden", dirty[which]);
    if (footer) footer.classList.toggle("is-dirty", dirty[which]);
  }

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];

  function esc(str) {
    return String(str ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function showToast(msg, kind = "") {
    const el = $("#toast");
    el.textContent = msg;
    el.className = "toast" + (kind ? " " + kind : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3800);
  }

  function fmtTime(iso) {
    if (!iso) return "-";
    try {
      return new Date(iso).toLocaleString("zh-CN", { hour12: false });
    } catch {
      return String(iso);
    }
  }

  function fmtAgo(iso) {
    if (!iso) return "-";
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return "-";
    const elapsedSec = Math.round((Date.now() - t) / 1000);
    if (elapsedSec < 60) return "刚刚";
    const min = Math.round(elapsedSec / 60);
    if (min < 60) return `${min} 分钟前`;
    const hr = (min / 60).toFixed(1);
    return `${hr} 小时前`;
  }

  function fmtCountdown(iso) {
    if (!iso) return "-";
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return "-";
    const remainSec = Math.round((t - Date.now()) / 1000);
    if (remainSec <= 5) return "即将执行";
    if (remainSec < 60) return `${remainSec} 秒后`;
    const min = Math.round(remainSec / 60);
    if (min < 60) return `${min} 分钟后`;
    const hr = (min / 60).toFixed(1);
    return `${hr} 小时后`;
  }

  function fmtPct(prob) {
    if (prob === null || prob === undefined || !Number.isFinite(Number(prob))) return "-";
    return `${(Number(prob) * 100).toFixed(1)}%`;
  }

  async function api(pathname, { method = "GET", body } = {}) {
    const opts = { method, headers: { Accept: "application/json" } };
    if (sandboxed) {
      // A simple POST carries the login cookie without an anonymous preflight.
      opts.method = "POST";
      opts.credentials = "include";
      opts.redirect = "error";
      opts.body = JSON.stringify({ method, token: TOKEN, body });
    } else {
      opts.headers.Authorization = `Bearer ${TOKEN}`;
      if (body !== undefined) {
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(body);
      }
    }
    const res = await fetch(`./api/${pathname}`, opts);
    if (res.status === 401) {
      const u = new URL(location.href);
      if (u.searchParams.get("_reloaded") !== "1") {
        u.searchParams.set("_reloaded", "1");
        location.replace(u.toString());
      }
      throw new Error("认证已失效，请刷新页面");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (HTTP ${res.status})`);
    }
    return data;
  }

  function connectSSE() {
    if (sse) {
      try {
        sse.close();
      } catch {}
    }
    try {
      sse = new EventSource(`./api/events?token=${encodeURIComponent(TOKEN)}`, { withCredentials: sandboxed });
      sse.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.runtime) {
            const prevRunning = Boolean(state.runtime?.running);
            state.runtime = msg.runtime;
            const nowRunning = Boolean(state.runtime?.running);
            renderRuntimeViews();
            if (prevRunning && !nowRunning) {
              loadBootstrap(true).catch(() => {});
            }
          }
        } catch {
          // ignore
        }
      };
    } catch {
      // fallback to manual refresh
    }
  }

  async function loadBootstrap(silent = false) {
    try {
      const data = await api("bootstrap");
      state = {
        version: data.version || state.version,
        config: data.config,
        runtime: data.runtime,
        health: data.health,
        catalog: data.catalog || { subscriptionProviders: [], models: [] },
      };
      renderAll(!silent);
    } catch (err) {
      if (!state.catalog?.subscriptionProviders?.length) {
        $("#accounts-list").innerHTML = '<div class="empty">账号加载失败，请检查登录状态后刷新页面。</div>';
      }
      if (!silent) showToast(err.message, "err");
    }
  }

  function fmtShortDate(iso) {
    if (!iso) return "";
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[2]}-${m[3]}` : String(iso).slice(0, 10);
  }

  function renderHealth() {
    $("#version-badge").textContent = `v${state.version}`;
    const det = state.health?.detector;
    const bank = state.runtime?.bankStatus || det?.bank || null;
    const mp = state.health?.magpie;
    const pills = [];

    if (det?.ok) {
      if (bank?.updating) {
        pills.push(
          `<span class="badge info" title="正在从云端同步最新模型指纹库"><span class="dot"></span>内置引擎 v${esc(det.sdkVersion || det.version)} · 同步指纹库中…</span>`,
        );
      } else if (bank?.ready) {
        const dTag = bank.builtAt ? ` · 库 ${fmtShortDate(bank.builtAt)}` : "";
        const mTag = bank.modelCount ? ` · ${bank.modelCount} 模型` : "";
        pills.push(
          `<span class="badge ok" title="内置 lmfpd-sdk v${esc(det.sdkVersion || det.version)} · 直连网关 ${esc(det.url)} · 指纹库构建于 ${esc(bank.builtAt || "-")}"><span class="dot"></span>内置引擎 v${esc(det.sdkVersion || det.version)}${esc(mTag)}${esc(dTag)}</span>`,
        );
      } else {
        pills.push(
          `<span class="badge warn" title="首次巡检或点击更新按钮时将自动下载云端指纹库"><span class="dot"></span>内置引擎就绪 · 待下载指纹库</span>`,
        );
      }
    } else {
      pills.push(
        `<span class="badge bad" title="${esc(det?.error || "未连接")}"><span class="dot"></span>Magpie 网关未连接</span>`,
      );
    }

    if (mp?.ok) {
      pills.push(
        `<span class="badge ok" title="本机控制接口 ${esc(mp.url)}"><span class="dot"></span>Magpie 熔断控制就绪</span>`,
      );
    } else {
      pills.push(
        `<span class="badge warn" title="${esc(mp?.error || "未连接")}"><span class="dot"></span>Magpie 控制未连（仅巡检告警）</span>`,
      );
    }
    $("#health-pills").innerHTML = pills.join("");

    const bankLine = $("#bank-info-line");
    if (bankLine) {
      if (bank?.updating) {
        bankLine.textContent = `内置 lmfpd-sdk v${bank.sdkVersion || "0.4.0"} · 正在从云端下载最新模型指纹库…`;
      } else if (bank?.ready) {
        bankLine.textContent = `内置 lmfpd-sdk v${bank.sdkVersion || "0.4.0"} · 已收录 ${bank.modelCount || 0} 个模型 · 构建于 ${fmtShortDate(bank.builtAt) || "-"}（主源 lm.ikale.io，自动回退国内镜像）`;
      } else if (bank?.error) {
        bankLine.textContent = `指纹库同步失败：${bank.error}`;
      } else {
        bankLine.textContent = `内置 lmfpd-sdk v${bank?.sdkVersion || "0.4.0"} · 尚未下载（首次巡检或点右侧按钮自动拉取）`;
      }
    }

    const missBanner = $("#missing-fp-banner");
    if (det && !det.ok) {
      missBanner.innerHTML =
        `⚠️ <strong>无法连接 Magpie 本地网关</strong>（${esc(det.error || det.url)}）。` +
        `请确认 Magpie 网关正在运行，或在「巡检与熔断策略 → 高级连接」核对网关地址后点击右上角「刷新」。`;
      missBanner.classList.remove("hidden");
    } else if (bank?.error && !bank?.ready) {
      missBanner.innerHTML =
        `<span>⚠️ <strong>云端指纹库下载失败</strong>：${esc(bank.error)}（将自动尝试 lm.ikale.io 与国内 jsdmirror 镜像）。</span>` +
        `<button class="btn small" type="button" data-retry-bank="1">重试下载指纹库</button>`;
      missBanner.classList.remove("hidden");
    } else {
      missBanner.classList.add("hidden");
    }
  }

  function renderRunningBanner() {
    const run = state.runtime?.running;
    const fpReady = state.health?.detector?.ok !== false;
    const banner = $("#running-banner");
    const btnRun = $("#btn-run-patrol");
    const btnCancel = $("#btn-cancel-patrol");

    if (!run) {
      banner.classList.add("hidden");
      btnRun.disabled = !fpReady;
      btnRun.title = fpReady ? "" : "Magpie 本地网关未连接";
      btnCancel.classList.add("hidden");
      return;
    }

    btnRun.disabled = true;
    btnCancel.classList.remove("hidden");
    const labelMap = {
      scheduled_patrol: "定时巡检中",
      manual_patrol: "手动巡检中",
      single_check: "单目标检测中",
      probe_only: "快速单次校验中（纯看结果）",
      speed_triggered_check: "速度异常触发精测中",
      cooldown_recheck: "熔断冷却复测中",
      recheck: "二次确认复测中",
    };
    const cur = run.current
      ? `正在检测 <strong>${esc(run.current.account || run.current.provider)}</strong> · <span class="mono">${esc(run.current.model)}</span>`
      : "准备中…";
    banner.innerHTML = `⏳ <strong>${labelMap[run.type] || "检测中"}</strong>（${run.progress}/${run.total}）— ${cur}`;
    banner.classList.remove("hidden");
  }

  function renderKpis() {
    const cfg = state.config;
    const rt = state.runtime;
    if (!cfg || !rt) return;

    const fusedActive = Object.values(rt.fusedAccounts || {}).filter((x) => !x.restoredAt).length;
    const pendingCount = (rt.pendingRechecks || []).length;
    const onDemand = rt.mode === "on_demand";
    const active = onDemand && !!rt.activity?.triggers;
    const targets = Object.values(rt.activity?.targets || {});
    const usage = targets.reduce((n, row) => n + (row.usage?.requests || 0), 0);
    const sum = rt.lastPatrolSummary;
    const recent = targets.map(t => t.lastProbe?.at).filter(Boolean).sort().at(-1);
    const lastCheck = onDemand ? recent : rt.lastPatrolAt;
    const sumText = sum
      ? `正常 ${sum.ok} · 疑似 ${sum.suspect} · 降智 ${sum.degraded}${sum.error ? ` · 错 ${sum.error}` : ""}`
      : "尚未执行过巡检";

    $("#kpi-grid").innerHTML = `
      <div class="kpi">
        <div class="kpi-label">检测模式</div>
        <div class="kpi-value">${active ? "按需核验" : onDemand ? "按需观察" : cfg.schedule.enabled ? `每 ${cfg.schedule.intervalMinutes} 分钟` : "已暂停"}</div>
        <div class="kpi-sub">${active ? "首次、闲置恢复及异常时核验" : onDemand ? "只读记录新增业务" : rt.nextPatrolAt ? `下次：${esc(fmtCountdown(rt.nextPatrolAt))}` : "可在策略页开启"}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">${onDemand ? "按需推理请求" : "二次确认队列"}</div>
        <div class="kpi-value">${onDemand ? usage + " 次" : pendingCount + " 个"}</div>
        <div class="kpi-sub">${onDemand ? (active && cfg.sampleEvery ? `每 ${cfg.sampleEvery} 条抽查` : "按量抽查关闭") : cfg.recheck.enabled ? `间隔 ${cfg.recheck.delayMinutes} 分钟 · 阈值 ≥${cfg.detection.confidenceThreshold}%` : "未开启二次确认"}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">自动熔断</div>
        <div class="kpi-value">${onDemand && !active ? "已暂停" : !cfg.fuse.enabled ? "仅告警" : active ? "已开启" : `已开启（${fusedActive} 熔断中）`}</div>
        <div class="kpi-sub">${onDemand ? `Luna ≥ ${cfg.detection.lunaThreshold}% · 手动恢复` : `保底留 ${cfg.fuse.minActiveAccounts} 号 · ${cfg.fuse.durationHours > 0 ? `停 ${cfg.fuse.durationHours}h` : "停至手动恢复"}`}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">${onDemand ? "最近一次核验" : "最近一次巡检"}</div>
        <div class="kpi-value">${lastCheck ? esc(fmtAgo(lastCheck)) : "暂无"}</div>
        <div class="kpi-sub">${onDemand ? (recent ? esc(fmtTime(recent)) : "尚无核验记录") : esc(sumText)}</div>
      </div>
    `;
  }

  function renderActivity() {
    const { mode, activity } = state.runtime || {};
    $("#activity-box").classList.toggle("hidden", mode !== "on_demand");
    if (mode !== "on_demand" || !activity) return;
    const reasons = {
      first: "首次使用", resume: "闲置恢复", volume: "按量抽查", retry: "失败重试", manual: "手动",
      model_moved: "模型漂移", speed_spike: "速度突增", reasoning_speed_down: "推理增加且降速",
      reasoning_speed_up: "推理增加且提速",
      probe: "内部探测", auxiliary: "辅助请求", unsuccessful: "失败或转交", duplicate: "重复请求",
      account_missing: "账号缺失", account_unknown: "账号未匹配", account_ambiguous: "账号冲突",
      session_missing: "会话缺失", disabled: "账号停用", provider: "非 Codex", unconfigured: "未配置目标",
      model_missing: "模型缺失", malformed: "日志格式错误", invalid_time: "时间异常", stale: "积压仅计数",
      rotated: "日志轮转，已跳到文件末尾", truncated: "日志截断，已跳到文件末尾",
      oversize: "已跳过超长行", missing: "日志文件曾缺失", log_unavailable: "日志读取失败",
      directory_unavailable: "账号目录读取失败", save_failed: "状态保存失败",
    };
    const rows = Object.values(activity.targets).map((target) => {
      const probe = target.pending || target.lastProbe;
      const triggers = probe?.reasons.map(r => reasons[r] || r).join("、");
      const outcome = target.pending ? "核验中" : probe?.detail || probe?.reason || "";
      const risk = probe?.verdict === "luna" ? `风险时段 ${fmtTime(target.lastTrustedAt)} 至 ${fmtTime(probe.at)}` : "";
      return `
      <div class="item-row">
        <div class="item-main">
          <div class="item-title">${esc(target.account)} <span class="mono muted">${esc(target.model)}</span></div>
          <div class="item-meta">最近业务 ${esc(fmtTime(target.lastActivityAt))} · 累计 ${esc(target.count)} 条</div>
          ${probe ? `<div class="item-meta">最近可信 ${esc(fmtTime(target.lastTrustedAt))} · 推理 ${target.usage?.requests || 0} 次 · 重试 ${target.usage?.retries || 0} 次</div>
          <div class="small">${esc(triggers)} · ${esc(outcome)} ${esc(risk)}</div>` : ""}
        </div>
      </div>`;
    });
    $("#activity-list").innerHTML = rows.join("") || '<div class="empty">等待目标账号的新业务</div>';
    const skips = Object.entries(activity.skipped).map(([reason, count]) => `${reasons[reason] || reason} ${count}`);
    $("#activity-skips").textContent = skips.length ? "已跳过 · " + skips.join(" · ") : "";
    const gap = activity.lastGap;
    $("#activity-gap").textContent = [
      activity.error && reasons[activity.error],
      gap && `最近缺口 ${fmtTime(gap.at)} · ${reasons[gap.reason] || gap.reason}`,
    ].filter(Boolean).join(" · ");
  }

  function renderRecheckQueue() {
    const list = state.runtime?.pendingRechecks || [];
    const box = $("#recheck-box");
    if (list.length === 0) {
      box.classList.add("hidden");
      return;
    }
    box.classList.remove("hidden");
    $("#recheck-list").innerHTML = list
      .map(
        (item) => `
        <div class="item-row">
          <div class="item-main">
            <div class="item-title">
              <span class="badge warn">等待二次确认</span>
              <span>${esc(item.account || item.provider)}</span>
              <span class="mono muted">${esc(item.model)}</span>
            </div>
            <div class="item-meta">
              <span>首次预测：<strong>${esc(item.firstPrediction || "-")}</strong>（${esc(fmtPct(item.firstProbability))}）</span>
              <span>计划复测：${esc(fmtTime(item.dueAt))}（${esc(fmtCountdown(item.dueAt))}）</span>
            </div>
          </div>
        </div>
      `,
      )
      .join("");
  }

  function renderRules() {
    const rules = state.config?.targets || [];
    const el = $("#rules-list");
    if (rules.length === 0) {
      el.innerHTML = `<div class="empty">还没有监控规则，点击右上角「+ 添加监控模型」选择一个模型即可开始巡检。</div>`;
      return;
    }
    el.innerHTML = rules
      .map((r) => {
        const scopeText =
          r.accountScope === "selected" && r.accounts.length
            ? `指定账号 (${r.accounts.length}个): ${r.accounts.join(", ")}`
            : "全部启用中账号";
        const allowText = r.allowedPredictions?.length ? ` · 白名单: ${r.allowedPredictions.join(", ")}` : "";
        return `
          <div class="item-row${r.enabled ? "" : " is-paused"}">
            <div class="item-main">
              <div class="item-title">
                <span class="mono">${esc(r.model)}</span>
                <span class="badge ${r.enabled ? "ok" : "muted"}">${r.enabled ? "监控中" : "已停用"}</span>
              </div>
              <div class="item-meta">
                <span>范围：${esc(scopeText)}${esc(allowText)}</span>
              </div>
            </div>
            <div class="item-actions">
              <label class="switch" title="${r.enabled ? "关闭此规则" : "启用此规则"}">
                <input type="checkbox" data-rule-toggle="${esc(r.id)}" ${r.enabled ? "checked" : ""} />
                <span>${r.enabled ? "启用" : "停用"}</span>
              </label>
              <button class="btn small danger" type="button" data-rule-del="${esc(r.id)}">删除</button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  function renderProxyRiskBanner() {
    const risks = Object.values(state.runtime?.proxyRiskAlerts || {});
    const el = $("#proxy-risk-banner");
    if (!risks.length) {
      el.classList.add("hidden");
      return;
    }
    const r = risks[0];
    el.innerHTML =
      `<span><strong>代理 / IP 并发风控预警</strong>：${esc(r.hint)}（涉及：${esc((r.accounts || []).join(", "))}）</span>` +
      `<button class="btn small" type="button" data-dismiss-proxy-risk="${esc(r.provider)}">我知道了</button>`;
    el.classList.remove("hidden");
  }

  function demandBadge(acc, rule, target) {
    const probe = target?.lastProbe;
    const status = acc.enabled ? "启用中" : acc.on ? "已暂停" : "已停用";
    if (target?.pending) return `<span class="badge info">${status} · 核验中</span>`;
    if (!probe) {
      const note = !rule ? "未纳入监控" : state.runtime.activity?.triggers ? "待核验" : "仅观察";
      return `<span class="badge muted">${status}${acc.enabled ? " · " + note : ""}</span>`;
    }
    const event = probe.probeId && state.runtime.events?.find(e => e.type === "on_demand_probe" && e.probeId === probe.probeId);
    const label = { trusted: "指纹可信", luna: "确认 Luna", skipped: "已跳过" }[probe.verdict] || "证据不足";
    const cls = { trusted: acc.enabled ? "ok" : "muted", luna: "bad" }[probe.verdict] || "warn";
    const score = event?.prediction ? ` · ${event.prediction} (${fmtPct(event.probability)})` : "";
    return `<span class="badge ${cls}">${status} · ${label}${esc(score)}</span>`;
  }

  function renderAccounts() {
    const providers = state.catalog?.subscriptionProviders || [];
    const onDemand = state.runtime?.mode === "on_demand";
    const targets = Object.values(state.runtime?.activity?.targets || {});
    const statesMap = state.runtime?.accountStates || {};
    const fusedMap = state.runtime?.fusedAccounts || {};
    const speedMap = state.runtime?.speedMetrics || {};
    const rules = state.config?.targets || [];
    const el = $("#accounts-list");

    if (providers.length === 0) {
      el.innerHTML = `<div class="empty">暂未读取到 Magpie 订阅账号列表（请检查 Magpie 控制接口状态）。</div>`;
      return;
    }

    const rows = [];
    for (const p of providers) {
      const pRules = rules.filter((r) => r.provider === p.id && r.enabled);
      const defaultModel =
        pRules[0]?.model ||
        (p.chosenModels?.[0] ? (p.chosenModels[0].includes("/") ? p.chosenModels[0] : `${p.id}/${p.chosenModels[0]}`) : "");

      for (const acc of p.accounts) {
        const matchingStates = Object.values(statesMap)
          .filter((s) => s.provider === p.id && String(s.account || "").toLowerCase() === String(acc.user).toLowerCase())
          .sort((a, b) => String(b.lastCheckedAt || "").localeCompare(String(a.lastCheckedAt || "")));
        const latest = onDemand ? null : matchingStates[0];
        const rulesForAccount = onDemand ? pRules.filter(r => r.accountScope !== "selected" || r.accounts.includes(acc.user)) : [];
        const target = onDemand && targets
          .filter(t => t.provider === p.id && t.account === acc.user && rulesForAccount.some(r =>
            r.model === t.model || `${p.id}/${r.model}` === t.model))
          .sort((a, b) => Number(!!b.pending) - Number(!!a.pending) ||
            String(b.lastProbe?.at || "").localeCompare(a.lastProbe?.at || ""))[0];
        const fuseInfo = fusedMap[`${p.id}::${acc.user}`];
        const isFusedByGuard = Boolean(fuseInfo && !fuseInfo.restoredAt && !acc.enabled);
        const isRecoveredReady = Boolean(fuseInfo?.recoveredReady && !fuseInfo.restoredAt && !acc.enabled);

        let primaryBadge = "";
        if (onDemand) {
          primaryBadge = demandBadge(acc, rulesForAccount[0], target);
        } else if (isRecoveredReady) {
          primaryBadge = `<span class="badge ok">冷却已恢复真模型 · ${esc(latest?.lastPrediction || "一致")} (${esc(fmtPct(latest?.lastProbability))})</span>`;
        } else if (isFusedByGuard) {
          const detailTag =
            latest?.status === "error"
              ? "采样出错"
              : latest?.lastPrediction
                ? `降智 ${latest.lastPrediction} (${fmtPct(latest.lastProbability)})`
                : "确认降智";
          primaryBadge = `<span class="badge bad">已熔断 · ${esc(detailTag)}</span>`;
        } else if (!acc.enabled) {
          const pausedNote = latest?.lastPrediction ? ` · ${latest.lastPrediction} (${fmtPct(latest.lastProbability)})` : "";
          primaryBadge = `<span class="badge muted">已暂停${esc(pausedNote)}</span>`;
        } else if (!latest) {
          primaryBadge = `<span class="badge ok">启用中 · 待巡检</span>`;
        } else if (latest.status === "healthy" || latest.status === "recovered_ready") {
          primaryBadge = `<span class="badge ok">启用中 · ${esc(latest.lastPrediction || "真模型")} (${esc(fmtPct(latest.lastProbability))})</span>`;
        } else if (latest.status === "suspect") {
          primaryBadge = `<span class="badge warn">疑似降智 · ${esc(latest.lastPrediction || "-")} (${esc(fmtPct(latest.lastProbability))})</span>`;
        } else if (latest.status === "degraded") {
          primaryBadge = `<span class="badge bad">确认降智 · ${esc(latest.lastPrediction || "-")} (${esc(fmtPct(latest.lastProbability))})</span>`;
        } else if (latest.status === "restored") {
          primaryBadge = `<span class="badge info">启用中 · 已恢复待检</span>`;
        } else {
          primaryBadge = `<span class="badge warn">启用中 · ${latest.status === "error" ? "采样出错" : "置信度不足"}</span>`;
        }

        const metrics = [];
        const checkModel = target?.model || latest?.model || rulesForAccount[0]?.model || defaultModel;
        metrics.push(`<span class="mono">${esc(checkModel || "未配置模型")}</span>`);

        for (const w of (acc.quotas || []).slice(0, 2)) {
          if (w.remaining === null || w.remaining === undefined) continue;
          const cls = w.remaining <= 15 ? "text-bad" : w.remaining <= 30 ? "text-warn" : "";
          const resetTip = w.resetsAt ? `重置时间：${fmtTime(w.resetsAt)}` : "";
          const wName = w.name === "7 days" ? "7d" : w.name === "5 hours" ? "5h" : w.name || "额度";
          metrics.push(`<span class="${cls}" title="${esc(resetTip)}">${esc(wName)} 剩 ${w.remaining}%</span>`);
        }

        const modelBase = checkModel.includes("/") ? checkModel.split("/").slice(1).join("/") : checkModel;
        const sm = speedMap[`${p.id}::${String(acc.user).toLowerCase()}::${modelBase.toLowerCase()}`];
        if (sm?.recentMedianTps) {
          const spike = sm.spikePct !== null && sm.spikePct >= (state.config?.speedWatch?.spikePercent ?? 25);
          const tip = `近 45 分钟中位吐字速度（样本 ${sm.recentCount} 条${sm.baselineMedianTps ? `，基线 ${sm.baselineMedianTps} tok/s` : ""}）`;
          metrics.push(`<span class="${spike ? "text-warn" : ""}" title="${esc(tip)}">${sm.recentMedianTps} tok/s${spike ? ` (+${sm.spikePct}%)` : ""}</span>`);
        }

        if (target?.lastProbe) {
          metrics.push(`<span>${esc(fmtAgo(target.lastProbe.at))}核验</span>`);
        } else if (latest?.lastCheckedAt) {
          metrics.push(`<span>${esc(fmtAgo(latest.lastCheckedAt))}巡检</span>`);
        }
        if (acc.offUntil) {
          metrics.push(`<span>自动恢复：${esc(fmtTime(acc.offUntil))}</span>`);
        }

        const showNote = latest?.lastReason && !["healthy", "recovered_ready"].includes(latest.status);

        const fpReady = state.health?.detector?.ok !== false;
        const checkBtn = checkModel
          ? `<button class="btn small" type="button" data-check-one='${esc(JSON.stringify({ provider: p.id, account: acc.user, model: checkModel }))}' ${state.runtime?.running || !fpReady ? "disabled" : ""} title="${fpReady ? "" : "Magpie 本地网关未连接"}">立即检测</button>`
          : "";

        const toggleAccBtn = acc.enabled
          ? `<button class="btn small" type="button" data-acc-pause='${esc(JSON.stringify({ provider: p.id, agent: p.agent, account: acc.user }))}'>暂停</button>`
          : `<button class="btn small primary" type="button" data-acc-restore='${esc(JSON.stringify({ provider: p.id, agent: p.agent, account: acc.user }))}'>恢复启用</button>`;

        rows.push(`
          <div class="item-row">
            <div class="item-main">
              <div class="item-title">
                <span>${esc(acc.user)}</span>
                <span class="acc-plan">${esc(p.name)}${acc.plan ? ` · ${esc(acc.plan)}` : ""}</span>
                ${primaryBadge}
              </div>
              <div class="item-metrics">
                ${metrics.join('<span class="sep">·</span>')}
              </div>
              ${showNote ? `<div class="item-note">${esc(latest.lastReason)}</div>` : ""}
            </div>
            <div class="item-actions">
              ${checkBtn}
              ${toggleAccBtn}
            </div>
          </div>
        `);
      }
    }

    el.innerHTML = rows.length ? rows.join("") : `<div class="empty">暂无订阅账号。</div>`;
  }

  function fillPolicyForm() {
    const cfg = state.config;
    if (!cfg) return;
    $("#cfg-mode").value = cfg.mode || "legacy";
    $("#cfg-demand-enabled").checked = cfg.onDemandEnabled;
    $("#cfg-sample-every").value = cfg.sampleEvery ?? 0;
    $("#cfg-baseline-bootstrap").checked = Boolean(cfg.baselineBootstrap);
    $("#cfg-guard-enabled").checked = Boolean(cfg.sessionGuard?.enabled);
    $("#cfg-guard-host").value = cfg.sessionGuard?.listenHost || "127.0.0.1";
    $("#cfg-guard-port").value = cfg.sessionGuard?.listenPort ?? 3426;
    $("#cfg-guard-upstream").value = cfg.sessionGuard?.upstreamUrl || "http://127.0.0.1:3425";
    $("#cfg-schedule-enabled").checked = cfg.schedule.enabled;
    $("#cfg-interval").value = cfg.schedule.intervalMinutes;
    $("#cfg-delay-targets").value = cfg.schedule.delayBetweenTargetsSec;
    $("#cfg-work-days").checked = cfg.schedule.workDaysOnly;
    $("#cfg-work-hours").checked = cfg.schedule.onlyWorkHours;
    $("#cfg-work-start").value = cfg.schedule.workStartHour;
    $("#cfg-work-end").value = cfg.schedule.workEndHour;
    $("#work-hours-row").classList.toggle("hidden", !cfg.schedule.onlyWorkHours);

    $("#cfg-confidence").value = cfg.detection.confidenceThreshold;
    $("#cfg-luna-threshold").value = cfg.detection.lunaThreshold;
    $("#cfg-recheck-enabled").checked = cfg.recheck.enabled;
    $("#cfg-recheck-delay").value = cfg.recheck.delayMinutes;
    $("#cfg-only-enabled").checked = cfg.detection.onlyEnabledAccounts;
    $("#cfg-bank-autocheck").checked = cfg.bank?.autoCheck !== false;

    $("#cfg-fuse-enabled").checked = cfg.fuse.enabled;
    $("#cfg-fuse-duration").value = String(cfg.fuse.durationHours);
    $("#cfg-fuse-min-active").value = cfg.fuse.minActiveAccounts;
    $("#cfg-alert-cooldown").value = cfg.fuse.alertCooldownMinutes;

    $("#cfg-cooldown-enabled").checked = cfg.cooldownRecheck?.enabled !== false;
    $("#cfg-cooldown-hours").value = cfg.cooldownRecheck?.intervalHours ?? 12;
    $("#cfg-cooldown-autorestore").checked = Boolean(cfg.cooldownRecheck?.autoRestore);

    $("#cfg-speed-enabled").checked = cfg.speedWatch?.enabled !== false;
    $("#cfg-speed-interval").value = cfg.speedWatch?.intervalMinutes ?? 20;
    $("#cfg-speed-spike").value = cfg.speedWatch?.spikePercent ?? 25;
    $("#cfg-speed-samples").value = cfg.speedWatch?.minRecentSamples ?? 8;
    $("#cfg-speed-cooldown").value = cfg.speedWatch?.cooldownMinutes ?? 60;

    $("#cfg-digest-enabled").checked = Boolean(cfg.digest?.enabled);
    $("#cfg-digest-hour").value = cfg.digest?.hour ?? 9;

    $("#cfg-gw-url").value = cfg.connection.gatewayUrl || "";
    $("#cfg-gw-key").value = cfg.connection.gatewayApiKey || "";
    $("#cfg-bank-source").value = cfg.connection.bankSource || "";
    $("#cfg-magpie-url").value = cfg.connection.magpieWebUrl || "";
    $("#cfg-magpie-key").value = cfg.connection.magpieWebKey || "";
    $("#cfg-deadline").value = cfg.detection.deadlineSeconds;
    $("#cfg-sample-parallel").value = cfg.detection.sampleParallel;
    $("#cfg-retry-on-error").value = cfg.detection.retryOnError ?? 1;
    $("#cfg-api").value = cfg.detection.api === "anthropic" ? "messages" : cfg.detection.api || "auto";
    syncPolicyVisualStates();
  }

  function syncPolicyVisualStates() {
    const onDemand = $("#cfg-mode").value === "on_demand";
    $("#demand-options").classList.toggle("hidden", !onDemand);
    $("#card-fuse").classList.toggle("hidden", onDemand && !$("#cfg-demand-enabled").checked);
    $("#body-fuse").classList.toggle("hidden", onDemand);
    $("#field-luna-threshold").classList.toggle("hidden", !onDemand);
    $("#fuse-description").textContent = onDemand
      ? "自动核验取得三份有效同号样本，Luna 排名第一且达到阈值时尝试停用，包括最后一号。仅暂停或停用失败会告警，需人工处理。"
      : "二次确认降智后自动停用异常账号，并受最小保底可用数约束。";
    for (const card of ["schedule", "recheck", "cooldown", "speed"]) {
      $("#card-" + card).classList.toggle("hidden", onDemand);
    }
    $("#body-schedule")?.classList.toggle("is-dimmed", !$("#cfg-schedule-enabled").checked);
    $("#field-recheck-delay")?.classList.toggle("is-dimmed", !$("#cfg-recheck-enabled").checked);
    $("#body-fuse")?.classList.toggle("is-dimmed", !$("#cfg-fuse-enabled").checked);
    $("#body-cooldown")?.classList.toggle("is-dimmed", !$("#cfg-cooldown-enabled").checked);
    $("#body-speed")?.classList.toggle("is-dimmed", !$("#cfg-speed-enabled").checked);
    $("#body-digest")?.classList.toggle("is-dimmed", !$("#cfg-digest-enabled").checked);
    const curInterval = String($("#cfg-interval")?.value || "").trim();
    $$(".pill-btn[data-interval]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.interval === curInterval);
    });
  }

  function fillNotifyForm() {
    const n = state.config?.notifications;
    if (!n) return;
    $("#cfg-notify-suspect").checked = n.notifyOnSuspect;
    $("#cfg-notify-fp").checked = n.notifyOnFalsePositive;
    $("#cfg-notify-error").checked = n.notifyOnError;

    const setBadge = (id, enabled, configured) => {
      const b = $(id);
      if (enabled && configured) {
        b.className = "badge ok";
        b.textContent = "已启用";
      } else if (configured) {
        b.className = "badge info";
        b.textContent = "已配未启用";
      } else {
        b.className = "badge muted";
        b.textContent = "未配置";
      }
    };

    $("#ntf-dt-enabled").checked = n.dingtalk.enabled;
    $("#ntf-dt-webhook").value = n.dingtalk.webhook || "";
    $("#ntf-dt-secret").value = n.dingtalk.secret || "";
    $("#ntf-dt-mobiles").value = n.dingtalk.atMobiles || "";
    $("#ntf-dt-atall").checked = n.dingtalk.atAll;
    setBadge("#status-dingtalk", n.dingtalk.enabled, n.dingtalk._configured);

    $("#ntf-wc-enabled").checked = n.wecom.enabled;
    $("#ntf-wc-webhook").value = n.wecom.webhook || "";
    setBadge("#status-wecom", n.wecom.enabled, n.wecom._configured);

    $("#ntf-fs-enabled").checked = n.feishu.enabled;
    $("#ntf-fs-webhook").value = n.feishu.webhook || "";
    $("#ntf-fs-secret").value = n.feishu.secret || "";
    setBadge("#status-feishu", n.feishu.enabled, n.feishu._configured);

    $("#ntf-tg-enabled").checked = Boolean(n.telegram?.enabled);
    $("#ntf-tg-token").value = n.telegram?.botToken || "";
    $("#ntf-tg-chatid").value = n.telegram?.chatId || "";
    $("#ntf-tg-apibase").value = n.telegram?.apiBase || "";
    setBadge("#status-telegram", Boolean(n.telegram?.enabled), Boolean(n.telegram?._configured));

    $("#ntf-dc-enabled").checked = Boolean(n.discord?.enabled);
    $("#ntf-dc-webhook").value = n.discord?.webhook || "";
    setBadge("#status-discord", Boolean(n.discord?.enabled), Boolean(n.discord?._configured));

    $("#ntf-bk-enabled").checked = Boolean(n.bark?.enabled);
    $("#ntf-bk-server").value = n.bark?.server || "https://api.day.app";
    $("#ntf-bk-key").value = n.bark?.deviceKey || "";
    $("#ntf-bk-group").value = n.bark?.group || "FingerprintSentinel";
    setBadge("#status-bark", Boolean(n.bark?.enabled), Boolean(n.bark?._configured));

    $("#ntf-wh-enabled").checked = n.webhook.enabled;
    $("#ntf-wh-url").value = n.webhook.url || "";
    $("#ntf-wh-secret").value = n.webhook.secret || "";
    $("#ntf-wh-headers").value = n.webhook.headersJson || "";
    setBadge("#status-webhook", n.webhook.enabled, n.webhook._configured);

    if (!channelsInitialized) {
      channelsInitialized = true;
      const entries = [
        ["dingtalk", n.dingtalk?.enabled || n.dingtalk?._configured],
        ["wecom", n.wecom?.enabled || n.wecom?._configured],
        ["feishu", n.feishu?.enabled || n.feishu?._configured],
        ["telegram", n.telegram?.enabled || n.telegram?._configured],
        ["discord", n.discord?.enabled || n.discord?._configured],
        ["bark", n.bark?.enabled || n.bark?._configured],
        ["webhook", n.webhook?.enabled || n.webhook?._configured],
      ];
      const anyConfigured = entries.some(([, active]) => active);
      for (const [id, active] of entries) {
        const card = $(`#card-${id}`);
        if (card) card.open = Boolean(active || (!anyConfigured && id === "dingtalk"));
      }
    }
  }

  function renderEvents() {
    const onlyAlerts = eventFilter === "alerts";
    let events = state.runtime?.events || [];
    if (onlyAlerts) {
      events = events.filter((e) => e.level === "critical" || e.level === "warning");
    }
    const el = $("#events-list");
    if (events.length === 0) {
      el.innerHTML = `<div class="empty">暂无记录。</div>`;
      return;
    }
    el.innerHTML = events
      .map((e) => {
        const notifyNote =
          Array.isArray(e.notifyResults) && e.notifyResults.length
            ? ` · 推送：${e.notifyResults.map((r) => `${r.channel}:${r.ok ? "成功" : "失败(" + r.error + ")"}`).join(", ")}`
            : "";
        return `
          <div class="event-row ${esc(e.level || "info")}">
            <div class="event-head">
              <strong>${esc(e.title || e.type)}</strong>
              <span class="muted small">${esc(fmtTime(e.at))}</span>
            </div>
            ${e.detail ? `<div class="small muted">${esc(e.detail)}${esc(notifyNote)}</div>` : ""}
            <div class="item-meta">
              ${e.model ? `<span class="mono">${esc(e.model)}</span>` : ""}
              ${e.account ? `<span>账号：${esc(e.account)}</span>` : ""}
              ${e.jobId ? `<span class="mono">Job: ${esc(e.jobId.slice(0, 8))}</span>` : ""}
            </div>
          </div>
        `;
      })
      .join("");
  }

  function populateAddRuleDropdown() {
    const select = $("#new-rule-model");
    const models = state.catalog?.models || [];
    if (models.length === 0) {
      select.innerHTML = `<option value="">未获取到模型（请检查 Magpie 网关连接）</option>`;
      return;
    }
    const subIds = new Set((state.catalog?.subscriptionProviders || []).map((p) => p.id));
    const sorted = [...models].sort((a, b) => {
      const sa = subIds.has(a.provider) ? 0 : 1;
      const sb = subIds.has(b.provider) ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return String(a.id).localeCompare(String(b.id));
    });
    select.innerHTML = sorted
      .map((m) => `<option value="${esc(m.id)}">${esc(m.id)}${m.name ? ` (${esc(m.name)})` : ""}</option>`)
      .join("");
    renderAccountCheckboxesForSelectedModel();
  }

  function renderAccountCheckboxesForSelectedModel() {
    const modelId = $("#new-rule-model").value || "";
    const provider = modelId.includes("/") ? modelId.split("/")[0] : "";
    const scope = $("#new-rule-scope").value;
    const wrap = $("#new-rule-accounts-wrap");
    const box = $("#new-rule-accounts");
    wrap.classList.toggle("hidden", scope !== "selected");
    if (scope !== "selected") return;

    const pInfo = (state.catalog?.subscriptionProviders || []).find((p) => p.id === provider);
    const accounts = pInfo?.accounts || [];
    if (accounts.length === 0) {
      box.innerHTML = `<span class="muted small">该供应商没有多个订阅账号</span>`;
      return;
    }
    box.innerHTML = accounts
      .map(
        (a) => `
        <label class="chip-check">
          <input type="checkbox" value="${esc(a.user)}" ${a.enabled ? "checked" : ""} />
          <span>${esc(a.user)}${a.enabled ? "" : " (已暂停)"}</span>
        </label>
      `,
      )
      .join("");
  }

  function populateProbeDropdown() {
    const select = $("#probe-model");
    if (!select) return;
    const prevVal = select.value;
    const models = state.catalog?.models || [];
    if (models.length === 0) {
      select.innerHTML = `<option value="">未获取到模型（请检查 Magpie 网关连接）</option>`;
      renderProbeAccountsDropdown();
      return;
    }
    const subIds = new Set((state.catalog?.subscriptionProviders || []).map((p) => p.id));
    const sorted = [...models].sort((a, b) => {
      const sa = subIds.has(a.provider) ? 0 : 1;
      const sb = subIds.has(b.provider) ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return String(a.id).localeCompare(String(b.id));
    });
    select.innerHTML = sorted
      .map((m) => `<option value="${esc(m.id)}">${esc(m.id)}${m.name ? ` (${esc(m.name)})` : ""}</option>`)
      .join("");
    if (prevVal && sorted.some((m) => m.id === prevVal)) {
      select.value = prevVal;
    }
    renderProbeAccountsDropdown();
  }

  function renderProbeAccountsDropdown() {
    const select = $("#probe-account");
    if (!select) return;
    const prevVal = select.value;
    const modelId = $("#probe-model")?.value || "";
    const provider = modelId.includes("/") ? modelId.split("/")[0] : "";
    const pInfo = (state.catalog?.subscriptionProviders || []).find((p) => p.id === provider);
    const accounts = pInfo?.accounts || [];
    const opts = [`<option value="">自动路由（不指定账号）</option>`];
    for (const a of accounts) {
      opts.push(`<option value="${esc(a.user)}">${esc(a.user)}${a.enabled ? "" : " (已暂停)"}</option>`);
    }
    select.innerHTML = opts.join("");
    if (prevVal && accounts.some((a) => a.user === prevVal)) {
      select.value = prevVal;
    }
  }

  function renderProbe() {
    const btn = $("#btn-run-probe");
    const clearBtn = $("#btn-clear-probe");
    const detReady = state.health?.detector?.ok !== false;
    const running = state.runtime?.running;
    const isProbing = running?.type === "probe_only";
    if (btn) {
      btn.disabled = Boolean(running) || !detReady;
      btn.textContent = isProbing ? "校验中…" : "开始单次校验";
    }

    const probe = state.runtime?.lastProbe;
    const box = $("#probe-result");
    if (!box) return;

    if (clearBtn) clearBtn.classList.toggle("hidden", !probe || isProbing);

    if (isProbing && !probe) {
      box.innerHTML = `<div class="empty">正在对 <span class="mono">${esc(running.current?.model || "")}</span> 执行 3 轮数字指纹采样，请稍候…</div>`;
      return;
    }

    if (!probe) {
      box.innerHTML = `<div class="empty">选择上方模型并点击「开始单次校验」，结果将在此展示。</div>`;
      return;
    }

    const verdictMap = {
      ok: { cls: "ok", text: "指纹一致" },
      degraded: { cls: "bad", text: "疑似降智" },
      uncertain: { cls: "warn", text: "置信度不足" },
      error: { cls: "warn", text: "采样出错" },
    };
    const v = verdictMap[probe.verdict] || verdictMap.error;
    const durSec = Number.isFinite(probe.durationMs) ? `${(probe.durationMs / 1000).toFixed(1)}s` : "-";

    const topHtml = (probe.topCandidates || []).length
      ? `<div class="probe-bars">
          ${probe.topCandidates
            .map((c, i) => {
              const pct = Math.max(0, Math.min(100, Number(c.probability || 0) * 100));
              const isBadBar = i === 0 && probe.verdict === "degraded";
              return `
                <div class="probe-bar-row">
                  <span class="mono" title="${esc(c.displayName || c.model)}">#${i + 1} ${esc(c.displayName || c.model)}</span>
                  <div class="probe-bar-track"><div class="probe-bar-fill${isBadBar ? " bad" : ""}" style="width:${pct.toFixed(1)}%"></div></div>
                  <span class="probe-bar-pct">${pct.toFixed(1)}%</span>
                </div>
              `;
            })
            .join("")}
        </div>`
      : "";

    const sampleStateMap = {
      complete: { cls: "ok", text: "完成" },
      truncated: { cls: "warn", text: "截断" },
      failed: { cls: "bad", text: "失败" },
      cancelled: { cls: "muted", text: "取消" },
    };
    const samplesHtml = (probe.samples || []).length
      ? `<div class="probe-samples">
          ${probe.samples
            .map((s) => {
              const st = sampleStateMap[s.state] || { cls: "muted", text: s.state || "-" };
              const ttft = Number.isFinite(s.firstByteMs) ? `TTFT ${(s.firstByteMs / 1000).toFixed(1)}s` : "";
              return `
                <div class="probe-sample">
                  <div class="probe-sample-head">
                    <span>样本 #${s.index}</span>
                    <span class="badge ${st.cls}">${esc(st.text)}</span>
                  </div>
                  <div class="muted">${s.count ?? 0}/${s.expected ?? 0}${ttft ? ` · ${esc(ttft)}` : ""}</div>
                  ${s.error ? `<div class="text-bad">${esc(s.error)}</div>` : s.responseModel ? `<div class="mono muted">${esc(s.responseModel)}</div>` : ""}
                </div>
              `;
            })
            .join("")}
        </div>`
      : "";

    box.innerHTML = `
      <div class="probe-result-head">
        <div class="row-gap">
          <span class="badge ${v.cls}">${esc(v.text)}</span>
          <span class="mono">${esc(probe.model)}</span>
          ${probe.account ? `<span class="muted small">账号：${esc(probe.account)}</span>` : `<span class="muted small">自动路由</span>`}
        </div>
        <span class="muted small">${esc(probe.api)} · 耗时 ${esc(durSec)} · ${esc(fmtTime(probe.at))}</span>
      </div>
      <div class="small muted">${esc(probe.reason || "")}</div>
      ${topHtml}
      ${samplesHtml}
    `;
  }

  function renderBlockedSessions() {
    const box = $("#blocked-sessions-box");
    const statusEl = $("#session-guard-status");
    const listEl = $("#blocked-sessions-list");
    const unblockAllBtn = $("#btn-unblock-all-sessions");
    if (!box || !statusEl || !listEl || !unblockAllBtn) return;

    const guard = state.runtime?.sessionGuard || {};
    const sessions = state.runtime?.blockedSessions || [];
    const show = Boolean(guard.enabled) || sessions.length > 0 || Boolean(guard.error);
    box.classList.toggle("hidden", !show);
    if (!show) return;

    const stateText = guard.error
      ? `代理异常：${guard.error}`
      : guard.listening
        ? `监听 ${guard.listenHost}:${guard.listenPort} → ${guard.upstreamUrl} · 在途 HTTP ${guard.activeHttp || 0} / WS ${guard.activeWs || 0} · 拦截 ${guard.blockedTotal || 0} · 中断 ${guard.abortedInFlight || 0}`
        : guard.enabled
          ? "代理启动中或未监听"
          : "守卫代理未启用（仅记录已熔断会话）";
    statusEl.textContent = stateText;
    unblockAllBtn.classList.toggle("hidden", sessions.length < 2);

    if (!sessions.length) {
      listEl.innerHTML = `<div class="empty">暂无已熔断会话。</div>`;
      return;
    }

    listEl.innerHTML = sessions
      .map((s) => {
        const pct = Number.isFinite(s.probability) ? `${(s.probability * 100).toFixed(2)}%` : "未知";
        const riskFrom = s.lastTrustedAt ? fmtTime(s.lastTrustedAt) : "历史起点";
        return `
          <div class="item-row">
            <div class="item-main">
              <div class="item-title">
                <span class="badge bad">MODEL_FINGERPRINT_MISMATCH</span>
                <span class="mono">${esc(s.session)}</span>
                <span class="muted small">${esc(s.account || s.provider)}</span>
              </div>
              <div class="item-meta">
                <span>检测：<strong>${esc(s.detectedModel || "gpt-5.6-luna")}</strong>（${esc(pct)}）</span>
                <span>风险区间：${esc(riskFrom)} → ${esc(fmtTime(s.confirmedAt || s.blockedAt))}</span>
                <span>触达 ${esc(s.count || 1)} 次 · 熔断于 ${esc(fmtTime(s.blockedAt))}</span>
              </div>
            </div>
            <div class="item-actions">
              <button type="button" class="btn small" data-unblock-session="${esc(s.session)}">解除拦截</button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  function renderRuntimeViews() {
    renderHealth();
    renderProxyRiskBanner();
    renderRunningBanner();
    renderKpis();
    renderActivity();
    renderBlockedSessions();
    renderRecheckQueue();
    renderAccounts();
    renderProbe();
    renderEvents();
  }

  function renderAll(forceForms = true) {
    renderRules();
    populateAddRuleDropdown();
    populateProbeDropdown();
    if (forceForms || !dirty.policy) fillPolicyForm();
    if (forceForms || !dirty.notify) fillNotifyForm();
    renderRuntimeViews();
  }

  function collectNotifyDraft() {
    return {
      notifyOnSuspect: $("#cfg-notify-suspect").checked,
      notifyOnFalsePositive: $("#cfg-notify-fp").checked,
      notifyOnError: $("#cfg-notify-error").checked,
      dingtalk: {
        enabled: $("#ntf-dt-enabled").checked,
        webhook: $("#ntf-dt-webhook").value.trim(),
        secret: $("#ntf-dt-secret").value.trim(),
        atMobiles: $("#ntf-dt-mobiles").value.trim(),
        atAll: $("#ntf-dt-atall").checked,
      },
      wecom: {
        enabled: $("#ntf-wc-enabled").checked,
        webhook: $("#ntf-wc-webhook").value.trim(),
      },
      feishu: {
        enabled: $("#ntf-fs-enabled").checked,
        webhook: $("#ntf-fs-webhook").value.trim(),
        secret: $("#ntf-fs-secret").value.trim(),
      },
      telegram: {
        enabled: $("#ntf-tg-enabled").checked,
        botToken: $("#ntf-tg-token").value.trim(),
        chatId: $("#ntf-tg-chatid").value.trim(),
        apiBase: $("#ntf-tg-apibase").value.trim(),
      },
      discord: {
        enabled: $("#ntf-dc-enabled").checked,
        webhook: $("#ntf-dc-webhook").value.trim(),
      },
      bark: {
        enabled: $("#ntf-bk-enabled").checked,
        server: $("#ntf-bk-server").value.trim() || "https://api.day.app",
        deviceKey: $("#ntf-bk-key").value.trim(),
        group: $("#ntf-bk-group").value.trim(),
      },
      webhook: {
        enabled: $("#ntf-wh-enabled").checked,
        url: $("#ntf-wh-url").value.trim(),
        secret: $("#ntf-wh-secret").value.trim(),
        headersJson: $("#ntf-wh-headers").value.trim(),
      },
    };
  }

  function bindEvents() {
    $$(".tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        $$(".tab").forEach((b) => b.classList.remove("active"));
        $$(".panel").forEach((p) => p.classList.remove("active"));
        btn.classList.add("active");
        $(`#panel-${btn.dataset.tab}`).classList.add("active");
      });
    });

    $("#btn-refresh").addEventListener("click", () => {
      setDirty("policy", false);
      setDirty("notify", false);
      loadBootstrap(false).then(() => showToast("状态已刷新", "ok"));
    });

    $$("[data-stop-toggle]").forEach((wrap) => {
      wrap.addEventListener("click", (e) => {
        e.stopPropagation();
        if (e.target.closest("button")) {
          e.preventDefault();
          return;
        }
        if (e.target?.type === "checkbox" && e.target.checked) {
          const card = wrap.closest("details");
          if (card) card.open = true;
        }
      });
    });

    $$("[data-toggle-secret]").forEach((btn) => {
      btn.innerHTML = EYE_OPEN_SVG;
      btn.addEventListener("click", () => {
        const input = $(`#${btn.dataset.toggleSecret}`);
        if (!input) return;
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        btn.innerHTML = show ? EYE_OFF_SVG : EYE_OPEN_SVG;
      });
    });

    $("#policy-form").addEventListener("input", () => setDirty("policy", true));
    $("#policy-form").addEventListener("change", () => setDirty("policy", true));
    $("#notify-form").addEventListener("input", () => setDirty("notify", true));
    $("#notify-form").addEventListener("change", () => setDirty("notify", true));

    $("#btn-run-patrol").addEventListener("click", async () => {
      try {
        await api("patrol/run", { method: "POST" });
        showToast("已开始巡检，请稍候查看结果", "ok");
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    $("#btn-cancel-patrol").addEventListener("click", async () => {
      try {
        await api("patrol/cancel", { method: "POST" });
        showToast("已请求取消当前任务");
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    $("#btn-add-rule-toggle").addEventListener("click", () => {
      $("#add-rule-form").classList.toggle("hidden");
    });
    $("#btn-add-rule-cancel").addEventListener("click", () => {
      $("#add-rule-form").classList.add("hidden");
    });
    $("#new-rule-model").addEventListener("change", renderAccountCheckboxesForSelectedModel);
    $("#new-rule-scope").addEventListener("change", renderAccountCheckboxesForSelectedModel);

    $("#probe-model")?.addEventListener("change", renderProbeAccountsDropdown);
    $("#btn-run-probe")?.addEventListener("click", async () => {
      const model = $("#probe-model")?.value;
      if (!model) return showToast("请先选择要校验的模型", "err");
      const account = $("#probe-account")?.value || "";
      const apiProto = $("#probe-api")?.value || "auto";
      try {
        await api("probe", { method: "POST", body: { model, account, api: apiProto } });
        showToast(`已开始单次校验 ${model}（纯看结果，不熔断不推送）`, "ok");
      } catch (err) {
        showToast(err.message, "err");
      }
    });
    $("#btn-clear-probe")?.addEventListener("click", async () => {
      try {
        await api("probe/clear", { method: "POST" });
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    $("#btn-add-rule-confirm").addEventListener("click", async () => {
      const model = $("#new-rule-model").value;
      if (!model) return showToast("请先选择一个模型", "err");
      const provider = model.includes("/") ? model.split("/")[0] : "";
      const accountScope = $("#new-rule-scope").value;
      const accounts =
        accountScope === "selected"
          ? $$("#new-rule-accounts input:checked").map((x) => x.value)
          : [];
      const allowedPredictions = $("#new-rule-allowed")
        .value.split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);

      const nextTargets = [
        ...(state.config?.targets || []),
        {
          id: `rule-${Date.now().toString(36)}`,
          enabled: true,
          provider,
          model,
          accountScope,
          accounts,
          allowedPredictions,
        },
      ];
      try {
        const res = await api("config", { method: "PUT", body: { targets: nextTargets } });
        state.config = res.config;
        $("#add-rule-form").classList.add("hidden");
        $("#new-rule-allowed").value = "";
        renderRules();
        renderAccounts();
        showToast("监控规则已添加", "ok");
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    const mutateRule = async (nextTargets, toastMsg) => {
      try {
        const res = await api("config", { method: "PUT", body: { targets: nextTargets } });
        state.config = res.config;
        renderRules();
        renderAccounts();
        showToast(toastMsg, "ok");
      } catch (err) {
        showToast(err.message, "err");
        renderRules();
      }
    };

    $("#rules-list").addEventListener("change", (e) => {
      const toggleId = e.target.dataset?.ruleToggle;
      if (!toggleId) return;
      const enabled = Boolean(e.target.checked);
      const nextTargets = (state.config?.targets || []).map((r) => (r.id === toggleId ? { ...r, enabled } : r));
      mutateRule(nextTargets, enabled ? "监控规则已启用" : "监控规则已停用");
    });

    $("#rules-list").addEventListener("click", (e) => {
      const delId = e.target.dataset?.ruleDel;
      if (!delId) return;
      const nextTargets = (state.config?.targets || []).filter((r) => r.id !== delId);
      mutateRule(nextTargets, "规则已删除");
    });

    $("#accounts-list").addEventListener("click", async (e) => {
      const checkData = e.target.dataset?.checkOne;
      const restoreData = e.target.dataset?.accRestore;
      const pauseData = e.target.dataset?.accPause;
      try {
        if (checkData) {
          const params = JSON.parse(checkData);
          await api("check-one", { method: "POST", body: params });
          showToast(`已开始检测 ${params.account} (${params.model})`, "ok");
        } else if (restoreData) {
          const params = JSON.parse(restoreData);
          await api("accounts/restore", { method: "POST", body: params });
          showToast(`已恢复账号 ${params.account}`, "ok");
          await loadBootstrap(true);
        } else if (pauseData) {
          const params = JSON.parse(pauseData);
          await api("accounts/pause", { method: "POST", body: { ...params, hours: 0 } });
          showToast(`已暂停账号 ${params.account}`, "ok");
          await loadBootstrap(true);
        }
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    $$(".pill-btn[data-interval]").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("#cfg-interval").value = btn.dataset.interval;
        syncPolicyVisualStates();
        setDirty("policy", true);
      });
    });

    $("#cfg-interval").addEventListener("input", syncPolicyVisualStates);
    [
      "#cfg-mode",
      "#cfg-demand-enabled",
      "#cfg-schedule-enabled",
      "#cfg-recheck-enabled",
      "#cfg-fuse-enabled",
      "#cfg-cooldown-enabled",
      "#cfg-speed-enabled",
      "#cfg-digest-enabled",
    ].forEach((sel) => $(sel)?.addEventListener("change", syncPolicyVisualStates));

    $("#cfg-work-hours").addEventListener("change", (e) => {
      $("#work-hours-row").classList.toggle("hidden", !e.target.checked);
    });

    $("#btn-unblock-all-sessions")?.addEventListener("click", async () => {
      try {
        const res = await api("sessions/unblock", { method: "POST", body: { all: true } });
        showToast(`已解除 ${res.removed?.length || 0} 个会话拦截`, "ok");
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    $("#blocked-sessions-list")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-unblock-session]");
      if (!btn) return;
      const session = btn.dataset.unblockSession;
      btn.disabled = true;
      try {
        await api("sessions/unblock", { method: "POST", body: { session } });
        showToast(`已解除会话拦截：${session}`, "ok");
      } catch (err) {
        showToast(err.message, "err");
        btn.disabled = false;
      }
    });

    $("#btn-save-policy").addEventListener("click", async () => {
      const lunaThreshold = $("#cfg-luna-threshold");
      const demandEnabled = $("#cfg-mode").value === "on_demand" && $("#cfg-demand-enabled").checked;
      if (demandEnabled && !lunaThreshold.checkValidity()) {
        lunaThreshold.focus();
        showToast("Luna 自动停用阈值需为 1 到 100 的整数", "err");
        return;
      }
      const btn = $("#btn-save-policy");
      btn.disabled = true;
      const body = {
        mode: $("#cfg-mode").value,
        onDemandEnabled: $("#cfg-demand-enabled").checked,
        sampleEvery: Number($("#cfg-sample-every").value),
        baselineBootstrap: $("#cfg-baseline-bootstrap").checked,
        sessionGuard: {
          enabled: $("#cfg-guard-enabled").checked,
          listenHost: $("#cfg-guard-host").value.trim() || "127.0.0.1",
          listenPort: Number($("#cfg-guard-port").value) || 3426,
          upstreamUrl: $("#cfg-guard-upstream").value.trim() || "http://127.0.0.1:3425",
        },
        schedule: {
          enabled: $("#cfg-schedule-enabled").checked,
          intervalMinutes: Number($("#cfg-interval").value),
          delayBetweenTargetsSec: Number($("#cfg-delay-targets").value),
          workDaysOnly: $("#cfg-work-days").checked,
          onlyWorkHours: $("#cfg-work-hours").checked,
          workStartHour: Number($("#cfg-work-start").value),
          workEndHour: Number($("#cfg-work-end").value),
        },
        detection: {
          confidenceThreshold: Number($("#cfg-confidence").value),
          lunaThreshold: demandEnabled ? lunaThreshold.valueAsNumber : undefined,
          onlyEnabledAccounts: $("#cfg-only-enabled").checked,
          deadlineSeconds: Number($("#cfg-deadline").value),
          sampleParallel: Number($("#cfg-sample-parallel").value),
          retryOnError: Number($("#cfg-retry-on-error").value),
          api: $("#cfg-api").value,
        },
        recheck: {
          enabled: $("#cfg-recheck-enabled").checked,
          delayMinutes: Number($("#cfg-recheck-delay").value),
        },
        fuse: {
          enabled: $("#cfg-fuse-enabled").checked,
          durationHours: Number($("#cfg-fuse-duration").value),
          minActiveAccounts: Number($("#cfg-fuse-min-active").value),
          alertCooldownMinutes: Number($("#cfg-alert-cooldown").value),
        },
        cooldownRecheck: {
          enabled: $("#cfg-cooldown-enabled").checked,
          intervalHours: Number($("#cfg-cooldown-hours").value),
          autoRestore: $("#cfg-cooldown-autorestore").checked,
        },
        speedWatch: {
          enabled: $("#cfg-speed-enabled").checked,
          intervalMinutes: Number($("#cfg-speed-interval").value),
          spikePercent: Number($("#cfg-speed-spike").value),
          minRecentSamples: Number($("#cfg-speed-samples").value),
          cooldownMinutes: Number($("#cfg-speed-cooldown").value),
        },
        digest: {
          enabled: $("#cfg-digest-enabled").checked,
          hour: Number($("#cfg-digest-hour").value),
        },
        bank: {
          autoCheck: $("#cfg-bank-autocheck").checked,
        },
        connection: {
          gatewayUrl: $("#cfg-gw-url").value.trim(),
          gatewayApiKey: $("#cfg-gw-key").value.trim(),
          bankSource: $("#cfg-bank-source").value.trim(),
          magpieWebUrl: $("#cfg-magpie-url").value.trim(),
          magpieWebKey: $("#cfg-magpie-key").value.trim(),
        },
      };
      try {
        const res = await api("config", { method: "PUT", body });
        state.config = res.config;
        setDirty("policy", false);
        await loadBootstrap(true);
        showToast("巡检与熔断策略已保存", "ok");
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    $("#btn-save-notify").addEventListener("click", async () => {
      const btn = $("#btn-save-notify");
      btn.disabled = true;
      try {
        const res = await api("config", { method: "PUT", body: { notifications: collectNotifyDraft() } });
        state.config = res.config;
        setDirty("notify", false);
        fillNotifyForm();
        showToast("异常推送配置已保存", "ok");
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    $$("button[data-test-channel]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const channel = btn.dataset.testChannel;
        btn.disabled = true;
        try {
          const draft = collectNotifyDraft();
          await api("notify/test", { method: "POST", body: { channel, notifications: draft } });
          if (draft[channel]) draft[channel].enabled = true;
          const res = await api("config", { method: "PUT", body: { notifications: draft } });
          state.config = res.config;
          setDirty("notify", false);
          fillNotifyForm();
          showToast(`测试推送成功，已自动启用并保存（${channel}）`, "ok");
        } catch (err) {
          showToast(err.message, "err");
        } finally {
          btn.disabled = false;
        }
      });
    });

    $$(".seg-btn[data-event-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        eventFilter = btn.dataset.eventFilter || "all";
        $$(".seg-btn[data-event-filter]").forEach((b) => b.classList.toggle("active", b === btn));
        renderEvents();
      });
    });

    const triggerBankCheck = async (btn) => {
      if (btn) btn.disabled = true;
      showToast("正在检查云端最新模型指纹库…");
      try {
        const res = await api("bank/check", { method: "POST", body: { apply: true } });
        if (res.updated) {
          showToast(`模型指纹库已更新（${res.modelCount || 0} 个模型，构建于 ${fmtShortDate(res.builtAt)}）`, "ok");
        } else {
          showToast(`当前已是最新指纹库（${res.modelCount || 0} 个模型，构建于 ${fmtShortDate(res.builtAt)}）`, "ok");
        }
        await loadBootstrap(true);
      } catch (err) {
        showToast(`检查指纹库失败：${err.message}`, "err");
      } finally {
        if (btn) btn.disabled = false;
      }
    };

    $("#btn-check-bank")?.addEventListener("click", () => triggerBankCheck($("#btn-check-bank")));

    $("#missing-fp-banner").addEventListener("click", (e) => {
      if (e.target.dataset?.retryBank) {
        triggerBankCheck(e.target);
      }
    });

    $("#btn-clear-events").addEventListener("click", async () => {
      try {
        await api("events/clear", { method: "POST" });
        showToast("日志已清空");
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    $("#btn-scan-speed").addEventListener("click", async () => {
      const btn = $("#btn-scan-speed");
      btn.disabled = true;
      try {
        const res = await api("speed-watch/scan", { method: "POST" });
        const n = (res.triggered || []).length;
        showToast(n > 0 ? `发现 ${n} 个速度/模型异常，已提前触发指纹精测` : "扫描完成，近期吐字速度正常", "ok");
        await loadBootstrap(true);
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    $("#btn-send-digest").addEventListener("click", async () => {
      const btn = $("#btn-send-digest");
      btn.disabled = true;
      try {
        const res = await api("digest/send", { method: "POST" });
        const sent = (res.notifyResults || []).filter((r) => r.ok).length;
        showToast(sent > 0 ? `每日简报已发送至 ${sent} 个渠道` : "已生成简报（当前暂无启用的推送渠道）", "ok");
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    $("#proxy-risk-banner").addEventListener("click", async (e) => {
      const prov = e.target.dataset?.dismissProxyRisk;
      if (!prov) return;
      try {
        await api("proxy-risk/dismiss", { method: "POST", body: { provider: prov } });
        $("#proxy-risk-banner").classList.add("hidden");
      } catch {}
    });
  }

  bindEvents();
  setInterval(() => {
    if (state.config && state.runtime) {
      renderKpis();
      renderRecheckQueue();
    }
  }, 15000);
  window.guardBridge?.ready?.finally(() => {
    loadBootstrap(false);
    connectSSE();
  });
})();
