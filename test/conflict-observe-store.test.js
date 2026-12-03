/**
 * 观察台账落盘的测试。
 *
 * 被这些用例钉住的属性，按破坏力排序：
 *
 *   1. **写盘失败绝不能挡住 fold。** `persistObserveLedger` 在任何异常下都返回
 *      `{ok:false}` 而不抛错。台账是观察产物，丢了不影响任何真实数据；让一个坏路径
 *      把每次 fold 都打断才是真事故。
 *   2. **读-合并-写，不是覆盖写。** 两个进程各持一份内存台账时，后写的那份必须
 *      带上先写那份的行。覆盖写会让多进程互相抹数据，这是原设计拒绝落盘的理由之一。
 *   3. **人的判断不丢。** 合并同一条记录时保留已有那份的 `verdictHuman`——
 *      重新生成的条目该字段必为 null，若让新条目覆盖，人工核对结果就白做了。
 *   4. **环形缓冲照常生效。** 落盘不是绕过容量限制的借口。
 *   5. **读不出来就当没观察过。** 文件缺失、JSON 坏、形状不对，一律空数组。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  mergeObserveLedgers,
  persistObserveLedger,
  pruneByAge,
  readObserveLedger,
} from "../lib/conflict-observe-store.js";
import { DEFAULT_OBSERVE_CAPACITY } from "../lib/conflict-observe.js";

/** A ledger entry with only the fields identity/dedupe cares about. */
function entry(newId, oldId, at, extra = {}) {
  return { at, mode: "shadow", relation: "revise", newId, oldId, newTitle: newId, oldTitle: oldId, verdictHuman: null, ...extra };
}

/** Create a throwaway temp dir + file path; caller cleans up via `t.after`. */
function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-observe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "ledger.json");
}

test("persist then read round-trips the ledger, newest first", (t) => {
  const file = tempFile(t);
  const ledger = [entry("n2", "o2", 2000), entry("n1", "o1", 1000)];
  const result = persistObserveLedger(ledger, { file, now: 2000 });
  assert.equal(result.ok, true);
  assert.equal(result.entries, 2);

  const back = readObserveLedger(file);
  assert.equal(back.length, 2);
  assert.deepEqual(back.map((e) => e.newId), ["n2", "n1"]);
});

test("persist merges with what is already on disk instead of overwriting", (t) => {
  const file = tempFile(t);
  // Process A writes one row.
  persistObserveLedger([entry("a1", "ao1", 1000)], { file, now: 1000 });
  // Process B, holding a different in-memory ledger, writes its own.
  const result = persistObserveLedger([entry("b1", "bo1", 2000)], { file, now: 2000 });
  assert.equal(result.ok, true);

  const back = readObserveLedger(file);
  const ids = back.map((e) => e.newId).sort();
  // Both rows survive: an overwrite would have left only b1.
  assert.deepEqual(ids, ["a1", "b1"]);
});

test("merging keeps the human verdict already recorded", (t) => {
  const file = tempFile(t);
  const reviewed = entry("n1", "o1", 1000, { verdictHuman: "right" });
  persistObserveLedger([reviewed], { file, now: 1000 });

  // A fresh in-memory copy of the same judgement has verdictHuman: null.
  const regenerated = entry("n1", "o1", 1000, { verdictHuman: null });
  persistObserveLedger([regenerated], { file, now: 1000 });

  const back = readObserveLedger(file);
  assert.equal(back.length, 1, "same (newId, oldId, at) must not duplicate");
  assert.equal(back[0].verdictHuman, "right", "human review must survive a re-persist");
});

test("a NEW human verdict survives the merge, not just an existing one", (t) => {
  // The direction that matters most in practice: the row is on disk unreviewed, the user
  // clicks "wrong", and that reviewed copy is persisted. If the on-disk null wins, every
  // human review is silently discarded — which is exactly the bug the e2e probe caught.
  const file = tempFile(t);
  persistObserveLedger([entry("n1", "o1", 1000, { verdictHuman: null })], { file, now: 1000 });

  persistObserveLedger([entry("n1", "o1", 1000, { verdictHuman: "wrong" })], { file, now: 1000 });

  const back = readObserveLedger(file);
  assert.equal(back.length, 1);
  assert.equal(back[0].verdictHuman, "wrong", "a freshly clicked verdict must reach disk");
});

test("merge keeps a human verdict regardless of which side carries it", () => {
  const reviewed = entry("n1", "o1", 1000, { verdictHuman: "right" });
  const blank = entry("n1", "o1", 1000, { verdictHuman: null });

  assert.equal(mergeObserveLedgers([blank], [reviewed])[0].verdictHuman, "right");
  assert.equal(mergeObserveLedgers([reviewed], [blank])[0].verdictHuman, "right");
  // Both reviewed but disagreeing: the already-stored side wins (stable, no flapping).
  const other = entry("n1", "o1", 1000, { verdictHuman: "wrong" });
  assert.equal(mergeObserveLedgers([reviewed], [other])[0].verdictHuman, "right");
});

test("merge respects the ring buffer capacity", () => {
  const a = Array.from({ length: 3 }, (_, i) => entry(`a${i}`, "o", 1000 + i));
  const b = Array.from({ length: 3 }, (_, i) => entry(`b${i}`, "o", 2000 + i));
  const merged = mergeObserveLedgers(a, b, 4);
  assert.equal(merged.length, 4);
  // Newest first: b2, b1, b0, a2 — the oldest of each side falls off.
  assert.deepEqual(merged.map((e) => e.newId), ["b2", "b1", "b0", "a2"]);
});

test("merge does not duplicate identical entries", () => {
  const one = entry("n1", "o1", 1000);
  const merged = mergeObserveLedgers([one], [{ ...one }]);
  assert.equal(merged.length, 1);
});

test("the same pair judged at different times stays two entries", () => {
  // Two judgements of one pair are independent observations, not duplicates.
  const first = entry("n1", "o1", 1000);
  const second = entry("n1", "o1", 5000);
  const merged = mergeObserveLedgers([first], [second]);
  assert.equal(merged.length, 2);
});

test("pruneByAge drops old rows and keeps rows with an unusable timestamp", () => {
  // Past the 30-day retention window, so a row stamped at epoch 0 is genuinely stale.
  const now = 40 * 24 * 60 * 60 * 1000;
  const fresh = entry("fresh", "o", now - 1000);
  const stale = entry("stale", "o", 0);
  const malformed = { ...entry("bad", "o", 0), at: "not-a-number" };
  const kept = pruneByAge([fresh, stale, malformed], now);
  const ids = kept.map((e) => e.newId);
  assert.ok(ids.includes("fresh"));
  assert.ok(!ids.includes("stale"));
  // A malformed `at` is not grounds to discard a row someone might still review.
  assert.ok(ids.includes("bad"));
});

test("read returns an empty ledger for a missing file", (t) => {
  const file = tempFile(t);
  assert.deepEqual(readObserveLedger(file), []);
});

test("read returns an empty ledger for corrupt JSON", (t) => {
  const file = tempFile(t);
  fs.writeFileSync(file, "{ not json", "utf8");
  assert.deepEqual(readObserveLedger(file), []);
});

test("read returns an empty ledger when the shape is wrong", (t) => {
  const file = tempFile(t);
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: "nope" }), "utf8");
  assert.deepEqual(readObserveLedger(file), []);
});

test("persist reports failure instead of throwing when the path is unusable", () => {
  // A path under an existing FILE can never be a directory, so mkdir must fail.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-observe-"));
  try {
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "x", "utf8");
    const file = path.join(blocker, "nested", "ledger.json");

    let result;
    assert.doesNotThrow(() => {
      result = persistObserveLedger([entry("n1", "o1", 1000)], { file, now: 1000 });
    }, "a bad path must never propagate — it would break fold");
    assert.equal(result.ok, false);
    assert.ok(typeof result.error === "string" && result.error.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("persist writes no partial file when serialisation is fine", (t) => {
  const file = tempFile(t);
  persistObserveLedger([entry("n1", "o1", 1000)], { file, now: 1000 });
  // The temp sibling used for the atomic rename must not be left behind.
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});

test("capacity defaults to the observe ledger's own ring size", (t) => {
  const file = tempFile(t);
  const many = Array.from({ length: DEFAULT_OBSERVE_CAPACITY + 25 }, (_, i) =>
    entry(`n${i}`, "o", 1000 + i),
  );
  const result = persistObserveLedger(many, { file, now: 1000 + many.length });
  assert.equal(result.entries, DEFAULT_OBSERVE_CAPACITY);
});
