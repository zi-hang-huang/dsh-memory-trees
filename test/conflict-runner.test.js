/**
 * v10 阶段2：冲突判断落地（shadow / on 两档）测试。
 *
 * 被这些用例钉住的属性，按破坏力排序：
 *
 *   1. **shadow 绝不写库。** 这是灰度观察的全部意义——判断跑通了、结论记下来了，
 *      但一个 `supersededAt` 都不许出现。写库回调根本不该被调用。
 *   2. **on 只落 revise。** add / conflict 两条都留：谁新谁赢被显式禁用
 *      （验收清单第 6 条），真矛盾交给用户，不由算法选边。
 *   3. **幂等。** 同一批判断重跑不二次标记，`supersedes` 不重复累积。
 *   4. **frozen 优先于模型。** 人说过"这条是对的"，模型判 revise 也不动它。
 *   5. **不造 subject。** 旧记录本来没有 subject，就不给新记录凭空塞一个——
 *      造错键会让后续 mergeLtm 误合并两条无关事实。
 *   6. **候选为空不调模型。** 绝大多数 promote 走这条，模型调用次数为 0。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { applyConflictVerdicts } from "../lib/conflict-apply.js";
import { createConflictJob, CONFLICT_MODES, DEFAULT_CONFLICT_BATCH } from "../lib/conflict-runner.js";
import { toLtmRecord } from "../lib/promote.js";

/** Build an LTM record with a stable id derived from title+body. */
function rec(title, body, overrides = {}) {
  return toLtmRecord(
    { kind: "decision", title, body, weight: 1 },
    { sessionId: "s1", turn: 1, ...overrides },
  );
}

/** A verdict map from [newId, relation, replaces] triples. */
function verdictsOf(...rows) {
  const map = new Map();
  for (const [newId, relation, replaces = []] of rows) {
    map.set(newId, { relation, replaces, confidence: 0.9, why: "test" });
  }
  return map;
}

// ---------------------------------------------------------------------------
// applyConflictVerdicts — pure landing logic
// ---------------------------------------------------------------------------

test("apply: revise retires the old record and links it from the new one", () => {
  const old = rec("评审时间", "评审在本周五");
  const fresh = rec("评审时间", "评审改到下周三");
  const out = applyConflictVerdicts([old, fresh], verdictsOf([fresh.id, "revise", [old.id]]), {
    now: 777,
  });

  const byId = new Map(out.records.map((r) => [r.id, r]));
  assert.equal(byId.get(old.id).supersededAt, 777, "old record is marked, not deleted");
  assert.equal(byId.get(fresh.id).supersededAt, null, "winner stays live");
  assert.deepEqual(byId.get(fresh.id).supersedes, [old.id]);
  assert.equal(out.records.length, 2, "nothing is removed — supersede is a mark");
  assert.equal(out.stats.revised, 1);
  assert.equal(out.stats.superseded, 1);
});

test("apply: add and conflict leave every record untouched", () => {
  const old = rec("评审地点", "评审在 302 会议室");
  const fresh = rec("评审时间", "评审改到周三");
  const other = rec("预算", "预算 5 万");
  const other2 = rec("预算", "预算 8 万");
  const out = applyConflictVerdicts(
    [old, fresh, other, other2],
    verdictsOf([fresh.id, "add", [old.id]], [other2.id, "conflict", [other.id]]),
    { now: 1 },
  );

  for (const record of out.records) {
    assert.equal(record.supersededAt, null, `${record.title} must not be retired`);
  }
  assert.equal(out.stats.revised, 0);
  assert.equal(out.stats.superseded, 0);
  // "conflict" is the state where the algorithm explicitly refuses to pick a winner.
  assert.equal(out.records.length, 4, "both versions of a contradiction survive");
});

test("apply: a frozen record outranks the model's revise verdict", () => {
  const old = rec("预算上限", "预算 5 万", { frozen: true });
  const fresh = rec("预算上限", "预算 8 万");
  const out = applyConflictVerdicts([old, fresh], verdictsOf([fresh.id, "revise", [old.id]]), {
    now: 5,
  });

  const byId = new Map(out.records.map((r) => [r.id, r]));
  assert.equal(byId.get(old.id).supersededAt, null, "frozen means frozen");
  assert.deepEqual(byId.get(fresh.id).supersedes ?? [], [], "no link is fabricated either");
  assert.equal(out.stats.skippedFrozen, 1);
  assert.equal(out.stats.superseded, 0);
});

test("apply: idempotent — re-applying the same verdicts changes nothing", () => {
  const old = rec("端口", "端口是 3000");
  const fresh = rec("端口", "端口改成 9000");
  const once = applyConflictVerdicts([old, fresh], verdictsOf([fresh.id, "revise", [old.id]]), {
    now: 100,
  });
  const twice = applyConflictVerdicts(once.records, verdictsOf([fresh.id, "revise", [old.id]]), {
    now: 200,
  });

  const before = new Map(once.records.map((r) => [r.id, r]));
  const after = new Map(twice.records.map((r) => [r.id, r]));
  assert.equal(after.get(old.id).supersededAt, 100, "original retirement stamp survives");
  assert.deepEqual(after.get(fresh.id).supersedes, [old.id], "supersedes does not accumulate");
  assert.equal(twice.stats.superseded, 0, "second pass marks nothing");
});

test("apply: never invents a subject — an absent key stays absent", () => {
  const old = rec("评审时间", "评审在本周五");
  const fresh = rec("评审时间", "评审改到下周三");
  assert.equal(old.subject, null, "precondition: rule extractor found no key");
  const out = applyConflictVerdicts([old, fresh], verdictsOf([fresh.id, "revise", [old.id]]), {
    now: 1,
  });
  const winner = out.records.find((r) => r.id === fresh.id);
  assert.equal(winner.subject, null, "a guessed key would merge unrelated facts later");
});

test("apply: carries a proven subject forward so later promote passes keep working", () => {
  // `toLtmRecord` does not derive a subject itself — the caller passes one in
  // (promote-runner does `extractSubject(node)` first). So supply it explicitly here.
  const old = rec("Config.RetainTokens", "15000", { subject: "config.retaintokens" });
  const fresh = rec("Config.RetainTokens", "18000", { subject: "config.retaintokens" });
  assert.equal(old.subject, "config.retaintokens", "precondition: a real key is present");
  // Simulate the new record arriving without a subject (the blind spot v10 targets).
  const orphan = { ...fresh, subject: null };
  const out = applyConflictVerdicts([old, orphan], verdictsOf([orphan.id, "revise", [old.id]]), {
    now: 1,
  });
  const winner = out.records.find((r) => r.id === orphan.id);
  assert.equal(winner.subject, "config.retaintokens", "inherited, not invented");
});

test("apply: ignores verdicts for ids that are not in the store", () => {
  const old = rec("评审时间", "评审在本周五");
  const out = applyConflictVerdicts([old], verdictsOf(["ltm-does-not-exist", "revise", [old.id]]), {
    now: 1,
  });
  assert.equal(out.records[0].supersededAt, null, "toLtmRecord initialises it to null");
  assert.equal(out.stats.skippedMissing, 1);
  assert.equal(out.stats.superseded, 0);
});

test("apply: preserves input order (a reorder would churn the whole store)", () => {
  const a = rec("甲", "第一条");
  const b = rec("乙", "第二条");
  const c = rec("丙", "第三条");
  const out = applyConflictVerdicts([c, a, b], verdictsOf([a.id, "revise", [c.id]]), { now: 1 });
  assert.deepEqual(
    out.records.map((r) => r.id),
    [c.id, a.id, b.id],
  );
});

test("apply: empty verdicts is a no-op that returns the same records", () => {
  const a = rec("甲", "内容");
  const out = applyConflictVerdicts([a], new Map(), { now: 1 });
  assert.equal(out.records[0], a, "same reference — no clone churn");
  assert.deepEqual(out.stats, { revised: 0, superseded: 0, skippedFrozen: 0, skippedMissing: 0 });
});

// ---------------------------------------------------------------------------
// createConflictJob — mode gating and the model boundary
// ---------------------------------------------------------------------------

test("modes: the enum is off/shadow/on and shadow is the fallback", () => {
  assert.deepEqual([...CONFLICT_MODES], ["off", "shadow", "on"]);
  // A typo in config must not silently enable writes.
  const job = createConflictJob({ mode: "typo", listRecords: () => [] });
  assert.equal(job.status().mode, "shadow");
});

test("shadow: verdicts are observed but write() is never called", async () => {
  const old = rec("评审时间", "评审在本周五");
  const fresh = rec("评审时间", "评审改到下周三");
  let wrote = 0;
  const seen = [];

  const job = createConflictJob({
    mode: "shadow",
    listRecords: () => [old, fresh],
    ask: async () =>
      JSON.stringify([{ newId: fresh.id, relation: "revise", replaces: [old.id], confidence: 0.95, why: "改期" }]),
    write: async () => {
      wrote += 1;
      return 1;
    },
    onResult: (event) => seen.push(event),
  });

  const result = await job.run([fresh]);
  assert.equal(wrote, 0, "shadow must never write");
  assert.equal(result.applied, 0);
  assert.equal(seen.length, 1, "the verdict is still surfaced for observation");
  assert.equal(seen[0].mode, "shadow");
  assert.equal(seen[0].verdicts.get(fresh.id).relation, "revise");
  assert.equal(job.status().revise, 1, "the shadow tally counts what WOULD have happened");
});

test("on: a revise verdict is written through to the store", async () => {
  const old = rec("评审时间", "评审在本周五");
  const fresh = rec("评审时间", "评审改到下周三");
  let written = null;

  const job = createConflictJob({
    mode: "on",
    listRecords: () => [old, fresh],
    ask: async () =>
      JSON.stringify([{ newId: fresh.id, relation: "revise", replaces: [old.id], confidence: 0.95, why: "改期" }]),
    write: async (records, stats) => {
      written = { records, stats };
      return stats.superseded;
    },
    now: () => 4242,
  });

  const result = await job.run([fresh]);
  assert.equal(result.applied, 1);
  assert.notEqual(written, null, "write() ran");
  const byId = new Map(written.records.map((r) => [r.id, r]));
  assert.equal(byId.get(old.id).supersededAt, 4242);
  assert.deepEqual(byId.get(fresh.id).supersedes, [old.id]);
});

test("on: an add verdict writes nothing (no write() call at all)", async () => {
  const old = rec("评审地点", "评审在 302 会议室");
  const fresh = rec("评审时间", "评审改到周三");
  let wrote = 0;

  const job = createConflictJob({
    mode: "on",
    listRecords: () => [old, fresh],
    ask: async () =>
      JSON.stringify([{ newId: fresh.id, relation: "add", replaces: [], confidence: 0.9, why: "不同属性" }]),
    write: async () => {
      wrote += 1;
      return 0;
    },
  });

  const result = await job.run([fresh]);
  assert.equal(wrote, 0, "nothing to land means no write");
  assert.equal(result.applied, 0);
});

test("job: no candidates means the model is never called", async () => {
  const old = rec("完全无关的话题", "关于配色和字体的讨论");
  const fresh = rec("端口配置", "端口改成 9000");
  let asked = 0;

  const job = createConflictJob({
    mode: "on",
    listRecords: () => [old, fresh],
    ask: async () => {
      asked += 1;
      return "[]";
    },
    write: async () => 0,
  });

  const result = await job.run([fresh]);
  assert.equal(asked, 0, "no similarity ⇒ no model call (the common case costs nothing)");
  assert.equal(result.skipped, "no candidates");
});

test("job: a model failure is swallowed and the store is left alone", async () => {
  const old = rec("评审时间", "评审在本周五");
  const fresh = rec("评审时间", "评审改到下周三");
  let wrote = 0;
  let errors = 0;

  const job = createConflictJob({
    mode: "on",
    listRecords: () => [old, fresh],
    ask: async () => {
      throw new Error("upstream 529");
    },
    write: async () => {
      wrote += 1;
      return 0;
    },
    onError: () => {
      errors += 1;
    },
  });

  const result = await job.run([fresh]);
  assert.equal(result.skipped, "model failed");
  assert.equal(wrote, 0);
  assert.equal(errors, 1, "the failure is reported, not thrown");
  assert.equal(job.status().running, false, "the single-flight flag is released on failure");
});

test("job: junk model output is treated as no verdicts, not as a merge", async () => {
  const old = rec("评审时间", "评审在本周五");
  const fresh = rec("评审时间", "评审改到下周三");
  let wrote = 0;

  const job = createConflictJob({
    mode: "on",
    listRecords: () => [old, fresh],
    ask: async () => "我觉得这两条应该合并吧（不是 JSON）",
    write: async () => {
      wrote += 1;
      return 0;
    },
  });

  const result = await job.run([fresh]);
  assert.equal(wrote, 0, "unparseable output must never cause a write");
  assert.equal(result.skipped, "no verdicts");
});

test("job: empty incoming is a cheap no-op", async () => {
  const job = createConflictJob({ mode: "on", listRecords: () => [], ask: async () => "[]" });
  assert.equal((await job.run([])).skipped, "no incoming");
  assert.equal((await job.run([{}])).skipped, "no incoming", "a record without id is not actionable");
});

test("job: new records are excluded from their own candidate pool", async () => {
  // Both records are in the store by the time the job runs (promote wrote first).
  // If the job did not exclude the incoming ids, every new record would find itself.
  const fresh = rec("评审时间", "评审改到下周三");
  const old = rec("评审时间", "评审在本周五");
  const prompts = [];

  const job = createConflictJob({
    mode: "shadow",
    listRecords: () => [old, fresh],
    ask: async (prompt) => {
      prompts.push(prompt);
      return "[]";
    },
  });

  await job.run([fresh]);
  assert.equal(prompts.length, 1);
  assert.ok(!prompts[0].includes(`[${fresh.id}]（相似度`), "the new record must not be its own candidate");
  assert.ok(prompts[0].includes(`[${old.id}]`), "the old record is offered as a candidate");
});

test("job: batch cap bounds how many new records one pass asks about", async () => {
  const olds = Array.from({ length: 3 }, (_, i) => rec(`评审时间${i}`, `评审在本周五 ${i}`));
  const fresh = Array.from({ length: DEFAULT_CONFLICT_BATCH + 2 }, (_, i) =>
    rec(`评审时间改期${i}`, `评审改到下周三 ${i}`),
  );
  let asked = 0;

  const job = createConflictJob({
    mode: "shadow",
    batch: 2,
    listRecords: () => [...olds, ...fresh],
    ask: async () => {
      asked += 1;
      return "[]";
    },
  });

  const result = await job.run(fresh);
  assert.equal(asked, 1, "one model call per pass, not per record");
  assert.ok(result.proposed <= 2, `proposed ${result.proposed} respects batch=2`);
});

test("status: counters accumulate across passes for the shadow tally", async () => {
  const old = rec("评审时间", "评审在本周五");
  const fresh = rec("评审时间", "评审改到下周三");

  const job = createConflictJob({
    mode: "shadow",
    listRecords: () => [old, fresh],
    ask: async () =>
      JSON.stringify([{ newId: fresh.id, relation: "revise", replaces: [old.id], confidence: 1, why: "改期" }]),
  });

  await job.run([fresh]);
  await job.run([fresh]);
  const status = job.status();
  assert.equal(status.passes, 2);
  assert.equal(status.revise, 2);
  assert.equal(status.mode, "shadow");
  assert.equal(status.running, false);
});
