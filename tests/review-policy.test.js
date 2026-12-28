import { expect, test } from "bun:test";
import { activityKey } from "../src/activity.js";
import { ASTRA } from "../src/probe-evidence.js";
import { reviewPolicy } from "../src/review-policy.js";

const target = { provider: "codex", account: "alice", model: ASTRA };
const key = activityKey(target.provider, target.account, target.model);
const hour = 3600_000;

function fixture() {
  let now = Date.UTC(2026, 0, 1);
  const activity = { targets: {} };
  const at = () => new Date(now).toISOString();
  function send(count, usage = {}, who = target) {
    const reasons = [];
    const id = activityKey(who.provider, who.account, who.model);
    for (let i = 0; i < count; i++) {
      const t = at();
      now += 1000;
      const event = {
        ...who, key: id, requestId: String(now), at: at(), previousAt: activity.targets[id]?.lastActivityAt,
        usage: { t, status: 200, provider: who.provider, providerAccount: who.account,
          effort: "medium", tier_sent: "default", out: 100, flow_ms: 1000, reasoning: 0, ...usage },
      };
      activity.targets[id] = { lastActivityAt: event.at };
      reasons.push(...reviewPolicy.observe(activity, event));
    }
    return reasons;
  }
  function verify(overrides = {}) {
    const startedAt = at();
    now += 1000;
    const result = {
      ...target, accountId: "account-1", probeId: String(now), startedAt, scoredAt: at(), at: at(), verdict: "trusted",
      decision: "scored", prediction: "gpt-6.3-astra", probability: 0.98, successful: 3, verified: 3,
      ...overrides,
    };
    reviewPolicy.settle(activity, target, result);
    return result;
  }
  return {
    activity, send, verify, advance: ms => { now += ms; },
    state: () => activity.baselines[key],
    buckets: () => Object.values(activity.baselines[key].business),
  };
}

function calibrated() {
  const f = fixture();
  f.verify();
  f.send(8);
  f.verify();
  return f;
}

test("两次同号可信核验夹住正常业务，首次、恢复前与在途业务不参与晋升", () => {
  const f = fixture();
  f.send(8, { out: 200 });
  f.verify();
  expect(f.buckets()[0].trusted).toBeUndefined();
  f.send(8);
  f.advance(72 * hour);
  f.send(7, { out: 300 });
  const result = f.verify();
  expect(f.state().version).toBeDefined();
  expect(f.buckets()[0].trusted).toMatchObject({
    count: 8, tps: 100, reasoning: 0, reasoningMad: 0, reasoningCount: 8, confirmedAt: result.scoredAt,
  });
  f.send(8, { out: 110 });
  f.verify({ startedAt: result.scoredAt });
  expect(f.buckets()[0].trusted.confirmedAt).toBe(result.scoredAt);
});

test("重启并闲置 72 小时后仍可复核，联合变化仅报一次，告警区间即使通过核验也不晋升", () => {
  for (const [out, signal] of [[125, "reasoning_speed_up"], [75, "reasoning_speed_down"]]) {
    const f = calibrated();
    const original = structuredClone(f.buckets()[0].trusted);
    f.activity.baselines = JSON.parse(JSON.stringify(f.activity.baselines));
    f.advance(72 * hour);
    expect(f.send(7, { out, reasoning: 40 })).toEqual([]);
    expect(f.send(9, { out, reasoning: 40 })).toEqual([signal]);
    expect(f.buckets()[0].recent).toMatchObject({ tps: out, reasoning: 40, count: 8 });
    f.verify();
    expect(f.buckets()[0].trusted).toEqual(original);
    expect(f.send(8, { out, reasoning: 40 })).toEqual([signal]);
    f.verify();
    expect(f.buckets()[0].trusted).toEqual(original);
  }
});

test("缺样、失败、非 Astra、账号或配置冲突切断可信区间，重放旧回执不能重新打开", () => {
  for (const bad of [
    { verified: 2 }, { successful: 2 }, { decision: "partial" }, { verdict: "unknown" },
    { verdict: "luna" }, { prediction: "other" }, { probability: null }, { account: "bob" },
    { provider: "other" }, { model: "other" }, { accountId: undefined },
  ]) {
    const f = fixture();
    const first = f.verify();
    f.send(8);
    f.verify(bad);
    reviewPolicy.settle(f.activity, target, first);
    f.send(8);
    f.verify();
    expect(f.buckets()[0].trusted).toBeUndefined();
  }
});

test("按目标、effort、tier、计时分桶，缺失推理不能视为零，固定探针独立统计", () => {
  const f = fixture();
  f.verify();
  f.send(8);
  f.send(8, { effort: "high", out: 200 });
  f.send(8, { tier_sent: "priority", out: 210 });
  f.send(8, { flow_ms: null, ms: 1500, ttft_ms: 500, reasoning: null, out: 220 });
  f.send(8, { out: 230 }, { ...target, account: "bob" });
  f.send(8, { out: 240 }, { ...target, model: "codex/other" });
  f.send(8, { out: 250 }, { ...target, provider: "other" });
  f.verify({ probeUsage: Array.from({ length: 3 }, () => ({ out: 60, flow_ms: 1000, reasoning: 90 })) });
  expect(f.buckets().map(b => b.trusted.tps)).toEqual([100, 200, 210, 220]);
  expect(f.buckets()[3].trusted).toMatchObject({ reasoningCount: 0, reasoning: null, reasoningMad: null });
  expect(Object.values(f.state().probes)[0].trusted).toMatchObject({ count: 3, tps: 60, reasoning: 90 });
  expect(f.send(8, { out: 200 }, { ...target, account: "bob" })).toEqual([]);
  expect(f.send(8, { out: 200, effort: "high" })).toEqual([]);
  expect(f.send(8, { out: 200, tier_sent: "priority" })).toEqual([]);
  expect(f.send(8, { out: 200, flow_ms: 0, ms: 1500, ttft_ms: 500 })).toEqual([]);
});

test("短回复、无效计时、单条高速、正常高推理以及过期参考不触发，持续提速可单独复核", () => {
  const f = calibrated();
  for (const usage of [
    { out: 39 }, { flow_ms: 299 }, { flow_ms: null, ms: 500 }, { flow_ms: -1 },
    { out: 600 }, { out: 100, flow_ms: 100000 }, { out: NaN }, { flow_ms: Infinity },
  ]) expect(f.send(8, usage)).toEqual([]);
  expect(f.send(1, { out: 500 })).toEqual([]);
  expect(f.send(1000, { reasoning: 200 })).toEqual([]);
  f.verify();
  expect(f.send(8, { out: 155, reasoning: null })).toEqual(["speed_spike"]);
  f.verify();
  f.advance(8 * 24 * hour);
  expect(f.send(8, { out: 200 })).toEqual([]);
  expect(f.buckets()[0].coverage).toBe("expired");
});

test("显式漂移不依赖速度样本或基线，沿用 45 分钟内两次，隔离整个区间", () => {
  const f = fixture();
  f.verify();
  f.send(8);
  const drift = { served: "codex/other", out: 3 };
  expect(f.send(1, drift)).toEqual([]);
  f.advance(hour);
  expect(f.send(1, drift)).toEqual([]);
  expect(f.send(1, { served: "GPT-6.3-ASTRA" })).toEqual([]);
  expect(f.send(3, drift)).toEqual(["model_moved"]);
  f.verify();
  expect(f.buckets()[0].trusted).toBeUndefined();
});

test("单项突变要求最近八条中至少七条持续提速，复核指标保留触发时的窗口", () => {
  const f = calibrated();
  f.send(2);
  expect(f.send(6, { out: 160 })).toEqual([]);
  expect(f.send(1, { out: 160 })).toEqual(["speed_spike"]);
  expect(f.send(8)).toEqual([]);
  expect(f.buckets()[0].evidence).toMatchObject({ reason: "speed_spike", tps: 160, fastCount: 7 });
});

test("按推理中位数与 MAD 严格比较，缺少推理样本的区间保留原有联合参考", () => {
  const f = fixture();
  f.verify();
  f.send(4, { reasoning: 10 });
  f.send(4, { reasoning: 30 });
  f.verify();
  expect(f.buckets()[0].trusted).toMatchObject({ reasoning: 20, reasoningMad: 10 });
  f.send(8, { reasoning: null });
  f.verify();
  expect(f.buckets()[0].trusted.reasoning).toBe(20);
  expect(f.send(8, { out: 125, reasoning: 50 })).toEqual([]);
  expect(f.send(8, { out: 125, reasoning: 51 })).toEqual(["reasoning_speed_up"]);
});

test("日志断档或核验账号标识变化后重新积累，手动只读结果不改变候选区间", () => {
  for (const changed of ["gap", "accountId"]) {
    const f = fixture();
    f.verify({ accountId: "original" });
    f.send(8);
    const before = structuredClone(f.activity);
    f.verify({ manual: true, readOnly: true });
    expect(f.activity).toEqual(before);
    if (changed === "gap") f.activity.lastGap = { reason: "rotated", at: "2026-01-01T00:00:10Z" };
    f.verify({ accountId: changed === "gap" ? "original" : "new" });
    if (changed === "gap") expect(f.buckets()[0].trusted).toBeUndefined();
    else expect(f.buckets()).toHaveLength(0);
  }
});

test("固定探针的三份量度必须来自同一目标和配置，缺样或冲突时保留原值", () => {
  const f = fixture();
  const row = { out: 70, flow_ms: 1000, reasoning: 10 };
  f.verify({ probeUsage: [row, row, row] });
  const original = structuredClone(f.state().probes);
  for (const conflict of [
    { provider: "other" }, { providerAccount: "bob" }, { model: "other" },
    { effort: "high" }, { tier_served: "priority" }, { flow_ms: 1 },
  ]) {
    f.verify({ probeUsage: [row, row, { ...row, ...conflict }] });
    expect(f.state().probes).toEqual(original);
  }
  f.verify({ probeUsage: [row, row] });
  expect(f.state().probes).toEqual(original);
});

test("同名登录换了稳定标识后，旧业务和固定探针参考均不可复用", () => {
  const f = calibrated();
  const row = { out: 100, flow_ms: 1000, reasoning: 10 };
  f.verify({ probeUsage: [row, row, row] });
  expect(Object.keys(f.state().probes)).toHaveLength(1);
  f.verify({ verdict: "unknown", accountId: undefined });
  f.verify({ accountId: "replacement" });
  expect(f.send(8, { out: 200 })).toEqual([]);
  expect(f.buckets()[0].trusted).toBeUndefined();
  expect(f.state().probes).toEqual({});
});

test("缺少稳定账号标识的两次回执不能共同建立可信基线", () => {
  const f = fixture();
  f.verify({ accountId: undefined });
  f.send(8);
  f.verify({ accountId: undefined });
  expect(f.buckets()[0].trusted).toBeUndefined();
});

test("首次基线自动补测：默认关闭，开启后满 8 条可比样本触发一次，晋升后不再重复", () => {
  const f = fixture();
  f.verify();
  expect(f.send(8)).toEqual([]);

  const activity = { targets: {}, baselines: {} };
  let now = Date.parse("2026-12-27T00:00:00Z");
  const target = { provider: "codex", account: "acct", model: ASTRA };
  reviewPolicy.settle(activity, target, {
    ...target, accountId: "id-a", verdict: "trusted", prediction: "gpt-6.3-astra",
    decision: "scored", verified: 3, successful: 3, probability: 0.99,
    startedAt: new Date(now).toISOString(), scoredAt: new Date(now + 1000).toISOString(), at: new Date(now + 1000).toISOString(),
  });
  now += 2000;
  let prev = null;
  const emit = (tps) => {
    const start = now;
    now += 1000;
    const at = new Date(now).toISOString();
    const res = reviewPolicy.observe(activity, {
      ...target, at, previousAt: prev,
      usage: { t: new Date(start).toISOString(), effort: "medium", tier_sent: "default", out: tps, flow_ms: 1000, reasoning: 12 },
    }, { baselineBootstrap: true });
    prev = at;
    return res;
  };
  for (let i = 0; i < 7; i++) expect(emit(100)).toEqual([]);
  expect(emit(100)).toEqual(["baseline_bootstrap"]);
  expect(emit(100)).toEqual([]);
  const probeStart = now + 500;
  const probeScored = probeStart + 1000;
  reviewPolicy.settle(activity, target, {
    ...target, accountId: "id-a", verdict: "trusted", prediction: "gpt-6.3-astra",
    decision: "scored", verified: 3, successful: 3, probability: 0.99,
    startedAt: new Date(probeStart).toISOString(), scoredAt: new Date(probeScored).toISOString(), at: new Date(probeScored).toISOString(),
  });
  now = probeScored + 1000;
  const bucket = Object.values(activity.baselines[activityKey("codex", "acct", ASTRA)].business)[0];
  expect(bucket.trusted).toMatchObject({ count: 9, tps: 100, reasoning: 12 });
  for (let i = 0; i < 12; i++) expect(emit(100)).toEqual([]);
});
