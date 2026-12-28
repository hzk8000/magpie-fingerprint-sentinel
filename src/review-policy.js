import { activityKey } from "./activity.js";
import { ASTRA } from "./probe-evidence.js";
import { median } from "./speed-watch.js";

// 修改采样或判据时递增版本，避免复用旧口径。每桶最多保留 512 条候选，
// 只用最近 45 分钟内的末 8 条复核。参考超过 7 天后只显示覆盖不足。
// 联合判据要求配对 TPS 中位数变化至少 ±25%，且推理中位数超过参考值
// 加 3 倍 MAD（MAD 为零时加 8 token）。仅看速度时须有 7 条提速至少 50%。
const VERSION = 1;
const MAX_CANDIDATES = 512;
const MIN_SAMPLES = 8;
const RECENT_MS = 45 * 60_000;
const IDLE_MS = 6 * 3600_000;
const MAX_AGE_MS = 7 * 24 * 3600_000;
const JOINT_CHANGE = 0.25;
const SPEED_SPIKE = 0.50;
const MAD_MULTIPLE = 3;
const ASTRA_NAME = ASTRA.split("/")[1];

function stateFor(activity, { provider, account, model }) {
  const records = activity.baselines ??= {};
  const key = activityKey(provider, account, model);
  if (records[key]?.version !== VERSION) {
    records[key] = { version: VERSION, business: {}, probes: {} };
  }
  return records[key];
}

// out 可含隐藏推理，直接计算 1000 × out / flow_ms，不另加减推理量。
// 缺少有效 flow 时只用实测 ms - ttft_ms，单独分桶。短回答及极端速度沿用上游过滤。
function measure(row) {
  const { out, flow_ms, ms, ttft_ms, reasoning } = row;
  if (!Number.isSafeInteger(out) || out < 40) return null;
  const useFlow = Number.isFinite(flow_ms) && flow_ms > 0;
  if (!useFlow && !(Number.isFinite(ms) && Number.isFinite(ttft_ms) && ttft_ms >= 0)) return null;
  const duration = useFlow ? flow_ms : ms - ttft_ms;
  const tps = 1000 * out / duration;
  if (duration < 300 || tps <= 1 || tps >= 600) return null;
  return {
    timing: useFlow ? "flow_ms" : "ms-ttft_ms", tps,
    reasoning: Number.isSafeInteger(reasoning) && reasoning >= 0 ? reasoning : null,
  };
}

function bucketFor(buckets, effort, tier, timing) {
  const key = JSON.stringify([effort, tier, timing]);
  return buckets[key] ??= { effort, tier, timing, samples: [] };
}

function summarize(samples) {
  const paired = samples.filter(s => s.reasoning !== null);
  const reasoning = median(paired.map(s => s.reasoning));
  return {
    count: samples.length, tps: median(samples.map(s => s.tps)),
    reasoningCount: paired.length, reasoning, pairedTps: median(paired.map(s => s.tps)),
    reasoningMad: median(paired.map(s => Math.abs(s.reasoning - reasoning))),
  };
}

function compare(recent, trusted) {
  // 联合比较使用同一组样本。推理字段缺失时仅参与速度统计，显式零值参与两项。
  if (recent.reasoningCount >= MIN_SAMPLES && trusted.reasoningCount >= MIN_SAMPLES) {
    const offset = trusted.reasoningMad === 0 ? 8 : MAD_MULTIPLE * trusted.reasoningMad;
    if (recent.reasoning > trusted.reasoning + offset) {
      const ratio = recent.pairedTps / trusted.pairedTps;
      if (ratio >= 1 + JOINT_CHANGE) return "reasoning_speed_up";
      if (ratio <= 1 - JOINT_CHANGE) return "reasoning_speed_down";
    }
  }
  if (recent.fastCount >= MIN_SAMPLES - 1) return "speed_spike";
}

function observe(activity, event, options = {}) {
  const state = stateFor(activity, event);
  const row = event.usage;
  const at = Date.parse(event.at);
  // 恢复核验可以确认闲置前的候选，恢复期间的新业务只能用于预警。
  if (at - Date.parse(event.previousAt) >= IDLE_MS) state.resumeAt ??= at;
  const served = typeof row.served === "string" && row.served.trim().split("/").pop();
  if (served && served.toLowerCase() !== event.model.split("/").pop().toLowerCase()) {
    const repeated = at - state.movedAt <= RECENT_MS;
    state.movedAt = at;
    state.movedTo = served;
    if (!repeated || state.reportedMove) return [];
    state.reportedMove = true;
    return ["model_moved"];
  }

  const sample = measure(row);
  if (!sample) return [];
  const tier = row.tier_served || row.tier_sent || row.tier_asked || row.tier || null;
  const bucket = bucketFor(state.business, row.effort || null, tier, sample.timing);
  const { samples, trusted } = bucket;
  samples.push({ at, start: Date.parse(row.t), tps: sample.tps, reasoning: sample.reasoning });
  if (samples.length > MAX_CANDIDATES) samples.shift();
  const window = samples.slice(-MIN_SAMPLES).filter(s => at - s.at <= RECENT_MS);
  bucket.recent = summarize(window);
  if (!trusted) {
    bucket.coverage = "unverified";
    if (options.baselineBootstrap === true && !bucket.bootstrapRequested && state.confirmedAt &&
        state.gapAt === activity.lastGap?.at && state.movedAt == null && !state.resumeAt &&
        !Object.values(state.business).some(b => b.signal)) {
      const opened = Date.parse(state.confirmedAt);
      const eligible = samples.filter(s => s.start >= opened);
      if (Number.isFinite(opened) && eligible.length >= MIN_SAMPLES) {
        bucket.bootstrapRequested = true;
        return ["baseline_bootstrap"];
      }
    }
    return [];
  }
  else if (at - Date.parse(trusted.confirmedAt) > MAX_AGE_MS) bucket.coverage = "expired";
  else if (window.length < MIN_SAMPLES) bucket.coverage = "insufficient";
  else bucket.coverage = "comparable";
  if (bucket.coverage !== "comparable" || bucket.signal) return [];
  bucket.recent.fastCount = window.filter(s => s.tps >= trusted.tps * (1 + SPEED_SPIKE)).length;
  const reason = compare(bucket.recent, trusted);
  if (!reason) return [];
  bucket.signal = reason;
  bucket.evidence = { at: event.at, reason, ...bucket.recent, trusted };
  return [reason];
}

function trustedAstra(target, result) {
  return target.provider === "codex" && target.model === ASTRA &&
    result.provider === target.provider && result.account === target.account && result.model === target.model &&
    typeof result.accountId === "string" && result.accountId.trim().length > 0 &&
    (!target.accountId || target.accountId === result.accountId) &&
    result.verdict === "trusted" && result.prediction === ASTRA_NAME &&
    result.decision === "scored" && result.verified === 3 && result.successful === 3 &&
    Number.isFinite(result.probability) && result.probability >= 0 && result.probability <= 1;
}

// 可选 result.probeUsage 为本轮三份已核对路由的 { out, flow_ms, ms, ttft_ms,
// reasoning } 用量，固定 medium/default。整轮有效后才更新对应计时口径。
function recordProbes(state, result) {
  const rows = result.probeUsage;
  if (!Array.isArray(rows) || rows.length !== 3) return;
  const probes = {};
  for (const row of rows) {
    const sample = row && measure(row);
    if (!sample || (row.effort && row.effort !== "medium") ||
        (row.provider && row.provider !== result.provider) ||
        (row.providerAccount && row.providerAccount !== result.account) ||
        [row.req, row.model, row.served].some(m => m && m !== ASTRA && m !== ASTRA_NAME) ||
        [row.tier, row.tier_asked, row.tier_sent, row.tier_served].some(t => t && t !== "default")) return;
    bucketFor(probes, "medium", "default", sample.timing).samples.push(sample);
  }
  for (const [key, { samples, ...bucket }] of Object.entries(probes)) {
    state.probes[key] = { ...bucket, trusted: { ...summarize(samples), confirmedAt: result.scoredAt } };
  }
}

function settle(activity, target, result) {
  if (result.manual || result.readOnly) return;
  const state = stateFor(activity, target);
  const started = Date.parse(result.startedAt);
  const scored = Date.parse(result.scoredAt);
  const finished = Date.parse(result.at || result.scoredAt);
  if (finished <= state.settledAt || started < state.settledAt) return;
  const trusted = trustedAstra(target, result) && started <= scored && scored <= finished;
  // The full login name can be reused after replacing an account.
  if (trusted && state.accountId !== undefined && state.accountId !== result.accountId) {
    state.business = {};
    state.probes = {};
  }
  const opened = Date.parse(state.confirmedAt);
  const buckets = Object.values(state.business);
  const promote = trusted && Number.isFinite(opened) && scored - opened <= MAX_AGE_MS &&
    state.accountId === result.accountId && state.gapAt === activity.lastGap?.at &&
    state.movedAt == null && !buckets.some(b => b.signal);
  for (const bucket of buckets) {
    if (promote) {
      const eligible = bucket.samples.filter(s =>
        s.start >= opened && s.at <= started && s.at < (state.resumeAt ?? Infinity));
      const candidate = summarize(eligible);
      const losesReasoning = bucket.trusted?.reasoningCount >= MIN_SAMPLES && candidate.reasoningCount < MIN_SAMPLES;
      if (candidate.count >= MIN_SAMPLES && !losesReasoning) {
        bucket.trusted = { ...candidate, confirmedAt: result.scoredAt };
      }
    }
    bucket.samples = [];
    delete bucket.signal;
    delete bucket.bootstrapRequested;
  }
  if (Number.isFinite(finished)) state.settledAt = finished;
  state.confirmedAt = trusted ? result.scoredAt : null;
  if (trusted) state.accountId = result.accountId;
  state.gapAt = activity.lastGap?.at;
  delete state.resumeAt;
  delete state.movedAt;
  delete state.movedTo;
  delete state.reportedMove;
  if (trusted) recordProbes(state, result);
}

export const reviewPolicy = { observe, settle };
