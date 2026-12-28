import { createHash } from "node:crypto";
import fs from "node:fs";
import { defaultUsageLogPath } from "./speed-watch.js";

const BATCH_BYTES = 1024 * 1024;
const MAX_SEEN = 4096;
export const MAX_AGE_MS = 5 * 60 * 1000;

function digest(data) {
  return createHash("sha256").update(data).digest("hex");
}

function readBytes(fd, offset, size) {
  const bytes = Buffer.alloc(size);
  if (fs.readSync(fd, bytes, 0, size, offset) !== size) throw new Error("日志读取期间发生变化");
  return bytes;
}

// Detect copy-truncate even after the file has grown past the old offset.
function anchor(fd, offset) {
  const size = Math.min(256, offset);
  return digest(readBytes(fd, offset - size, size));
}

function readBatch(cursor) {
  let fd;
  try {
    fd = fs.openSync(defaultUsageLogPath(), "r");
    const stat = fs.fstatSync(fd, { bigint: true });
    const fileId = String(stat.dev) + ":" + String(stat.ino);
    const size = Number(stat.size);
    const checkpoint = (offset, discard = false) => ({ fileId, offset, anchor: anchor(fd, offset), discard });
    let gap = null;
    if (cursor?.fileId && cursor.fileId !== fileId) gap = "rotated";
    else if (cursor?.fileId && (cursor.offset > size || cursor.anchor !== anchor(fd, cursor.offset))) gap = "truncated";

    // Never replay an unknown interval. Ignore any unfinished pre-existing row too.
    if (!cursor || gap) {
      const discard = size > 0 && readBytes(fd, size - 1, 1)[0] !== 10;
      let offset = size;
      if (discard) {
        const start = Math.max(0, size - BATCH_BYTES);
        offset = start + readBytes(fd, start, size - start).lastIndexOf(10) + 1;
      }
      return { cursor: checkpoint(offset, discard), lines: [], gap };
    }
    const start = cursor.offset;
    if (size === start) {
      if (cursor.fileId && !cursor.missing) return null;
      return { cursor: checkpoint(start, cursor.discard), lines: [] };
    }
    const bytes = readBytes(fd, start, Math.min(BATCH_BYTES, size - start));
    const end = bytes.lastIndexOf(10) + 1;
    if (!end) {
      if (bytes.length < BATCH_BYTES) return null;
      return { cursor: checkpoint(start + bytes.length, true), lines: [], gap: "oversize" };
    }
    const lines = bytes.toString("utf8", 0, end - 1).split("\n");
    if (cursor.discard) lines.shift();
    return { cursor: checkpoint(start + end), lines };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    // A fresh installation can precede creation of the first usage log.
    if (!cursor) return { cursor: { fileId: null, offset: 0 }, lines: [] };
    if (!cursor.fileId || cursor.missing) return null;
    return { cursor: { ...cursor, missing: true }, lines: [], gap: "missing" };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function skip(activity, reason) {
  activity.skipped[reason] = (activity.skipped[reason] || 0) + 1;
  activity.lastSkip = { reason, at: new Date().toISOString() };
}

function candidate(row, targets) {
  if (row?.provider !== "codex") return "provider";
  // Magpie sessionOf prefers X-Magpie-Session. native_session is the client's own header.
  if ([row.session, row.native_session].some((s) => typeof s === "string" && /^fp-(sentinel|guard)-/i.test(s))) return "probe";
  if (row.source === "probe" || row.agent === "probe") return "probe";
  if (row.source || row.kind || row.operation || row.compaction || row.computer) return "auxiliary";
  if (row.status !== 200 || row.err || row.err_type || row.handed_on || row.rejected) return "unsuccessful";
  if (typeof row.providerAccount !== "string" || !row.providerAccount.trim()) return "account_missing";
  if (row.providerKeyId || row.providerKeyName) return "account_ambiguous";
  if (typeof row.session !== "string" || !row.session.trim()) return "session_missing";
  if (typeof row.model !== "string" || !row.model) return "model_missing";
  // A routing group names the alias in req. model is the native target, served is evidence of drift.
  const requested = row.req || row.model;
  if (typeof requested !== "string") return "model_missing";
  const name = requested.startsWith("group/") ? row.model : requested;
  const model = name.includes("/") ? name : "codex/" + name;
  const rules = targets.filter((t) => t.enabled && t.provider === "codex" && (t.model === model || "codex/" + t.model === model));
  if (!rules.length) return "unconfigured";

  const start = typeof row.t === "string" ? Date.parse(row.t) : NaN;
  const duration = row.ms ?? 0;
  const completed = start + duration;
  if (!Number.isSafeInteger(duration) || duration < 0 || !Number.isFinite(completed) || completed > Date.now() + 5000) {
    return "invalid_time";
  }
  return { row, model, rules, completed };
}

function requestKey(row) {
  // route_id is a process-local sequence. Include its original start time across gateway restarts.
  if (row.response_id) return digest("response:" + row.response_id);
  if (row.rid) return digest("request:" + row.rid);
  if (row.route_id) return digest("route:" + row.t + ":" + row.route_id);
  return digest(JSON.stringify(row));
}

export function readActivityBatch(activity, targets) {
  const batch = readBatch(activity.cursor);
  if (!batch) return null;
  const next = structuredClone(activity);
  next.cursor = batch.cursor;
  if (batch.gap) next.lastGap = { reason: batch.gap, at: new Date().toISOString() };
  const rows = batch.lines.map((line) => {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return "malformed";
    }
    return candidate(row, targets);
  });
  return { next, rows, needsAccounts: rows.some((row) => typeof row !== "string") };
}

export function applyActivityBatch({ next, rows }, providers, options = {}) {
  const accounts = providers.filter((p) => p.id === "codex").flatMap((p) => p.accounts || []);
  const seen = new Set(next.seen);
  const events = [];
  for (const entry of rows) {
    if (typeof entry === "string") {
      skip(next, entry);
      continue;
    }
    const { row, model, rules, completed } = entry;
    // providerAccount is Account.User of the final upstream, never session_account or a display name.
    const matches = accounts.filter((a) => a.user === row.providerAccount);
    if (matches.length !== 1) {
      skip(next, matches.length ? "account_ambiguous" : "account_unknown");
      continue;
    }
    const { user: account, enabled } = matches[0];
    if (!enabled || !rules.some((r) => r.accountScope !== "selected" || r.accounts.includes(account))) {
      skip(next, enabled ? "unconfigured" : "disabled");
      continue;
    }
    const requestId = requestKey(row);
    if (seen.has(requestId)) {
      skip(next, "duplicate");
      continue;
    }
    seen.add(requestId);
    const key = activityKey("codex", account, model);
    const previous = next.targets[key];
    const previousAt = previous?.lastActivityAt || null;
    const at = new Date(completed).toISOString();
    const target = { provider: "codex", account, model };
    options.onTouch?.({
      ...target,
      session: row.session.trim().slice(0, 128),
      startAt: typeof row.t === "string" && Number.isFinite(Date.parse(row.t)) ? row.t : at,
      completedAt: at,
    });
    next.targets[key] = {
      ...previous, ...target, count: (previous?.count || 0) + 1,
      lastActivityAt: previousAt && previousAt > at ? previousAt : at,
    };
    if (Date.now() - completed > MAX_AGE_MS) {
      skip(next, "stale");
      continue;
    }
    events.push({ ...target, key, requestId, at, previousAt, usage: row });
  }
  next.seen = [...seen].slice(-MAX_SEEN);
  return events;
}

export function activityKey(provider, account, model) {
  return provider + "::" + account + "::" + model;
}
