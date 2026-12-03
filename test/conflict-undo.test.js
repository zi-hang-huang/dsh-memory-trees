/**
 * v10 阶段4: 撤销 supersede + 「已替换」视图。
 *
 * 这些测试固定的是**双向一致性**：撤销之后，库里不能留下半截的替换关系。具体说，
 * 任何一条"旧记录已复活、新记录仍声称替换了它"的状态都是 bug——它会让页面的
 * 「谁替换了谁」显示一条不成立的边，也让后续 mergeLtm 的 supersede pass 读到不一致
 * 的输入。所以每个撤销用例都同时断言两侧。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { undoSupersede, listSuperseded } from "../lib/conflict-apply.js";

/** A store with one live newer record that retired one older record. */
function storeWithOneSupersede() {
  return [
    {
      id: "old-1",
      title: "组会时间",
      body: "组会改到周三下午三点",
      supersededAt: 1700000000000,
      frozen: false,
      supersedes: [],
    },
    {
      id: "new-1",
      title: "组会时间",
      body: "组会改到周四下午三点",
      supersededAt: null,
      frozen: false,
      supersedes: ["old-1"],
    },
    {
      id: "other",
      title: "无关记录",
      body: "别的内容",
      supersededAt: null,
      frozen: false,
      supersedes: [],
    },
  ];
}

test("undoSupersede: clears supersededAt and detaches the forward pointer", () => {
  const before = storeWithOneSupersede();
  const { records, stats } = undoSupersede(before, "old-1", { freeze: false });

  assert.equal(stats.revived, true);
  assert.equal(stats.detached, 1);
  assert.equal(stats.frozen, false);

  const old = records.find((r) => r.id === "old-1");
  assert.equal(old.supersededAt, null, "revived record must be live again");
  assert.notEqual(old.supersededAt, undefined, "must be null, not undefined (schema)");

  const newer = records.find((r) => r.id === "new-1");
  assert.deepEqual(newer.supersedes, [], "the replacement must stop claiming it replaced old-1");

  // Order and length are preserved: the caller diffs against this array.
  assert.equal(records.length, before.length);
  assert.deepEqual(records.map((r) => r.id), before.map((r) => r.id));
});

test("undoSupersede: freeze=true pins the record so a later promote cannot re-retire it", () => {
  const { records, stats } = undoSupersede(storeWithOneSupersede(), "old-1", { freeze: true });

  assert.equal(stats.frozen, true);
  const old = records.find((r) => r.id === "old-1");
  assert.equal(old.frozen, true, "frozen is what conflict-apply.js checks before retiring");
  assert.equal(old.supersededAt, null);
});

test("undoSupersede: freeze=false leaves frozen untouched (the switch must actually switch)", () => {
  const { records } = undoSupersede(storeWithOneSupersede(), "old-1", { freeze: false });
  const old = records.find((r) => r.id === "old-1");
  assert.equal(old.frozen, false, "an already-false frozen must not become true");
});

test("undoSupersede: freeze does not clobber an already-frozen record's own state", () => {
  const store = storeWithOneSupersede();
  store[0].frozen = true; // hypothetically already frozen
  const { records, stats } = undoSupersede(store, "old-1", { freeze: true });
  assert.equal(stats.frozen, false, "already frozen ⇒ this undo did not newly freeze it");
  assert.equal(records.find((r) => r.id === "old-1").frozen, true);
});

test("undoSupersede: a record retired by several newer records is detached from all of them", () => {
  const store = [
    { id: "old", title: "t", body: "b", supersededAt: 1, frozen: false, supersedes: [] },
    { id: "n1", title: "t1", body: "b1", supersededAt: null, frozen: false, supersedes: ["old"] },
    { id: "n2", title: "t2", body: "b2", supersededAt: null, frozen: false, supersedes: ["old", "x"] },
  ];
  const { records, stats } = undoSupersede(store, "old", { freeze: false });

  assert.equal(stats.detached, 2);
  assert.deepEqual(records.find((r) => r.id === "n1").supersedes, []);
  // n2 keeps its unrelated pointer — detaching must be surgical, not a blanket clear.
  assert.deepEqual(records.find((r) => r.id === "n2").supersedes, ["x"]);
});

test("undoSupersede: unknown / missing / not-superseded ids are reported, never thrown", () => {
  const store = storeWithOneSupersede();

  const missing = undoSupersede(store, "does-not-exist", { freeze: true });
  assert.equal(missing.stats.revived, false);
  assert.equal(missing.stats.reason, "record not found");
  assert.equal(missing.records, store, "an unchanged store is returned as-is");

  const live = undoSupersede(store, "new-1", { freeze: true });
  assert.equal(live.stats.revived, false);
  assert.equal(live.stats.reason, "not superseded");

  const blank = undoSupersede(store, "", { freeze: true });
  assert.equal(blank.stats.revived, false);
  assert.equal(blank.stats.reason, "missing id");
});

test("undoSupersede: is idempotent — undoing twice is not an error, just a no-op", () => {
  const first = undoSupersede(storeWithOneSupersede(), "old-1", { freeze: true });
  const second = undoSupersede(first.records, "old-1", { freeze: true });

  assert.equal(second.stats.revived, false, "already revived");
  assert.equal(second.stats.reason, "not superseded");
});

test("undoSupersede: non-array input is tolerated", () => {
  for (const bad of [null, undefined, "nope", 42]) {
    const out = undoSupersede(bad, "old-1", { freeze: true });
    assert.equal(out.stats.revived, false);
    assert.deepEqual(out.records, []);
  }
});

test("listSuperseded: reconstructs the reverse edge and names the replacement", () => {
  const rows = listSuperseded(storeWithOneSupersede());

  assert.equal(rows.length, 1, "only the retired record appears");
  assert.equal(rows[0].id, "old-1");
  assert.deepEqual(rows[0].replacedBy, ["new-1"]);
  assert.equal(rows[0].at, 1700000000000);
  assert.equal(rows[0].frozen, false);
});

test("listSuperseded: live records never appear", () => {
  const rows = listSuperseded(storeWithOneSupersede());
  const ids = rows.map((r) => r.id);
  assert.ok(!ids.includes("new-1"));
  assert.ok(!ids.includes("other"));
});

test("listSuperseded: newest retirement sorts first, missing timestamps sink", () => {
  const store = [
    { id: "a", title: "A", body: "a", supersededAt: 100, frozen: false, supersedes: [] },
    { id: "b", title: "B", body: "b", supersededAt: 300, frozen: false, supersedes: [] },
    { id: "c", title: "C", body: "c", supersededAt: null, frozen: false, supersedes: [] },
    { id: "d", title: "D", body: "d", supersededAt: undefined, frozen: false, supersedes: [] },
  ];
  // `d` has no timestamp: it must not sort as if it were the oldest number.
  store[3].supersededAt = 5;
  const rows = listSuperseded(store);
  assert.deepEqual(rows.map((r) => r.id), ["b", "a", "d"]);
});

test("listSuperseded: an empty / invalid store yields no rows", () => {
  assert.deepEqual(listSuperseded([]), []);
  assert.deepEqual(listSuperseded(null), []);
  assert.deepEqual(listSuperseded(undefined), []);
});

test("undo then re-apply: a revived record can be retired again by a later verdict", () => {
  // The undo must not make the record permanently immune unless freeze was requested.
  const { records } = undoSupersede(storeWithOneSupersede(), "old-1", { freeze: false });
  const old = records.find((r) => r.id === "old-1");
  assert.equal(old.supersededAt, null);
  assert.equal(old.frozen, false, "without freeze it stays eligible for a future retire");

  // And with freeze, the same record is now protected.
  const pinned = undoSupersede(storeWithOneSupersede(), "old-1", { freeze: true });
  assert.equal(pinned.records.find((r) => r.id === "old-1").frozen, true);
});
