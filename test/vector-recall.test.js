/**
 * v12 stage-1 tests: the optional 4th recall signal and its degradation paths.
 *
 * The properties that matter, in order of how badly they bite if wrong:
 *
 *   1. **Without vectors the result is byte-identical to the 3-signal hybrid.** This is
 *      the rollback guarantee: an operator who never installs the model must see exactly
 *      the pre-v12 ranking, and a mid-session embedder failure must not silently change
 *      results it cannot improve.
 *   2. **The vector axis is weighted, not equal.** Equal weight was measured to lose
 *      ground; the study fixed w=3. A test pins that the weight is actually applied.
 *   3. **`vectorRank` is pure/synchronous and skips nodes without a vector.** That is what
 *      lets a partially warmed cache degrade instead of throwing.
 *   4. **The embedder never throws to the caller when the dependency is absent.** It has
 *      to be safe to call with nothing installed.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { hybridRank, selectRecall, recall, vectorRank, cosine } from "../lib/recall.js";
import { Embedder, indexTextForEmbedding } from "../lib/embedder.js";

/** Unit vectors in 2-D, so cosines are easy to reason about by hand. */
const V = {
  q: Float32Array.from([1, 0]),
  same: Float32Array.from([1, 0]), // cos 1
  diag: Float32Array.from([Math.SQRT1_2, Math.SQRT1_2]), // cos ~0.707
  orth: Float32Array.from([0, 1]), // cos 0
};

function vecMap(entries) {
  return new Map(Object.entries(entries));
}

test("cosine is the dot product for unit vectors", () => {
  assert.ok(Math.abs(cosine(V.q, V.same) - 1) < 1e-6);
  assert.ok(Math.abs(cosine(V.q, V.diag) - Math.SQRT1_2) < 1e-6);
  assert.ok(Math.abs(cosine(V.q, V.orth) - 0) < 1e-6);
});

test("vectorRank orders by cosine and honours minCos", () => {
  const docs = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const docVectors = vecMap({ a: V.orth, b: V.same, c: V.diag });
  const hits = vectorRank(docs, V.q, docVectors, { minCos: 0 });
  assert.deepEqual(
    hits.map((h) => h.id),
    ["b", "c", "a"],
    "highest cosine first",
  );
  const floored = vectorRank(docs, V.q, docVectors, { minCos: 0.9 });
  assert.deepEqual(floored.map((h) => h.id), ["b"], "minCos drops the rest");
});

test("vectorRank skips docs with no vector and tolerates empty/invalid input", () => {
  // "warm" docs only: a partially warmed cache must not throw, just abstain.
  const docs = [{ id: "warm" }, { id: "cold" }];
  const hits = vectorRank(docs, V.q, vecMap({ warm: V.same }));
  assert.deepEqual(hits.map((h) => h.id), ["warm"]);
  assert.deepEqual(vectorRank([], V.q, vecMap({})), []);
  assert.deepEqual(vectorRank(docs, null, vecMap({})), []);
  assert.deepEqual(vectorRank(docs, V.q, null), []);
});

test("hybrid+vector without vectors is byte-identical to the 3-signal hybrid", () => {
  const store = [
    { id: "a", title: "夜班见闻", body: "今晚店里来了个喝多的客人" },
    { id: "b", title: "晚饭", body: "煮了面加两个蛋" },
    { id: "c", title: "猫", body: "豆包又钻进床底了" },
  ];
  // No queryVector/docVectors: selectRecall falls back to hybrid.
  const viaHybridPlus = selectRecall(store, "夜班店里", {
    strategy: "hybrid+vector",
    minDice: 0.05,
  });
  const viaHybrid = selectRecall(store, "夜班店里", { strategy: "hybrid", minDice: 0.05 });
  assert.deepEqual(
    viaHybridPlus.map((r) => r.id),
    viaHybrid.map((r) => r.id),
    "missing vectors must reproduce the lexical hybrid exactly",
  );
});

test("hybrid+vector boosts a semantically related doc via the vector axis", () => {
  // "多大" and "24 岁" share no bigram/unigram, so lexical cannot link them. A vector
  // that scores the age fact high must lift it into the top slot.
  const store = [
    { id: "age", title: "沈知夏", body: "24 岁，杭州人" },
    { id: "noise1", title: "天气", body: "今天闷得很像要下雨" },
    { id: "noise2", title: "猫", body: "豆包不吃羊奶只吃冻干" },
  ];
  const query = "我爸多大";
  const lexOnly = selectRecall(store, query, { strategy: "hybrid", minDice: 0.05 });
  assert.equal(lexOnly.length, 0, "lexical finds nothing: the point of the 4th signal");

  const docVectors = vecMap({
    age: Float32Array.from([1, 0, 0]),
    noise1: Float32Array.from([0, 1, 0]),
    noise2: Float32Array.from([0, 0, 1]),
  });
  const withVec = selectRecall(store, query, {
    strategy: "hybrid+vector",
    minDice: 0.05,
    queryVector: Float32Array.from([1, 0, 0]),
    docVectors,
    vectorWeight: 3,
    minCos: 0.3,
  });
  assert.equal(withVec[0]?.id, "age", "the vector axis must surface the age fact");
});

test("vectorWeight actually multiplies the vector axis (w is applied, not ignored)", () => {
  // Real semantics worth pinning: a doc firing all THREE lexical axes accumulates
  // 3·(1/(k+1)); a doc firing only the vector axis accumulates w·(1/(k+1)). So exactly
  // w=3 is a TIE (broken by input order — that is the measured w=3 behaviour, which is
  // why the study found zero regressions rather than dominance). Raising w above the
  // lexical total (w=4) must let the vector-only doc overtake the all-lexical one;
  // leaving it at 1 must not. That difference is what proves the weight is applied.
  const docs = [
    { id: "lex", text: "夜班见闻 夜班 夜班" }, // fires bm25 + dice + lcs: 3 votes
    { id: "sem", text: "完全不相关的内容在这里" }, // fires none
  ];
  const opts = {
    queryVector: Float32Array.from([1, 0]),
    docVectors: vecMap({ sem: Float32Array.from([1, 0]), lex: Float32Array.from([0, 1]) }),
    minDice: 0.05,
    minCos: 0.3,
  };
  const w1 = hybridRank(docs, "夜班", { ...opts, vectorWeight: 1 });
  const w4 = hybridRank(docs, "夜班", { ...opts, vectorWeight: 4 });
  assert.equal(w1[0]?.id, "lex", "w=1: one vector vote cannot beat three lexical votes");
  assert.equal(w4[0]?.id, "sem", "w=4: vector weight above the lexical total must overtake");
});

test("recall() forwards vectors through to the ranking", () => {
  const store = [{ id: "age", title: "沈知夏", body: "24 岁，杭州人" }];
  const { block, hits } = recall(store, "我爸多大", {
    strategy: "hybrid+vector",
    minDice: 0.05,
    queryVector: Float32Array.from([1, 0]),
    docVectors: vecMap({ age: Float32Array.from([1, 0]) }),
    vectorWeight: 3,
    minCos: 0.3,
    budget: 4000,
    maxExtra: 0,
  });
  assert.equal(hits[0]?.id, "age");
  assert.match(block, /24 岁/);
});

test("indexTextForEmbedding matches recall.js indexText (title+body+subject)", () => {
  const record = { title: "T", body: "B", subject: "S" };
  assert.equal(indexTextForEmbedding(record), "T B S");
  assert.equal(indexTextForEmbedding({ title: "T", body: "", subject: "S" }), "T S");
  assert.equal(indexTextForEmbedding({}), "");
});

test("Embedder degrades to no-op when the runtime is not installed", async () => {
  // Point at an empty temp dir: importTransformers cannot resolve the package there, so
  // load() must resolve false and every encode must return null — never throw.
  const embedder = new Embedder({ moduleDir: process.cwd() });
  const ok = await embedder.load();
  assert.equal(ok, false, "absent dependency must load as false, not throw");
  assert.equal(await embedder.encodeQuery("x"), null);
  assert.equal(await embedder.encodeDocs([{ id: "a", title: "t" }]), null);
  const s = embedder.stats();
  assert.equal(s.ready, false);
  assert.equal(s.failed, true);
});
