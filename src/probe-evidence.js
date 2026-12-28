import fs from "node:fs";
import { DEFAULT_LUNA_THRESHOLD } from "./config.js";
import { sleepAbortable } from "./local-detector.js";

export const ASTRA = "codex/gpt-6.3-astra";
const expected = "gpt-6.3-astra";
const luna = "gpt-5.6-luna";

function isAstra(name) {
  return name === ASTRA || name === expected;
}

// Match only complete records appended during this round. A gap or a rotated
// file cannot prove that a response ID maps to exactly one call.
function readRecords(path, start) {
  const fd = fs.openSync(path, "r");
  try {
    const end = fs.fstatSync(fd);
    if (start && (start.dev !== end.dev || start.ino !== end.ino)) throw new Error("用量日志已轮转");
    const offset = start?.size ?? 0;
    const length = end.size - offset;
    if (length < 0 || length > 4 * 1024 * 1024) throw new Error("用量日志范围不完整");
    const bytes = Buffer.alloc(length);
    if (fs.readSync(fd, bytes, 0, length, offset) !== length) throw new Error("用量日志读取不完整");
    const lines = bytes.toString("utf8").split("\n");
    lines.pop();
    return lines.filter(Boolean).map(line => JSON.parse(line));
  } finally {
    fs.closeSync(fd);
  }
}

function routeMatches(sample, provenance, row) {
  const trace = provenance.route;
  const route = trace?.route ?? trace;
  const models = [sample.response_model, provenance.model, route?.model, route?.served, row.served, row.wire];
  const efforts = [row.effort, route?.asked_effort, route?.effort];
  const tiers = [row.tier_asked, row.tier_sent, row.tier_served, route?.asked_tier, route?.tier, route?.tier_served];
  return !provenance.mismatch && provenance.requestedModel === ASTRA &&
    (!provenance.provider || provenance.provider === "codex") &&
    (!trace?.session || trace.session === provenance.session) &&
    (!route?.provider || route.provider === row.provider) &&
    (!route?.providerAccount || route.providerAccount === row.providerAccount) &&
    (!route?.id || !row.route_id || route.id === row.route_id) &&
    (!route?.asked || route.asked === ASTRA) && !route?.group && !route?.error &&
    (!route?.status || route.status === 200) &&
    (!route?.tries?.length || route.tries.every(t => isAstra(t.model))) &&
    row.req === ASTRA && isAstra(row.model) && models.every(m => !m || isAstra(m)) &&
    efforts.every(e => !e || e === "medium") && tiers.every(t => !t || t === "default");
}

function checkRecords(result, rows, account) {
  const routes = new Set();
  const probeUsage = [];
  let verified = 0;
  for (const [index, sample] of result.samples.entries()) {
    const provenance = result.provenance[index];
    const matches = rows.filter(r => r.session === provenance.session ||
      (sample.response_id && r.response_id === sample.response_id));
    if (!matches.length) continue;
    const [row] = matches;
    if (matches.length !== 1 || (row.route_id && routes.has(row.route_id)) ||
        (row.session && row.session !== provenance.session) ||
        (row.response_id && sample.response_id && row.response_id !== sample.response_id)) {
      return { verified, reason: "会话或响应标识冲突" };
    }
    if (row.source || row.rejected || row.handed_on || row.err || row.err_type || row.status !== 200 ||
        row.providerKeyId || row.providerKeyName ||
        row.provider !== "codex" || row.providerAccount !== account) {
      return { verified, reason: "网关应答账号或请求状态不符" };
    }
    if (!routeMatches(sample, provenance, row)) return { verified, reason: "请求模型或路由冲突" };
    routes.add(row.route_id);
    const { out, flow_ms, ms, ttft_ms, reasoning } = row;
    probeUsage.push({ out, flow_ms, ms, ttft_ms, reasoning });
    verified++;
  }
  return { verified, probeUsage };
}

async function verifyRecords(result, account, { path, start, waitMs, signal }) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let proof;
    try {
      proof = checkRecords(result, readRecords(path, start), account);
    } catch {
      return { verified: 0, reason: "无法完整读取本轮用量日志" };
    }
    if (proof.reason || proof.verified === 3) return proof;
    if (Date.now() >= deadline) return { ...proof, reason: "缺少本轮网关应答记录" };
    await sleepAbortable(Math.min(100, deadline - Date.now()), signal);
  }
}

export async function evaluateProbe(job, target, log, trustedThreshold, lunaPercent = DEFAULT_LUNA_THRESHOLD) {
  const result = job.results?.[0];
  const samples = result?.samples ?? [];
  const provenance = result?.provenance ?? [];
  const analysis = result?.analysis;
  const top = analysis?.results?.[0];
  const probability = top?.probability;
  const accepted = samples.filter(s => s.state === "complete" || s.state === "truncated");
  const summary = {
    verdict: "unknown", verified: 0, successful: accepted.length,
    truncated: samples.filter(s => s.state === "truncated").length,
    decision: analysis?.decision ?? null, prediction: top?.model ?? null,
    probability: Number.isFinite(probability) ? probability : null,
  };
  if (job.results?.length !== 1 || result.target?.model !== ASTRA || result.target?.account !== target.pin ||
      samples.length !== 3 || accepted.length !== 3 || job.state !== "completed" || result.state !== "completed") {
    const status = provenance.find(p => p.status >= 400)?.status;
    const reason = status ? "采样返回 HTTP " + status : result?.error || "有效样本不足三份";
    return { ...summary, reason };
  }
  const ids = samples.map(s => s.response_id).filter(Boolean);
  if (provenance.length !== 3 || new Set(provenance.map(p => p.session)).size !== 3 ||
      provenance.some((p, i) => !p.session || log.sessions[i] !== p.session) || new Set(ids).size !== ids.length) {
    return { ...summary, reason: "采样标识缺失或重复" };
  }
  const { probeUsage, ...proof } = await verifyRecords(result, target.account, log);
  Object.assign(summary, proof);
  if (proof.reason) return summary;
  if (analysis?.decision !== "scored" || analysis.used_outputs !== 3 ||
      analysis.diagnostics?.length !== 3 || !analysis.diagnostics.every(d => d.accepted === true)) {
    return { ...summary, reason: "SDK 未对三份样本完成评分" };
  }
  if (!Number.isFinite(probability) || probability < 0 || probability > 1 ||
      analysis.prediction !== top.model || analysis.probability !== probability) {
    return { ...summary, reason: "首位候选或概率无效" };
  }
  if (top.model === luna && probability >= lunaPercent / 100) {
    return { ...summary, verdict: "luna", reason: `三份同号样本，Luna 首位且概率 ≥ ${lunaPercent}%` };
  }
  if (top.model === expected && probability >= trustedThreshold) {
    return { ...summary, probeUsage, verdict: "trusted", reason: "三份同号样本，Astra 指纹匹配" };
  }
  return { ...summary, reason: "首位候选或概率未达到判定条件" };
}
