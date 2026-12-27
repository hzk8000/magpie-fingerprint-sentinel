import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GuardEngine } from "../src/engine.js";
import { ConfigStore } from "../src/config.js";
import { StateStore } from "../src/storage.js";
import { reviewPolicy } from "../src/review-policy.js";

const model = "codex/gpt-6.3-astra";
const target = { provider: "codex", account: "a", model };
const key = "codex::a::" + model;
const trusted = { verdict: "trusted", requests: 3, retries: 0, successful: 3 };
const originalLog = process.env.MAGPIE_USAGE_LOG;
let dir, engine, calls, detect, accounts, seq;

function create() {
  return new GuardEngine({
    configStore: new ConfigStore(dir), stateStore: new StateStore(dir),
    magpieClient: { getSubscriptionProviders: async () => [{ id: "codex", accounts }] },
    onDemandProbe: { run(input) { calls.push(input); return detect(input); } },
    reviewPolicy: {
      observe(activity, event) {
        activity.observed = (activity.observed || 0) + 1;
        return event.usage.served === "other" ? ["drift"] : [];
      },
      settle(activity, item, result) {
        activity.settled = [item.account, result.verdict];
      },
    },
  });
}

function append(count = 1, account = "a", served = model) {
  const lines = Array.from({ length: count }, () => JSON.stringify({
    t: new Date().toISOString(), provider: "codex", providerAccount: account, status: 200,
    model, served, session: "client-" + ++seq, rid: String(seq),
  }) + "\n").join("");
  fs.appendFileSync(process.env.MAGPIE_USAGE_LOG, lines);
  return lines;
}

const view = () => engine.getRuntimeSnapshot().activity.targets[key];
async function drain() {
  await engine.scanActivity();
  await engine.queue;
}

beforeEach(async () => {
  jest.useFakeTimers();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "demand-"));
  process.env.MAGPIE_USAGE_LOG = path.join(dir, "usage.jsonl");
  new ConfigStore(dir).save({ mode: "on_demand", onDemandEnabled: true, targets: [{ model }] });
  accounts = ["a", "b"].map(user => ({ user, enabled: true }));
  seq = 0;
  calls = [];
  detect = async () => trusted;
  engine = create();
  await engine.scanActivity();
});

afterEach(() => {
  engine.stop();
  jest.useRealTimers();
  if (originalLog === undefined) delete process.env.MAGPIE_USAGE_LOG;
  else process.env.MAGPIE_USAGE_LOG = originalLog;
  fs.rmSync(dir, { recursive: true, force: true });
});

test("完整日志触发首检，跨重启持续千条零补测，闲置及异常按账号合并", async () => {
  engine.rescheduleAll();
  append();
  jest.advanceTimersByTime(2000);
  await Promise.resolve();
  await engine.queue;
  expect(calls).toHaveLength(1);
  expect(view().lastProbe).toMatchObject({ reasons: ["first"], dispatchMs: 2000, requests: 3 });
  engine.stop();
  engine = create();
  append(1000);
  await drain();
  expect(calls).toHaveLength(1);
  jest.advanceTimersByTime(72 * 3600000);
  const lines = append(4, "a", "other");
  fs.appendFileSync(process.env.MAGPIE_USAGE_LOG, lines);
  append(1, "b", "other");
  await drain();
  expect(calls.map(c => c.account)).toEqual(["a", "a", "b"]);
  expect(view().lastProbe).toMatchObject({ reasons: ["resume", "drift"], merged: 3 });
  expect(engine.stateStore.state.activity.observed).toBe(1006);
  jest.advanceTimersByTime(6 * 3600000);
  append();
  await drain();
  expect(calls.at(-1).reasons).toEqual(["resume"]);
});

test("按量选择和计数跨重启，失败保留证据，退避后仅新业务重试", async () => {
  engine.configStore.save({ sampleEvery: 100 });
  append();
  await drain();
  const lastTrustedAt = view().lastTrustedAt;
  append(99);
  await drain();
  expect(calls).toHaveLength(1);
  engine = create();
  detect = async () => ({ verdict: "unknown", requests: 5, successful: 2, retries: 2, reason: "partial" });
  append();
  await drain();
  expect(calls).toHaveLength(2);
  expect(view()).toMatchObject({ lastTrustedAt, unverified: 100,
    lastProbe: { reasons: ["volume"], failed: 3, retries: 2, reason: "partial" } });
  append();
  await drain();
  jest.advanceTimersByTime(60000);
  await drain();
  expect(calls).toHaveLength(2);
  detect = async () => trusted;
  append();
  await drain();
  expect(calls).toHaveLength(3);
  expect(view()).toMatchObject({ unverified: 0, usage: { requests: 11, retries: 2, failed: 3 } });
});

test("采样中新增业务和手动调用共用一轮，保留期间新增计数", async () => {
  const gate = Promise.withResolvers();
  detect = () => gate.promise;
  append();
  await engine.scanActivity();
  await Promise.resolve();
  expect(calls).toHaveLength(1);
  const single = engine.runSingleCheckNow(target);
  const probe = engine.runProbeOnly(target);
  append(3, "a", "other");
  await engine.scanActivity();
  gate.resolve(trusted);
  await Promise.all([single, probe, engine.queue]);
  expect(calls).toHaveLength(1);
  expect(view()).toMatchObject({ count: 4, unverified: 3, lastProbe: { merged: 5, reasons: ["first", "manual", "drift"] } });
  expect(engine.stateStore.state.activity.settled).toEqual(["a", "trusted"]);
});

test("手动只读可复测已停用账号，不能清空待核验计数", async () => {
  append();
  await drain();
  append(2);
  await drain();
  accounts[0].enabled = false;
  await Promise.all([engine.runProbeOnly(target), engine.runSingleCheckNow(target)]);
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ manual: true, readOnly: true });
  expect(view()).toMatchObject({ unverified: 2, usage: { manualRequests: 3 } });
});

test("队列执行前复查账号及过期时间", async () => {
  const gate = Promise.withResolvers();
  engine.enqueue(() => gate.promise);
  append();
  await engine.scanActivity();
  accounts[0].enabled = false;
  gate.resolve();
  await engine.queue;
  expect(view().lastProbe.verdict).toBe("skipped");
  expect(calls).toHaveLength(0);
  const wait = Promise.withResolvers();
  engine.enqueue(() => wait.promise);
  append(1, "b");
  await engine.scanActivity();
  jest.advanceTimersByTime(301000);
  wait.resolve();
  await engine.queue;
  expect(calls).toHaveLength(0);
});

test("慢账号不阻塞另一账号的探测和结算", async () => {
  jest.useRealTimers();
  const gate = Promise.withResolvers();
  detect = input => input.account === "a" ? gate.promise : trusted;
  append();
  await engine.scanActivity();
  append(1, "b");
  await engine.scanActivity();
  await Bun.sleep(0);
  const other = engine.getRuntimeSnapshot().activity.targets["codex::b::" + model];
  expect(other.lastProbe?.verdict).toBe("trusted");
  expect(view().pending.startedAt).toBeTruthy();
  expect(engine.runningTask.current.account).toBe("a");
  gate.resolve(trusted);
  await engine.queue;
  expect(engine.runningTask).toBeNull();
  expect(view().usage.requests).toBe(3);
});

test("与目标不匹配的回调不能清除待核验计数", async () => {
  detect = async () => ({ ...trusted, ...target, account: "b" });
  append();
  await drain();
  expect(view().lastTrustedAt).toBeUndefined();
  expect(view().unverified).toBe(1);
  expect(view().lastProbe.verdict).toBe("unknown");
});

test("只读观察已有活动的目标首次启用调度时需核验", async () => {
  const activity = engine.stateStore.state.activity;
  activity.targets[key] = { ...target, count: 100, lastActivityAt: new Date().toISOString() };
  engine.stateStore.commitActivity(activity);
  append();
  await drain();
  expect(calls).toHaveLength(1);
  expect(view().lastProbe.reasons).toEqual(["first"]);
});

test("恢复队列里的过期意图不能吞掉本次新恢复", async () => {
  engine.enqueue(() => new Promise(() => {}));
  append();
  await engine.scanActivity();
  engine.stop();
  jest.advanceTimersByTime(72 * 3600000);
  engine = create();
  append();
  await drain();
  expect(calls).toHaveLength(1);
  expect(calls[0].reasons).toEqual(["resume"]);
});

test("按需调度中的七天空闲和重启不产生任何自动请求", async () => {
  fs.writeFileSync(process.env.MAGPIE_USAGE_LOG, "");
  await engine.scanActivity();
  for (let day = 0; day < 7; day++) {
    engine.rescheduleAll();
    jest.advanceTimersByTime(86400000);
    await engine.queue;
    engine.stop();
    engine = create();
  }
  expect(calls).toHaveLength(0);
});

test("重启恢复已排队意图，结果未知的在途任务不重发", async () => {
  engine.enqueue(() => new Promise(() => {}));
  append();
  await engine.scanActivity();
  expect(new StateStore(dir).state.activity.targets[key].pending.reasons).toEqual(["first"]);
  engine.stop();
  engine = create();
  detect = () => new Promise(() => {});
  engine.rescheduleAll();
  await Promise.resolve();
  await Promise.resolve();
  expect(calls).toHaveLength(1);
  engine.stop();
  engine = create();
  engine.rescheduleAll();
  await engine.queue;
  expect(calls).toHaveLength(1);
  expect(view().lastProbe.verdict).toBe("unknown");
});

test("目录查询等待期间结算完成，后提交的日志不能覆盖结果或基线", async () => {
  const gate = Promise.withResolvers();
  detect = () => gate.promise;
  append();
  await engine.scanActivity();
  await Promise.resolve();
  const directory = Promise.withResolvers();
  engine.magpieClient.getSubscriptionProviders = () => directory.promise;
  append();
  const scan = engine.scanActivity();
  jest.advanceTimersByTime(250);
  gate.resolve(trusted);
  await engine.queue;
  directory.resolve([{ id: "codex", accounts }]);
  await scan;
  expect(view()).toMatchObject({ count: 2, unverified: 1, lastProbe: { sampleMs: 250 } });
  expect(engine.stateStore.state.activity.settled).toEqual(["a", "trusted"]);
  expect(view().pending).toBeUndefined();
});

test("重启对账复用已保存的探测结果，只计一次", async () => {
  detect = () => new Promise(() => {});
  append();
  await engine.scanActivity();
  await Promise.resolve();
  engine.stateStore.addEvent({ ...target, ...trusted, type: "on_demand_probe", probeId: calls[0].probeId });
  engine.stop();
  engine = create();
  engine.rescheduleAll();
  engine.rescheduleAll();
  await engine.queue;
  expect(calls).toHaveLength(1);
  expect(view()).toMatchObject({ lastProbe: { verdict: "trusted" }, usage: { requests: 3 }, unverified: 0 });
});

test("关闭前的在途回调不能覆盖重启后的对账和新业务", async () => {
  const gate = Promise.withResolvers();
  detect = () => gate.promise;
  append();
  await engine.scanActivity();
  await Promise.resolve();
  const old = engine;
  old.stop();
  engine = create();
  engine.rescheduleAll();
  append();
  await drain();
  expect(view().count).toBe(2);
  gate.resolve(trusted);
  await old.queue;
  expect(new StateStore(dir).state.activity.targets[key]).toEqual(view());
});

test("真实策略跨重启晋升闲置前的业务，联合异常只提交一次复核", async () => {
  detect = async input => {
    const at = new Date().toISOString();
    return {
      ...target, ...trusted, probeId: input.probeId, accountId: "login-a", prediction: "gpt-6.3-astra",
      probability: 0.999, decision: "scored", verified: 3, startedAt: at, scoredAt: at, at,
    };
  };
  function business(out, reasoning) {
    jest.advanceTimersByTime(2000);
    const row = {
      t: new Date(Date.now() - 1200).toISOString(), ms: 1200, flow_ms: 1000, provider: "codex",
      providerAccount: "a", session: "demo", rid: String(++seq), model, status: 200,
      effort: "medium", tier_sent: "default", out, reasoning,
    };
    fs.appendFileSync(process.env.MAGPIE_USAGE_LOG, JSON.stringify(row) + "\n");
  }
  engine.reviewPolicy = reviewPolicy;
  business(100, 10);
  await drain();
  for (let i = 0; i < 8; i++) business(100, 10);
  await drain();
  engine.stop();
  jest.advanceTimersByTime(72 * 3600000);
  engine = create();
  engine.reviewPolicy = reviewPolicy;
  business(60, 80);
  await drain();
  const baseline = () => Object.values(new StateStore(dir).state.activity.baselines[key].business)[0].trusted;
  const original = baseline();
  expect(original).toMatchObject({ count: 8, tps: 100, reasoning: 10 });
  for (let i = 0; i < 10; i++) business(60, 80);
  await drain();
  expect(calls.map(c => c.reasons)).toEqual([["first"], ["resume"], ["reasoning_speed_down"]]);
  expect(baseline()).toEqual(original);
  expect(view().usage.requests).toBe(9);
});

test("手工先发时合并异常保持只读，下一次业务可重新核验", async () => {
  const gate = Promise.withResolvers();
  detect = () => gate.promise;
  const manual = engine.runProbeOnly(target);
  append(1, "a", "other");
  await engine.scanActivity();
  gate.resolve(trusted);
  await manual;
  expect(calls).toHaveLength(1);
  expect(calls[0].readOnly).toBe(true);
  expect(view().lastTrustedAt).toBeUndefined();
  expect(view().unverified).toBe(1);
  jest.advanceTimersByTime(60000);
  append();
  await drain();
  expect(calls).toHaveLength(2);
  expect(calls[1].manual).toBe(false);
});

test("探测抛错后没有空闲重试，配置切换使排队任务失效", async () => {
  detect = async () => { throw new Error("offline"); };
  append();
  await drain();
  expect(view()).toMatchObject({ unverified: 1, usage: { unknownRounds: 1 }, lastProbe: { verdict: "unknown" } });
  jest.advanceTimersByTime(7 * 86400000);
  await drain();
  expect(calls).toHaveLength(1);
  const gate = Promise.withResolvers();
  engine.enqueue(() => gate.promise);
  append();
  await engine.scanActivity();
  engine.configStore.save({ mode: "legacy" });
  engine.rescheduleAll();
  gate.resolve();
  await engine.queue;
  expect(calls).toHaveLength(1);
  expect(view().lastProbe.reason).toBe("superseded");
});

test("只注入策略也逐条观察，不产生待执行意图", async () => {
  engine = new GuardEngine({
    configStore: engine.configStore, stateStore: engine.stateStore, magpieClient: engine.magpieClient,
    reviewPolicy: { observe(activity) { activity.observed = (activity.observed || 0) + 1; return ["drift"]; } },
  });
  append(2);
  await drain();
  expect(engine.stateStore.state.activity.observed).toBe(2);
  expect(view().pending).toBeUndefined();
});

test("结算写盘失败后不能因新业务重发结果未知的在途探测", async () => {
  const commit = engine.stateStore.commitActivity.bind(engine.stateStore);
  detect = async () => {
    engine.stateStore.commitActivity = () => { throw new Error("disk"); };
    return trusted;
  };
  append();
  await drain();
  engine.stateStore.commitActivity = commit;
  append();
  await drain();
  expect(calls).toHaveLength(1);
  expect(view().lastProbe.verdict).toBe("unknown");
});

test("手动巡检、单项检查和只读探测使用相同目标，沿用原返回状态", async () => {
  const [summary, single, probe] = await Promise.all([
    engine.runPatrol(), engine.runSingleCheckNow({ ...target, model: "gpt-6.3-astra" }),
    engine.runProbeOnly(target),
  ]);
  expect(calls.map(c => c.account)).toEqual(["a", "b"]);
  expect(calls.every(c => c.manual && c.readOnly)).toBe(true);
  expect(single.status).toBe("ok");
  expect(probe.verdict).toBe("ok");
  expect(summary).toMatchObject({ total: 2, ok: 2 });
  expect(engine.getRuntimeSnapshot().lastPatrolSummary).toEqual(summary);
});

test("关闭按量抽查后取消未启动的按量任务", async () => {
  engine.configStore.save({ sampleEvery: 1 });
  append();
  await drain();
  const gate = Promise.withResolvers();
  engine.enqueue(() => gate.promise);
  append();
  await engine.scanActivity();
  engine.configStore.save({ sampleEvery: 0 });
  gate.resolve();
  await engine.queue;
  append();
  await drain();
  expect(calls).toHaveLength(1);
  expect(view().unverified).toBe(2);
});
