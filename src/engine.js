import { EventEmitter } from "node:events";
import fs from "node:fs";
import { sleepAbortable } from "./local-detector.js";
import { dispatchNotifications, fmtBeijingTime } from "./notifier.js";
import { scanUsageSpeed } from "./speed-watch.js";
import { DemandScheduler } from "./demand-scheduler.js";
import { ASTRA } from "./probe-evidence.js";
import { activityKey, applyActivityBatch, readActivityBatch } from "./activity.js";

function norm(s) {
  return String(s || "").trim().toLowerCase();
}

export function stripProviderPrefix(modelId) {
  const s = String(modelId || "").trim();
  const idx = s.indexOf("/");
  return idx >= 0 ? s.slice(idx + 1) : s;
}

export function isModelMatch(expectedModel, prediction, predictionName = "", allowedPredictions = []) {
  const expectedBase = norm(stripProviderPrefix(expectedModel));
  const expectedFull = norm(expectedModel);
  const pred = norm(prediction);
  const predName = norm(predictionName);

  if (!pred) return false;
  if (pred === expectedBase || pred === expectedFull) return true;
  if (predName && (predName === expectedBase || predName === expectedFull)) return true;

  if (predName.includes("/")) {
    const parts = predName.split("/").map(norm).filter(Boolean);
    if (parts.includes(expectedBase)) return true;
    const prefixMatch = parts[0]?.match(/^([a-z]+-)/);
    if (prefixMatch) {
      const prefix = prefixMatch[1];
      for (const p of parts.slice(1)) {
        if (!p.startsWith(prefix) && `${prefix}${p}` === expectedBase) return true;
      }
    }
  }

  for (const allow of allowedPredictions || []) {
    const a = norm(allow);
    if (a && (a === pred || a === predName || stripProviderPrefix(a) === pred)) return true;
  }
  return false;
}

function makeErrorEvaluation(expectedModel, reason, extra = {}) {
  return {
    verdict: "error",
    jobId: "",
    expectedModel,
    expectedBase: stripProviderPrefix(expectedModel),
    prediction: null,
    predictionName: null,
    probability: null,
    decision: null,
    topCandidates: [],
    provenanceMismatch: false,
    responseModels: [],
    reason,
    ...extra,
  };
}

export function evaluateFingerprintJob(job, expectedModel, { confidenceThreshold = 85, allowedPredictions = [] } = {}) {
  const jobId = job?.id || "";
  const result = Array.isArray(job?.results) ? job.results[0] : null;
  const provenanceMismatch = Boolean(result?.provenance?.some((p) => p?.mismatch));
  const responseModels = [...new Set((result?.samples || []).map((s) => s?.response_model).filter(Boolean))];

  if (!job || job.state !== "completed" || !result || result.state !== "completed") {
    const samples = Array.isArray(result?.samples) ? result.samples : [];
    const okSamples = samples.filter((s) => s?.state === "complete" || s?.state === "truncated").length;
    const sampleErrs = [...new Set(samples.map((s) => String(s?.error || "").trim()).filter(Boolean))];
    let errMsg = result?.error || job?.error || "";
    if (!errMsg && sampleErrs.length > 0) {
      errMsg = `采样部分失败 (${okSamples}/${samples.length} 成功)：${sampleErrs.slice(0, 2).join("；")}`;
    } else if (!errMsg) {
      errMsg = `检测未完成 (job=${job?.state || "unknown"}, target=${result?.state || "none"})`;
    }
    const partialPred = result?.analysis?.decision === "partial" ? result?.analysis?.prediction : null;
    if (partialPred) errMsg += `（已有样本偏向 ${partialPred}）`;

    return makeErrorEvaluation(expectedModel, errMsg, {
      jobId,
      prediction: partialPred,
      predictionName: result?.analysis?.prediction_name || partialPred,
      decision: result?.analysis?.decision || null,
      provenanceMismatch,
      responseModels,
    });
  }

  const analysis = result.analysis;
  const resultsList = Array.isArray(analysis?.results) ? analysis.results : [];
  const top = resultsList[0] || null;
  const prediction = analysis?.prediction || top?.model || null;
  const predictionName = analysis?.prediction_name || top?.display_name || prediction;
  const probability = Number.isFinite(Number(top?.probability)) ? Number(top.probability) : null;
  const topCandidates = resultsList.slice(0, 3).map((r) => ({
    model: r.model,
    displayName: r.display_name || r.model,
    probability: Number(r.probability || 0),
    score: Number(r.score || 0),
  }));

  const base = {
    jobId,
    expectedModel,
    expectedBase: stripProviderPrefix(expectedModel),
    prediction,
    predictionName,
    probability,
    decision: analysis?.decision || "unscored",
    topCandidates,
    provenanceMismatch,
    responseModels,
  };

  if (!analysis || analysis.decision !== "scored" || !prediction) {
    return { ...base, verdict: "uncertain", reason: `指纹未能给出有效评分 (decision=${analysis?.decision || "none"})` };
  }

  const pct = probability !== null ? probability * 100 : 0;
  if (isModelMatch(expectedModel, prediction, predictionName, allowedPredictions)) {
    return { ...base, verdict: "ok", reason: `指纹一致：${prediction} (${pct.toFixed(2)}%)` };
  }
  if (pct >= confidenceThreshold) {
    return {
      ...base,
      verdict: "degraded",
      reason: `疑似模型替换/降智：预期 ${base.expectedBase}，实际指纹 ${prediction} (${pct.toFixed(2)}% >= ${confidenceThreshold}%)`,
    };
  }
  return {
    ...base,
    verdict: "uncertain",
    reason: `预测为 ${prediction}，但置信度 ${pct.toFixed(2)}% 低于阈值 ${confidenceThreshold}%，暂不判定降智`,
  };
}

export function isWithinScheduleWindow(scheduleCfg, now = new Date()) {
  if (!scheduleCfg) return true;
  if (scheduleCfg.workDaysOnly) {
    const day = now.getDay();
    if (day === 0 || day === 6) return false;
  }
  if (scheduleCfg.onlyWorkHours) {
    const hour = now.getHours();
    const start = Number(scheduleCfg.workStartHour ?? 8);
    const end = Number(scheduleCfg.workEndHour ?? 22);
    if (start < end && (hour < start || hour >= end)) return false;
    if (start > end && hour < start && hour >= end) return false;
  }
  return true;
}

function getBeijingHour(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: process.env.MAGPIE_SENTINEL_TZ || "Asia/Shanghai",
      hour: "2-digit",
      hour12: false,
    }).formatToParts(now);
    const h = Number(parts.find((p) => p.type === "hour")?.value);
    return Number.isFinite(h) ? h % 24 : now.getHours();
  } catch {
    return now.getHours();
  }
}

function manualStatus(verdict) {
  return { trusted: "ok", luna: "degraded", unknown: "uncertain" }[verdict] || "skipped";
}

function stateKey(provider, account, model) {
  return activityKey(provider, account || "_default", model);
}

function fuseKey(provider, account) {
  return `${provider}::${account}`;
}

const MAX_LEDGER_SESSIONS = 2000;

export class GuardEngine extends EventEmitter {
  constructor({
    configStore,
    stateStore,
    fpClient,
    magpieClient,
    notifyFn = dispatchNotifications,
    scanSpeedFn = scanUsageSpeed,
    onDemandProbe,
    reviewPolicy,
    sessionGuard,
  }) {
    super();
    this.configStore = configStore;
    this.stateStore = stateStore;
    this.fpClient = fpClient;
    this.magpieClient = magpieClient;
    this.notifyFn = notifyFn;
    this.scanSpeedFn = scanSpeedFn;
    this.reviewPolicy = reviewPolicy;
    this.sessionGuard = sessionGuard || null;
    this.scheduler = onDemandProbe && new DemandScheduler(this, onDemandProbe);
    this.demand = configStore.get().onDemandEnabled ? this.scheduler : null;

    this.patrolTimer = null;
    this.nextPatrolAt = null;
    this.cooldownTimer = null;
    this.speedTimer = null;
    this.digestTimer = null;
    this.bankTimer = null;
    this.activityTimer = null;
    this.scanningActivity = false;
    this.activityError = null;
    this.mode = configStore.get().mode;
    this.modeGeneration = 0;

    this.latestSpeedMetrics = {};
    this.lastProbeResult = null;
    this.pendingRechecks = new Map();
    this.runningTask = null;
    this.queue = Promise.resolve();
    this.exclusiveQueue = this.queue;
    this.stopped = false;
  }

  emitUpdate(reason = "state") {
    this.emit("update", { reason, at: new Date().toISOString() });
  }

  updateAccountState(key, item, patch) {
    this.stateStore.state.accountStates[key] = {
      ...(this.stateStore.state.accountStates[key] || {}),
      provider: item.provider,
      providerName: item.providerName,
      agent: item.agent,
      account: item.account,
      model: item.model,
      ...patch,
    };
  }

  async ensureInitialRuleIfFirstRun() {
    if (this.configStore.get().targets.length > 0 || fs.existsSync(this.configStore.filePath)) return;
    try {
      const providers = await this.magpieClient.getSubscriptionProviders();
      const fpData = await this.fpClient.getModelsAndAccounts().catch(() => null);
      const fpModelIds = new Set((fpData?.models || []).map((m) => m.id));
      const autoTargets = [];

      for (const p of providers) {
        if (!p.accounts.length) continue;
        const firstChosen = p.chosenModels?.[0];
        const candidateId = firstChosen
          ? firstChosen.includes("/")
            ? firstChosen
            : `${p.id}/${firstChosen}`
          : (fpData?.models || []).find((m) => m.provider === p.id)?.id;

        if (candidateId && (fpModelIds.size === 0 || fpModelIds.has(candidateId))) {
          autoTargets.push({
            id: `rule-${p.id}-auto`,
            enabled: true,
            provider: p.id,
            model: candidateId,
            accountScope: "all_enabled",
            accounts: [],
            allowedPredictions: [],
          });
        }
      }
      if (autoTargets.length > 0) this.configStore.save({ targets: autoTargets });
    } catch {
      // ignore
    }
  }

  start() {
    this.stopped = false;
    this.ensureInitialRuleIfFirstRun()
      .catch(() => {})
      .finally(() => {
        if (this.stopped) return;
        this.restorePendingRechecks();
        this.rescheduleAll();
        this.fpClient?.ensureBankFreshInBackground?.();
        if (this.legacyAllowed()) this.refreshSpeedMetricsOnly();
      });
  }

  restorePendingRechecks() {
    if (!this.legacyAllowed()) return;
    const saved = this.stateStore.state.pendingRechecks || {};
    const now = Date.now();
    const maxStaleMs = 30 * 60 * 1000;
    let changed = false;

    for (const [key, entry] of Object.entries(saved)) {
      const dueMs = Date.parse(entry?.dueAt || "");
      if (!entry?.model || !Number.isFinite(dueMs) || now - dueMs > maxStaleMs) {
        delete saved[key];
        changed = true;
        continue;
      }
      this.armRecheckTimer(key, entry, Math.max(5000, dueMs - now));
    }

    if (changed) {
      this.stateStore.state.pendingRechecks = saved;
      this.stateStore.save();
    }
  }

  clearAuxTimers() {
    for (const key of ["cooldownTimer", "speedTimer", "digestTimer", "bankTimer", "activityTimer"]) {
      if (this[key]) {
        clearInterval(this[key]);
        this[key] = null;
      }
    }
  }

  stop() {
    this.stopped = true;
    this.modeGeneration++;
    if (this.patrolTimer) {
      clearTimeout(this.patrolTimer);
      this.patrolTimer = null;
    }
    this.clearAuxTimers();
    this.nextPatrolAt = null;
    for (const item of this.pendingRechecks.values()) clearTimeout(item.timer);
    this.pendingRechecks.clear();
    this.demand?.abort();
    this.runningTask?.abortController?.abort();
  }

  legacyAllowed(generation = this.modeGeneration) {
    return !this.stopped && generation === this.modeGeneration && this.configStore.get().mode !== "on_demand";
  }

  async scanActivity() {
    const cfg = this.configStore.get();
    if (this.stopped || cfg.mode !== "on_demand" || this.scanningActivity) return [];
    this.scanningActivity = true;
    const generation = this.modeGeneration;
    let error = "log_unavailable";
    try {
      const before = this.stateStore.state.activity;
      const batch = readActivityBatch(before, cfg.targets);
      if (!batch) {
        if (this.activityError) {
          this.activityError = null;
          this.emitUpdate("activity");
        }
        return [];
      }
      error = "directory_unavailable";
      const providers = batch.needsAccounts ? await this.magpieClient.getSubscriptionProviders() : [];
      if (generation !== this.modeGeneration || cfg !== this.configStore.get()) return [];
      // A probe may have committed while the account directory was loading.
      if (before !== this.stateStore.state.activity) {
        const { cursor, lastGap } = batch.next;
        batch.next = { ...structuredClone(this.stateStore.state.activity), cursor, lastGap };
      }
      const touches = [];
      const events = applyActivityBatch(batch, providers, { onTouch: (entry) => touches.push(entry) });
      this.recordSessionTouches(touches);
      for (const event of events) {
        if (event.model !== ASTRA) continue;
        const reasons = this.reviewPolicy?.observe(batch.next, event, {
          baselineBootstrap: cfg.baselineBootstrap === true,
        }) || [];
        this.demand?.observe(batch.next, event, cfg.sampleEvery, reasons);
      }
      error = "save_failed";
      this.stateStore.commitActivity(batch.next);
      if (this.demand) {
        for (const key of new Set(events.map(event => event.key))) this.demand.schedule(key);
      }
      this.activityError = null;
      for (const event of events) this.emit("activity", event);
      this.emitUpdate("activity");
      return events;
    } catch {
      if (this.activityError !== error) {
        this.activityError = error;
        this.emitUpdate("activity_error");
      }
      return [];
    } finally {
      this.scanningActivity = false;
    }
  }

  rescheduleAll() {
    const { mode, onDemandEnabled } = this.configStore.get();
    const demand = onDemandEnabled ? this.scheduler : null;
    const changed = this.mode !== mode;
    if (changed || demand !== this.demand) {
      this.mode = mode;
      this.modeGeneration++;
      this.demand?.abort();
      this.demand = demand;
      if (this.runningTask?.automatic) this.runningTask.abortController.abort();
    }
    if (mode === "on_demand") {
      for (const item of this.pendingRechecks.values()) clearTimeout(item.timer);
      this.pendingRechecks.clear();
      const state = this.stateStore.state;
      if (changed) state.activity.cursor = null;
      if (Object.keys(state.pendingRechecks).length) {
        state.pendingRechecks = {};
        for (const account of Object.values(state.accountStates)) account.recheckDueAt = null;
        this.stateStore.save();
      }
    }
    this.reschedulePatrol();
    this.rescheduleAuxTimers();
  }

  reschedulePatrol() {
    if (this.patrolTimer) {
      clearTimeout(this.patrolTimer);
      this.patrolTimer = null;
    }
    const cfg = this.configStore.get();
    if (!this.legacyAllowed() || !cfg.schedule.enabled) {
      this.nextPatrolAt = null;
      this.emitUpdate("schedule");
      return;
    }

    const intervalMs = cfg.schedule.intervalMinutes * 60 * 1000;
    const last = this.stateStore.state.lastPatrolAt ? Date.parse(this.stateStore.state.lastPatrolAt) : NaN;
    let delayMs = intervalMs;
    if (Number.isFinite(last)) {
      const elapsed = Date.now() - last;
      delayMs = elapsed >= intervalMs ? 60 * 1000 : Math.max(15 * 1000, intervalMs - elapsed);
    }

    this.nextPatrolAt = new Date(Date.now() + delayMs).toISOString();
    const generation = this.modeGeneration;
    this.patrolTimer = setTimeout(() => {
      if (!this.legacyAllowed(generation)) return;
      this.patrolTimer = null;
      this.runScheduledPatrol().catch((err) => console.warn(`[fingerprint-sentinel] Scheduled patrol error: ${err?.message || err}`));
    }, delayMs);
    if (typeof this.patrolTimer.unref === "function") this.patrolTimer.unref();
    this.emitUpdate("schedule");
  }

  rescheduleAuxTimers() {
    this.clearAuxTimers();
    if (this.stopped) return;
    const cfg = this.configStore.get();

    const generation = this.modeGeneration;
    const startInterval = (fn, ms) => {
      const t = setInterval(() => {
        if (generation === this.modeGeneration && !this.stopped) fn();
      }, ms);
      if (typeof t.unref === "function") t.unref();
      return t;
    };

    if (cfg.mode === "on_demand") {
      this.demand?.restore();
      this.scanActivity();
      this.activityTimer = startInterval(() => this.scanActivity(), 2000);
    }
    if (this.legacyAllowed() && cfg.cooldownRecheck?.enabled) {
      this.cooldownTimer = startInterval(
        () => this.runDueCooldownRechecks().catch((e) => console.warn(`[fingerprint-sentinel] Cooldown recheck error: ${e?.message || e}`)),
        15 * 60 * 1000,
      );
    }
    if (this.legacyAllowed() && cfg.speedWatch?.enabled) {
      this.speedTimer = startInterval(
        () => this.runSpeedWatchScan().catch((e) => console.warn(`[fingerprint-sentinel] Speed watch error: ${e?.message || e}`)),
        Math.max(5, cfg.speedWatch.intervalMinutes || 20) * 60 * 1000,
      );
    }
    if (cfg.digest?.enabled) {
      this.digestTimer = startInterval(
        () => this.maybeSendDailyDigest().catch((e) => console.warn(`[fingerprint-sentinel] Daily digest error: ${e?.message || e}`)),
        5 * 60 * 1000,
      );
    }
    if (cfg.bank?.autoCheck !== false && typeof this.fpClient?.ensureBankFreshInBackground === "function") {
      this.bankTimer = startInterval(() => this.fpClient.ensureBankFreshInBackground(), 6 * 60 * 60 * 1000);
    }
  }

  refreshSpeedMetricsOnly() {
    try {
      const cfg = this.configStore.get();
      const { metrics } = this.scanSpeedFn({
        spikePercent: cfg.speedWatch?.spikePercent ?? 25,
        minRecentSamples: cfg.speedWatch?.minRecentSamples ?? 8,
      });
      this.latestSpeedMetrics = metrics || {};
    } catch {
      // ignore
    }
  }

  async runSpeedWatchScan() {
    const generation = this.modeGeneration;
    const cfg = this.configStore.get();
    if (!this.legacyAllowed() || !cfg.speedWatch?.enabled) return { scanned: false, triggered: [] };

    const { metrics, anomalies } = this.scanSpeedFn({
      spikePercent: cfg.speedWatch.spikePercent,
      minRecentSamples: cfg.speedWatch.minRecentSamples,
    });
    this.latestSpeedMetrics = metrics || {};
    this.stateStore.state.lastSpeedScanAt = new Date().toISOString();
    this.stateStore.save();

    if (!anomalies?.length) {
      this.emitUpdate("speed_scan");
      return { scanned: true, triggered: [] };
    }

    const enabledRules = (cfg.targets || []).filter((r) => r.enabled);
    if (!enabledRules.length) return { scanned: true, triggered: [] };

    const subProviders = await this.magpieClient.getSubscriptionProviders().catch(() => []);
    if (!this.legacyAllowed(generation)) return { scanned: true, triggered: [] };
    const enabledAccountSet = new Set();
    for (const p of subProviders) {
      for (const a of p.accounts || []) {
        if (a.enabled) enabledAccountSet.add(`${p.id}::${norm(a.user)}`);
      }
    }

    const cooldownMs = (cfg.speedWatch.cooldownMinutes || 60) * 60 * 1000;
    const triggered = [];

    for (const anom of anomalies) {
      const rule = enabledRules.find(
        (r) => r.provider === anom.provider && norm(stripProviderPrefix(r.model)) === norm(anom.modelBase),
      );
      if (!rule) continue;
      if (subProviders.length > 0 && !enabledAccountSet.has(`${anom.provider}::${norm(anom.account)}`)) continue;
      if (rule.accountScope === "selected" && rule.accounts.length > 0 && !rule.accounts.some((x) => norm(x) === norm(anom.account))) {
        continue;
      }

      const key = stateKey(anom.provider, anom.account, rule.model);
      if (this.pendingRechecks.has(key)) continue;

      const lastTrig = this.stateStore.state.speedTriggerCooldowns[key] ? Date.parse(this.stateStore.state.speedTriggerCooldowns[key]) : 0;
      if (Date.now() - lastTrig < cooldownMs) continue;

      this.stateStore.state.speedTriggerCooldowns[key] = new Date().toISOString();
      this.stateStore.addEvent({
        type: "speed_anomaly_triggered",
        level: "warning",
        provider: anom.provider,
        account: anom.account,
        model: rule.model,
        title: `速度/模型异常，提前触发指纹精测：${anom.account}`,
        detail: anom.reason,
      });
      triggered.push({ provider: anom.provider, account: anom.account, model: rule.model, reason: anom.reason });

      this.runSingleCheckNow({
        provider: anom.provider,
        account: anom.account,
        model: rule.model,
        allowFuse: true,
        trigger: "speed_watch",
      }).catch(() => {});
    }

    this.emitUpdate("speed_scan");
    return { scanned: true, triggered };
  }

  async runDueCooldownRechecks({ force = false } = {}) {
    const generation = this.modeGeneration;
    if (!this.legacyAllowed()) return [];
    const cfg = this.configStore.get();
    if (!force && !cfg.cooldownRecheck?.enabled) return [];
    if (typeof this.fpClient?.checkHealth === "function" && !(await this.fpClient.checkHealth())?.ok) return [];

    const subProviders = await this.magpieClient.getSubscriptionProviders().catch(() => []);
    if (!subProviders.length) return [];

    const intervalMs = Math.max(1, Number(cfg.cooldownRecheck?.intervalHours || 12)) * 3600 * 1000;
    const checked = [];

    for (const [fk, rec] of Object.entries(this.stateStore.state.fusedAccounts || {})) {
      if (!this.legacyAllowed(generation)) break;
      if (!rec || rec.restoredAt) continue;

      const pInfo = subProviders.find((p) => p.id === rec.provider);
      const accInfo = pInfo?.accounts?.find((a) => norm(a.user) === norm(rec.account));
      if (accInfo?.enabled) {
        rec.restoredAt = new Date().toISOString();
        this.stateStore.state.fusedAccounts[fk] = rec;
        this.stateStore.save();
        continue;
      }

      const lastTs = Date.parse(rec.lastCooldownCheckAt || rec.fusedAt || "");
      if (!force && Number.isFinite(lastTs) && Date.now() - lastTs < intervalMs) continue;

      const outcome = await this.enqueue(async () => {
        if (!this.legacyAllowed(generation)) return { status: "skipped" };
        const abortController = new AbortController();
        this.runningTask = {
          type: "cooldown_recheck",
          automatic: true,
          startedAt: new Date().toISOString(),
          total: 1,
          progress: 0,
          current: { provider: rec.provider, account: rec.account, model: rec.model },
          abortController,
        };
        this.emitUpdate("cooldown_start");
        try {
          const rule = (cfg.targets || []).find((r) => r.model === rec.model && r.provider === rec.provider) || {
            provider: rec.provider,
            model: rec.model,
            allowedPredictions: [],
          };
          return await this.executeCooldownCheck(
            {
              rule,
              provider: rec.provider,
              providerName: rec.providerName || pInfo?.name || rec.provider,
              agent: rec.agent || pInfo?.agent || rec.provider,
              account: rec.account,
              model: rec.model,
            },
            fk,
            abortController.signal,
          );
        } finally {
          this.runningTask = null;
          this.emitUpdate("cooldown_done");
        }
      });

      checked.push({ account: rec.account, ...outcome });
    }
    return checked;
  }

  async detectAndEvaluateWithRetry(item, { signal, retryDelayMs = 8000 } = {}) {
    const cfg = this.configStore.get();
    const configuredRetries = Math.max(0, Math.min(3, Number(cfg.detection?.retryOnError ?? 1)));
    const outerRetries = this.fpClient?.handlesSampleRetries ? 0 : configuredRetries;
    let lastEval = null;

    for (let attempt = 0; attempt <= outerRetries; attempt++) {
      if (signal?.aborted) throw new Error("Aborted");
      if (attempt > 0 && retryDelayMs > 0) await sleepAbortable(retryDelayMs, signal);

      try {
        const job = await this.fpClient.runSingleDetection(
          {
            model: item.model,
            account: item.account || undefined,
            api: cfg.detection.api,
            effort: cfg.detection.effort,
            serviceTier: cfg.detection.serviceTier,
            strict: cfg.detection.strict,
            sampleParallel: cfg.detection.sampleParallel,
            deadlineSeconds: cfg.detection.deadlineSeconds,
            retryOnError: configuredRetries,
          },
          { signal },
        );
        const evaluation = evaluateFingerprintJob(job, item.model, {
          confidenceThreshold: cfg.detection.confidenceThreshold,
          allowedPredictions: item.rule?.allowedPredictions || [],
        });
        lastEval = evaluation;
        if (evaluation.verdict !== "error") return evaluation;
      } catch (err) {
        if (signal?.aborted) throw err;
        lastEval = makeErrorEvaluation(item.model, err?.message || String(err));
      }
    }

    return lastEval;
  }

  async executeCooldownCheck(item, fk, signal) {
    if (!this.legacyAllowed()) return { status: "skipped" };
    const cfg = this.configStore.get();
    const nowIso = new Date().toISOString();
    const rec = this.stateStore.state.fusedAccounts[fk];
    if (!rec) return { status: "skipped" };

    let evaluation;
    try {
      evaluation = await this.detectAndEvaluateWithRetry(item, { signal });
    } catch (err) {
      rec.lastCooldownCheckAt = nowIso;
      this.stateStore.save();
      return { status: "error", error: err?.message || String(err) };
    }

    if (signal?.aborted || !this.legacyAllowed()) return { status: "skipped" };
    rec.lastCooldownCheckAt = nowIso;
    const key = stateKey(item.provider, item.account, item.model);

    if (evaluation.verdict === "ok") {
      const autoRestore = Boolean(cfg.cooldownRecheck?.autoRestore);
      let restored = false;
      let actionText = "已冷却恢复真模型，可前往「指纹哨兵 · Sentinel」一键恢复启用";

      if (autoRestore) {
        try {
          await this.magpieClient.enableAccount({ agent: item.agent, user: item.account });
          rec.restoredAt = nowIso;
          rec.recoveredReady = false;
          restored = true;
          actionText = "已自动重新启用并放回可用池";
        } catch (err) {
          rec.recoveredReady = true;
          actionText = `已恢复真模型，但自动启用失败（${err?.message || err}），请手动恢复`;
        }
      } else {
        rec.recoveredReady = true;
        rec.recoveredAt = nowIso;
      }

      this.updateAccountState(key, item, {
        status: restored ? "healthy" : "recovered_ready",
        lastCheckedAt: nowIso,
        lastPrediction: evaluation.prediction,
        lastProbability: evaluation.probability,
        lastJobId: evaluation.jobId,
        lastReason: evaluation.reason,
        consecutiveDegraded: 0,
      });

      let notifyResults = [];
      if (restored || !rec.recoveryNotifiedAt) {
        rec.recoveryNotifiedAt = nowIso;
        notifyResults = await this.notifyFn(cfg.notifications, {
          type: "cooldown_recovered",
          level: "success",
          at: nowIso,
          provider: item.provider,
          providerName: item.providerName,
          account: item.account,
          model: item.model,
          prediction: evaluation.prediction,
          probability: evaluation.probability,
          jobId: evaluation.jobId,
          title: restored ? "✅ 熔断账号已冷却恢复并自动启用" : "✅ 熔断账号已冷却恢复（可手动启用）",
          shortAction: actionText,
        }).catch(() => []);
      }

      this.stateStore.addEvent({
        type: restored ? "cooldown_auto_restored" : "cooldown_recovered",
        level: "success",
        provider: item.provider,
        providerName: item.providerName,
        account: item.account,
        model: item.model,
        prediction: evaluation.prediction,
        probability: evaluation.probability,
        jobId: evaluation.jobId,
        notifyResults,
        title: restored ? `冷却复测恢复并已自动启用：${item.account}` : `冷却复测已恢复真模型：${item.account}`,
        detail: `${evaluation.reason}；${actionText}`,
      });
      return { status: "recovered", restored, evaluation };
    }

    rec.recoveredReady = false;
    this.updateAccountState(key, item, {
      status: evaluation.verdict,
      lastCheckedAt: nowIso,
      lastPrediction: evaluation.prediction,
      lastProbability: evaluation.probability,
      lastJobId: evaluation.jobId,
      lastReason: evaluation.reason,
    });
    this.stateStore.addEvent({
      type: evaluation.verdict === "error" ? "cooldown_check_error" : "cooldown_still_degraded",
      level: evaluation.verdict === "error" ? "warning" : "info",
      provider: item.provider,
      providerName: item.providerName,
      account: item.account,
      model: item.model,
      prediction: evaluation.prediction,
      probability: evaluation.probability,
      jobId: evaluation.jobId,
      title:
        evaluation.verdict === "error"
          ? `冷却复测采样出错（下周期再试）：${item.account}`
          : `冷却复测仍处于降智（继续静置）：${item.account}`,
      detail: evaluation.reason,
    });
    return { status: evaluation.verdict, evaluation };
  }

  detectConcurrentProxyRisk(provider, currentAccount, nowMs = Date.now(), windowMs = 60 * 60 * 1000) {
    const affected = new Set();
    if (currentAccount) affected.add(norm(currentAccount));
    for (const st of Object.values(this.stateStore.state.accountStates || {})) {
      if (!st || st.provider !== provider || !st.account || !["degraded", "suspect"].includes(st.status)) continue;
      const t = Date.parse(st.lastCheckedAt || "");
      if (Number.isFinite(t) && nowMs - t <= windowMs) affected.add(norm(st.account));
    }
    if (affected.size < 2) return null;

    const accounts = [...affected];
    const hint = `⚠️ 同供应商 ${accounts.length} 个账号并发降智，疑似共用出口代理/IP 触发风控，请优先排查节点`;
    this.stateStore.state.proxyRiskAlerts[provider] = {
      at: new Date(nowMs).toISOString(),
      provider,
      count: accounts.length,
      accounts,
      hint,
    };
    this.stateStore.save();
    return { count: accounts.length, accounts, hint };
  }

  async sendDailyDigest({ trigger = "schedule", now = new Date() } = {}) {
    const cfg = this.configStore.get();
    const nowIso = now.toISOString();
    const cutoff = now.getTime() - 24 * 60 * 60 * 1000;
    const recentEvents = (this.stateStore.state.events || []).filter((e) => Date.parse(e.at || "") >= cutoff);

    let okCount = 0;
    let degradedCount = 0;
    let fusedCount = 0;
    let recoveredCount = 0;
    for (const e of recentEvents) {
      if (e.type === "check_ok" || e.type === "recheck_recovered") okCount++;
      else if (e.type === "account_fused") {
        degradedCount++;
        fusedCount++;
      } else if (e.type === "confirmed_degraded") degradedCount++;
      else if (e.type === "cooldown_recovered" || e.type === "cooldown_auto_restored") recoveredCount++;
    }

    let enabledTotal = 0;
    let pausedTotal = 0;
    let lowestQuota = null;
    for (const p of await this.magpieClient.getSubscriptionProviders().catch(() => [])) {
      for (const a of p.accounts || []) {
        if (a.enabled) enabledTotal++;
        else pausedTotal++;
        for (const w of a.quotas || []) {
          if (w.remaining !== null && (!lowestQuota || w.remaining < lowestQuota.remaining)) {
            lowestQuota = { account: a.user, window: w.name, remaining: w.remaining };
          }
        }
      }
    }

    const activeFused = Object.values(this.stateStore.state.fusedAccounts || {}).filter((x) => !x.restoredAt).length;
    const customLines = [
      `**近 24 小时**：检测 ${okCount + degradedCount} 次（正常 ${okCount} · 降智 ${degradedCount} · 熔断 ${fusedCount}${recoveredCount ? ` · 恢复 ${recoveredCount}` : ""}）`,
      `**账号池**：启用中 ${enabledTotal} 个 · 熔断中 ${activeFused} 个（总暂停 ${pausedTotal} 个）`,
    ];
    if (lowestQuota) customLines.push(`**最低额度**：${lowestQuota.account}（${lowestQuota.window} 剩 ${lowestQuota.remaining}%）`);

    const notifyResults = await this.notifyFn(cfg.notifications, {
      type: "daily_digest",
      level: activeFused > 0 ? "warning" : "info",
      at: nowIso,
      title: "📊 指纹哨兵 · Sentinel 每日简报",
      customLines,
    }).catch((e) => [{ channel: "dispatch", ok: false, error: e?.message || String(e) }]);

    this.stateStore.state.lastDigestDate = fmtBeijingTime(nowIso, { dateOnly: true });
    this.stateStore.addEvent({
      type: "daily_digest",
      level: "info",
      trigger,
      notifyResults,
      title: "已发送每日巡检简报",
      detail: customLines.map((l) => l.replaceAll("**", "")).join("；"),
    });
    this.emitUpdate("digest_sent");
    return { ok: true, lines: customLines, notifyResults };
  }

  async maybeSendDailyDigest(now = new Date()) {
    const cfg = this.configStore.get();
    if (!cfg.digest?.enabled) return false;
    if (this.stateStore.state.lastDigestDate === fmtBeijingTime(now.toISOString(), { dateOnly: true })) return false;
    if (getBeijingHour(now) < Number(cfg.digest.hour ?? 9)) return false;
    await this.sendDailyDigest({ trigger: "schedule", now });
    return true;
  }

  async runScheduledPatrol() {
    const cfg = this.configStore.get();
    if (!cfg.schedule.enabled || !this.legacyAllowed()) return;
    if (!isWithinScheduleWindow(cfg.schedule, new Date())) {
      this.stateStore.addEvent({ type: "patrol_skipped", level: "info", title: "定时巡检跳过（不在工作时段内）" });
      this.reschedulePatrol();
      return;
    }
    await this.runPatrol({ trigger: "schedule" });
    this.reschedulePatrol();
  }

  enqueue(fn, { independent = false } = {}) {
    // Independent account checks may overlap one another, never a legacy operation.
    const task = (independent ? this.exclusiveQueue : this.queue).then(fn);
    const done = task.catch(() => {});
    if (independent) this.queue = Promise.all([this.queue, done]).then(() => {});
    else this.exclusiveQueue = this.queue = done;
    return task;
  }

  async resolvePatrolItems(cfg) {
    const enabledRules = (cfg.targets || []).filter((r) => r.enabled);
    if (!enabledRules.length) return [];

    const subProviders = await this.magpieClient.getSubscriptionProviders().catch(() => []);
    const providerMap = new Map(subProviders.map((p) => [p.id, p]));
    const fpAccounts = subProviders.length === 0
      ? (await this.fpClient.getModelsAndAccounts().catch(() => null))?.accounts || []
      : [];

    const items = [];
    for (const rule of enabledRules) {
      const pInfo = providerMap.get(rule.provider);
      if (pInfo?.accounts.length) {
        let candidates = pInfo.accounts;
        if (rule.accountScope === "selected" && rule.accounts.length > 0) {
          const wanted = new Set(rule.accounts.map(norm));
          candidates = candidates.filter((a) => wanted.has(norm(a.user)));
        }
        if (cfg.detection.onlyEnabledAccounts) candidates = candidates.filter((a) => a.enabled);
        for (const acc of candidates) {
          items.push({
            rule,
            provider: pInfo.id,
            providerName: pInfo.name,
            agent: pInfo.agent,
            account: acc.user,
            accountEnabled: acc.enabled,
            model: rule.model,
          });
        }
      } else {
        let matched = fpAccounts.filter((a) => a.provider === rule.provider);
        if (rule.accountScope === "selected" && rule.accounts.length > 0) {
          const wanted = new Set(rule.accounts.map(norm));
          matched = matched.filter((a) => wanted.has(norm(a.id)));
        }
        if (matched.length > 0) {
          for (const acc of matched) {
            items.push({ rule, provider: rule.provider, providerName: rule.provider, agent: rule.provider, account: acc.id, accountEnabled: true, model: rule.model });
          }
        } else {
          items.push({ rule, provider: rule.provider, providerName: rule.provider, agent: rule.provider, account: "", accountEnabled: true, model: rule.model });
        }
      }
    }
    return items;
  }

  finishPatrol(summary, startedAt) {
    this.stateStore.state.lastPatrolAt = new Date().toISOString();
    this.stateStore.state.lastPatrolDurationMs = Date.now() - startedAt;
    this.stateStore.state.lastPatrolSummary = summary;
    this.stateStore.save();
    this.emitUpdate("patrol_done");
  }

  async runPatrol({ trigger = "manual" } = {}) {
    const generation = this.modeGeneration;
    const automatic = trigger !== "manual";
    if (!automatic && this.demand && this.configStore.get().mode === "on_demand") {
      const startedAt = Date.now();
      const items = await this.resolvePatrolItems(this.configStore.get());
      const summary = { trigger, total: items.length, ok: 0, suspect: 0, degraded: 0, uncertain: 0, error: 0 };
      if (generation !== this.modeGeneration || this.stopped) return summary;
      const results = await Promise.all(items.map(item => this.runSingleCheckNow(item)));
      for (const { status } of results) summary[status in summary ? status : "error"]++;
      this.finishPatrol(summary, startedAt);
      return summary;
    }
    return this.enqueue(async () => {
      if (automatic && !this.legacyAllowed(generation)) return;
      const cfg = this.configStore.get();
      const startedAt = Date.now();

      if (typeof this.fpClient?.checkHealth === "function") {
        const fpHealth = await this.fpClient.checkHealth();
        if (!fpHealth?.ok) {
          const summary = { trigger, skipped: "gateway_unavailable", total: 0, ok: 0, suspect: 0, degraded: 0, uncertain: 0, error: 0 };
          if (this.stateStore.state.events[0]?.type !== "patrol_skipped_gateway") {
            this.stateStore.addEvent({
              type: "patrol_skipped_gateway",
              level: "warning",
              trigger,
              title: "巡检跳过：Magpie 本地网关未就绪",
              detail: `${fpHealth?.error || "无法连接 Magpie 本地网关"}。未触发任何熔断。`,
            });
          }
          this.emitUpdate("patrol_skipped");
          return summary;
        }
      }

      const items = await this.resolvePatrolItems(cfg);
      if (automatic && !this.legacyAllowed(generation)) return;
      const summary = { trigger, total: items.length, ok: 0, suspect: 0, degraded: 0, uncertain: 0, error: 0 };
      if (!items.length) {
        this.finishPatrol(summary, startedAt);
        return summary;
      }

      const abortController = new AbortController();
      this.runningTask = {
        type: trigger === "schedule" ? "scheduled_patrol" : "manual_patrol",
        automatic,
        startedAt: new Date(startedAt).toISOString(),
        total: items.length,
        progress: 0,
        current: null,
        abortController,
      };
      this.emitUpdate("patrol_start");

      try {
        for (let i = 0; i < items.length; i++) {
          if (abortController.signal.aborted || this.stopped) break;
          const item = items[i];
          if (this.pendingRechecks.has(stateKey(item.provider, item.account, item.model))) {
            summary.suspect++;
            this.runningTask.progress = i + 1;
            this.emitUpdate("patrol_progress");
            continue;
          }

          this.runningTask.current = { provider: item.provider, account: item.account, model: item.model };
          this.emitUpdate("patrol_progress");

          const outcome = await this.executeCheck(item, { phase: "primary", trigger, generation, signal: abortController.signal });
          if (outcome.status in summary) summary[outcome.status]++;
          else summary.error++;

          this.runningTask.progress = i + 1;
          this.emitUpdate("patrol_progress");

          const delaySec = cfg.schedule.delayBetweenTargetsSec || 0;
          if (delaySec > 0 && i < items.length - 1 && !abortController.signal.aborted) {
            await sleepAbortable(delaySec * 1000, abortController.signal).catch(() => {});
          }
        }
      } finally {
        this.runningTask = null;
        this.finishPatrol(summary, startedAt);
      }
      return summary;
    });
  }

  async runSingleCheckNow({ provider, account, model, allowFuse = true, trigger = "manual_single" }) {
    const generation = this.modeGeneration;
    const automatic = trigger !== "manual_single" && trigger !== "manual";
    if (!automatic && this.demand && this.configStore.get().mode === "on_demand" && account &&
        (model === ASTRA || provider + "/" + model === ASTRA)) {
      const evaluation = await this.demand.manual({ provider, account, model });
      const status = manualStatus(evaluation.verdict);
      return { status, evaluation: { ...evaluation, verdict: status } };
    }
    return this.enqueue(async () => {
      if (automatic && !this.legacyAllowed(generation)) return { status: "skipped" };
      if (typeof this.fpClient?.checkHealth === "function") {
        const fpHealth = await this.fpClient.checkHealth();
        if (!fpHealth?.ok) throw new Error(fpHealth?.error || "Magpie 本地网关未就绪，请检查网关连接");
      }
      const cfg = this.configStore.get();
      const subs = await this.magpieClient.getSubscriptionProviders().catch(() => []);
      if (automatic && !this.legacyAllowed(generation)) return { status: "skipped" };
      const pInfo = subs.find((p) => p.id === provider) || null;
      const accInfo = pInfo?.accounts?.find((a) => norm(a.user) === norm(account)) || null;
      const rule = (cfg.targets || []).find((r) => r.model === model && r.provider === provider) || {
        provider,
        model,
        allowedPredictions: [],
      };

      const abortController = new AbortController();
      this.runningTask = {
        type: trigger === "speed_watch" ? "speed_triggered_check" : "single_check",
        automatic,
        startedAt: new Date().toISOString(),
        total: 1,
        progress: 0,
        current: { provider, account, model },
        abortController,
      };
      this.emitUpdate("single_start");

      try {
        return await this.executeCheck(
          {
            rule,
            provider,
            providerName: pInfo?.name || provider,
            agent: pInfo?.agent || provider,
            account: account || "",
            accountEnabled: accInfo ? accInfo.enabled : true,
            model,
          },
          { phase: "primary", trigger, generation, allowFuse, signal: abortController.signal },
        );
      } finally {
        this.runningTask = null;
        this.emitUpdate("single_done");
      }
    });
  }

  async runProbeOnly({ model, account = "", api = "auto" }) {
    if (this.demand && this.configStore.get().mode === "on_demand" && account && model === ASTRA) {
      const provider = model.split("/")[0];
      const result = await this.demand.manual({ provider, account, model });
      this.lastProbeResult = { ...result, verdict: manualStatus(result.verdict), api };
      this.emitUpdate("probe_done");
      return this.lastProbeResult;
    }
    return this.enqueue(async () => {
      if (typeof this.fpClient?.checkHealth === "function") {
        const fpHealth = await this.fpClient.checkHealth();
        if (!fpHealth?.ok) throw new Error(fpHealth?.error || "Magpie 本地网关未就绪，请检查网关连接");
      }

      const cfg = this.configStore.get();
      const provider = model.includes("/") ? model.split("/")[0] : "";
      const startedAt = Date.now();
      const abortController = new AbortController();

      this.runningTask = {
        type: "probe_only",
        startedAt: new Date(startedAt).toISOString(),
        total: 1,
        progress: 0,
        current: { provider, account, model },
        abortController,
      };
      this.emitUpdate("probe_start");

      try {
        const job = await this.fpClient.runSingleDetection(
          {
            model,
            account: account || undefined,
            api: api || cfg.detection.api || "auto",
            effort: cfg.detection.effort,
            serviceTier: cfg.detection.serviceTier,
            strict: cfg.detection.strict,
            sampleParallel: cfg.detection.sampleParallel,
            deadlineSeconds: cfg.detection.deadlineSeconds,
            retryOnError: cfg.detection.retryOnError ?? 1,
          },
          { signal: abortController.signal },
        );

        const evaluation = evaluateFingerprintJob(job, model, {
          confidenceThreshold: cfg.detection.confidenceThreshold,
        });
        const targetRes = Array.isArray(job?.results) ? job.results[0] : null;
        const probe = {
          id: job?.id || "",
          at: new Date().toISOString(),
          durationMs: Date.now() - startedAt,
          provider,
          account: account || "",
          model,
          api: targetRes?.api || api || "auto",
          bankBuiltAt: job?.bank?.builtAt || null,
          sdkVersion: job?.bank?.sdk || null,
          verdict: evaluation.verdict,
          prediction: evaluation.prediction,
          predictionName: evaluation.predictionName,
          probability: evaluation.probability,
          reason: evaluation.reason,
          topCandidates: evaluation.topCandidates || [],
          samples: (targetRes?.samples || []).map((s, idx) => ({
            index: idx + 1,
            state: s.state,
            count: s.count,
            expected: s.expected_count,
            firstByteMs: s.first_byte_ms ?? null,
            responseModel: s.response_model || null,
            error: s.error || null,
          })),
        };
        this.lastProbeResult = probe;
        return probe;
      } catch (err) {
        const probe = {
          id: "",
          at: new Date().toISOString(),
          durationMs: Date.now() - startedAt,
          provider,
          account: account || "",
          model,
          api: api || "auto",
          bankBuiltAt: null,
          sdkVersion: null,
          verdict: "error",
          prediction: null,
          predictionName: null,
          probability: null,
          reason: err?.message || String(err),
          topCandidates: [],
          samples: [],
        };
        this.lastProbeResult = probe;
        return probe;
      } finally {
        this.runningTask = null;
        this.emitUpdate("probe_done");
      }
    });
  }

  clearLastProbe() {
    this.lastProbeResult = null;
    this.emitUpdate("probe_cleared");
  }

  cancelRunning() {
    if (!this.runningTask?.abortController) return false;
    this.demand?.abort();
    this.runningTask.abortController.abort();
    this.emitUpdate("cancelled");
    return true;
  }

  armRecheckTimer(key, entry, delayMs) {
    if (!this.legacyAllowed()) return;
    const generation = this.modeGeneration;
    if (this.pendingRechecks.has(key)) {
      clearTimeout(this.pendingRechecks.get(key).timer);
      this.pendingRechecks.delete(key);
    }

    const timer = setTimeout(() => {
      if (!this.legacyAllowed(generation)) return;
      this.pendingRechecks.delete(key);
      if (this.stateStore.state.pendingRechecks?.[key]) {
        delete this.stateStore.state.pendingRechecks[key];
        this.stateStore.save();
      }
      this.enqueue(async () => {
        if (!this.legacyAllowed(generation)) return;
        const abortController = new AbortController();
        this.runningTask = {
          type: "recheck",
          automatic: true,
          startedAt: new Date().toISOString(),
          total: 1,
          progress: 0,
          current: { provider: entry.provider, account: entry.account, model: entry.model },
          abortController,
        };
        this.emitUpdate("recheck_start");
        try {
          await this.executeCheck(
            {
              rule: entry.rule || { provider: entry.provider, model: entry.model, allowedPredictions: [] },
              provider: entry.provider,
              providerName: entry.providerName || entry.provider,
              agent: entry.agent || entry.provider,
              account: entry.account,
              accountEnabled: true,
              model: entry.model,
            },
            {
              phase: "recheck",
              trigger: "recheck",
              firstCheck: { at: entry.firstEval?.at || new Date().toISOString(), ...(entry.firstEval || {}) },
              signal: abortController.signal,
            },
          );
        } finally {
          this.runningTask = null;
          this.emitUpdate("recheck_done");
        }
      }).catch((err) => console.warn(`[fingerprint-sentinel] Recheck failed for ${key}: ${err?.message || err}`));
    }, delayMs);

    if (typeof timer.unref === "function") timer.unref();
    this.pendingRechecks.set(key, {
      timer,
      dueAt: entry.dueAt,
      provider: entry.provider,
      account: entry.account,
      model: entry.model,
      firstEval: entry.firstEval,
    });
  }

  scheduleRecheck(item, firstEval) {
    if (!this.legacyAllowed()) return null;
    const cfg = this.configStore.get();
    const key = stateKey(item.provider, item.account, item.model);
    const delayMs = Math.max(1000, Math.round(cfg.recheck.delayMinutes * 60 * 1000));
    const dueAt = new Date(Date.now() + delayMs).toISOString();

    const entry = {
      dueAt,
      provider: item.provider,
      providerName: item.providerName,
      agent: item.agent,
      account: item.account,
      model: item.model,
      rule: item.rule
        ? { id: item.rule.id, provider: item.rule.provider, model: item.rule.model, allowedPredictions: item.rule.allowedPredictions || [] }
        : null,
      firstEval: {
        at: firstEval?.at || new Date().toISOString(),
        prediction: firstEval?.prediction || null,
        probability: firstEval?.probability ?? null,
        jobId: firstEval?.jobId || "",
      },
    };

    this.stateStore.state.pendingRechecks[key] = entry;
    this.stateStore.save();
    this.armRecheckTimer(key, entry, delayMs);
    this.emitUpdate("recheck_scheduled");
    return dueAt;
  }

  async executeCheck(item, {
    phase = "primary", trigger = "manual", firstCheck = null, allowFuse = true, signal,
    generation = this.modeGeneration,
  } = {}) {
    const automatic = phase === "recheck" || !["manual", "manual_single"].includes(trigger);
    const cfg = this.configStore.get();
    if (automatic && cfg.mode === "on_demand") return { status: "skipped" };
    const key = stateKey(item.provider, item.account, item.model);
    const nowIso = new Date().toISOString();

    let evaluation;
    try {
      evaluation = await this.detectAndEvaluateWithRetry(item, { signal });
    } catch (err) {
      evaluation = makeErrorEvaluation(item.model, err?.message || String(err));
    }

    if (signal?.aborted) return { status: "skipped" };
    if (generation !== this.modeGeneration || this.configStore.get().mode === "on_demand") {
      this.stateStore.addEvent({
        type: "manual_check", level: evaluation.verdict === "ok" ? "success" : "warning",
        trigger, provider: item.provider, account: item.account, model: item.model,
        title: "手动检测：" + (item.account || item.model), detail: evaluation.reason,
      });
      return { status: evaluation.verdict, evaluation };
    }
    const prevState = this.stateStore.state.accountStates[key] || {};

    if (evaluation.verdict === "ok") {
      const wasSuspect = phase === "recheck";
      const isDisabledAcc = Boolean(item.account) && item.accountEnabled === false;
      const fk = item.account ? fuseKey(item.provider, item.account) : "";
      if (isDisabledAcc && fk && this.stateStore.state.fusedAccounts[fk] && !this.stateStore.state.fusedAccounts[fk].restoredAt) {
        this.stateStore.state.fusedAccounts[fk].recoveredReady = true;
        this.stateStore.state.fusedAccounts[fk].recoveredAt = nowIso;
      }
      this.updateAccountState(key, item, {
        status: isDisabledAcc ? "recovered_ready" : "healthy",
        lastCheckedAt: nowIso,
        lastPrediction: evaluation.prediction,
        lastProbability: evaluation.probability,
        lastJobId: evaluation.jobId,
        lastReason: evaluation.reason,
        recheckDueAt: null,
        consecutiveDegraded: 0,
      });
      this.stateStore.addEvent({
        type: wasSuspect ? "recheck_recovered" : isDisabledAcc ? "disabled_account_recovered" : "check_ok",
        level: "success",
        phase,
        trigger,
        provider: item.provider,
        providerName: item.providerName,
        account: item.account,
        model: item.model,
        prediction: evaluation.prediction,
        probability: evaluation.probability,
        jobId: evaluation.jobId,
        title: wasSuspect
          ? `复测正常（排除误判）：${item.account || item.model}`
          : isDisabledAcc
            ? `已停用账号复测恢复真模型（可手动启用）：${item.account}`
            : `巡检正常：${item.account || item.model}`,
        detail: evaluation.reason,
      });

      if (wasSuspect && cfg.notifications.notifyOnFalsePositive) {
        await this.notifyFn(cfg.notifications, {
          type: "recheck_recovered",
          level: "success",
          at: nowIso,
          provider: item.provider,
          providerName: item.providerName,
          account: item.account,
          model: item.model,
          prediction: evaluation.prediction,
          probability: evaluation.probability,
          jobId: evaluation.jobId,
          title: "✅ 复测恢复正常",
          shortAction: "已解除预警，未触发熔断",
        }).catch(() => {});
      }
      return { status: "ok", evaluation };
    }

    if (evaluation.verdict === "error" || evaluation.verdict === "uncertain") {
      this.updateAccountState(key, item, {
        status: evaluation.verdict,
        lastCheckedAt: nowIso,
        lastPrediction: evaluation.prediction,
        lastProbability: evaluation.probability,
        lastJobId: evaluation.jobId,
        lastReason: evaluation.reason,
        recheckDueAt: null,
      });
      this.stateStore.addEvent({
        type: evaluation.verdict === "error" ? "check_error" : "check_uncertain",
        level: "warning",
        phase,
        trigger,
        provider: item.provider,
        providerName: item.providerName,
        account: item.account,
        model: item.model,
        prediction: evaluation.prediction,
        probability: evaluation.probability,
        jobId: evaluation.jobId,
        title: evaluation.verdict === "error" ? `检测出错（不熔断）：${item.account || item.model}` : `置信度不足（不熔断）：${item.account || item.model}`,
        detail: evaluation.reason,
      });

      if (evaluation.verdict === "error" && cfg.notifications.notifyOnError) {
        await this.notifyFn(cfg.notifications, {
          type: "check_error",
          level: "warning",
          at: nowIso,
          provider: item.provider,
          providerName: item.providerName,
          account: item.account,
          model: item.model,
          title: "⚠️ 指纹巡检出错",
          shortAction: evaluation.reason,
        }).catch(() => {});
      }
      return { status: evaluation.verdict, evaluation };
    }

    if (Boolean(item.account) && item.accountEnabled === false) {
      const fk = fuseKey(item.provider, item.account);
      if (this.stateStore.state.fusedAccounts[fk]) {
        this.stateStore.state.fusedAccounts[fk].recoveredReady = false;
        this.stateStore.state.fusedAccounts[fk].lastCooldownCheckAt = nowIso;
      }
      this.updateAccountState(key, item, {
        status: "degraded",
        lastCheckedAt: nowIso,
        lastPrediction: evaluation.prediction,
        lastProbability: evaluation.probability,
        lastJobId: evaluation.jobId,
        lastReason: evaluation.reason,
        recheckDueAt: null,
      });
      this.stateStore.addEvent({
        type: "disabled_account_still_degraded",
        level: "info",
        phase,
        trigger,
        provider: item.provider,
        providerName: item.providerName,
        account: item.account,
        model: item.model,
        prediction: evaluation.prediction,
        probability: evaluation.probability,
        jobId: evaluation.jobId,
        title: `已停用账号复测仍降智（静默，不重复告警）：${item.account}`,
        detail: evaluation.reason,
      });
      return {
        status: "degraded",
        evaluation,
        fuseResult: { action: "already_disabled", summary: "账号已处于停用状态，未重复告警或熔断" },
        notifyResults: [],
      };
    }

    if (phase === "primary" && cfg.recheck.enabled) {
      const dueAt = this.scheduleRecheck(item, { ...evaluation, at: nowIso });
      this.updateAccountState(key, item, {
        status: "suspect",
        lastCheckedAt: nowIso,
        lastPrediction: evaluation.prediction,
        lastProbability: evaluation.probability,
        lastJobId: evaluation.jobId,
        lastReason: evaluation.reason,
        recheckDueAt: dueAt,
        consecutiveDegraded: (prevState.consecutiveDegraded || 0) + 1,
      });

      const proxyRisk = this.detectConcurrentProxyRisk(item.provider, item.account);
      this.stateStore.addEvent({
        type: "suspect_degraded",
        level: "warning",
        phase,
        trigger,
        provider: item.provider,
        providerName: item.providerName,
        account: item.account,
        model: item.model,
        prediction: evaluation.prediction,
        probability: evaluation.probability,
        jobId: evaluation.jobId,
        title: `首次疑似降智，已排程 ${cfg.recheck.delayMinutes} 分钟后二次确认：${item.account || item.model}`,
        detail: evaluation.reason + (proxyRisk ? `；${proxyRisk.hint}` : ""),
      });

      if (cfg.notifications.notifyOnSuspect) {
        await this.notifyFn(cfg.notifications, {
          type: "suspect_degraded",
          level: "warning",
          at: nowIso,
          provider: item.provider,
          providerName: item.providerName,
          account: item.account,
          model: item.model,
          prediction: evaluation.prediction,
          probability: evaluation.probability,
          jobId: evaluation.jobId,
          title: "⚠️ 疑似降智（待复测）",
          shortAction: `${cfg.recheck.delayMinutes} 分钟后自动二次确认，暂未停用`,
          proxyRiskHint: proxyRisk?.hint || null,
        }).catch(() => {});
      }
      return { status: "suspect", evaluation, recheckDueAt: dueAt, proxyRisk };
    }

    const fuseResult = await this.maybeFuseAccount(item, evaluation, { allowFuse, nowIso, signal });
    if (signal?.aborted) return { status: "skipped" };
    const proxyRisk = this.detectConcurrentProxyRisk(item.provider, item.account);
    const cooldownMs = (cfg.fuse.alertCooldownMinutes || 60) * 60 * 1000;
    const lastAlertAt = prevState.lastAlertAt ? Date.parse(prevState.lastAlertAt) : 0;
    const shouldAlert = fuseResult.action !== "already_disabled" && (fuseResult.action === "fused" || Date.now() - lastAlertAt >= cooldownMs);

    let notifyResults = [];
    if (shouldAlert) {
      const alertTitle =
        fuseResult.action === "fused"
          ? "🚨 账号降智已自动熔断"
          : fuseResult.action === "protected_last_account"
            ? "🚨 账号降智（保底未停用）"
            : "🚨 账号确认降智告警";

      notifyResults = await this.notifyFn(cfg.notifications, {
        type: "confirmed_degraded",
        level: "critical",
        at: nowIso,
        provider: item.provider,
        providerName: item.providerName,
        account: item.account,
        model: item.model,
        prediction: evaluation.prediction,
        probability: evaluation.probability,
        firstCheck: firstCheck ? { prediction: firstCheck.prediction, probability: firstCheck.probability, at: firstCheck.at } : null,
        secondCheck: phase === "recheck" ? { prediction: evaluation.prediction, probability: evaluation.probability, at: nowIso } : null,
        shortAction: fuseResult.shortSummary || fuseResult.summary,
        fuseSummary: fuseResult.summary,
        proxyRiskHint: proxyRisk?.hint || null,
        jobId: evaluation.jobId,
        title: alertTitle,
        detail: evaluation.reason,
      }).catch((e) => [{ channel: "dispatch", ok: false, error: e?.message || String(e) }]);
    }

    this.updateAccountState(key, item, {
      status: "degraded",
      lastCheckedAt: nowIso,
      lastPrediction: evaluation.prediction,
      lastProbability: evaluation.probability,
      lastJobId: evaluation.jobId,
      lastReason: evaluation.reason,
      recheckDueAt: null,
      consecutiveDegraded: (prevState.consecutiveDegraded || 0) + 1,
      lastAlertAt: shouldAlert ? nowIso : prevState.lastAlertAt || null,
      lastFuseAction: fuseResult.action,
      lastFuseSummary: fuseResult.summary,
    });

    this.stateStore.addEvent({
      type: fuseResult.action === "fused" ? "account_fused" : "confirmed_degraded",
      level: "critical",
      phase,
      trigger,
      provider: item.provider,
      providerName: item.providerName,
      account: item.account,
      model: item.model,
      prediction: evaluation.prediction,
      probability: evaluation.probability,
      jobId: evaluation.jobId,
      fuseAction: fuseResult.action,
      fuseSummary: fuseResult.summary,
      proxyRisk,
      notifyResults,
      title: fuseResult.action === "fused" ? `确认降智并自动熔断：${item.account}` : `确认降智：${item.account || item.model}`,
      detail: `${evaluation.reason}；${fuseResult.summary}${proxyRisk ? `；${proxyRisk.hint}` : ""}`,
    });

    return { status: "degraded", evaluation, fuseResult, proxyRisk, notifyResults };
  }

  async maybeFuseAccount(item, evaluation, { allowFuse = true, nowIso, signal }) {
    const cfg = this.configStore.get();
    if (!allowFuse || !cfg.fuse.enabled) {
      return { action: "disabled", shortSummary: "仅告警（未开启自动熔断）", summary: "自动熔断未开启（仅告警）" };
    }
    if (!item.account) {
      return { action: "no_account", shortSummary: "非订阅账号目标，不支持熔断", summary: "非订阅账号目标，不支持账号级熔断" };
    }

    try {
      const providers = await this.magpieClient.getSubscriptionProviders();
      const pInfo = providers.find((p) => p.id === item.provider);
      if (!pInfo) return { action: "failed", summary: `未在 Magpie 中找到供应商 ${item.provider}` };

      const targetAcc = pInfo.accounts.find((a) => norm(a.user) === norm(item.account));
      if (!targetAcc) return { action: "failed", summary: `未在 Magpie 中找到账号 ${item.account}` };
      if (!targetAcc.enabled) {
        return { action: "already_disabled", shortSummary: "账号已处于停用状态", summary: "该账号已处于停用/暂停状态，无需重复熔断" };
      }

      const enabledOthers = pInfo.accounts.filter((a) => a.enabled && norm(a.user) !== norm(item.account));
      const minKeep = cfg.fuse.minActiveAccounts;
      if (enabledOthers.length < minKeep) {
        return {
          action: "protected_last_account",
          shortSummary: `⚠️ 池内仅剩 ${enabledOthers.length + 1} 个可用号，保底未停用，请尽快处理`,
          summary: `⚠️ 触发保底保护：停用后剩余可用账号仅 ${enabledOthers.length} 个（低于保底阈值 ${minKeep} 个），已跳过停用，请及时补号或手动处理`,
        };
      }

      const hours = cfg.fuse.durationHours || 0;
      if (signal?.aborted || !this.legacyAllowed()) return { action: "disabled", summary: "已取消自动熔断" };
      await this.magpieClient.disableAccount({ agent: pInfo.agent, user: targetAcc.user, hours });

      const durationText = hours > 0 ? `停用 ${hours} 小时后自动恢复` : "停用直到手动恢复";
      const shortDuration = hours > 0 ? `停 ${hours} 小时` : "手动恢复";
      this.stateStore.state.fusedAccounts[fuseKey(item.provider, targetAcc.user)] = {
        provider: item.provider,
        providerName: pInfo.name,
        agent: pInfo.agent,
        account: targetAcc.user,
        model: item.model,
        fusedAt: nowIso,
        durationHours: hours,
        prediction: evaluation.prediction,
        probability: evaluation.probability,
        jobId: evaluation.jobId,
        reason: evaluation.reason,
        restoredAt: null,
        recoveredReady: false,
        lastCooldownCheckAt: null,
        recoveryNotifiedAt: null,
      };
      this.stateStore.save();

      return {
        action: "fused",
        shortSummary: `已自动停用（${shortDuration}，池内剩 ${enabledOthers.length} 个可用）`,
        summary: `已自动熔断停用账号 ${targetAcc.user}（${durationText}，池内仍保留 ${enabledOthers.length} 个正常可用账号）`,
      };
    } catch (err) {
      return { action: "failed", summary: `自动熔断调用失败：${err?.message || String(err)}` };
    }
  }

  async restoreAccount({ provider, agent, account }) {
    const subs = await this.magpieClient.getSubscriptionProviders();
    const pInfo = subs.find((p) => p.id === provider);
    await this.magpieClient.enableAccount({ agent: agent || pInfo?.agent || provider, user: account });

    const fk = fuseKey(provider, account);
    if (this.stateStore.state.fusedAccounts[fk]) {
      this.stateStore.state.fusedAccounts[fk].restoredAt = new Date().toISOString();
      this.stateStore.state.fusedAccounts[fk].recoveredReady = false;
    }
    for (const [k, st] of Object.entries(this.stateStore.state.accountStates)) {
      if (st.provider === provider && norm(st.account) === norm(account)) {
        st.status = "restored";
        st.consecutiveDegraded = 0;
        st.lastAlertAt = null;
        this.stateStore.state.accountStates[k] = st;
      }
    }
    this.stateStore.addEvent({
      type: "account_restored",
      level: "info",
      provider,
      providerName: pInfo?.name || provider,
      account,
      title: `已恢复启用账号：${account}`,
      detail: "已调用 Magpie 重新启用该账号，下次巡检将重新纳入监控。",
    });
    this.emitUpdate("restored");
    return { ok: true };
  }

  async pauseAccountManual({ provider, agent, account, hours = 0 }) {
    const subs = await this.magpieClient.getSubscriptionProviders();
    const pInfo = subs.find((p) => p.id === provider);
    await this.magpieClient.disableAccount({ agent: agent || pInfo?.agent || provider, user: account, hours });
    this.stateStore.addEvent({
      type: "account_paused_manual",
      level: "info",
      provider,
      providerName: pInfo?.name || provider,
      account,
      title: `已手动暂停账号：${account}`,
      detail: hours > 0 ? `暂停 ${hours} 小时` : "暂停直到手动恢复",
    });
    this.emitUpdate("paused");
    return { ok: true };
  }

  dismissProxyRisk(provider) {
    if (provider && this.stateStore.state.proxyRiskAlerts?.[provider]) {
      delete this.stateStore.state.proxyRiskAlerts[provider];
      this.stateStore.save();
      this.emitUpdate("proxy_risk_dismissed");
    }
  }

  recordSessionTouches(touches) {
    if (!touches?.length) return;
    const ledger = (this.stateStore.state.sessionLedger ??= {});
    for (const touch of touches) {
      if (!touch?.session || /^fp-(sentinel|guard)-/i.test(touch.session)) continue;
      const acctKey = `${touch.provider}::${touch.account}`;
      const bucket = (ledger[acctKey] ??= {});
      const prev = bucket[touch.session];
      const startMs = Date.parse(touch.startAt);
      const completedMs = Date.parse(touch.completedAt);
      const firstAt = prev && Number.isFinite(Date.parse(prev.firstAt)) && Date.parse(prev.firstAt) < startMs
        ? prev.firstAt
        : (Number.isFinite(startMs) ? touch.startAt : touch.completedAt);
      const lastAt = prev && Number.isFinite(Date.parse(prev.lastAt)) && Date.parse(prev.lastAt) > completedMs
        ? prev.lastAt
        : touch.completedAt;
      bucket[touch.session] = {
        session: touch.session,
        provider: touch.provider,
        account: touch.account,
        model: touch.model,
        firstAt,
        lastAt,
        count: (prev?.count || 0) + 1,
      };
      const keys = Object.keys(bucket);
      if (keys.length > MAX_LEDGER_SESSIONS) {
        const sorted = keys.sort((a, b) => Date.parse(bucket[a].lastAt || "") - Date.parse(bucket[b].lastAt || ""));
        for (const drop of sorted.slice(0, keys.length - MAX_LEDGER_SESSIONS)) delete bucket[drop];
      }
    }
  }

  blockTaintedSessions(event) {
    if (!event?.provider || !event?.account) return [];
    const acctKey = `${event.provider}::${event.account}`;
    const bucket = this.stateStore.state.sessionLedger?.[acctKey] || {};
    const endMs = Date.parse(event.scoredAt || event.at || new Date().toISOString());
    const startMs = event.lastTrustedAt ? Date.parse(event.lastTrustedAt) : null;
    const hasStart = startMs !== null && Number.isFinite(startMs);
    const affected = Object.values(bucket).filter((row) => {
      if (!row?.session || /^fp-(sentinel|guard)-/i.test(row.session)) return false;
      const firstMs = Date.parse(row.firstAt || "");
      const lastMs = Date.parse(row.lastAt || "");
      if (!Number.isFinite(firstMs) || !Number.isFinite(lastMs)) return false;
      if (hasStart) return lastMs >= startMs && firstMs <= endMs;
      return firstMs <= endMs;
    });
    if (!affected.length) return [];

    const blocked = (this.stateStore.state.blockedSessions ??= {});
    const blockedAt = new Date().toISOString();
    const ids = [];
    for (const row of affected) {
      blocked[row.session] = {
        session: row.session,
        provider: event.provider,
        account: event.account,
        model: event.model,
        requestedModel: event.model,
        detectedModel: event.prediction || "gpt-5.6-luna",
        probability: Number.isFinite(event.probability) ? event.probability : null,
        management: event.management || "unknown",
        reason: event.reason || "确认 Luna 指纹",
        lastTrustedAt: event.lastTrustedAt || null,
        confirmedAt: event.scoredAt || event.at || blockedAt,
        firstTouchedAt: row.firstAt,
        lastTouchedAt: row.lastAt,
        count: row.count || 1,
        blockedAt,
      };
      ids.push(row.session);
    }
    this.stateStore.save();
    const aborted = this.sessionGuard?.blockSessions(ids, blocked[ids[0]]) || 0;
    this.stateStore.addEvent({
      type: "sessions_blocked",
      level: "critical",
      provider: event.provider,
      account: event.account,
      model: event.model,
      title: `已熔断 ${ids.length} 个受影响会话`,
      detail: `账号 ${event.account} 确认异常，中断在途连接 ${aborted} 条，需人工解除拦截`,
      count: ids.length,
      aborted,
    });
    this.emitUpdate("sessions_blocked");
    return ids;
  }

  unblockSessions({ session, all = false } = {}) {
    const blocked = (this.stateStore.state.blockedSessions ??= {});
    const removed = [];
    if (all) {
      removed.push(...Object.keys(blocked));
      this.stateStore.state.blockedSessions = {};
    } else if (typeof session === "string" && blocked[session]) {
      removed.push(session);
      delete blocked[session];
    }
    if (!removed.length) return { ok: true, removed: [] };
    this.stateStore.addEvent({
      type: "sessions_unblocked",
      level: "info",
      title: `已人工解除 ${removed.length} 个会话拦截`,
      detail: removed.length <= 3 ? removed.join(", ") : `${removed.slice(0, 3).join(", ")} 等 ${removed.length} 个会话`,
    });
    this.emitUpdate("sessions_unblocked");
    return { ok: true, removed };
  }

  getRuntimeSnapshot() {
    const pending = [...this.pendingRechecks.entries()].map(([key, item]) => ({
      key,
      provider: item.provider,
      account: item.account,
      model: item.model,
      dueAt: item.dueAt,
      firstPrediction: item.firstEval?.prediction || null,
      firstProbability: item.firstEval?.probability ?? null,
    }));

    const activeProxyRisks = {};
    const riskCutoff = Date.now() - 2 * 60 * 60 * 1000;
    for (const [prov, r] of Object.entries(this.stateStore.state.proxyRiskAlerts || {})) {
      if (Date.parse(r?.at || "") >= riskCutoff) activeProxyRisks[prov] = r;
    }

    const { targets, skipped, lastSkip, lastGap } = this.stateStore.state.activity;
    const blockedSessions = Object.values(this.stateStore.state.blockedSessions || {})
      .sort((a, b) => Date.parse(b.blockedAt || "") - Date.parse(a.blockedAt || ""));
    return {
      mode: this.configStore.get().mode,
      activity: {
        targets, skipped, lastSkip, lastGap, error: this.activityError,
        ...(this.demand && this.mode === "on_demand" && { triggers: this.demand.triggers() }),
      },
      sessionGuard: this.sessionGuard
        ? { ...this.sessionGuard.getStatus(this.configStore.get().sessionGuard), blockedCount: blockedSessions.length }
        : { enabled: false, listening: false, blockedCount: blockedSessions.length },
      blockedSessions,
      running: this.runningTask
        ? {
            type: this.runningTask.type,
            startedAt: this.runningTask.startedAt,
            total: this.runningTask.total,
            progress: this.runningTask.progress,
            current: this.runningTask.current,
          }
        : null,
      nextPatrolAt: this.nextPatrolAt,
      pendingRechecks: pending,
      lastPatrolAt: this.stateStore.state.lastPatrolAt,
      lastPatrolDurationMs: this.stateStore.state.lastPatrolDurationMs,
      lastPatrolSummary: this.stateStore.state.lastPatrolSummary,
      lastSpeedScanAt: this.stateStore.state.lastSpeedScanAt,
      lastDigestDate: this.stateStore.state.lastDigestDate,
      bankStatus: this.fpClient?.getBankStatus?.() || null,
      lastProbe: this.lastProbeResult,
      speedMetrics: this.latestSpeedMetrics,
      proxyRiskAlerts: activeProxyRisks,
      accountStates: this.stateStore.state.accountStates,
      fusedAccounts: this.stateStore.state.fusedAccounts,
      events: this.stateStore.state.events.slice(0, 150),
    };
  }
}
