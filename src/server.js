import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT, MASKED_PLACEHOLDER, sanitizeConfigForUI } from "./config.js";
import { NOTIFICATION_CHANNELS, testNotificationChannel } from "./notifier.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "ui");
const PKG_PATH = path.resolve(__dirname, "..", "package.json");
const MAX_SSE_CLIENTS = 12;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

function getPkgVersion() {
  try {
    return JSON.parse(fs.readFileSync(PKG_PATH, "utf8")).version || "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function readJsonBody(req, maxBytes = 128 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function sanitizeThemeParam(v) {
  return v === "dark" || v === "light" ? v : "";
}

function sanitizeLangParam(v) {
  const s = String(v || "").trim();
  return /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(s) ? s : "";
}

function isAllowedOrigin(origin, allowedOrigins) {
  if (!origin || origin === "null") return true;
  try {
    const u = new URL(origin);
    if (!["http:", "https:"].includes(u.protocol)) return false;
    const host = u.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || allowedOrigins.has(u.origin);
  } catch {
    return false;
  }
}

function buildCsp(port, uiOrigin) {
  const sources = [`'self'`, `http://127.0.0.1:${port}`, `http://localhost:${port}`];
  if (uiOrigin) {
    try {
      const u = new URL(uiOrigin);
      if (["http:", "https:"].includes(u.protocol)) sources.push(u.origin);
    } catch {
      // ignore
    }
  }
  const src = [...new Set(sources)].join(" ");
  return [
    `default-src ${src}`,
    `script-src ${src} 'unsafe-inline'`,
    `style-src ${src} 'unsafe-inline'`,
    `img-src ${src} data:`,
    `connect-src ${src}`,
    `font-src ${src} data:`,
  ].join("; ");
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

export async function startGuardServer({
  port = DEFAULT_PORT,
  configStore,
  stateStore,
  fpClient,
  magpieClient,
  engine,
}) {
  const version = getPkgVersion();
  const token = crypto.randomBytes(32).toString("hex");
  const sseClients = new Set();
  const knownUiOrigins = new Set();

  const onEngineUpdate = (evt) => {
    const msg = `data: ${JSON.stringify({ type: "update", reason: evt.reason, runtime: engine.getRuntimeSnapshot() })}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  };
  engine.on("update", onEngineUpdate);

  const server = http.createServer(async (req, res) => {
    const corsHeaders = { Vary: "Origin" };
    try {
      const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const pathname = url.pathname;
      const origin = req.headers.origin;
      if (origin && isAllowedOrigin(origin, knownUiOrigins)) {
        corsHeaders["Access-Control-Allow-Origin"] = origin;
        corsHeaders["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
        corsHeaders["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS";
        if (origin === "null" && pathname.startsWith("/api/")) {
          corsHeaders["Access-Control-Allow-Credentials"] = "true";
        }
      }

      if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }

      if (pathname === "/_guard/health" && req.method === "GET") {
        sendJson(res, 200, { ok: true, app: "magpie-fingerprint-sentinel", protocol: 1, version, port }, corsHeaders);
        return;
      }

      if ((pathname === "/" || pathname === "/index.html") && req.method === "GET") {
        const uiOrigin = url.searchParams.get("uiOrigin") || "";
        if (uiOrigin) {
          try {
            const u = new URL(uiOrigin);
            if (["http:", "https:"].includes(u.protocol)) knownUiOrigins.add(u.origin);
          } catch {
            // ignore
          }
        }
        const theme = sanitizeThemeParam(url.searchParams.get("theme") || "");
        const lang = sanitizeLangParam(url.searchParams.get("lang") || "");
        const rawHtml = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");
        const bootScript = `<script>window.__GUARD_BOOT__=${safeJsonForScript({ token, version, theme, lang })};</script>`;
        const html = rawHtml.replace("__GUARD_VERSION__", `v${version}`).replace("</head>", `${bootScript}</head>`);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": buildCsp(port, uiOrigin),
          ...corsHeaders,
        });
        res.end(html);
        return;
      }

      if (req.method === "GET" && /^\/[a-zA-Z0-9._-]+$/.test(pathname)) {
        const name = pathname.slice(1);
        const filePath = path.join(UI_DIR, name);
        if (filePath.startsWith(UI_DIR + path.sep) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(name).toLowerCase();
          res.writeHead(200, {
            "Content-Type": MIME[ext] || "application/octet-stream",
            "Cache-Control": "no-store",
            ...corsHeaders,
          });
          res.end(fs.readFileSync(filePath));
          return;
        }
      }

      if (pathname.startsWith("/api/")) {
        const authHeader = String(req.headers.authorization || "");
        // Sandboxed frames have an opaque origin. Their preflight carries no
        // login cookie, so accept a simple POST with the same token in its body.
        const framed = origin === "null" && req.method === "POST" && !authHeader &&
          req.headers["content-type"]?.split(";")[0] === "text/plain";
        const frame = framed ? await readJsonBody(req) : null;
        const method = framed ? frame?.method : req.method;
        const readBody = async () => framed ? frame?.body : readJsonBody(req);
        let provided = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        if (framed) provided = frame?.token;
        if (!authHeader && pathname === "/api/events") provided = url.searchParams.get("token");
        if (typeof provided !== "string" || !timingSafeEqualStr(provided, token)) {
          sendJson(res, 401, { error: "Unauthorized" }, corsHeaders);
          return;
        }

        if (pathname === "/api/events" && req.method === "GET") {
          while (sseClients.size >= MAX_SSE_CLIENTS) {
            const oldest = sseClients.values().next().value;
            if (!oldest) break;
            sseClients.delete(oldest);
            try {
              oldest.end();
            } catch {
              // ignore
            }
          }
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store",
            Connection: "keep-alive",
            ...corsHeaders,
          });
          res.write(`data: ${JSON.stringify({ type: "hello", runtime: engine.getRuntimeSnapshot() })}\n\n`);
          sseClients.add(res);
          const ping = setInterval(() => {
            try {
              res.write(": ping\n\n");
            } catch {
              clearInterval(ping);
              sseClients.delete(res);
            }
          }, 25000);
          if (typeof ping.unref === "function") ping.unref();
          req.on("close", () => {
            clearInterval(ping);
            sseClients.delete(res);
          });
          return;
        }

        if (pathname === "/api/bootstrap" && method === "GET") {
          const [detectorHealth, magpieHealth, subProviders, catalog] = await Promise.all([
            fpClient.checkHealth(),
            magpieClient.checkHealth(),
            magpieClient.getSubscriptionProviders().catch(() => []),
            fpClient.getModelsAndAccounts().catch(() => ({ models: [] })),
          ]);
          sendJson(
            res,
            200,
            {
              version,
              config: sanitizeConfigForUI(configStore.get()),
              runtime: engine.getRuntimeSnapshot(),
              health: { detector: detectorHealth, magpie: magpieHealth },
              catalog: {
                subscriptionProviders: subProviders,
                models: Array.isArray(catalog?.models) ? catalog.models : [],
              },
            },
            corsHeaders,
          );
          return;
        }

        if (pathname === "/api/status" && method === "GET") {
          sendJson(res, 200, { runtime: engine.getRuntimeSnapshot() }, corsHeaders);
          return;
        }

        if (pathname === "/api/config" && method === "GET") {
          sendJson(res, 200, sanitizeConfigForUI(configStore.get()), corsHeaders);
          return;
        }

        if (pathname === "/api/config" && method === "PUT") {
          const prevConn = configStore.get()?.connection || {};
          const saved = configStore.save(await readBody());
          const nextConn = saved.connection || {};
          const gatewayChanged = prevConn.gatewayUrl !== nextConn.gatewayUrl || prevConn.gatewayApiKey !== nextConn.gatewayApiKey;
          const bankSourceChanged = prevConn.bankSource !== nextConn.bankSource;
          if (gatewayChanged || bankSourceChanged) {
            fpClient.invalidateCaches?.({ clearDetector: bankSourceChanged });
          }
          if (engine.sessionGuard) {
            await engine.sessionGuard.configure(saved.sessionGuard).catch((err) => {
              console.warn(`[fingerprint-sentinel] Session guard configure error: ${err?.message || err}`);
            });
          }
          engine.rescheduleAll();
          sendJson(res, 200, { ok: true, config: sanitizeConfigForUI(saved), nextPatrolAt: engine.nextPatrolAt }, corsHeaders);
          return;
        }

        if (pathname === "/api/sessions/blocked" && method === "GET") {
          const sessions = Object.values(stateStore.state.blockedSessions || {})
            .sort((a, b) => Date.parse(b.blockedAt || "") - Date.parse(a.blockedAt || ""));
          sendJson(res, 200, {
            sessions,
            guard: engine.sessionGuard
              ? { ...engine.sessionGuard.getStatus(configStore.get().sessionGuard), blockedCount: sessions.length }
              : { enabled: false, listening: false, blockedCount: sessions.length },
          }, corsHeaders);
          return;
        }

        if (pathname === "/api/sessions/unblock" && method === "POST") {
          const body = await readBody();
          if (!body?.all && (!body?.session || typeof body.session !== "string")) {
            sendJson(res, 400, { error: "缺少 session 参数" }, corsHeaders);
            return;
          }
          sendJson(res, 200, engine.unblockSessions({ session: body.session, all: body.all === true }), corsHeaders);
          return;
        }

        if (pathname === "/api/digest/send" && method === "POST") {
          sendJson(res, 200, await engine.sendDailyDigest({ trigger: "manual" }), corsHeaders);
          return;
        }

        if (pathname === "/api/speed-watch/scan" && method === "POST") {
          sendJson(res, 200, { ok: true, ...(await engine.runSpeedWatchScan()) }, corsHeaders);
          return;
        }

        if (pathname === "/api/proxy-risk/dismiss" && method === "POST") {
          engine.dismissProxyRisk(String((await readBody())?.provider || ""));
          sendJson(res, 200, { ok: true }, corsHeaders);
          return;
        }

        if (pathname === "/api/bank/check" && method === "POST") {
          const body = await readBody().catch(() => ({}));
          if (typeof fpClient?.checkBankUpdate !== "function") {
            sendJson(res, 400, { error: "当前检测后端不支持手动更新指纹库" }, corsHeaders);
            return;
          }
          const result = await fpClient.checkBankUpdate({
            apply: body?.apply !== false,
            forceDownload: Boolean(body?.forceDownload),
          });
          if (result?.updated) {
            stateStore.addEvent({
              type: "bank_updated",
              level: "info",
              title: `模型指纹库已更新（${result.modelCount || "?"} 个模型）`,
              detail: `构建时间：${result.builtAt || "-"} · 来源：${result.source || "-"}`,
            });
            engine.emitUpdate("bank_updated");
          }
          sendJson(res, 200, { ...result, bank: fpClient.getBankStatus?.() || null }, corsHeaders);
          return;
        }

        if (pathname === "/api/patrol/run" && method === "POST") {
          if (engine.runningTask && engine.runningTask.type !== "on_demand_probe") {
            sendJson(res, 409, { error: "当前已有巡检或复测任务正在执行中，请稍候" }, corsHeaders);
            return;
          }
          const fpHealth = await fpClient.checkHealth();
          if (!fpHealth?.ok) {
            sendJson(res, 503, { error: fpHealth?.error || "无法连接 Magpie 本地网关，请检查网关状态" }, corsHeaders);
            return;
          }
          engine.runPatrol({ trigger: "manual" }).catch((e) => console.warn(`[fingerprint-sentinel] Manual patrol error: ${e?.message || e}`));
          sendJson(res, 202, { ok: true, started: true }, corsHeaders);
          return;
        }

        if (pathname === "/api/patrol/cancel" && method === "POST") {
          sendJson(res, 200, { ok: true, cancelled: engine.cancelRunning() }, corsHeaders);
          return;
        }

        if (pathname === "/api/probe" && method === "POST") {
          const body = await readBody();
          if (!body?.model || typeof body.model !== "string" || !body.model.trim()) {
            sendJson(res, 400, { error: "缺少 model 参数" }, corsHeaders);
            return;
          }
          if (engine.runningTask && engine.runningTask.type !== "on_demand_probe") {
            sendJson(res, 409, { error: "当前已有任务正在执行中，请稍候" }, corsHeaders);
            return;
          }
          const fpHealth = await fpClient.checkHealth();
          if (!fpHealth?.ok) {
            sendJson(res, 503, { error: fpHealth?.error || "无法连接 Magpie 本地网关，请检查网关状态" }, corsHeaders);
            return;
          }
          engine
            .runProbeOnly({
              model: body.model.trim(),
              account: body.account ? String(body.account).trim() : "",
              api: body.api ? String(body.api).trim() : "auto",
            })
            .catch((e) => console.warn(`[fingerprint-sentinel] Quick probe error: ${e?.message || e}`));
          sendJson(res, 202, { ok: true, started: true }, corsHeaders);
          return;
        }

        if (pathname === "/api/probe/clear" && method === "POST") {
          engine.clearLastProbe();
          sendJson(res, 200, { ok: true }, corsHeaders);
          return;
        }

        if (pathname === "/api/check-one" && method === "POST") {
          const body = await readBody();
          if (!body?.model) {
            sendJson(res, 400, { error: "缺少 model 参数" }, corsHeaders);
            return;
          }
          if (engine.runningTask && engine.runningTask.type !== "on_demand_probe") {
            sendJson(res, 409, { error: "当前已有任务正在执行中，请稍候" }, corsHeaders);
            return;
          }
          const fpHealth = await fpClient.checkHealth();
          if (!fpHealth?.ok) {
            sendJson(res, 503, { error: fpHealth?.error || "无法连接 Magpie 本地网关，请检查网关状态" }, corsHeaders);
            return;
          }
          const provider = body.provider || (String(body.model).includes("/") ? String(body.model).split("/")[0] : "");
          engine
            .runSingleCheckNow({ provider, account: body.account || "", model: String(body.model), allowFuse: body.allowFuse !== false })
            .catch((e) => console.warn(`[fingerprint-sentinel] Single check error: ${e?.message || e}`));
          sendJson(res, 202, { ok: true, started: true }, corsHeaders);
          return;
        }

        if (pathname === "/api/accounts/restore" && method === "POST") {
          const body = await readBody();
          if (!body?.provider || !body?.account) {
            sendJson(res, 400, { error: "缺少 provider 或 account 参数" }, corsHeaders);
            return;
          }
          sendJson(
            res,
            200,
            await engine.restoreAccount({
              provider: String(body.provider),
              agent: body.agent ? String(body.agent) : undefined,
              account: String(body.account),
            }),
            corsHeaders,
          );
          return;
        }

        if (pathname === "/api/accounts/pause" && method === "POST") {
          const body = await readBody();
          if (!body?.provider || !body?.account) {
            sendJson(res, 400, { error: "缺少 provider 或 account 参数" }, corsHeaders);
            return;
          }
          sendJson(
            res,
            200,
            await engine.pauseAccountManual({
              provider: String(body.provider),
              agent: body.agent ? String(body.agent) : undefined,
              account: String(body.account),
              hours: Number(body.hours || 0),
            }),
            corsHeaders,
          );
          return;
        }

        if (pathname === "/api/notify/test" && method === "POST") {
          const body = await readBody();
          const channel = String(body?.channel || "");
          if (!NOTIFICATION_CHANNELS.includes(channel)) {
            sendJson(res, 400, { error: `未知的通知渠道: ${channel}` }, corsHeaders);
            return;
          }
          const savedNotif = configStore.get().notifications;
          const draft = body?.notifications?.[channel];
          const mergedCfg = draft && typeof draft === "object"
            ? {
                ...savedNotif,
                [channel]: {
                  ...(savedNotif[channel] || {}),
                  ...Object.fromEntries(Object.entries(draft).filter(([, v]) => v !== MASKED_PLACEHOLDER)),
                },
              }
            : savedNotif;

          const result = await testNotificationChannel(mergedCfg, channel);
          stateStore.addEvent({ type: "notify_test", level: "info", title: `测试推送成功（${channel}）` });
          sendJson(res, 200, result, corsHeaders);
          return;
        }

        if (pathname === "/api/events/clear" && method === "POST") {
          stateStore.state.events = [];
          stateStore.save();
          engine.emitUpdate("events_cleared");
          sendJson(res, 200, { ok: true }, corsHeaders);
          return;
        }

        sendJson(res, 404, { error: "Not found" }, corsHeaders);
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
    } catch (err) {
      sendJson(res, Number(err?.status) || 500, { error: err?.message || String(err) }, corsHeaders);
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  return {
    port: typeof addr === "object" && addr ? addr.port : port,
    token,
    server,
    async close() {
      engine.off("update", onEngineUpdate);
      for (const r of sseClients) {
        try {
          r.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
