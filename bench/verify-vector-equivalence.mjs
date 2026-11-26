/**
 * Equivalence gate: production `hybridRank` (with the vector axis) MUST reproduce the
 * ranking of the bench implementation that produced the +5.32pp result.
 *
 * The stage-0 study measured the effect with `bench/probe-p0-vec.mjs`'s
 * `hybridPlusVectorRank`. Stage 1 re-implemented the same fusion inside `recall.js`
 * (as an optional 4th axis on `hybridRank`). If the two rank differently on real
 * inputs, the measured gain does not transfer — so this script drives both over many
 * randomised corpora and asserts the ordered id list is identical every time.
 *
 * Run: node bench/verify-vector-equivalence.mjs
 */
import { hybridRank, unigrams, unigramDice, longestSharedRun } from "../lib/recall.js";

// ---- verbatim copy of bench/probe-p0-vec.mjs's fusion, kept independent on purpose ----
function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}
function vectorRankRef(docs, queryVector, docVectors, options = {}) {
  const topK = Number.isFinite(options.topK) ? options.topK : docs.length;
  const minCos = Number.isFinite(options.minCos) ? options.minCos : 0;
  const scored = [];
  for (const doc of docs) {
    const v = docVectors.get(doc.id);
    if (!v) continue;
    const s = cosine(queryVector, v);
    if (s >= minCos) scored.push({ id: doc.id, score: s });
  }
  scored.sort((x, y) => y.score - x.score);
  return scored.slice(0, topK);
}
function bm25RankRef(docs, query) {
  // The bench reuses lib's bm25Rank, but hybridRank also calls the same one; here we
  // only need the *rank positions* it produces, which both sides derive identically
  // because they call the same lib function. We re-derive via the lib import below.
  return null;
}
function hybridPlusVectorRankRef(docs, query, opts) {
  const topK = opts.topK;
  const minDice = opts.minDice;
  const minLcs = opts.minLcs;
  const rrfK = opts.rrfK ?? 60;
  const qUni = unigrams(query);
  if (qUni.length === 0) return [];
  const qNorm = String(query ?? "").toLowerCase().replace(/\s+/g, "");
  const bm = BM25(docs, query, { topK: docs.length });
  const docUni = docs.map((d) => unigrams(d?.text));
  const dice = docs.map((_, i) => unigramDice(qUni, docUni[i]));
  const lcs = docs.map((d) => longestSharedRun(qNorm, String(d?.text ?? "").toLowerCase().replace(/\s+/g, "")));
  const rankBy = (values, floor) => {
    const idx = values.map((v, i) => [i, v]).filter(([, v]) => v > floor)
      .sort((x, y) => (y[1] - x[1]) || (x[0] - y[0]));
    const map = new Map();
    idx.forEach(([i], rank) => map.set(i, rank + 1));
    return map;
  };
  const bmRank = new Map(bm.map((h, rank) => [docs.findIndex((d) => d.id === h.id), rank + 1]));
  const diceRank = rankBy(dice, minDice);
  const lcsRank = rankBy(lcs, minLcs - 1);
  const vecHits = vectorRankRef(docs, opts.queryVector, opts.docVectors, { topK: docs.length, minCos: opts.minCos });
  const vecRank = new Map();
  vecHits.forEach((h) => {
    const i = docs.findIndex((d) => d.id === h.id);
    if (i >= 0) vecRank.set(i, vecRank.size + 1);
  });
  const fused = new Map();
  const add = (rankMap, weight = 1) => {
    for (const [i, rank] of rankMap) fused.set(i, (fused.get(i) ?? 0) + weight / (rrfK + rank));
  };
  add(bmRank);
  add(diceRank);
  add(lcsRank);
  add(vecRank, opts.vectorWeight);
  const hits = [];
  for (const [i, score] of fused) {
    if (score <= 0) continue;
    hits.push({ id: docs[i].id, score });
  }
  hits.sort((x, y) => y.score - x.score);
  return hits.slice(0, topK);
}

// bm25Rank must be the SAME function both sides use — import it to guarantee that.
let BM25;
{
  const mod = await import("../lib/recall.js");
  BM25 = mod.bm25Rank;
}

// ---- random corpora: mixed CJK, latin identifiers, overlaps ----
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261126);
const CJK = "的了一是我你他她好不好行能来去就这那有没还上下课班猫粮夜店面条电影天气眼睛腰疼";
const LATIN = ["retainTokens", "config", "skill-catalog", "test", "dsh", "memory", "vector"];
function pickPool() {
  const s = [];
  for (let i = 0; i < 6; i += 1) s.push(CJK[Math.floor(rand() * CJK.length)]);
  if (rand() < 0.3) s.push(LATIN[Math.floor(rand() * LATIN.length)]);
  if (rand() < 0.5) s.push(CJK[Math.floor(rand() * CJK.length)]);
  return s;
}
function makeDoc(id) {
  const n = 1 + Math.floor(rand() * 3);
  const parts = [];
  for (let i = 0; i < n; i += 1) parts.push(pickPool().join(""));
  return { id, text: parts.join(" ") };
}
function makeVec(dim) {
  const v = new Float32Array(dim);
  let norm = 0;
  for (let i = 0; i < dim; i += 1) { v[i] = rand() * 2 - 1; norm += v[i] * v[i]; }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i += 1) v[i] /= norm;
  return v;
}

const settings = [
  { vectorWeight: 1, minDice: 0.05, minLcs: 2, minCos: 0.3 },
  { vectorWeight: 3, minDice: 0.05, minLcs: 2, minCos: 0.3 }, // the validated config
  { vectorWeight: 3, minDice: 0.2, minLcs: 2, minCos: 0.0 },
  { vectorWeight: 8, minDice: 0.1, minLcs: 3, minCos: -1 },
];

let cases = 0;
let mismatches = 0;
for (let trial = 0; trial < 400; trial += 1) {
  const nDocs = 1 + Math.floor(rand() * 12);
  const docs = Array.from({ length: nDocs }, (_, i) => makeDoc(`d${i}`));
  const qPool = pickPool();
  const query = qPool.join("");
  const dim = 8;
  const queryVector = makeVec(dim);
  const docVectors = new Map();
  for (const d of docs) if (rand() < 0.85) docVectors.set(d.id, makeVec(dim)); // 15% cold

  for (const cfg of settings) {
    const ref = hybridPlusVectorRankRef(docs, query, { topK: docs.length, ...cfg, queryVector, docVectors });
    const prod = hybridRank(docs, query, {
      topK: docs.length,
      minDice: cfg.minDice,
      minLcs: cfg.minLcs,
      rrfK: 60,
      queryVector,
      docVectors,
      vectorWeight: cfg.vectorWeight,
      minCos: cfg.minCos,
    });
    cases += 1;
    const refIds = ref.map((h) => h.id).join(",");
    const prodIds = prod.map((h) => h.id).join(",");
    if (refIds !== prodIds) {
      mismatches += 1;
      if (mismatches <= 3) {
        console.log(`MISMATCH trial=${trial} cfg=${JSON.stringify(cfg)}`);
        console.log(`  query=${query}`);
        console.log(`  ref =${refIds}`);
        console.log(`  prod=${prodIds}`);
      }
    }
  }
}

console.log(`\ncompared ${cases} rankings across ${settings.length} configs x 400 corpora`);
console.log(mismatches === 0 ? "✅ IDENTICAL — production hybridRank matches the validated bench fusion" : `❌ ${mismatches} mismatches`);
process.exit(mismatches === 0 ? 0 : 1);
