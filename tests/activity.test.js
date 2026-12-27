import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigStore } from "../src/config.js";
import { GuardEngine } from "../src/engine.js";
import { LocalFingerprintDetector } from "../src/local-detector.js";
import { startGuardService } from "../src/plugin.js";
import { StateStore } from "../src/storage.js";

const account = "sample@example.org";
const model = "codex/gpt-6.3-astra";
const target = { provider: "codex", model, accountScope: "selected", accounts: [account] };
const key = "codex::" + account + "::" + model;
const item = { provider: "codex", model, account, rule: target };
const originalLog = process.env.MAGPIE_USAGE_LOG;
let dir, log, engine, calls, providers;

function usage(overrides = {}) {
  return {
    t: new Date(Date.now() - 1250).toISOString(), ms: 1250, flow_ms: 800, ttft_ms: 380,
    agent: "codex", provider: "codex", providerAccount: account, session: "demo-conversation",
    req: model, model: "gpt-6.3-astra", served: "gpt-6.3-astra", effort: "medium",
    status: 200, in: 220, out: 50, reasoning: 0, route_id: 17, response_id: "resp_" + crypto.randomUUID(),
    ...overrides,
  };
}

function append(...rows) {
  fs.appendFileSync(log, rows.map((row) => JSON.stringify(row) + "\n").join(""));
}

function createEngine() {
  return new GuardEngine({
    configStore: new ConfigStore(dir),
    stateStore: new StateStore(dir),
    fpClient: {
      async runSingleDetection() {
        calls++;
        return { state: "completed", results: [{ state: "completed", analysis: {
          decision: "scored", prediction: "other", results: [{ model: "other", probability: 0.99 }],
        } }] };
      },
    },
    magpieClient: {
      getSubscriptionProviders: async () => providers,
      disableAccount: async () => { calls++; },
    },
    scanSpeedFn: () => ({ anomalies: [{ ...item, modelBase: "gpt-6.3-astra" }] }),
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sentinel-activity-"));
  log = path.join(dir, "usage.jsonl");
  process.env.MAGPIE_USAGE_LOG = log;
  fs.writeFileSync(log, "");
  providers = [{ id: "codex", agent: "codex", accounts: [{ user: account, enabled: true }] }];
  calls = 0;
  new ConfigStore(dir).save({ mode: "on_demand", targets: [target], bank: { autoCheck: false } });
  engine = createEngine();
});

afterEach(() => {
  engine.stop();
  jest.useRealTimers();
  jest.restoreAllMocks();
  if (originalLog === undefined) delete process.env.MAGPIE_USAGE_LOG;
  else process.env.MAGPIE_USAGE_LOG = originalLog;
  fs.rmSync(dir, { recursive: true, force: true });
});

test("按需只记录已配置账号的成功业务，按实际落点归属，保留模型漂移和零推理字段", async () => {
  append(usage());
  engine.rescheduleAll();
  const first = usage({ req: "group/demo", session_account: "other", served: "another-model" });
  append(first, first, usage({ req: "gpt-6.3-astra", tries: 2 }),
    usage({ session: "fp-sentinel-123" }), usage({ session: "fp-guard-456" }),
    usage({ native_session: "fp-sentinel-retry" }), usage({ source: "probe" }),
    usage({ kind: "thread_title" }), usage({ kind: "cache_keepalive" }), usage({ source: "reported" }),
    usage({ handed_on: true }), usage({ status: 429 }), usage({ err: "failed" }),
    usage({ provider: "relay" }), usage({ providerAccount: "" }), usage({ providerAccount: "sample" }),
    usage({ model: "unconfigured", req: "codex/unconfigured" }));
  providers[0].accounts.push({ user: "another@example.org", enabled: true });
  append(usage({ providerAccount: "another@example.org" }));
  const events = await engine.scanActivity();
  expect(events).toHaveLength(2);
  expect(events[0]).toMatchObject({ key, account, model, previousAt: null, usage: { reasoning: 0, served: "another-model" } });
  expect(events[1].previousAt).toBe(events[0].at);
  providers[0].accounts.push({ user: account, enabled: true });
  append(usage());
  await engine.scanActivity();
  const view = engine.getRuntimeSnapshot().activity;
  expect(view.targets[key]).toMatchObject({ count: 2, lastActivityAt: events[1].at });
  expect(view.skipped).toMatchObject({ probe: 4, auxiliary: 3, duplicate: 1, account_missing: 1, account_unknown: 1, account_ambiguous: 1 });
  expect(view.lastSkip.reason).toBe("account_ambiguous");
  expect(JSON.stringify(view)).not.toContain(first.response_id);
  expect(calls).toBe(0);
});

test("字节游标在半行重启、重复、轮转、截断及积压期间保持幂等", async () => {
  fs.writeFileSync(log, '{"old":');
  engine.rescheduleAll();
  const row = usage({ session: "中文会话", response_id: undefined, rid: "req_demo" });
  const line = Buffer.from(JSON.stringify(row) + "\n");
  const cut = line.indexOf("中文") + 1;
  fs.appendFileSync(log, "1}\n");
  fs.appendFileSync(log, line.subarray(0, cut));
  await engine.scanActivity();
  expect(new StateStore(dir).state.activity.cursor.offset).toBe(Buffer.byteLength('{"old":1}\n'));
  engine.stop();
  engine = createEngine();
  fs.appendFileSync(log, line.subarray(cut));
  expect(await engine.scanActivity()).toHaveLength(1);
  engine.stop();
  engine = createEngine();
  append(row);
  expect(await engine.scanActivity()).toEqual([]);
  fs.renameSync(log, log + ".1");
  append(usage());
  expect(await engine.scanActivity()).toEqual([]);
  expect(engine.getRuntimeSnapshot().activity.lastGap.reason).toBe("rotated");
  fs.writeFileSync(log, JSON.stringify(usage({ session: "x".repeat(1000) })) + "\n");
  expect(await engine.scanActivity()).toEqual([]);
  expect(engine.getRuntimeSnapshot().activity.lastGap.reason).toBe("truncated");
  fs.writeFileSync(log, "");
  await engine.scanActivity();
  append(usage({ t: new Date(Date.now() - 86400000).toISOString() }));
  expect(await engine.scanActivity()).toEqual([]);
  append(usage());
  expect(await engine.scanActivity()).toHaveLength(1);
  expect(new StateStore(dir).state.activity.targets[key].count).toBe(3);
});

test("切换模式撤销已排队的旧任务和复检，保留手动检测并可切回旧模式", async () => {
  engine.configStore.save({ mode: "legacy" });
  engine.rescheduleAll();
  expect(engine.nextPatrolAt).toBeTruthy();
  engine.scheduleRecheck(item, {});
  let release;
  const blocked = engine.enqueue(() => new Promise((resolve) => { release = resolve; }));
  await Promise.resolve();
  const oldPatrol = engine.runScheduledPatrol();
  const oldScan = engine.runSpeedWatchScan();
  engine.configStore.save({ mode: "on_demand" });
  engine.rescheduleAll();
  expect(engine.nextPatrolAt).toBeNull();
  expect(engine.pendingRechecks.size).toBe(0);
  expect(new StateStore(dir).state.pendingRechecks).toEqual({});
  engine.configStore.save({ mode: "legacy" });
  engine.rescheduleAll();
  release();
  await Promise.all([blocked, oldPatrol, oldScan, engine.queue]);
  expect(calls).toBe(0);
  append(usage());
  engine.configStore.save({ mode: "on_demand" });
  engine.rescheduleAll();
  expect(await engine.scanActivity()).toEqual([]);
  await engine.runSingleCheckNow(item);
  await engine.runProbeOnly({ model, account });
  expect(calls).toBe(2);
  expect(engine.pendingRechecks.size).toBe(0);
  engine.configStore.save({ mode: "legacy" });
  engine.rescheduleAll();
  await engine.runScheduledPatrol();
  expect(calls).toBe(3);
  expect(engine.pendingRechecks.size).toBe(1);
});

test("正常启动、保存、重启及七天闲置期间只读日志，自动推理和停号均为零", async () => {
  const writes = [];
  const gateway = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const pathname = new URL(req.url).pathname;
      if (req.method !== "GET") writes.push(pathname);
      if (pathname === "/") return new Response(null, { headers: { "Set-Cookie": "demo=1" } });
      if (pathname === "/api/providers") return Response.json({
        providers: [{ id: "codex", account: { agent: "codex", logins: [
          { user: account, on: true }, { user: "paused@example.org", on: false },
        ] } }],
      });
      return Response.json({ data: [] });
    },
  });
  const gatewayUrl = gateway.url.origin;
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reservation.port;
  await reservation.stop(true);
  const origin = "http://127.0.0.1:" + port;
  const cfg = new ConfigStore(dir).save({
    mode: "legacy",
    connection: { gatewayUrl, magpieWebUrl: gatewayUrl, magpieWebKey: "synthetic", bankSource: dir },
  });
  delete cfg.mode;
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(cfg));
  const paused = { ...item, account: "paused@example.org", fusedAt: new Date(0).toISOString() };
  const oldState = {
    pendingRechecks: { [key]: { ...item, dueAt: new Date(Date.now() + 60000).toISOString() } },
    fusedAccounts: { paused },
  };
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(oldState));
  const detect = spyOn(LocalFingerprintDetector.prototype, "runSingleDetection").mockImplementation(async () => {
    throw new Error("unexpected detection");
  });
  spyOn(LocalFingerprintDetector.prototype, "ensureBankFreshInBackground").mockImplementation(() => {});
  let service;
  let headers;
  async function boot() {
    service = await startGuardService({ port, dataDir: dir });
    expect(service.role).toBe("owner");
    const page = await (await fetch(origin)).text();
    const boot = JSON.parse(page.match(/window\.__GUARD_BOOT__=(.*?);<\/script>/)[1]);
    headers = { Authorization: "Bearer " + boot.token, "Content-Type": "application/json" };
    expect(page).toContain('id="cfg-mode"');
  }
  async function api(pathname, method = "GET", data) {
    const response = await fetch(origin + "/api/" + pathname, { method, headers, body: JSON.stringify(data) });
    expect(response.ok).toBe(true);
    return response.json();
  }
  try {
    jest.useFakeTimers();
    await boot();
    expect((await api("config")).mode).toBe("legacy");
    expect((await api("status")).runtime.pendingRechecks).toHaveLength(1);
    append(usage());
    await api("config", "PUT", { mode: "on_demand" });
    expect((await api("speed-watch/scan", "POST", {})).scanned).toBe(false);
    const day = 86400000;
    for (let i = 0; i < 7; i++) {
      if (i === 3) {
        await service.close();
        const state = new StateStore(dir);
        state.state.pendingRechecks[key] = { ...item, dueAt: new Date(Date.now() + 5000).toISOString() };
        state.save();
        await boot();
      }
      if (i === 4) {
        fs.renameSync(log, log + ".old");
        append(usage({ session: "fp-guard-rotated" }));
        jest.advanceTimersByTime(2000);
      }
      append(usage({ session: "fp-sentinel-" + i }), usage({ session: "fp-guard-" + i }));
      jest.advanceTimersByTime(i === 4 ? day - 2000 : day);
      const { runtime } = await api("status");
      expect(runtime.mode).toBe("on_demand");
      expect(runtime.nextPatrolAt).toBeNull();
      expect(runtime.pendingRechecks).toEqual([]);
      expect(runtime.fusedAccounts.paused).toEqual(paused);
      expect(runtime.activity.skipped.probe).toBe((i + 1) * 2);
      expect(runtime.activity.targets).toEqual({});
    }
    expect(detect).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    const business = usage();
    append(business);
    jest.advanceTimersByTime(2000);
    let { runtime } = await api("status");
    for (let i = 0; i < 30 && !runtime.activity.targets[key]; i++) {
      runtime = (await api("status")).runtime;
    }
    expect(runtime.activity.targets[key]).toMatchObject({
      count: 1, lastActivityAt: new Date(Date.parse(business.t) + business.ms).toISOString(),
    });
    expect(runtime.activity.lastSkip.reason).toBe("probe");
    expect(runtime.activity.cursor).toBeUndefined();
    expect(detect).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  } finally {
    await service?.close();
    await gateway.stop(true);
  }
}, 30000);

test("目录和持久化失败不推进游标，重试只发布一次，过期查询结果不能跨模式写回", async () => {
  engine.rescheduleAll();
  const events = [];
  engine.on("activity", (event) => events.push(event));
  const original = new StateStore(dir).state.activity;
  append(usage());
  const lookup = spyOn(engine.magpieClient, "getSubscriptionProviders");
  lookup.mockRejectedValueOnce(new Error("offline"));
  await engine.scanActivity();
  expect(engine.getRuntimeSnapshot().activity.error).toBe("directory_unavailable");
  expect(engine.stateStore.state.activity).toEqual(original);
  const save = spyOn(engine.stateStore, "save");
  save.mockImplementationOnce(() => { throw new Error("disk full"); });
  await engine.scanActivity();
  expect(engine.getRuntimeSnapshot().activity.error).toBe("save_failed");
  expect(engine.stateStore.state.activity).toEqual(original);
  expect(new StateStore(dir).state.activity).toEqual(original);
  expect(events).toHaveLength(0);
  await Promise.all([engine.scanActivity(), engine.scanActivity()]);
  expect(engine.getRuntimeSnapshot().activity.error).toBeNull();
  expect(events).toHaveLength(1);
  expect(new StateStore(dir).state.activity.targets[key].count).toBe(1);

  append(usage());
  const scanning = engine.scanActivity();
  engine.configStore.save({ mode: "legacy" });
  engine.rescheduleAll();
  await scanning;
  expect(events).toHaveLength(1);
  expect(new StateStore(dir).state.activity.targets[key].count).toBe(1);
});

test("按需禁止恢复已排队的速度、冷却和二次复检，切回常规模式也不会补跑", async () => {
  jest.useFakeTimers();
  engine.configStore.save({ mode: "legacy", recheck: { delayMinutes: 0.1 } });
  engine.rescheduleAll();
  engine.stateStore.state.fusedAccounts.paused = { ...item, account: "off@example.org" };
  providers[0].accounts.push({ user: "off@example.org", enabled: false });
  let release;
  const blocked = engine.enqueue(() => new Promise((resolve) => { release = resolve; }));
  await Promise.resolve();
  engine.scheduleRecheck(item, {});
  jest.advanceTimersByTime(7000);
  expect(engine.pendingRechecks.size).toBe(0);
  const cooldown = engine.runDueCooldownRechecks({ force: true });
  const scan = await engine.runSpeedWatchScan();
  expect(scan.triggered).toHaveLength(1);
  engine.configStore.save({ mode: "on_demand" });
  engine.rescheduleAll();
  expect(await engine.runDueCooldownRechecks({ force: true })).toEqual([]);
  engine.configStore.save({ mode: "legacy" });
  engine.rescheduleAll();
  release();
  await Promise.all([blocked, cooldown, engine.queue]);
  expect(calls).toBe(0);
});

test("切换时取消进行中的定时巡检，迟到结果无法追加复检或重试", async () => {
  engine.configStore.save({ mode: "legacy" });
  engine.rescheduleAll();
  let resolveStarted;
  const started = new Promise((resolve) => { resolveStarted = resolve; });
  engine.fpClient.runSingleDetection = async (_, { signal }) => {
    calls++;
    resolveStarted(signal);
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    throw new Error("cancelled");
  };
  const patrol = engine.runScheduledPatrol();
  const signal = await started;
  engine.configStore.save({ mode: "on_demand" });
  engine.rescheduleAll();
  expect(signal.aborted).toBe(true);
  await patrol;
  expect(calls).toBe(1);
  expect(engine.pendingRechecks.size).toBe(0);
  expect(engine.nextPatrolAt).toBeNull();
});

test("日志首次创建即读取，按账号独立计数并保留最后一条有效业务时间", async () => {
  fs.unlinkSync(log);
  const second = "demo@example.org";
  providers[0].accounts.push({ user: second, enabled: true }, { user: "off@example.org", enabled: false });
  engine.configStore.save({ targets: [{ provider: "codex", model }] });
  engine.rescheduleAll();
  const first = usage({ response_id: undefined, route_id: 12 });
  const earlier = usage({ t: new Date(Date.now() - 10000).toISOString() });
  append(first, { ...first }, earlier, usage({ providerAccount: second }),
    usage({ providerAccount: "off@example.org" }), usage({ session: undefined }),
    usage({ providerKeyId: "key_demo" }), usage({ kind: "thread_summary" }));
  const events = await engine.scanActivity();
  expect(events).toHaveLength(3);
  expect(events[2].previousAt).toBeNull();
  const view = engine.getRuntimeSnapshot().activity;
  expect(view.targets[key]).toMatchObject({ count: 2, lastActivityAt: events[0].at });
  expect(view.targets[events[2].key]).toMatchObject({ count: 1, account: second });
  expect(view.skipped).toMatchObject({ duplicate: 1, disabled: 1, session_missing: 1, account_ambiguous: 1 });
  expect(view.lastSkip.reason).toBe("auxiliary");
});

test("按需模式提交的手动检查在切回常规巡检后仍只读", async () => {
  engine.rescheduleAll();
  const single = engine.runSingleCheckNow(item);
  const patrol = engine.runPatrol();
  engine.configStore.save({ mode: "legacy" });
  engine.rescheduleAll();
  await Promise.all([single, patrol]);
  expect(engine.pendingRechecks.size).toBe(0);
  expect(calls).toBe(2);
  expect(engine.stateStore.state.events.filter((e) => e.type === "manual_check")).toHaveLength(2);
});
