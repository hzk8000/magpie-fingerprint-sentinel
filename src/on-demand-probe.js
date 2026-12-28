import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { DEFAULT_LUNA_THRESHOLD } from "./config.js";
import { isLoginEnabled } from "./magpie-client.js";
import { dispatchNotifications } from "./notifier.js";
import { ASTRA, evaluateProbe } from "./probe-evidence.js";
import { defaultUsageLogPath } from "./speed-watch.js";

const queues = new WeakMap();

function single(items, predicate) {
  const matches = items?.filter(predicate);
  return matches?.length === 1 ? matches[0] : null;
}

const sameUser = (left, right) => left?.toLowerCase() === right.toLowerCase();

// The gateway pin, the usage log's providerAccount and the management
// login are distinct fields. Re-resolve both directories before every write.
async function readAccount(fpClient, magpieClient, target) {
  const { url } = fpClient.getGatewayInfo();
  const response = await fpClient.fetch(url + "/v1/magpie/accounts?provider=codex", {
    headers: fpClient.gatewayHeaders(), signal: AbortSignal.timeout(5000), redirect: "error",
  });
  if (!response.ok) throw new Error("账号目录读取失败");
  const accounts = (await response.json()).data.filter(a => a.provider === "codex");
  const listed = single(accounts, a => a.kind === "account" && sameUser(a.user, target.account));
  if (!listed?.id || listed.user !== target.account || listed.pin !== "codex/" + listed.id ||
      !single(accounts, a => sameUser(a.id, listed.id)) ||
      (target.accountId && listed.id !== target.accountId)) return null;

  const { providers } = await magpieClient.api("GET", "/api/providers");
  const provider = single(providers, p => p.id === "codex");
  const agent = provider?.account?.agent;
  const logins = provider?.account?.logins;
  const login = single(logins, l => sameUser(l.user, target.account));
  if (agent !== "codex" || (target.agent && agent !== target.agent) || login?.user !== target.account ||
      (login.agent && login.agent !== agent) || typeof login.on !== "boolean") return null;
  const off = new Set((provider.testPicks || []).filter(p => p.note?.toLowerCase() === "off")
    .map(p => p.id.toLowerCase()));
  const enabled = l => !provider.off && isLoginEnabled(l, off) &&
    accounts.some(a => a.kind === "account" && a.user === l.user && a.on === true);
  return {
    agent, accountId: listed.id, pin: listed.pin, on: login.on, paused: login.paused === true,
    enabled: enabled(login),
    remaining: logins.filter(l => l !== login && enabled(l)).length,
  };
}

function keyOf({ provider, account, model }) {
  return provider + "::" + account + "::" + model;
}

export class OnDemandProbe {
  constructor({
    fpClient, magpieClient, stateStore, getConfig, notifyFn = dispatchNotifications,
    usagePath = defaultUsageLogPath(), sampleRetryDelayMs, evidenceWaitMs = 1500, now = Date.now,
    onLunaConfirmed,
  }) {
    this.fpClient = fpClient;
    this.magpieClient = magpieClient;
    this.stateStore = stateStore;
    this.getConfig = getConfig;
    this.notifyFn = notifyFn;
    this.usagePath = usagePath;
    this.sampleRetryDelayMs = sampleRetryDelayMs;
    this.evidenceWaitMs = evidenceWaitMs;
    this.now = now;
    this.onLunaConfirmed = onLunaConfirmed;
    if (!queues.has(stateStore)) queues.set(stateStore, new Map());
    this.queue = queues.get(stateStore);
    this.records = (stateStore.state.onDemandProbes ??= {});
  }

  async serial(key, action) {
    const previous = this.queue.get(key) || Promise.resolve();
    const task = previous.catch(() => {}).then(action);
    this.queue.set(key, task);
    try {
      return await task;
    } finally {
      if (this.queue.get(key) === task) this.queue.delete(key);
    }
  }

  // Invoke on startup. An interrupted POST is resolved by a fresh read only.
  async reconcile() {
    const pending = Object.entries(this.records).filter(([, record]) => record.pending);
    return Promise.all(pending.map(([key, record]) => this.serial(key, () => {
      if (record.pending) return this.readback(record);
    })));
  }

  // account is Account.User in full. Reuse probeId on callback retries and
  // supply isCurrent() from the scheduler to reject a superseded generation.
  async run(input) {
    const { provider, account, model, probeId = randomUUID() } = input;
    if (provider !== "codex" || model !== ASTRA || typeof account !== "string" || !account.trim()) {
      return { verdict: "skipped", reason: "目标不适用", requests: 0, management: "none" };
    }
    const key = keyOf(input);
    return this.serial(key, async () => {
      const record = this.records[key] ??= {};
      if (record.pending) {
        const resolved = await this.readback(record);
        if (resolved.probeId === probeId) return resolved;
        if (record.pending) return { verdict: "skipped", reason: "上次停用尚未确认", requests: 0, management: "unknown" };
      }
      const existing = this.stateStore.state.events.find(e =>
        e.type === "on_demand_probe" && e.probeId === probeId && keyOf(e) === key);
      if (existing) return existing;
      if (probeId === record.lastProbeId || probeId === record.receipt?.probeId) {
        return { verdict: "skipped", reason: "本轮已经处理", requests: 0, management: "none" };
      }
      return this.probe(record, { ...input, probeId });
    });
  }

  async probe(record, input) {
    const { provider, account, model, probeId, manual = false, signal, isCurrent } = input;
    const readOnly = manual || input.readOnly === true;
    const start = this.now();
    const cfg = this.getConfig();
    const lunaThreshold = cfg.detection?.lunaThreshold ?? DEFAULT_LUNA_THRESHOLD;
    const connection = JSON.stringify(cfg.connection);
    const current = () => {
      const latest = this.getConfig();
      return latest.mode === "on_demand" && !signal?.aborted &&
        (!isCurrent || isCurrent() === true) && connection === JSON.stringify(latest.connection);
    };
    const event = {
      type: "on_demand_probe", provider, account, model, probeId, manual, readOnly,
      reasons: input.reasons || [], startedAt: new Date(start).toISOString(),
      lastTrustedAt: input.lastTrustedAt ?? record.lastTrustedAt ?? null,
      requests: 0, retries: 0, successful: 0, verified: 0, verdict: "unknown", management: "none",
    };
    const skip = reason => this.finish(record, { ...event, verdict: "skipped", reason });
    if (!current()) return skip("检测已过期");

    let initial;
    try {
      initial = await readAccount(this.fpClient, this.magpieClient, input);
    } catch {
      return this.finish(record, { ...event, reason: "无法读取目标账号" });
    }
    if (!initial) return this.finish(record, { ...event, reason: "账号身份无法唯一匹配" });
    if (!manual && !initial.enabled) return skip("账号已停用或不可用");
    if (!current()) return skip("检测已过期");
    event.agent = initial.agent;
    event.accountId = initial.accountId;
    const detection = cfg.detection || {};
    const sessions = [];
    try {
      const log = {
        path: this.usagePath, start: fs.statSync(this.usagePath, { throwIfNoEntry: false }),
        waitMs: this.evidenceWaitMs, signal, sessions,
      };
      const job = await this.fpClient.runSingleDetection({
        model, account: initial.pin, api: "responses", strict: false, effort: "medium", serviceTier: "default",
        sampleParallel: detection.sampleParallel, deadlineSeconds: detection.deadlineSeconds,
        retryOnError: detection.retryOnError ?? 0,
      }, {
        signal, sampleRetryDelayMs: this.sampleRetryDelayMs,
        onRequest: ({ session, index, attempt }) => {
          sessions[index] = session;
          event.requests++;
          if (attempt > 0) event.retries++;
        },
      });
      event.bank = job.bank;
      event.scoredAt = new Date(this.now()).toISOString();
      const trustedThreshold = (detection.confidenceThreshold ?? 85) / 100;
      Object.assign(event, await evaluateProbe(job, { account, pin: initial.pin }, log, trustedThreshold, lunaThreshold));
    } catch {
      event.reason = "检测失败或已取消";
    }
    if (!current()) return skip("检测已过期");
    if (event.verdict === "trusted" && initial.enabled && !readOnly) record.lastTrustedAt = event.scoredAt;
    if (event.verdict !== "luna") return this.finish(record, event);
    if (readOnly || !initial.enabled || cfg.fuse?.enabled !== true) {
      return this.finish(record, { ...event, management: "observe" });
    }

    let before;
    try {
      before = await readAccount(this.fpClient, this.magpieClient, event);
    } catch {
      return this.finish(record, { ...event, management: "read_failed" });
    }
    if (!before) return this.finish(record, { ...event, management: "identity_changed" });
    if (!before.enabled) return this.finish(record, { ...event, management: "already_off" });
    if (!current()) return skip("检测已过期");
    const latest = this.getConfig();
    if (latest.fuse?.enabled !== true) return this.finish(record, { ...event, management: "observe" });
    if (event.probability < (latest.detection?.lunaThreshold ?? DEFAULT_LUNA_THRESHOLD) / 100) {
      return skip("Luna 阈值已提高，本轮未达到新阈值");
    }

    event.remaining = before.remaining;
    event.intentAt = new Date(this.now()).toISOString();
    record.pending = { event };
    try {
      this.stateStore.save();
    } catch (error) {
      delete record.pending;
      throw error;
    }
    try {
      await this.magpieClient.disableAccount({ agent: before.agent, user: account, hours: 0, allowReplay: false });
      event.write = "accepted";
    } catch (error) {
      event.write = error.status ? "HTTP " + error.status : "unknown";
    }
    return this.readback(record);
  }

  async readback(record) {
    const { event, reported } = record.pending;
    let after;
    try {
      after = await readAccount(this.fpClient, this.magpieClient, event);
    } catch {
      if (reported) return reported;
      return this.finish(record, { ...event, management: "unknown" });
    }
    if (!after) return this.finish(record, { ...event, management: "identity_changed" });
    // A paused live login can resume when the other accounts go offline.
    let management = "still_on";
    if (!after.on) management = "disabled";
    else if (after.paused) management = "paused";
    const readbackMs = this.now() - Date.parse(event.scoredAt);
    return this.finish(record, { ...event, management, remaining: after.remaining, readbackMs });
  }

  async finish(record, event) {
    const action = {
      none: "", observe: "仅观察", read_failed: "写前读取失败", identity_changed: "账号身份发生变化",
      already_off: "账号已停用或不可用", unknown: "停用结果未知，等待读回",
      still_on: event.remaining === 0 ? "最后一个可用账号仍处于启用状态，请人工处理" : "回读仍为启用",
      paused: "当前账号仅暂停路由，其他账号停用后可能恢复，请人工核查",
      disabled: "回读确认已停用，需手动恢复",
    }[event.management];
    const last = event.management === "disabled" && event.remaining === 0;
    const at = new Date(this.now()).toISOString();
    const writeError = event.write?.startsWith("HTTP ") && "停用接口返回 " + event.write;
    const detail = [event.reason, writeError, action, last && "最后一个可用账号已停用"].filter(Boolean).join("，");
    const alert = event.verdict === "luna" || event.verdict === "unknown";
    const entry = {
      ...event, at, detail, level: event.verdict === "luna" ? "critical" : alert ? "warning" : "info",
      title: "指纹按需核验", durationMs: Date.parse(at) - Date.parse(event.startedAt),
      failed: event.requests - event.successful,
    };
    // Persist the outcome and deduplication marker together, before notifying.
    const previous = { ...record };
    const history = this.stateStore.state.events.slice();
    record.lastProbeId = event.probeId;
    if (event.management === "unknown") record.pending = { ...record.pending, reported: entry };
    else delete record.pending;
    if (event.management === "disabled") {
      record.receipt = { probeId: event.probeId, accountId: event.accountId, agent: event.agent, at };
    }
    let saved;
    try {
      saved = this.stateStore.addEvent(entry);
    } catch (error) {
      this.records[keyOf(event)] = previous;
      this.stateStore.state.events = history;
      throw error;
    }
    if (event.verdict === "luna" && !event.readOnly && event.management !== "observe" && event.management !== "none") {
      try {
        this.onLunaConfirmed?.(saved);
      } catch (err) {
        console.warn(`[fingerprint-sentinel] Session guard hook failed: ${err?.message || err}`);
      }
    }
    if (alert) {
      const risk = (event.lastTrustedAt || "最近正常时间未知") + " 至 " + at;
      const evidence = "已核验 " + event.verified + "/3 份，采样请求 " + event.requests + " 次";
      const notification = {
        ...saved, prediction: event.verdict === "luna" ? event.prediction : null,
        shortAction: [detail, evidence, "风险区间 " + risk].join("，"),
      };
      try {
        const results = await this.notifyFn(this.getConfig().notifications, notification);
        if (results?.some(r => !r.ok)) saved.notifyFailed = true;
      } catch {
        saved.notifyFailed = true;
      }
      if (saved.notifyFailed) this.stateStore.save();
    }
    return saved;
  }
}
