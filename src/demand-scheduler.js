import { randomUUID } from "node:crypto";
import { activityKey, MAX_AGE_MS } from "./activity.js";

const IDLE_MS = 6 * 3600000;
const BACKOFF_MS = 60000;
const MAX_CONCURRENT = 2;

function intent(reasons, at, manual = false) {
  const now = Date.now();
  return {
    probeId: randomUUID(), manual, reasons: [...new Set(reasons)], merged: 0,
    queuedAt: new Date(now).toISOString(), eventAt: at,
    dispatchMs: manual ? null : Math.max(0, now - Date.parse(at)),
  };
}

function merge(pending, reasons) {
  pending.merged++;
  pending.reasons = [...new Set([...pending.reasons, ...reasons])];
}

function eligible(cfg, { provider, account, model }) {
  return cfg.targets.some(rule => rule.enabled && rule.provider === provider &&
    (rule.model === model || provider + "/" + rule.model === model) &&
    (rule.accountScope !== "selected" || rule.accounts.includes(account)));
}

export class DemandScheduler {
  constructor(engine, probe) {
    this.engine = engine;
    this.store = engine.stateStore;
    this.probe = probe;
    this.tasks = new Map();
    this.running = new Set();
    this.slots = new Set();
  }

  abort() {
    for (const task of this.running) task.abortController.abort();
  }

  triggers() {
    const cfg = this.engine.configStore.get();
    return {
      idleMs: IDLE_MS, sampleEvery: cfg.sampleEvery,
      baselineBootstrap: Boolean(cfg.baselineBootstrap),
      retry: "new_activity_after_retryAt", manual: true, anomaly: Boolean(this.engine.reviewPolicy),
    };
  }

  observe(activity, event, sampleEvery, signals) {
    const row = activity.targets[event.key];
    row.unverified = (row.unverified || 0) + 1;
    const reasons = [];
    if (event.previousAt && Date.parse(event.at) - Date.parse(event.previousAt) >= IDLE_MS) reasons.push("resume");
    else if (!event.previousAt || (!row.pending && !row.lastProbe)) reasons.push("first");
    reasons.push(...signals);
    if (sampleEvery && row.unverified >= sampleEvery) reasons.push("volume");
    if (row.retryAt && Date.parse(event.at) >= Date.parse(row.retryAt)) reasons.push("retry");
    if (!reasons.length) return;
    if (row.pending) {
      const pending = row.pending;
      if (!pending.manual && !pending.startedAt && Date.now() - Date.parse(pending.eventAt) > MAX_AGE_MS) {
        row.pending = { ...intent(reasons, event.at), probeId: pending.probeId };
      } else {
        merge(pending, reasons);
      }
      return;
    }
    if (row.retryAt && Date.parse(event.at) < Date.parse(row.retryAt)) return;
    row.pending = intent(reasons, event.at);
  }

  manual(target) {
    const { provider, account } = target;
    const model = target.model.includes("/") ? target.model : provider + "/" + target.model;
    const key = activityKey(provider, account, model);
    const activity = structuredClone(this.store.state.activity);
    const row = activity.targets[key] ??= { provider, account, model, count: 0 };
    if (row.pending) merge(row.pending, ["manual"]);
    else row.pending = intent(["manual"], null, true);
    this.store.commitActivity(activity);
    return this.schedule(key);
  }

  restore() {
    for (const [key, row] of Object.entries(this.store.state.activity.targets)) {
      const pending = row.pending;
      if (!pending || this.tasks.has(key)) continue;
      if (pending.manual || pending.startedAt) this.recover(key, pending);
      else this.schedule(key);
    }
  }

  // A crash can land between the detector's durable result and our cursor update.
  recover(key, pending) {
    const saved = this.store.state.events.find(e => e.type === "on_demand_probe" &&
      e.probeId === pending.probeId && activityKey(e.provider, e.account, e.model) === key);
    return this.finish(key, saved || { verdict: "unknown", reason: "interrupted" });
  }

  schedule(key) {
    const pending = this.store.state.activity.targets[key].pending;
    if (!pending) return;
    const id = pending.probeId;
    if (this.tasks.has(key)) return this.tasks.get(key);
    if (pending.startedAt) return this.recover(key, pending);
    const generation = this.engine.modeGeneration;
    const task = this.engine.enqueue(async () => {
      while (this.slots.size >= MAX_CONCURRENT) await Promise.race(this.slots);
      const slot = Promise.withResolvers();
      this.slots.add(slot.promise);
      try {
        return await this.run(key, id, generation);
      } finally {
        this.slots.delete(slot.promise);
        slot.resolve();
        this.tasks.delete(key);
        this.engine.emitUpdate("demand_done");
      }
    }, { independent: true });
    this.tasks.set(key, task);
    return task;
  }

  async run(key, id, generation) {
    const { engine, store } = this;
    const { provider, account, model, pending } = store.state.activity.targets[key];
    const target = { provider, account, model };
    const { manual } = pending;
    const current = () => !engine.stopped && generation === engine.modeGeneration &&
      engine.configStore.get().mode === "on_demand" &&
      store.state.activity.targets[key].pending?.probeId === id &&
      (manual || eligible(engine.configStore.get(), target));
    const skip = reason => this.finish(key, { verdict: "skipped", reason, requests: 0 });
    if (!current()) return skip("superseded");
    let providers;
    try {
      providers = await engine.magpieClient.getSubscriptionProviders();
    } catch {
      return this.finish(key, { verdict: "unknown", reason: "directory_unavailable", requests: 0 });
    }
    if (!current()) return skip("superseded");
    const matches = providers.filter(p => p.id === provider).flatMap(p => p.accounts || [])
      .filter(a => a.user === account);
    if (matches.length !== 1 || (!manual && !matches[0].enabled)) return skip("account_unavailable");
    const live = store.state.activity.targets[key];
    const { sampleEvery } = engine.configStore.get();
    if (!manual && live.pending.reasons.every(reason => reason === "volume") &&
        (!sampleEvery || live.unverified < sampleEvery)) return skip("sampling_changed");
    const now = Date.now();
    if (!manual && now - Date.parse(live.pending.eventAt) > MAX_AGE_MS) return skip("stale");

    const activity = structuredClone(store.state.activity);
    const row = activity.targets[key];
    const round = row.pending;
    round.startedAt = new Date(now).toISOString();
    round.queueMs = now - Date.parse(round.queuedAt);
    round.covered = row.unverified || 0;
    store.commitActivity(activity);

    const abortController = new AbortController();
    const task = {
      type: "on_demand_probe", automatic: !manual, startedAt: round.startedAt,
      total: 1, progress: 0, current: target, abortController,
    };
    this.running.add(task);
    engine.runningTask ??= task;
    engine.emitUpdate("demand_start");
    let result;
    try {
      result = await this.probe.run({
        ...target, manual, readOnly: manual, probeId: id, reasons: round.reasons,
        lastTrustedAt: row.lastTrustedAt, isCurrent: current, signal: abortController.signal,
      });
    } catch {
      result = { verdict: "unknown", reason: "probe_failed" };
    } finally {
      this.running.delete(task);
      engine.runningTask = this.running.values().next().value ?? null;
    }
    if (!result || (result.probeId && result.probeId !== id) ||
        Object.entries(target).some(([field, value]) => result[field] != null && result[field] !== value)) {
      result = { verdict: "unknown", reason: "identity_mismatch" };
    }
    if (abortController.signal.aborted || !current()) result = { ...result, verdict: "skipped", reason: "superseded" };
    return this.finish(key, result);
  }

  finish(key, result) {
    // After shutdown only the new owner can reconcile the durable intent.
    if (this.engine.stopped) return { ...result, verdict: "skipped", reason: "superseded" };
    const activity = structuredClone(this.store.state.activity);
    const row = activity.targets[key];
    const { provider, account, model, pending } = row;
    const { manual, startedAt, covered } = pending;
    const { verdict, reason, requests, successful = 0, retries = 0 } = result;
    const at = result.at || new Date().toISOString();
    const failed = requests == null ? null : requests - successful;
    const sampleMs = startedAt ? Date.parse(result.scoredAt || at) - Date.parse(startedAt) : null;
    row.lastProbe = {
      ...pending, at, verdict, reason, requests, successful, failed, retries, sampleMs,
      management: result.management, detail: result.detail, remaining: result.remaining,
    };
    delete row.pending;
    const usage = row.usage ??= { requests: 0, successful: 0, failed: 0, retries: 0, manualRequests: 0, unknownRounds: 0 };
    if (requests == null) usage.unknownRounds++;
    else {
      usage.requests += requests;
      usage.successful += successful;
      usage.failed += failed;
      usage.retries += retries;
      if (manual) usage.manualRequests += requests;
    }
    if (!manual && verdict === "trusted") {
      row.lastTrustedAt = result.scoredAt || at;
      row.unverified -= covered;
      delete row.retryAt;
    } else if (reason !== "sampling_changed" && (!manual || pending.reasons.some(reason => reason !== "manual"))) {
      row.retryAt = new Date(Date.now() + (reason === "stale" ? 0 : BACKOFF_MS)).toISOString();
    }
    this.engine.reviewPolicy?.settle(activity, { provider, account, model }, { ...result, manual, readOnly: manual });
    this.store.commitActivity(activity);
    return { ...result, provider, account, model, at, manual, readOnly: manual };
  }
}
