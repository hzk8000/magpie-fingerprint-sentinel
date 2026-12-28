import { expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { ConfigStore } from "../src/config.js";
import { GuardEngine } from "../src/engine.js";
import { LocalFingerprintDetector } from "../src/local-detector.js";
import { reviewPolicy } from "../src/review-policy.js";
import {
  extractSessionId,
  isProbeSession,
  MISMATCH_CODE,
  SessionGuardProxy,
  wsAcceptKey,
} from "../src/session-guard.js";
import { StateStore } from "../src/storage.js";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sentinel-guard-"));
}

function parseWsFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset] & 0x0f;
    let len = buf[offset + 1] & 0x7f;
    offset += 2;
    if (len === 126) {
      if (offset + 2 > buf.length) break;
      len = buf.readUInt16BE(offset);
      offset += 2;
    } else if (len === 127) {
      if (offset + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(offset));
      offset += 8;
    }
    if (offset + len > buf.length) break;
    frames.push({ opcode, payload: buf.subarray(offset, offset + len) });
    offset += len;
  }
  return { frames, rest: buf.subarray(offset) };
}

function encodeClientWsText(text) {
  const payload = Buffer.from(text, "utf8");
  const mask = crypto.randomBytes(4);
  const header = Buffer.alloc(2);
  header[0] = 0x81;
  header[1] = 0x80 | payload.length;
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function createWsEchoUpstream() {
  const activeSockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === "/sse") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
      res.write("data: hello\n\n");
      const timer = setInterval(() => {
        if (!res.destroyed) res.write("data: tick\n\n");
      }, 200);
      req.on("close", () => clearInterval(timer));
      return;
    }
    const body = JSON.stringify({ ok: true, path: req.url, session: req.headers["x-session-id"] || "" });
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
    res.end(body);
  });
  server.on("upgrade", (req, socket) => {
    activeSockets.add(socket);
    socket.on("close", () => activeSockets.delete(socket));
    const accept = wsAcceptKey(req.headers["sec-websocket-key"]);
    socket.write([
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n"));
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        const len = buf[1] & 0x7f;
        const hdrLen = 2 + (masked ? 4 : 0);
        if (buf.length < hdrLen + len) break;
        const mask = masked ? buf.subarray(2, 6) : null;
        const data = Buffer.from(buf.subarray(hdrLen, hdrLen + len));
        if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
        buf = buf.subarray(hdrLen + len);
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode === 0x1) {
          const reply = Buffer.from(`echo:${data.toString("utf8")}`, "utf8");
          const h = Buffer.from([0x81, reply.length]);
          socket.write(Buffer.concat([h, reply]));
        }
      }
    });
  });
  return { server, activeSockets };
}

function connectWs(port, sessionId) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const socket = net.connect(port, "127.0.0.1");
    let raw = Buffer.alloc(0);
    let upgraded = false;
    const frames = [];
    let frameBuf = Buffer.alloc(0);
    const waiters = [];
    const flushWaiters = () => {
      while (waiters.length) {
        const w = waiters.shift();
        w();
      }
    };
    socket.on("connect", () => {
      socket.write([
        "GET /v1/responses HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        ...(sessionId ? [`X-Session-Id: ${sessionId}`] : []),
        "",
        "",
      ].join("\r\n"));
    });
    socket.on("data", (chunk) => {
      if (!upgraded) {
        raw = Buffer.concat([raw, chunk]);
        const end = raw.indexOf("\r\n\r\n");
        if (end === -1) return;
        const head = raw.subarray(0, end).toString("latin1");
        if (!head.includes("101")) {
          reject(new Error(`Unexpected upgrade response: ${head}`));
          socket.destroy();
          return;
        }
        upgraded = true;
        const rest = raw.subarray(end + 4);
        raw = Buffer.alloc(0);
        if (rest.length) {
          const parsed = parseWsFrames(rest);
          frames.push(...parsed.frames);
          frameBuf = parsed.rest;
        }
        resolve({
          socket,
          frames,
          sendText: (text) => socket.write(encodeClientWsText(text)),
          waitForFrames: (count, timeoutMs = 2000) => new Promise((res, rej) => {
            if (frames.length >= count) return res(frames.slice(0, count));
            const timer = setTimeout(() => rej(new Error(`Timed out waiting for ${count} frames, got ${frames.length}`)), timeoutMs);
            const check = () => {
              if (frames.length >= count) {
                clearTimeout(timer);
                res(frames.slice(0, count));
              } else {
                waiters.push(check);
              }
            };
            waiters.push(check);
          }),
        });
        flushWaiters();
        return;
      }
      frameBuf = Buffer.concat([frameBuf, chunk]);
      const parsed = parseWsFrames(frameBuf);
      frames.push(...parsed.frames);
      frameBuf = parsed.rest;
      flushWaiters();
    });
    socket.on("error", (err) => {
      if (!upgraded) reject(err);
    });
  });
}

test("extractSessionId 遵循 Magpie 头优先级并识别探针会话", () => {
  expect(extractSessionId({ "x-session-id": "s-1", "x-magpie-session": "s-override" })).toBe("s-override");
  expect(extractSessionId({ "x-conversation-id": "conv-1" })).toBe("conv-1");
  expect(extractSessionId({ "x-session-id": "  abc  " })).toBe("abc");
  expect(isProbeSession("fp-sentinel-123")).toBe(true);
  expect(isProbeSession("fp-guard-xyz")).toBe(true);
  expect(isProbeSession("01a2ba86-0e9e-7593")).toBe(false);
});

test("严格回溯 [lastTrustedAt, confirmedAt] 会话，跨重启持久拦截并支持人工解除", () => {
  const dir = tempDir();
  try {
    const configStore = new ConfigStore(dir);
    let stateStore = new StateStore(dir);
    let engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient: {},
      magpieClient: {},
      reviewPolicy,
    });

    engine.recordSessionTouches([
      { provider: "codex", account: "acct-a", model: "codex/gpt-6.3-astra", session: "old-safe", startAt: "2026-12-27T01:00:00Z", completedAt: "2026-12-27T01:05:00Z" },
      { provider: "codex", account: "acct-a", model: "codex/gpt-6.3-astra", session: "tainted-1", startAt: "2026-12-27T02:00:00Z", completedAt: "2026-12-27T02:10:00Z" },
      { provider: "codex", account: "acct-a", model: "codex/gpt-6.3-astra", session: "tainted-overlap", startAt: "2026-12-27T01:50:00Z", completedAt: "2026-12-27T02:05:00Z" },
      { provider: "codex", account: "acct-a", model: "codex/gpt-6.3-astra", session: "fp-sentinel-ignored", startAt: "2026-12-27T02:05:00Z", completedAt: "2026-12-27T02:06:00Z" },
      { provider: "codex", account: "acct-b", model: "codex/gpt-6.3-astra", session: "other-acct-safe", startAt: "2026-12-27T02:05:00Z", completedAt: "2026-12-27T02:06:00Z" },
    ]);

    const blocked = engine.blockTaintedSessions({
      provider: "codex",
      account: "acct-a",
      model: "codex/gpt-6.3-astra",
      prediction: "gpt-5.6-luna",
      probability: 0.992,
      management: "disabled",
      lastTrustedAt: "2026-12-27T02:00:00Z",
      scoredAt: "2026-12-27T02:30:00Z",
    });

    expect(blocked.sort()).toEqual(["tainted-1", "tainted-overlap"]);

    // Reload from disk to verify persistence across restarts.
    stateStore = new StateStore(dir);
    expect(Object.keys(stateStore.state.blockedSessions).sort()).toEqual(["tainted-1", "tainted-overlap"]);
    expect(stateStore.state.blockedSessions["old-safe"]).toBeUndefined();
    expect(stateStore.state.blockedSessions["other-acct-safe"]).toBeUndefined();
    expect(stateStore.state.blockedSessions["fp-sentinel-ignored"]).toBeUndefined();

    engine = new GuardEngine({ configStore, stateStore, fpClient: {}, magpieClient: {}, reviewPolicy });
    expect(engine.unblockSessions({ session: "tainted-1" }).removed).toEqual(["tainted-1"]);
    expect(Object.keys(new StateStore(dir).state.blockedSessions)).toEqual(["tainted-overlap"]);
    expect(engine.unblockSessions({ all: true }).removed).toEqual(["tainted-overlap"]);
    expect(Object.keys(new StateStore(dir).state.blockedSessions)).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP、SSE 与 WebSocket 守卫代理：放行健康会话、拦截受污染会话并中断在途连接", async () => {
  const { server: upstream, activeSockets } = createWsEchoUpstream();
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upstreamPort = upstream.address().port;

  const blocked = new Map();
  const proxy = new SessionGuardProxy({
    getBlockedSession: (sid) => blocked.get(sid) || null,
  });
  await proxy.configure({
    enabled: true,
    listenHost: "127.0.0.1",
    listenPort: 0,
    upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
  });
  const proxyPort = proxy.listenPort;
  const info = {
    requestedModel: "codex/gpt-6.3-astra",
    detectedModel: "gpt-5.6-luna",
    probability: 0.995,
    management: "disabled",
  };

  try {
    // 1. Healthy HTTP passes through.
    const okRes = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      headers: { "X-Session-Id": "healthy-http" },
    });
    expect(okRes.status).toBe(200);
    expect((await okRes.json()).session).toBe("healthy-http");

    // 2. Blocked HTTP returns 403 + MODEL_FINGERPRINT_MISMATCH.
    blocked.set("tainted-http", info);
    const badRes = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      headers: { "X-Session-Id": "tainted-http" },
    });
    expect(badRes.status).toBe(403);
    const badJson = await badRes.json();
    expect(badJson.error.code).toBe(MISMATCH_CODE);

    // 3. Probe session always passes through.
    const probeRes = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      headers: { "X-Session-Id": "fp-sentinel-abc" },
    });
    expect(probeRes.status).toBe(200);

    // 4. In-flight SSE stream is aborted with error event.
    const sseController = new AbortController();
    const sseRes = await fetch(`http://127.0.0.1:${proxyPort}/sse`, {
      headers: { "X-Session-Id": "inflight-sse" },
      signal: sseController.signal,
    });
    const reader = sseRes.body.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    expect(firstChunk).toContain("hello");
    blocked.set("inflight-sse", info);
    expect(proxy.blockSessions(["inflight-sse"], info)).toBe(1);
    let tail = "";
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      tail += new TextDecoder().decode(part.value);
    }
    expect(tail).toContain(MISMATCH_CODE);

    // 5. Healthy WebSocket echoes bidirectionally exactly once (no duplicate pipe).
    const okWs = await connectWs(proxyPort, "healthy-ws");
    okWs.sendText("ping-one");
    const [echo] = await okWs.waitForFrames(1);
    expect(echo.opcode).toBe(0x1);
    expect(echo.payload.toString("utf8")).toBe("echo:ping-one");
    await new Promise((r) => setTimeout(r, 80));
    expect(okWs.frames).toHaveLength(1);
    okWs.socket.destroy();

    // 6. Blocked WebSocket receives 403 error frame + close 1008.
    blocked.set("tainted-ws", info);
    const badWs = await connectWs(proxyPort, "tainted-ws");
    const [errFrame, closeFrame] = await badWs.waitForFrames(2);
    expect(errFrame.opcode).toBe(0x1);
    const errPayload = JSON.parse(errFrame.payload.toString("utf8"));
    expect(errPayload.status).toBe(403);
    expect(errPayload.error.code).toBe(MISMATCH_CODE);
    expect(closeFrame.opcode).toBe(0x8);
    expect(closeFrame.payload.readUInt16BE(0)).toBe(1008);
    badWs.socket.destroy();

    // 7. In-flight active WebSocket is interrupted immediately when blocked.
    const liveWs = await connectWs(proxyPort, "inflight-ws");
    liveWs.sendText("before-block");
    await liveWs.waitForFrames(1);
    blocked.set("inflight-ws", info);
    expect(proxy.blockSessions(["inflight-ws"], info)).toBe(1);
    const [, liveErr, liveClose] = await liveWs.waitForFrames(3);
    expect(JSON.parse(liveErr.payload.toString("utf8")).error.code).toBe(MISMATCH_CODE);
    expect(liveClose.opcode).toBe(0x8);
    expect(liveClose.payload.readUInt16BE(0)).toBe(1008);
    liveWs.socket.destroy();

    // 8. After manual unblock, the session works again.
    blocked.delete("tainted-http");
    const restoredRes = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      headers: { "X-Session-Id": "tainted-http" },
    });
    expect(restoredRes.status).toBe(200);
  } finally {
    await proxy.close();
    for (const s of activeSockets) s.destroy();
    upstream.closeAllConnections?.();
    await new Promise((r) => upstream.close(() => r()));
  }
});

test("sampleEvery=200 边界准确且 sampleParallel=3 真实并发派发 3 份挑战", async () => {
  const dir = tempDir();
  try {
    const configStore = new ConfigStore(dir);
    configStore.save({ mode: "on_demand", onDemandEnabled: true, sampleEvery: 200, detection: { sampleParallel: 3 } });
    const stateStore = new StateStore(dir);
    const engine = new GuardEngine({
      configStore,
      stateStore,
      fpClient: {},
      magpieClient: {},
      reviewPolicy,
      onDemandProbe: { run: async () => ({}), reconcile: async () => {} },
    });
    const activity = { targets: { "codex::acct::codex/gpt-6.3-astra": { provider: "codex", account: "acct", model: "codex/gpt-6.3-astra", count: 1, unverified: 0, lastProbe: { verdict: "trusted" } } } };
    const key = "codex::acct::codex/gpt-6.3-astra";
    const baseAt = Date.parse("2026-12-27T01:00:00Z");
    for (let i = 1; i <= 199; i++) {
      engine.scheduler.observe(activity, { key, at: new Date(baseAt + i * 1000).toISOString(), previousAt: new Date(baseAt + (i - 1) * 1000).toISOString() }, 200, []);
    }
    expect(activity.targets[key].unverified).toBe(199);
    expect(activity.targets[key].pending).toBeUndefined();
    engine.scheduler.observe(activity, { key, at: new Date(baseAt + 200000).toISOString(), previousAt: new Date(baseAt + 199000).toISOString() }, 200, []);
    expect(activity.targets[key].pending?.reasons).toEqual(["volume"]);

    // Verify LocalFingerprintDetector dispatches 3 samples concurrently when sampleParallel=3.
    const det = new LocalFingerprintDetector({ getConfig: () => configStore.get(), dataDir: dir });
    const started = [];
    const release = Promise.withResolvers();
    let maxInFlight = 0;
    let inFlight = 0;
    det.getDetector = async () => ({
      builtAt: "test",
      analyze: () => ({ decision: "scored", prediction: "gpt-6.3-astra", probability: 0.99, results: [{ model: "gpt-6.3-astra", probability: 0.99 }] }),
    });
    det.resolveApiForModel = async () => "responses";
    det.proxy.ensureStarted = async () => 12345;
    det.generateChallenges = () => [{ expected_count: 1 }, { expected_count: 2 }, { expected_count: 3 }];
    det.lookupRouteProvenance = async () => {};
    det.requestSample = async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      started.push(inFlight);
      if (started.length === 3) release.resolve();
      await release.promise;
      inFlight--;
      return { state: "complete", text: "1", raw_text: "1", count: 1, expected_count: 1, response_model: "gpt-6.3-astra", response_id: "r-" + Math.random() };
    };
    const job = await det.runSingleDetection({ model: "codex/gpt-6.3-astra", account: "codex/id-a", sampleParallel: 3, retryOnError: 0 });
    expect(maxInFlight).toBe(3);
    expect(job.state).toBe("completed");
    await det.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
