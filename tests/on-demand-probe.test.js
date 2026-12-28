import { afterEach, expect, spyOn, test } from "bun:test";
import { ConfigStore } from "../src/config.js";
import { startGuardService } from "../src/plugin.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalFingerprintDetector } from "../src/local-detector.js";
import { MagpieClient } from "../src/magpie-client.js";
import { buildNotificationContent } from "../src/notifier.js";
import { OnDemandProbe } from "../src/on-demand-probe.js";
import { StateStore } from "../src/storage.js";

const astra = "gpt-6.3-astra";
const luna = "gpt-5.6-luna";
const target = { provider: "codex", account: "demo@example.org [team-a]", model: "codex/" + astra };
const other = "demo@example.org [team-b]";
const pin = "codex/login-a";
const cleanups = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

// Exercise SDK requests and SSE parsing through the detector's scoped proxy.
// Only the reference bank's classifier is deterministic.
function gateway() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sentinel-test-"));
  const usagePath = path.join(dir, "usage.jsonl");
  fs.writeFileSync(usagePath, "");
  const logins = [{ user: target.account, on: true }];
  const routes = new Map();
  const mock = {
    logins, usagePath, dir, agent: "codex", id: "login-a",
    calls: [], writes: [], notifications: [], analyses: [], endpoints: [],
    prediction: luna, probability: 0.99,
    stateStore: new StateStore(dir),
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      mock.endpoints.push(request.method + " " + pathname);
      if (pathname === "/") return new Response(null, { headers: { "set-cookie": "test=session" } });
      if (pathname === "/api/providers") {
        const override = mock.beforeRead?.();
        if (override) return override;
        return Response.json({ providers: [{ id: "codex", account: { agent: mock.agent, logins } }] });
      }
      if (pathname === "/v1/magpie/accounts") {
        const data = logins.map(({ user, on }) => {
          const id = user === target.account ? mock.id : "login-b";
          return { kind: "account", provider: "codex", user, id, pin: "codex/" + id, label: "same", on };
        });
        return Response.json({ data });
      }
      if (pathname === "/api/login/off") {
        const body = await request.json();
        mock.writes.push(body);
        if (mock.write) return mock.write(body);
        logins.find(l => l.user === body.user).on = false;
        return Response.json({ ok: true });
      }
      if (pathname === "/v1/models") return Response.json({ data: [{ id: target.model, native_endpoints: ["/v1/responses"] }] });
      if (pathname === "/v1/magpie/quotas") return Response.json({ data: [] });
      if (pathname === "/v1/magpie/route") {
        const session = searchParams.get("session");
        return Response.json({ session, route: routes.get(session) });
      }
      if (pathname !== "/v1/responses") return new Response(null, { status: 404 });
      const session = request.headers.get("x-magpie-session");
      const account = request.headers.get("x-magpie-account");
      const body = await request.json();
      mock.calls.push({ session, account, body });
      const id = mock.calls.length;
      const response = { id: "resp-" + id, model: astra, status: "completed" };
      const row = {
        route_id: id, session, response_id: response.id, provider: "codex",
        providerAccount: account === pin ? target.account : other, req: body.model,
        model: astra, served: astra, effort: "medium", status: 200, t: new Date().toISOString(),
      };
      const route = { id, asked: body.model, model: target.model, served: astra, status: 200, done: true };
      const headers = { "content-type": "text/event-stream", "x-magpie-provider": "codex", "x-magpie-model": target.model };
      const sample = { id, response, row, route, headers, rows: [row] };
      mock.sample?.(sample);
      routes.set(session, route);
      for (const rec of sample.rows) fs.appendFileSync(usagePath, JSON.stringify(rec) + "\n");
      if (sample.error) return new Response("synthetic failure", { status: sample.error });
      const delta = Array.from({ length: sample.count ?? 350 }, (_, n) => 1 + n % 300).join(", ");
      const events = [{ type: "response.created", response }, { type: "response.output_text.delta", delta },
        { type: "response.completed", response }];
      return new Response(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join(""), { headers });
    },
  });
  const url = "http://127.0.0.1:" + server.port;
  mock.config = {
    mode: "on_demand",
    connection: { gatewayUrl: url, gatewayApiKey: "synthetic", magpieWebUrl: url, magpieWebKey: "synthetic", bankSource: dir },
    detection: { strict: true, effort: "high", serviceTier: "fast", retryOnError: 0 },
    fuse: { enabled: true, minActiveAccounts: 1, durationHours: 12 },
  };
  const getConfig = () => mock.config;
  const fpClient = new LocalFingerprintDetector({
    getConfig, dataDir: dir,
    loadDetectorImpl: async () => ({
      analyze(outputs, options) {
        mock.analyses.push({ outputs, options });
        const top = { model: mock.prediction, probability: mock.probability };
        return {
          decision: outputs.length === 3 ? "scored" : "partial",
          prediction: top.model, probability: top.probability, results: [top],
          used_outputs: outputs.length, diagnostics: outputs.map(() => ({ accepted: true })),
          evidence: { insufficient: true }, ...mock.analysis,
        };
      },
    }),
  });
  mock.loadDetector = fpClient.loadDetector;
  mock.start = (evidenceWaitMs = 0) => new OnDemandProbe({
    getConfig, fpClient, usagePath, sampleRetryDelayMs: 0, evidenceWaitMs,
    magpieClient: new MagpieClient({
      getConfig,
      async fetchImpl(url, options) {
        const response = await fetch(url, options);
        if (mock.timeout && url.endsWith("/api/login/off")) throw new DOMException("Timeout", "TimeoutError");
        return response;
      },
    }),
    stateStore: mock.stateStore,
    notifyFn: async (_, event) => { mock.notifications.push(event); return mock.notifyResults || []; },
  });
  mock.probes = mock.start();
  cleanups.push(async () => {
    await fpClient.close();
    await server.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return mock;
}

test("plugin persists active mode, schedules one verified round and records the last login result", async () => {
  const g = gateway();
  const original = process.env.MAGPIE_USAGE_LOG;
  process.env.MAGPIE_USAGE_LOG = g.usagePath;
  const detector = spyOn(LocalFingerprintDetector.prototype, "ensureDetector").mockImplementation(g.loadDetector);
  const reservation = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = reservation.port;
  await reservation.stop(true);
  let service;
  cleanups.push(async () => {
    await service?.close();
    detector.mockRestore();
    if (original === undefined) delete process.env.MAGPIE_USAGE_LOG;
    else process.env.MAGPIE_USAGE_LOG = original;
  });
  new ConfigStore(g.dir).save({ ...g.config, bank: { autoCheck: false }, targets: [{ model: target.model }] });
  async function boot() {
    service = await startGuardService({ port, dataDir: g.dir });
    const url = "http://127.0.0.1:" + port;
    const html = await (await fetch(url)).text();
    const { token } = JSON.parse(html.match(/window\.__GUARD_BOOT__=(.*?);<\/script>/)[1]);
    return async (route, body) => {
      const response = await fetch(url + "/api/" + route, {
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        method: body ? "PUT" : "GET", body: JSON.stringify(body),
      });
      expect(response.ok).toBe(true);
      return response.json();
    };
  }
  const api = await boot();
  expect((await api("config")).onDemandEnabled).toBe(false);
  expect((await api("config")).detection.lunaThreshold).toBe(99);
  await api("config", { onDemandEnabled: true, detection: { lunaThreshold: 80 } });
  g.probability = 0.8;
  await service.close();
  const restarted = await boot();
  expect((await restarted("config")).onDemandEnabled).toBe(true);
  expect((await restarted("config")).detection).toMatchObject({ lunaThreshold: 80, confidenceThreshold: 85 });
  for (let i = 0; i < 4; i++) {
    fs.appendFileSync(g.usagePath, JSON.stringify({
      provider: "codex", providerAccount: target.account, session: "client-" + i, status: 200,
      model: astra, req: target.model, t: new Date().toISOString(), rid: "business-" + i,
    }) + "\n");
  }
  const deadline = Date.now() + 5000;
  let row;
  do {
    await Bun.sleep(50);
    row = Object.values((await restarted("status")).runtime.activity.targets)[0];
  } while (!row?.lastProbe && Date.now() < deadline);
  expect(row).toMatchObject({ count: 4, lastProbe: { verdict: "luna", management: "disabled", requests: 3 } });
  expect(g.calls).toHaveLength(3);
  expect(g.writes).toEqual([{ agent: "codex", user: target.account, hours: 0 }]);
}, 10000);

test("three SDK-accepted truncated samples isolate the last login once and confirm it on disk", async () => {
  const g = gateway();
  const request = { ...target, probeId: "resume-1", reasons: ["resume", "speed"] };
  const [event, duplicate] = await Promise.all([g.probes.run(request), g.start().run(request)]);
  expect(duplicate).toEqual(event);
  expect(g.calls).toHaveLength(3);
  expect(new Set(g.calls.map(c => c.session)).size).toBe(3);
  for (const { session, account, body } of g.calls) {
    expect(session).toStartWith("fp-sentinel-");
    expect(account).toBe(pin);
    expect(body.model).toBe(target.model);
    expect(body.reasoning.effort).toBe("medium");
    expect(body.service_tier).toBeUndefined();
  }
  expect(g.analyses[0].options.strict).toBe(false);
  expect(g.analyses[0].outputs).toHaveLength(3);
  expect(event).toMatchObject({
    verdict: "luna", verified: 3, truncated: 3, requests: 3, retries: 0, reasons: request.reasons,
    management: "disabled", remaining: 0, prediction: luna, probability: 0.99,
  });
  expect(event.durationMs).toBeGreaterThanOrEqual(0);
  expect(event.readbackMs).toBeGreaterThanOrEqual(0);
  expect(g.writes).toEqual([{ agent: "codex", user: target.account, hours: 0 }]);
  expect(g.endpoints.at(-1)).toBe("GET /api/providers");
  expect(new StateStore(g.dir).state.events[0]).toMatchObject({ management: "disabled", probeId: request.probeId });
  expect(g.notifications).toHaveLength(1);
  expect(buildNotificationContent(g.notifications[0]).markdown).toContain("最后");
});

test.each([
  ["a different user with the same email", s => { s.row.providerAccount = other; }],
  ["missing account", s => { delete s.row.providerAccount; }],
  ["missing log entry", s => { s.rows = []; }],
  ["unrelated session", s => { s.row.session = "unrelated"; }],
  ["duplicate log entry", s => { s.rows.push({ ...s.row }); }],
  ["different response ID", s => { s.row.response_id = "unexpected"; }],
  ["repeated response ID", s => { s.response.id = s.row.response_id = "resp-1"; }],
  ["other provider", s => { s.row.provider = "proxy"; }],
  ["non-native request", s => { s.row.req = "group/auto"; }],
  ["other wire model", s => { s.row.wire = luna; }],
  ["other served model", s => { s.row.served = luna; }],
  ["other response model", s => { s.response.model = luna; }],
  ["header provider conflict", s => { s.headers["x-magpie-provider"] = "proxy"; }],
  ["header model conflict", s => { s.headers["x-magpie-model"] = luna; }],
  ["route ID conflict", s => { s.route.id = 42; }],
  ["route provider conflict", s => { s.route.provider = "proxy"; }],
  ["route login conflict", s => { s.route.providerAccount = other; }],
  ["route model conflict", s => { s.route.model = luna; }],
  ["route served conflict", s => { s.route.served = luna; }],
  ["route requested conflict", s => { s.route.asked = "group/auto"; }],
  ["route tries conflict", s => { s.route.tries = [{ model: luna }, { model: target.model }]; }],
  ["mismatched effort", s => { s.row.effort = "high"; }],
  ["mismatched tier", s => { s.row.tier_sent = "priority"; }],
  ["client-reported usage", s => { s.row.source = "reported"; }],
  ["ambiguous API key", s => { s.row.providerKeyId = "key"; }],
  ["usage error", s => { s.row.err_type = "agent_canceled"; }],
  ["failed usage", s => { s.row.status = 499; }],
])("a single conflict blocks isolation: %s", async (_, corrupt) => {
  const g = gateway();
  g.sample = s => { if (s.id === 2) corrupt(s); };
  const e = await g.probes.run(target);
  expect(e.verdict).toBe("unknown");
  expect(e.verified).toBeLessThan(3);
  expect(g.writes).toHaveLength(0);
  expect(g.notifications).toHaveLength(1);
});

test.each([
  ["partial", { decision: "partial" }],
  ["two accepted outputs", { used_outputs: 2 }],
  ["unaccepted output", { diagnostics: [{ accepted: true }, { accepted: false }, { accepted: true }] }],
  ["disagreement with rank one", { results: [{ model: astra, probability: 0.99 }, { model: luna, probability: 1 }] }],
  ["inconsistent confidence", { probability: null }],
  ["no ranking", { results: [] }],
])("SDK %s cannot isolate", async (_, analysis) => {
  const g = gateway();
  g.analysis = analysis;
  const e = await g.probes.run(target);
  expect(e.verdict).toBe("unknown");
  expect(e.verified).toBe(3);
  expect(e.probeUsage).toBeUndefined();
  expect(g.writes).toHaveLength(0);
});

test("trusted fixed probes carry only the measured fields from the verified attempts", async () => {
  const g = gateway();
  g.prediction = astra;
  g.config.detection.retryOnError = 1;
  g.sample = s => {
    if (s.id === 1) s.error = 429;
    Object.assign(s.row, { out: s.id * 100, flow_ms: 1200, ms: 1800, ttft_ms: 600, reasoning: 0 });
    if (s.id === 3) delete s.row.reasoning;
  };
  const result = await g.probes.run({ ...target, readOnly: true });
  expect(result.verdict).toBe("trusted");
  expect(result.probeUsage).toEqual([2, 3, 4].map(id => ({
    out: id * 100, flow_ms: 1200, ms: 1800, ttft_ms: 600, reasoning: id === 3 ? undefined : 0,
  })));
});

test("the Luna threshold is inclusive, independent of Astra and read-only for manual probes", async () => {
  const g = gateway();
  g.config.detection.lunaThreshold = 80;
  g.probability = 0.799999;
  expect((await g.probes.run(target)).verdict).toBe("unknown");
  g.probability = 0.8;
  g.prediction = astra;
  expect((await g.probes.run(target)).verdict).toBe("unknown");
  g.prediction = luna;
  const manual = await g.probes.run({ ...target, manual: true });
  expect(manual).toMatchObject({ verdict: "luna", management: "observe" });
  expect(manual.reason).toContain("80%");
  expect(g.writes).toHaveLength(0);
  expect((await g.probes.run(target)).management).toBe("disabled");
  expect(g.writes).toHaveLength(1);
});

test("raising the Luna threshold before the write prevents isolation", async () => {
  const g = gateway();
  g.config.detection.lunaThreshold = 80;
  g.probability = 0.9;
  let reads = 0;
  g.beforeRead = () => {
    if (++reads === 2) g.config.detection.lunaThreshold = 99;
  };
  const result = await g.probes.run(target);
  expect(reads).toBe(2);
  expect(result.verdict).toBe("skipped");
  expect(g.writes).toHaveLength(0);
});

test("invalid Luna percentages preserve the configured value on partial saves", () => {
  const g = gateway();
  const store = new ConfigStore(g.dir);
  store.save({ detection: { lunaThreshold: 80 } });
  for (const lunaThreshold of [null, "", "0.8", 0, 0.8, 101, Infinity, -1]) {
    expect(store.save({ detection: { lunaThreshold } }).detection.lunaThreshold).toBe(80);
  }
});

test.each([0.989999, 1.001, null, undefined, NaN, Infinity, "0.99"])("rejects probability %s", async probability => {
  const g = gateway();
  g.probability = probability;
  const e = await g.probes.run(target);
  expect(e.verdict).toBe("unknown");
  expect(g.writes).toHaveLength(0);
});

test.each([401, 429])("HTTP %i leaves two samples and reports the failure without writing", async status => {
  const g = gateway();
  g.sample = s => { if (s.id === 2) s.error = status; };
  const e = await g.probes.run(target);
  expect(e).toMatchObject({ decision: "partial", verdict: "unknown", successful: 2, failed: 1, requests: 3 });
  expect(e.reason).toContain(String(status));
  expect(g.notifications).toHaveLength(1);
  expect(g.writes).toHaveLength(0);
});

test("failed attempts are counted separately and only the final answers are verified", async () => {
  const g = gateway();
  g.config.detection.retryOnError = 1;
  g.config.detection.sampleParallel = 3;
  g.sample = s => {
    if (s.id === 1) s.error = 429;
    if (s.id === 2) delete s.row.session;
    if (s.id === 3) delete s.row.response_id;
  };
  const event = await g.probes.run(target);
  expect(event).toMatchObject({ verdict: "luna", verified: 3, requests: 4, successful: 3, failed: 1, retries: 1 });
  expect(new Set(g.calls.map(c => c.session)).size).toBe(4);
  expect(g.writes).toHaveLength(1);
});

test("advisory business reasons alone, different candidates and other targets cannot write", async () => {
  const g = gateway();
  for (const change of [{ provider: "relay" }, { model: astra }, { model: "codex/" + luna }, { account: "" }]) {
    expect((await g.probes.run({ ...target, ...change })).requests).toBe(0);
  }
  for (const change of [{ accountId: "stale" }, { account: "demo@example.org" }, { account: "same" }]) {
    expect((await g.probes.run({ ...target, ...change })).requests).toBe(0);
  }
  g.prediction = "gpt-5.6-luna-preview";
  const event = await g.probes.run({ ...target, reasons: ["speed", "reasoning", "served"] });
  expect(event.verdict).toBe("unknown");
  expect(g.writes).toHaveLength(0);
  expect(g.calls).toHaveLength(3);
});

test("healthy → partial → Luna → Luna → other healthy; manual re-test keeps isolation", async () => {
  const g = gateway();
  g.logins.push({ user: other, on: true });
  g.prediction = astra;
  const healthy = await g.probes.run(target);
  expect(healthy.verdict).toBe("trusted");
  g.prediction = luna;
  g.sample = s => { if (s.id === 4) s.error = 429; };
  expect((await g.probes.run(target)).decision).toBe("partial");
  const isolated = await g.probes.run(target);
  expect(isolated).toMatchObject({ management: "disabled", remaining: 1, lastTrustedAt: healthy.scoredAt });
  expect((await g.probes.run(target)).requests).toBe(0);
  g.prediction = astra;
  expect((await g.probes.run({ ...target, account: other })).verdict).toBe("trusted");
  expect((await g.probes.run({ ...target, manual: true })).verdict).toBe("trusted");
  expect(g.logins[0].on).toBe(false);
  expect(g.endpoints).not.toContain("POST /api/login/on");
  expect(g.calls).toHaveLength(15);
  expect(g.writes).toHaveLength(1);
  expect(g.notifications).toHaveLength(2);
  expect(buildNotificationContent(g.notifications.at(-1)).markdown).toContain(healthy.scoredAt);
});

test("observe-only runs, manual re-tests and superseded jobs never write", async () => {
  const g = gateway();
  expect((await g.probes.run({ ...target, manual: true })).management).toBe("observe");
  expect((await g.probes.run({ ...target, readOnly: true })).management).toBe("observe");
  let current = true;
  g.beforeRead = () => { if (g.calls.length === 9) current = false; };
  const stale = await g.probes.run({ ...target, isCurrent: () => current });
  expect(stale.verdict).toBe("skipped");
  g.config.fuse.enabled = false;
  expect((await g.probes.run(target)).management).toBe("observe");
  expect(g.writes).toHaveLength(0);
});

test.each([
  ["agent", g => { g.agent = "changed"; }, "identity_changed"],
  ["stable ID", g => { g.id = "changed"; }, "identity_changed"],
  ["full user", g => { g.logins[0].user = other; }, "identity_changed"],
  ["duplicate identity", g => { g.logins.push({ ...g.logins[0] }); }, "identity_changed"],
  ["concurrent manual stop", g => { g.logins[0].on = false; }, "already_off"],
])("pre-write recheck catches %s", async (_, change, expected) => {
  const g = gateway();
  g.sample = s => { if (s.id === 3) change(g); };
  const e = await g.probes.run(target);
  expect(e.management).toBe(expected);
  expect(g.writes).toHaveLength(0);
});

test("a re-ordered list still selects the exact user; racing jobs serialize", async () => {
  const g = gateway();
  g.logins.push({ user: other, on: true });
  g.sample = s => { if (s.id === 3) g.logins.reverse(); };
  const results = await Promise.all([g.probes.run(target), g.probes.run(target)]);
  expect(results.map(r => r.management)).toEqual(["disabled", "none"]);
  expect(g.calls).toHaveLength(3);
  expect(g.writes).toHaveLength(1);
  expect(g.logins).toEqual([{ user: other, on: true }, { user: target.account, on: false }]);
});

test("a timeout after applying the write succeeds only after the same login is read back", async () => {
  const g = gateway();
  g.timeout = true;
  const e = await g.probes.run(target);
  expect(e).toMatchObject({ write: "unknown", management: "disabled" });
  expect(g.writes).toHaveLength(1);
  expect(g.endpoints.at(-1)).toBe("GET /api/providers");
});

test("a last-login refusal is reported even though the isolation policy permits an empty pool", async () => {
  const g = gateway();
  g.logins[0].active = true;
  g.write = () => Response.json({ error: "only codex account in use" }, { status: 400 });
  const input = { ...target, probeId: "last" };
  const event = await g.probes.run(input);
  expect(event).toMatchObject({ write: "HTTP 400", management: "still_on", remaining: 0 });
  await g.probes.run(input);
  expect(g.writes).toHaveLength(1);
  expect(g.notifications).toHaveLength(1);
  const message = buildNotificationContent(g.notifications[0]).markdown;
  expect(message).toContain("HTTP 400");
  expect(message).toContain("最后一个可用账号仍处于启用状态");
  expect(message).not.toContain("已停用");
});

test("an active login can be paused while on stays true and must not earn a disable receipt", async () => {
  const g = gateway();
  g.logins.push({ user: other, on: true });
  g.logins[0].active = true;
  g.write = () => {
    g.logins[0].paused = true;
    return Response.json({ ok: true });
  };
  const event = await g.probes.run(target);
  expect(event.management).toBe("paused");
  expect(event.detail).toContain("暂停路由");
  expect(Object.values(new StateStore(g.dir).state.onDemandProbes)[0].receipt).toBeUndefined();
  expect((await g.probes.run(target)).requests).toBe(0);
  expect(g.writes).toHaveLength(1);
});

test.each(["directory", "login"])("a different agent in the %s blocks sampling and management", async kind => {
  const g = gateway();
  if (kind === "directory") g.agent = "other-agent";
  else g.logins[0].agent = "other-agent";
  expect((await g.probes.run(target)).verdict).toBe("unknown");
  expect(g.calls).toHaveLength(0);
  expect(g.writes).toHaveLength(0);
});

test.each([200, 401, 500])("POST %i with the login still on cannot report success or retry blindly", async status => {
  const g = gateway();
  g.write = () => Response.json({ ok: status === 200 }, { status });
  const input = { ...target, probeId: "on" };
  expect((await g.probes.run(input)).management).toBe("still_on");
  g.stateStore = new StateStore(g.dir);
  expect((await g.start().run(input)).management).toBe("still_on");
  expect(g.notifications).toHaveLength(1);
  expect(g.writes).toHaveLength(1);
  expect(g.calls).toHaveLength(3);
});

test.each(["missing on", "replaced ID", "different login"])("readback rejects %s", async change => {
  const g = gateway();
  g.write = () => {
    g.logins[0].on = false;
    if (change === "missing on") delete g.logins[0].on;
    if (change === "replaced ID") g.id = "different";
    if (change === "different login") g.logins[0].user = other;
    return Response.json({ ok: true });
  };
  expect((await g.probes.run(target)).management).toBe("identity_changed");
  expect(g.writes).toHaveLength(1);
  expect(g.notifications).toHaveLength(1);
});

test.each([true, false])("interrupted write: restart reconciles on=%s without another POST", async on => {
  const g = gateway();
  let atWrite;
  g.write = () => {
    atWrite = fs.readFileSync(g.stateStore.filePath, "utf8");
    g.logins[0].on = on;
    return Response.json({});
  };
  const input = { ...target, probeId: "interrupted" };
  await g.probes.run(input);
  fs.writeFileSync(g.stateStore.filePath, atWrite);
  g.notifications.length = 0;
  g.stateStore = new StateStore(g.dir);
  const restarted = g.start();
  const [resolved] = await restarted.reconcile();
  expect(resolved).toMatchObject({ probeId: "interrupted", management: on ? "still_on" : "disabled" });
  expect(await restarted.reconcile()).toHaveLength(0);
  expect((await restarted.run(input)).management).toBe(resolved.management);
  expect(g.notifications).toHaveLength(1);
  expect(g.writes).toHaveLength(1);
  expect(g.calls).toHaveLength(3);
});

test("failed readback persists across restarts and alerts once per outcome", async () => {
  const g = gateway();
  g.beforeRead = () => g.writes.length ? new Response(null, { status: 503 }) : null;
  const input = { ...target, probeId: "pending" };
  expect((await g.probes.run(input)).management).toBe("unknown");
  g.stateStore = new StateStore(g.dir);
  const restarted = g.start();
  expect((await restarted.reconcile())[0].management).toBe("unknown");
  expect((await restarted.run(input)).management).toBe("unknown");
  expect(g.notifications).toHaveLength(1);
  g.beforeRead = null;
  const [resolved] = await restarted.reconcile();
  expect(resolved.management).toBe("disabled");
  expect(resolved).not.toHaveProperty("reported");
  expect(await restarted.reconcile()).toHaveLength(0);
  expect(g.notifications).toHaveLength(2);
  expect(g.calls).toHaveLength(3);
  expect(g.writes).toHaveLength(1);
});

test("a failed intent save cannot result in an in-memory phantom write", async () => {
  const g = gateway();
  const save = g.stateStore.save.bind(g.stateStore);
  g.stateStore.save = () => { throw new Error("disk full"); };
  await expect(g.probes.run(target)).rejects.toThrow("disk full");
  g.stateStore.save = save;
  expect(g.writes).toHaveLength(0);
  expect(await g.probes.reconcile()).toHaveLength(0);
});

test("changing connections during sampling invalidates the generation", async () => {
  const g = gateway();
  g.sample = sample => {
    if (sample.id === 3) g.config.connection.magpieWebKey = "new";
  };
  expect((await g.probes.run(target)).verdict).toBe("skipped");
  expect(g.writes).toHaveLength(0);
});

test("two unrelated login pins have independent evidence and outcomes", async () => {
  const g = gateway();
  g.logins.push({ user: other, on: true });
  g.sample = s => {
    if (s.row.providerAccount === other) s.row.providerAccount = target.account;
  };
  const [first, second] = await Promise.all([
    g.probes.run(target), g.probes.run({ ...target, account: other }),
  ]);
  expect(first.management).toBe("disabled");
  expect(second.verdict).toBe("unknown");
  expect(g.calls).toHaveLength(6);
  expect(g.writes).toEqual([{ user: target.account, agent: "codex", hours: 0 }]);
});

test("a complete sample and a delayed log flush can verify without more model calls", async () => {
  const g = gateway();
  g.sample = s => {
    if (s.id !== 3) return;
    s.count = 250;
    s.rows = [];
    setTimeout(() => fs.appendFileSync(g.usagePath, JSON.stringify(s.row) + "\n"), 25);
  };
  const e = await g.start(500).run(target);
  expect(e).toMatchObject({ management: "disabled", truncated: 2, requests: 3 });
});

test("a redirect must not replay the management POST", async () => {
  const g = gateway();
  g.write = () => new Response(null, { status: 307, headers: { location: "/api/login/off" } });
  const e = await g.probes.run(target);
  expect(e.management).toBe("still_on");
  expect(g.writes).toHaveLength(1);
});

test("the same generation cannot re-disable a manually restored account after event history is cleared", async () => {
  const g = gateway();
  const input = { ...target, probeId: "prior" };
  await g.probes.run(input);
  g.logins[0].on = true;
  g.stateStore.state.events = [];
  g.stateStore.save();
  g.stateStore = new StateStore(g.dir);
  await g.start().run(input);
  expect(g.logins[0].on).toBe(true);
  expect(g.calls).toHaveLength(3);
  expect(g.writes).toHaveLength(1);
  expect(g.notifications).toHaveLength(1);
});

test("the alert describes unverified evidence and records notification failure without repeating the action", async () => {
  const g = gateway();
  g.sample = s => { s.rows = []; };
  g.notifyResults = [{ channel: "webhook", ok: false, error: "temporary" }];
  const input = { ...target, probeId: "missing" };
  await g.probes.run(input);
  await g.probes.run(input);
  expect(g.notifications).toHaveLength(1);
  const alert = buildNotificationContent(g.notifications[0]).markdown;
  expect(alert).not.toContain("降智");
  expect(alert).toContain("0/3");
  expect(new StateStore(g.dir).state.events[0].notifyFailed).toBe(true);
  expect(g.writes).toHaveLength(0);
});

test("legacy mode cannot start or finish an automatic on-demand action", async () => {
  const g = gateway();
  g.config.mode = "legacy";
  expect((await g.probes.run(target)).requests).toBe(0);
  g.config.mode = "on_demand";
  g.sample = s => { if (s.id === 3) g.config.mode = "legacy"; };
  expect((await g.probes.run(target)).verdict).toBe("skipped");
  expect(g.writes).toHaveLength(0);
});

test("a failed receipt save leaves an intent for read-only recovery", async () => {
  const g = gateway();
  const save = g.stateStore.save.bind(g.stateStore);
  g.stateStore.save = () => {
    if (g.writes.length) throw new Error("disk full");
    save();
  };
  await expect(g.probes.run(target)).rejects.toThrow("disk full");
  g.stateStore.save = save;
  const [result] = await g.probes.reconcile();
  expect(result.management).toBe("disabled");
  expect(g.writes).toHaveLength(1);
  expect(g.stateStore.state.events).toHaveLength(1);
});
