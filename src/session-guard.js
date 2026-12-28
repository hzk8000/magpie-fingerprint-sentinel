import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

export const MISMATCH_CODE = "MODEL_FINGERPRINT_MISMATCH";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const PROBE_PREFIX_RE = /^fp-(sentinel|guard)-/i;

// Exact header precedence matching Magpie's internal/gateway/gateway.go sessionOf().
export const SESSION_HEADERS = [
  "x-magpie-session",
  "x-opencode-session",
  "x-session-affinity",
  "x-session-id",
  "session_id",
  "session-id",
  "x-claude-code-session-id",
  "x-conversation-id",
  "x-deepseek-harness-session-id",
  "x-mavis-session-id",
  "x-grok-session-id",
  "x-claude-session-id",
];

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export function extractSessionId(headers = {}) {
  for (const name of SESSION_HEADERS) {
    const raw = headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) return trimmed.slice(0, 128);
    }
  }
  return "";
}

export function isProbeSession(sessionId) {
  return typeof sessionId === "string" && PROBE_PREFIX_RE.test(sessionId);
}

function managementLabel(management) {
  return {
    disabled: "已隔离",
    paused: "仅暂停路由（请人工核查）",
    still_on: "仍处于启用状态（请人工处理）",
    already_off: "已停用",
    unknown: "隔离结果未知（请人工核查）",
    read_failed: "写前读取失败（请人工核查）",
    identity_changed: "账号身份变化（请人工核查）",
  }[management] || "已触发熔断";
}

export function formatMismatchMessage(info = {}) {
  const reqModel = info.requestedModel || info.model || "codex/gpt-6.3-astra";
  const detectedModel = info.detectedModel || "gpt-5.6-luna";
  const confidence = Number.isFinite(info.probability)
    ? `${(info.probability * 100).toFixed(3).replace(/\.?0+$/, "")}%`
    : "未知";
  const status = managementLabel(info.management);
  return [
    MISMATCH_CODE,
    "",
    "检测到模型指纹异常，当前任务已中止。",
    "",
    `请求模型    ${reqModel}`,
    `检测模型    ${detectedModel}`,
    `指纹置信度  ${confidence}`,
    `账号状态    ${status}`,
    "",
    "本会话近期生成的内容可能受到影响。",
    "请检查近期代码变更，并在 Sentinel 控制台人工解除拦截后，使用健康账号重新执行。",
  ].join("\n");
}

export function buildHttpMismatchBody(info) {
  return JSON.stringify({
    error: {
      type: "model_fingerprint_mismatch",
      code: MISMATCH_CODE,
      message: formatMismatchMessage(info),
    },
  });
}

export function buildWsMismatchFrame(info) {
  return JSON.stringify({
    type: "error",
    status: 403,
    error: {
      type: "model_fingerprint_mismatch",
      code: MISMATCH_CODE,
      message: formatMismatchMessage(info),
    },
  });
}

export function wsAcceptKey(clientKey) {
  return crypto.createHash("sha1").update(String(clientKey || "") + WS_GUID).digest("base64");
}

export function encodeWsFrame(opcode, payloadBuf = Buffer.alloc(0)) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

export function encodeWsText(text) {
  return encodeWsFrame(0x1, Buffer.from(String(text), "utf8"));
}

export function encodeWsClose(code = 1008, reason = MISMATCH_CODE) {
  const reasonBuf = Buffer.from(String(reason || ""), "utf8").subarray(0, 123);
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return encodeWsFrame(0x8, payload);
}

function parseConnectionHeaderTokens(val) {
  if (!val) return [];
  const raw = Array.isArray(val) ? val.join(",") : String(val);
  return raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function filterRequestHeaders(headers) {
  const extra = new Set(parseConnectionHeaderTokens(headers.connection));
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || extra.has(lower)) continue;
    out[key] = value;
  }
  return out;
}

function filterResponseHeaders(headers) {
  const extra = new Set(parseConnectionHeaderTokens(headers.connection));
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || extra.has(lower)) continue;
    out[key] = value;
  }
  return out;
}

function sendHttpBlocked(res, info) {
  const body = buildHttpMismatchBody(info);
  if (!res.headersSent) {
    res.writeHead(403, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
    return;
  }
  const contentType = String(res.getHeader("content-type") || "");
  if (contentType.toLowerCase().includes("text/event-stream")) {
    try {
      res.write(`event: error\ndata: ${buildWsMismatchFrame(info)}\n\n`);
    } catch {
      // ignore write error on closing stream
    }
  }
  try {
    res.end();
  } catch {
    res.destroy();
  }
  const timer = setTimeout(() => {
    if (!res.destroyed) res.destroy();
  }, 150);
  if (typeof timer.unref === "function") timer.unref();
}

function writeWsBlocked(socket, clientKey, info) {
  if (socket.destroyed || !socket.writable) return;
  const accept = wsAcceptKey(clientKey);
  const handshake = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "",
    "",
  ].join("\r\n");
  try {
    socket.write(handshake);
    socket.write(encodeWsText(buildWsMismatchFrame(info)));
    socket.write(encodeWsClose(1008, MISMATCH_CODE));
    socket.end();
  } catch {
    socket.destroy();
  }
}

function buildRawUpgradeRequest(req, upstreamUrl) {
  const lines = [`${req.method || "GET"} ${req.url || "/"} HTTP/1.1`];
  const raw = req.rawHeaders || [];
  let hasHost = false;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i];
    const value = raw[i + 1];
    const lower = name.toLowerCase();
    // Strip permessage-deflate so an in-flight abort can inject a valid RFC 6455 error frame.
    if (lower === "sec-websocket-extensions") continue;
    if (lower === "host") {
      hasHost = true;
      lines.push(`Host: ${value}`);
      continue;
    }
    lines.push(`${name}: ${value}`);
  }
  if (!hasHost) lines.push(`Host: ${upstreamUrl.host}`);
  lines.push("", "");
  return Buffer.from(lines.join("\r\n"), "latin1");
}

function writeHttpErrorRaw(socket, status, reason, body) {
  if (socket.destroyed || !socket.writable) return;
  const buf = Buffer.from(body, "utf8");
  const resp = [
    `HTTP/1.1 ${status} ${reason}`,
    "Content-Type: application/json; charset=utf-8",
    "Cache-Control: no-store",
    `Content-Length: ${buf.length}`,
    "Connection: close",
    "",
    "",
  ].join("\r\n");
  try {
    socket.write(resp);
    socket.write(buf);
    socket.end();
  } catch {
    socket.destroy();
  }
}

function isWebSocketUpgrade(req) {
  return String(req.headers.upgrade || "").toLowerCase() === "websocket";
}

function track(map, key, entry) {
  if (!key) return;
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(entry);
}

function untrack(map, key, entry) {
  if (!key) return;
  const set = map.get(key);
  if (!set) return;
  set.delete(entry);
  if (set.size === 0) map.delete(key);
}

export class SessionGuardProxy {
  constructor({ getBlockedSession, onEvent }) {
    this.getBlockedSession = getBlockedSession;
    this.onEvent = onEvent;
    this.server = null;
    this.listenHost = "127.0.0.1";
    this.listenPort = 3426;
    this.upstreamUrl = null;
    this.activeHttp = new Map();
    this.activeWs = new Map();
    this.sockets = new Set();
    this.error = null;
    this.stats = {
      blockedTotal: 0,
      abortedInFlight: 0,
    };
  }

  get listening() {
    return Boolean(this.server && this.server.listening);
  }

  getStatus(cfg = {}) {
    let activeHttpCount = 0;
    for (const set of this.activeHttp.values()) activeHttpCount += set.size;
    let activeWsCount = 0;
    for (const set of this.activeWs.values()) activeWsCount += set.size;
    return {
      enabled: Boolean(cfg.enabled),
      listening: this.listening,
      listenHost: this.listening ? this.listenHost : (cfg.listenHost || "127.0.0.1"),
      listenPort: this.listening ? this.listenPort : (cfg.listenPort || 3426),
      upstreamUrl: this.upstreamUrl ? this.upstreamUrl.origin : (cfg.upstreamUrl || "http://127.0.0.1:3425"),
      error: this.error,
      activeHttp: activeHttpCount,
      activeWs: activeWsCount,
      blockedTotal: this.stats.blockedTotal,
      abortedInFlight: this.stats.abortedInFlight,
    };
  }

  async configure(cfg = {}) {
    const enabled = Boolean(cfg.enabled);
    const listenHost = cfg.listenHost || "127.0.0.1";
    const listenPort = Number.isInteger(cfg.listenPort) && cfg.listenPort >= 0 ? cfg.listenPort : 3426;
    const rawUpstream = cfg.upstreamUrl || "http://127.0.0.1:3425";
    let upstreamUrl;
    try {
      upstreamUrl = new URL(rawUpstream);
      if (!["http:", "https:"].includes(upstreamUrl.protocol)) {
        throw new Error("upstreamUrl must be http or https");
      }
    } catch (err) {
      this.error = err?.message || String(err);
      if (this.server) await this.close();
      return;
    }

    if (!enabled) {
      this.error = null;
      if (this.server) await this.close();
      return;
    }

    const same = this.listening &&
      this.listenHost === listenHost &&
      this.listenPort === listenPort &&
      this.upstreamUrl?.origin === upstreamUrl.origin;
    if (same) return;

    if (this.server) await this.close();
    this.listenHost = listenHost;
    this.listenPort = listenPort;
    this.upstreamUrl = upstreamUrl;
    this.error = null;
    try {
      await this.start();
    } catch (err) {
      this.error = err?.message || String(err);
      throw err;
    }
  }

  async start() {
    const server = http.createServer((req, res) => this.handleHttp(req, res));
    server.on("upgrade", (req, socket, head) => this.handleUpgrade(req, socket, head));
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.listenPort, this.listenHost, () => {
        server.off("error", reject);
        const addr = server.address();
        if (addr && typeof addr === "object") this.listenPort = addr.port;
        resolve();
      });
    });
    this.server = server;
  }

  async close() {
    const server = this.server;
    this.server = null;
    for (const set of this.activeHttp.values()) {
      for (const entry of set) {
        try {
          entry.upstreamReq?.destroy();
          entry.res?.destroy();
        } catch {
          // ignore
        }
      }
    }
    this.activeHttp.clear();
    for (const set of this.activeWs.values()) {
      for (const entry of set) {
        try {
          entry.upstreamSocket?.destroy();
          entry.clientSocket?.destroy();
        } catch {
          // ignore
        }
      }
    }
    this.activeWs.clear();
    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
    if (!server) return;
    await new Promise((resolve) => server.close(() => resolve()));
  }

  lookupBlocked(sessionId) {
    if (!sessionId || isProbeSession(sessionId)) return null;
    return this.getBlockedSession?.(sessionId) || null;
  }

  blockSessions(sessionIds, info) {
    let aborted = 0;
    for (const sessionId of sessionIds || []) {
      const httpSet = this.activeHttp.get(sessionId);
      if (httpSet) {
        for (const entry of [...httpSet]) {
          aborted++;
          entry.abort(info);
        }
      }
      const wsSet = this.activeWs.get(sessionId);
      if (wsSet) {
        for (const entry of [...wsSet]) {
          aborted++;
          entry.abort(info);
        }
      }
    }
    this.stats.abortedInFlight += aborted;
    return aborted;
  }

  handleHttp(req, res) {
    const sessionId = extractSessionId(req.headers);
    const blocked = this.lookupBlocked(sessionId);
    if (blocked) {
      this.stats.blockedTotal++;
      this.onEvent?.("blocked_http", { session: sessionId });
      sendHttpBlocked(res, blocked);
      return;
    }

    const upstreamUrl = this.upstreamUrl;
    if (!upstreamUrl) {
      sendHttpBlocked(res, { requestedModel: "unknown", detectedModel: "unknown" });
      return;
    }
    const client = upstreamUrl.protocol === "https:" ? https : http;
    const headers = filterRequestHeaders(req.headers);
    if (!headers.host) headers.host = upstreamUrl.host;

    let closed = false;
    const upstreamReq = client.request({
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port || (upstreamUrl.protocol === "https:" ? 443 : 80),
      method: req.method,
      path: req.url,
      headers,
    });

    const entry = {
      upstreamReq,
      res,
      abort(info) {
        if (closed) return;
        closed = true;
        untrack(guard.activeHttp, sessionId, entry);
        try {
          upstreamReq.destroy();
        } catch {
          // ignore
        }
        sendHttpBlocked(res, info);
      },
    };
    const guard = this;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      untrack(this.activeHttp, sessionId, entry);
    };

    if (sessionId && !isProbeSession(sessionId)) {
      track(this.activeHttp, sessionId, entry);
    }

    upstreamReq.on("response", (upstreamRes) => {
      if (closed) {
        upstreamRes.destroy();
        return;
      }
      const resHeaders = filterResponseHeaders(upstreamRes.headers);
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.statusMessage, resHeaders);
      upstreamRes.pipe(res);
      upstreamRes.on("end", cleanup);
      upstreamRes.on("error", () => {
        cleanup();
        if (!res.destroyed) res.destroy();
      });
    });

    upstreamReq.on("error", () => {
      if (closed) return;
      cleanup();
      if (!res.headersSent) {
        const body = JSON.stringify({ error: { type: "bad_gateway", message: "无法连接 Magpie 上游网关" } });
        res.writeHead(502, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Length": Buffer.byteLength(body),
        });
        res.end(body);
      } else if (!res.destroyed) {
        res.destroy();
      }
    });

    res.on("close", () => {
      if (!closed) {
        cleanup();
        upstreamReq.destroy();
      }
    });

    req.pipe(upstreamReq);
  }

  handleUpgrade(req, clientSocket, head) {
    if (!isWebSocketUpgrade(req)) {
      clientSocket.destroy();
      return;
    }
    const sessionId = extractSessionId(req.headers);
    const clientKey = req.headers["sec-websocket-key"] || "";
    const blocked = this.lookupBlocked(sessionId);
    if (blocked) {
      this.stats.blockedTotal++;
      this.onEvent?.("blocked_ws", { session: sessionId });
      writeWsBlocked(clientSocket, clientKey, blocked);
      return;
    }

    const upstreamUrl = this.upstreamUrl;
    if (!upstreamUrl) {
      clientSocket.destroy();
      return;
    }

    const port = Number(upstreamUrl.port) || (upstreamUrl.protocol === "https:" ? 443 : 80);
    const host = upstreamUrl.hostname;
    const upstreamSocket = upstreamUrl.protocol === "https:"
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });

    let closed = false;
    let upgraded = false;
    let pendingAbort = null;
    let headerBuf = Buffer.alloc(0);

    const guard = this;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      untrack(this.activeWs, sessionId, entry);
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    };

    const doAbort = (info) => {
      if (closed) return;
      closed = true;
      untrack(guard.activeWs, sessionId, entry);
      try {
        upstreamSocket.destroy();
      } catch {
        // ignore
      }
      if (upgraded) {
        try {
          clientSocket.write(encodeWsText(buildWsMismatchFrame(info)));
          clientSocket.write(encodeWsClose(1008, MISMATCH_CODE));
          clientSocket.end();
        } catch {
          clientSocket.destroy();
        }
      } else {
        writeHttpErrorRaw(clientSocket, 403, "Forbidden", buildHttpMismatchBody(info));
      }
    };

    const entry = {
      upstreamSocket,
      clientSocket,
      abort(info) {
        if (closed) return;
        if (!upgraded && headerBuf.length > 0) {
          pendingAbort = info;
          return;
        }
        doAbort(info);
      },
    };

    if (sessionId && !isProbeSession(sessionId)) {
      track(this.activeWs, sessionId, entry);
    }

    const sendUpgrade = () => {
      if (closed) return;
      upstreamSocket.write(buildRawUpgradeRequest(req, upstreamUrl));
      if (head?.length) upstreamSocket.write(head);
    };

    if (upstreamUrl.protocol === "https:") upstreamSocket.once("secureConnect", sendUpgrade);
    else upstreamSocket.once("connect", sendUpgrade);

    const onHandshakeData = (chunk) => {
      if (closed) return;
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const end = headerBuf.indexOf("\r\n\r\n");
      if (end === -1) {
        if (headerBuf.length > 65536) cleanup();
        return;
      }
      upstreamSocket.removeListener("data", onHandshakeData);
      const headBytes = headerBuf.subarray(0, end + 4);
      const rest = headerBuf.subarray(end + 4);
      headerBuf = Buffer.alloc(0);
      const statusLine = headBytes.toString("latin1").split("\r\n")[0] || "";
      upgraded = /\s101(\s|$)/.test(statusLine);
      if (pendingAbort) {
        const info = pendingAbort;
        pendingAbort = null;
        doAbort(info);
        return;
      }
      if (!clientSocket.destroyed && clientSocket.writable) {
        clientSocket.write(headBytes);
        if (rest.length) clientSocket.write(rest);
      }
      if (!upgraded) {
        cleanup();
        return;
      }
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    };
    upstreamSocket.on("data", onHandshakeData);

    upstreamSocket.on("error", () => {
      if (closed) return;
      if (!upgraded) {
        closed = true;
        untrack(this.activeWs, sessionId, entry);
        writeHttpErrorRaw(clientSocket, 502, "Bad Gateway", JSON.stringify({ error: { type: "bad_gateway", message: "无法连接 Magpie 上游网关" } }));
        return;
      }
      cleanup();
    });
    upstreamSocket.on("end", cleanup);
    upstreamSocket.on("close", cleanup);
    clientSocket.on("error", cleanup);
    clientSocket.on("end", cleanup);
    clientSocket.on("close", cleanup);
  }
}
