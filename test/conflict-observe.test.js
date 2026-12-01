/**
 * v10 阶段2 灰度观察台账测试。
 *
 * 被这些用例钉住的属性，按破坏力排序：
 *
 *   1. **没核对过就不许报误判率。** `errorRate` 在 `reviewed === 0` 时必须是 `null`，
 *      不能是 `0`——`0%` 会被读成"没有误判"，而真相是"一条都还没看"。
 *   2. **只记 revise。** add / conflict 在 on 档也不写库，所以它们不该占台账——
 *      台账是"待核对的合并决定"，不是判断日志。
 *   3. **台账有界。** 环形缓冲，最旧的掉出，最新在最前。
 *   4. **零副作用。** 本模块只读不写，绝不碰 LTM 记录。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  buildObserveEntries,
  appendObserveEntries,
  markObserveEntry,
  summarizeObserve,
  DEFAULT_OBSERVE_CAPACITY,
} from "../lib/conflict-observe.js";

/** A verdict map from [newId, relation, replaces, extra] rows. */
function verdictsOf(...rows) {
  const map = new Map();
  for (const [newId, relation, replaces = [], extra = {}] of rows) {
    map.set(newId, { relation, replaces, confidence: 0.9, why: "test", ...extra });
  }
  return map;
}

/** The `asked` shape the runner produces. */
function askedOf(newRec, candidates) {
  return [{ newRec, candidates }];
}

// ---------------------------------------------------------------------------
// buildObserveEntries
// ---------------------------------------------------------------------------

test("observe: a revise verdict becomes one reviewable pair", () => {
  const fresh = { id: "ltm-new", title: "评审时间", body: "评审改到下周三" };
  const old = { id: "ltm-old", title: "评审时间", body: "评审在本周五" };
  const entries = buildObserveEntries({
    verdicts: verdictsOf(["ltm-new", "revise", ["ltm-old"]]),
    asked: askedOf(fresh, [{ record: old, score: 0.8765 }]),
    records: [old, fresh],
    now: 1234,
    mode: "shadow",
  });

  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.newId, "ltm-new");
  assert.equal(entry.oldId, "ltm-old");
  assert.equal(entry.newBody, "评审改到下周三");
  assert.equal(entry.oldBody, "评审在本周五", "both sides are shown so a human can judge");
  assert.equal(entry.score, 0.877, "score is rounded to 3 dp, not printed raw");
  assert.equal(entry.at, 1234);
  assert.equal(entry.mode, "shadow");
  assert.equal(entry.verdictHuman, null, "starts unreviewed");
});

test("observe: add and conflict produce no ledger entry", () => {
  const fresh = { id: "ltm-new", title: "评审时间", body: "评审改到周三" };
  const old = { id: "ltm-old", title: "评审地点", body: "评审在 302" };
  const entries = buildObserveEntries({
    verdicts: verdictsOf(["ltm-new", "add", ["ltm-old"]], ["ltm-new2", "conflict", ["ltm-old"]]),
    asked: askedOf(fresh, [{ record: old, score: 0.8 }]),
    records: [old, fresh],
    now: 1,
  });
  assert.deepEqual(entries, [], "only revise is actionable, so only revise is worth reviewing");
});

test("observe: a revise pointing at nothing produces no entry", () => {
  const entries = buildObserveEntries({
    verdicts: verdictsOf(["ltm-new", "revise", []]),
    asked: askedOf({ id: "ltm-new", title: "x", body: "y" }, []),
    records: [],
    now: 1,
  });
  assert.deepEqual(entries, [], "no target means nothing to review");
});

test("observe: several replaces produce one entry per pair", () => {
  const fresh = { id: "ltm-new", title: "端口", body: "端口 9000" };
  const a = { id: "ltm-a", title: "端口", body: "端口 3000" };
  const b = { id: "ltm-b", title: "端口", body: "端口 8080" };
  const entries = buildObserveEntries({
    verdicts: verdictsOf(["ltm-new", "revise", ["ltm-a", "ltm-b"]]),
    asked: askedOf(fresh, [
      { record: a, score: 0.9 },
      { record: b, score: 0.8 },
    ]),
    records: [a, b, fresh],
    now: 1,
  });
  assert.equal(entries.length, 2, "each old record is its own merge decision");
  assert.deepEqual(
    entries.map((e) => e.oldId),
    ["ltm-a", "ltm-b"],
  );
  assert.deepEqual(
    entries.map((e) => e.score),
    [0.9, 0.8],
  );
});

test("observe: a self-replace is dropped (a record cannot replace itself)", () => {
  const entries = buildObserveEntries({
    verdicts: verdictsOf(["ltm-new", "revise", ["ltm-new"]]),
    asked: askedOf({ id: "ltm-new", title: "x", body: "y" }, []),
    records: [{ id: "ltm-new", title: "x", body: "y" }],
    now: 1,
  });
  assert.deepEqual(entries, []);
});

test("observe: long bodies are clipped, not stored whole", () => {
  const longBody = "啊".repeat(500);
  const entries = buildObserveEntries({
    verdicts: verdictsOf(["ltm-new", "revise", ["ltm-old"]]),
    asked: askedOf({ id: "ltm-new", title: "t", body: longBody }, []),
    records: [{ id: "ltm-old", title: "t", body: longBody }],
    now: 1,
  });
  assert.ok(entries[0].newBody.length < longBody.length, "clipped");
  assert.ok(entries[0].newBody.endsWith("…"), "truncation is visible");
});

test("observe: missing records degrade to empty text instead of throwing", () => {
  const entries = buildObserveEntries({
    verdicts: verdictsOf(["ltm-gone", "revise", ["ltm-also-gone"]]),
    asked: [],
    records: [],
    now: 1,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].newTitle, "");
  assert.equal(entries[0].oldTitle, "");
  assert.equal(entries[0].score, null, "unknown similarity is null, not 0");
});

// ---------------------------------------------------------------------------
// appendObserveEntries — bounded ledger
// ---------------------------------------------------------------------------

test("ledger: newest entries come first", () => {
  const ledger = appendObserveEntries([], [{ oldId: "a" }, { oldId: "b" }]);
  assert.deepEqual(
    ledger.map((e) => e.oldId),
    ["b", "a"],
    "a reviewer wants the latest judgement at the top",
  );
});

test("ledger: bounded — the oldest fall off", () => {
  let ledger = [];
  for (let i = 0; i < 5; i += 1) ledger = appendObserveEntries(ledger, [{ oldId: `r${i}` }], 3);
  assert.equal(ledger.length, 3);
  assert.deepEqual(
    ledger.map((e) => e.oldId),
    ["r4", "r3", "r2"],
  );
});

test("ledger: appending nothing returns the same ledger", () => {
  const before = [{ oldId: "a" }];
  assert.equal(appendObserveEntries(before, []), before, "same reference — no needless copy");
});

test("ledger: default capacity is used when unset", () => {
  const many = Array.from({ length: DEFAULT_OBSERVE_CAPACITY + 50 }, (_, i) => ({ oldId: `r${i}` }));
  const ledger = appendObserveEntries([], many);
  assert.equal(ledger.length, DEFAULT_OBSERVE_CAPACITY);
});

// ---------------------------------------------------------------------------
// markObserveEntry
// ---------------------------------------------------------------------------

test("mark: a row can be judged right or wrong, and cleared", () => {
  const ledger = [{ oldId: "a", verdictHuman: null }];
  const right = markObserveEntry(ledger, 0, "right");
  assert.equal(right.changed, true);
  assert.equal(right.ledger[0].verdictHuman, "right");

  const cleared = markObserveEntry(right.ledger, 0, null);
  assert.equal(cleared.changed, true);
  assert.equal(cleared.ledger[0].verdictHuman, null);
});

test("mark: marking the same value twice is a no-op (no needless write)", () => {
  const ledger = [{ oldId: "a", verdictHuman: "right" }];
  const again = markObserveEntry(ledger, 0, "right");
  assert.equal(again.changed, false);
  assert.equal(again.ledger, ledger);
});

test("mark: an out-of-range index changes nothing", () => {
  const ledger = [{ oldId: "a", verdictHuman: null }];
  for (const index of [-1, 1, 99, 1.5, NaN]) {
    const res = markObserveEntry(ledger, index, "wrong");
    assert.equal(res.changed, false, `index ${index} must be refused`);
    assert.equal(res.ledger[0].verdictHuman, null);
  }
});

test("mark: does not mutate the input ledger", () => {
  const ledger = [{ oldId: "a", verdictHuman: null }];
  markObserveEntry(ledger, 0, "wrong");
  assert.equal(ledger[0].verdictHuman, null, "the caller's array is untouched");
});

// ---------------------------------------------------------------------------
// summarizeObserve — the honesty constraint
// ---------------------------------------------------------------------------

test("summary: errorRate is null until something is reviewed", () => {
  const summary = summarizeObserve([{ verdictHuman: null }, { verdictHuman: null }]);
  assert.equal(summary.total, 2);
  assert.equal(summary.reviewed, 0);
  assert.equal(summary.pending, 2);
  assert.equal(
    summary.errorRate,
    null,
    "0% would read as 'no errors found' when in fact nothing has been checked",
  );
});

test("summary: errorRate reflects only reviewed rows", () => {
  const ledger = [
    { verdictHuman: "wrong" },
    { verdictHuman: "right" },
    { verdictHuman: "right" },
    { verdictHuman: null },
  ];
  const summary = summarizeObserve(ledger);
  assert.equal(summary.total, 4);
  assert.equal(summary.reviewed, 3);
  assert.equal(summary.right, 2);
  assert.equal(summary.wrong, 1);
  assert.equal(summary.pending, 1);
  assert.equal(summary.errorRate, 0.333, "1/3 rounded to 3 dp");
});

test("summary: empty ledger is all zeros, not an error", () => {
  const summary = summarizeObserve([]);
  assert.deepEqual(summary, { total: 0, reviewed: 0, right: 0, wrong: 0, pending: 0, errorRate: null });
});

test("summary: a clean sheet after review is a real 0%", () => {
  const summary = summarizeObserve([{ verdictHuman: "right" }, { verdictHuman: "right" }]);
  assert.equal(summary.errorRate, 0, "reviewed and all right IS zero — distinct from unreviewed");
});

// ---------------------------------------------------------------------------
// Purity
// ---------------------------------------------------------------------------

test("purity: same input twice yields the same entries (no clock, no randomness)", () => {
  const build = () =>
    buildObserveEntries({
      verdicts: verdictsOf(["ltm-new", "revise", ["ltm-old"]]),
      asked: askedOf({ id: "ltm-new", title: "a", body: "b" }, [
        { record: { id: "ltm-old", title: "c", body: "d" }, score: 0.5 },
      ]),
      records: [],
      now: 7,
    });
  assert.deepEqual(build(), build());
});

test("purity: the source records are not modified", () => {
  const old = { id: "ltm-old", title: "旧", body: "旧值", supersededAt: null };
  const fresh = { id: "ltm-new", title: "新", body: "新值" };
  const snapshot = JSON.stringify([old, fresh]);
  buildObserveEntries({
    verdicts: verdictsOf(["ltm-new", "revise", ["ltm-old"]]),
    asked: askedOf(fresh, [{ record: old, score: 0.9 }]),
    records: [old, fresh],
    now: 1,
  });
  assert.equal(JSON.stringify([old, fresh]), snapshot, "observation must never write");
});
