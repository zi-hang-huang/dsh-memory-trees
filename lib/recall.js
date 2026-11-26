/**
 * v4 recall: local BM25 over character bigrams, plus gating, graph expansion and the
 * recall-zone renderer.
 *
 * Design constraints, each earned from an earlier failure:
 *
 * 1. **Pure and deterministic.** This runs on every `agent/pre-step`. Anything that
 *    varies between two identical calls — a timestamp, a counter, a Map iteration
 *    order — changes the rendered block, which changes the request prefix, which
 *    throws away the provider's cache. Measured hit rate before this feature was
 *    97-99%; that is the number this module must not break.
 *
 * 2. **Character bigrams, not a tokenizer.** Chinese has no word delimiters and there
 *    is no tokenizer dependency to lean on. Bigrams over characters are the standard
 *    zero-dependency answer. The cost is deliberate: 「保留」 and 「保存」 share the
 *    character 保 but no bigram, so they do not match. Direction is "miss, never
 *    over-match", because a wrongly recalled memory is worse than a missing one — it
 *    arrives looking authoritative.
 *
 * 3. **Silence is the default.** An empty result renders to `""` and appends nothing.
 *
 * `isSearchable` lives in `promote.js` because retirement is a property of the record,
 * not of the search; this module imports it rather than re-deriving the rules.
 */

import { isSearchable } from "./promote.js";
import { priceString } from "./pricing.js";
import { frameZone } from "./tree.js";

/** Okapi BM25 saturation and length-normalisation constants (standard defaults). */
const K1 = 1.2;
const B = 0.75;

/**
 * Character bigrams. A one-character string is its own token so short CJK queries do
 * not vanish, and an empty string yields no tokens at all.
 *
 * @param {string} text - input.
 * @returns {string[]} bigrams, in order of appearance.
 */
export function bigrams(text) {
  const chars = [...String(text ?? "").toLowerCase()];
  if (chars.length === 0) return [];
  if (chars.length === 1) return chars;
  const out = [];
  for (let i = 0; i + 1 < chars.length; i += 1) out.push(chars[i] + chars[i + 1]);
  return out;
}

/**
 * Character unigrams, CJK + alphanumeric only.
 *
 * v11 (P0): bigrams are precise but blind to a colloquial question that shares only
 * *characters* with the memorised sentence — 「我爸」 vs 「你爸」 share 爸 but no bigram.
 * Unigrams are the cheap second path that recovers those. Used only as a fused
 * ranking signal under `strategy: "hybrid"`; the default path stays pure bigram BM25
 * so nothing about the existing contract or cache behaviour changes.
 *
 * @param {string} text - input.
 * @returns {string[]} unique unigrams in order of appearance.
 */
export function unigrams(text) {
  const chars = [...String(text ?? "").toLowerCase()].filter((ch) => /[\p{Script=Han}a-z0-9]/u.test(ch));
  return [...new Set(chars)];
}

/**
 * Dice coefficient over two unigram sets: 2·|A∩B| / (|A|+|B|). Range 0..1, symmetric,
 * length-normalised (so a long memory node does not automatically out-score a short
 * one just by having more characters).
 *
 * @param {string[]} a - unigrams of one side.
 * @param {string[]} b - unigrams of the other side.
 * @returns {number} similarity in [0, 1].
 */
export function unigramDice(a, b) {
  if (a.length === 0 || b.length === 0) return 0;
  const setB = new Set(b);
  let shared = 0;
  for (const ch of a) if (setB.has(ch)) shared += 1;
  if (shared === 0) return 0;
  return (2 * shared) / (a.length + b.length);
}

/**
 * Rank documents against a query with BM25.
 *
 * @param {{id: string, text: string}[]} docs - searchable documents.
 * @param {string} query - free text.
 * @param {object} [options] - tuning.
 * @param {number} [options.topK] - maximum hits returned.
 * @param {number} [options.k1] - term-frequency saturation.
 * @param {number} [options.b] - length normalisation.
 * @returns {{id: string, score: number}[]} hits, highest score first.
 */
export function bm25Rank(docs, query, options = {}) {
  const topK = Number.isFinite(options.topK) ? options.topK : 5;
  const k1 = Number.isFinite(options.k1) ? options.k1 : K1;
  const b = Number.isFinite(options.b) ? options.b : B;
  if (!Array.isArray(docs) || docs.length === 0) return [];

  const docTokens = docs.map((doc) => bigrams(doc?.text));
  const lens = docTokens.map((tokens) => tokens.length);
  const totalLen = lens.reduce((sum, n) => sum + n, 0);
  if (totalLen === 0) return [];
  const avgLen = totalLen / docs.length || 1;

  // term -> [[docIndex, tf], ...]. Built per call: 500 docs measured at 0.049 ms,
  // which is far below any threshold worth caching for.
  const postings = new Map();
  for (let d = 0; d < docTokens.length; d += 1) {
    const tf = new Map();
    for (const token of docTokens[d]) tf.set(token, (tf.get(token) ?? 0) + 1);
    for (const [token, count] of tf) {
      let list = postings.get(token);
      if (!list) postings.set(token, (list = []));
      list.push([d, count]);
    }
  }

  const queryTokens = [...new Set(bigrams(query))];
  if (queryTokens.length === 0) return [];

  const scores = new Array(docs.length).fill(0);
  for (const token of queryTokens) {
    const list = postings.get(token);
    if (!list) continue;
    const df = list.length;
    const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
    for (const [d, tf] of list) {
      const denom = tf + k1 * (1 - b + b * (lens[d] / avgLen));
      scores[d] += idf * ((tf * (k1 + 1)) / denom);
    }
  }

  const hits = [];
  for (let d = 0; d < docs.length; d += 1) {
    if (scores[d] > 0) hits.push({ id: docs[d].id, score: scores[d] });
  }
  // Ties keep input order: `sort` is stable in V8, and re-ordering equal scores by id
  // would make the render depend on ids the model never sees.
  hits.sort((left, right) => right.score - left.score);
  return hits.slice(0, topK);
}

/**
 * Searchable text for one record. `subject` is included because it is what a user
 * actually types ("config.retain_tokens"), and because it is the key the supersede
 * chain is built on.
 *
 * @param {object} record - LTM record.
 * @returns {string} text to index.
 */
function indexText(record) {
  return [record?.title ?? "", record?.body ?? "", record?.subject ?? ""]
    .filter((part) => part !== "")
    .join(" ");
}

/**
 * The "family" a record belongs to, used as the edge in expansion.
 *
 * Priority (v8): **work → subject → session**.
 *   1. `work` (v8): every record about the same piece of work shares one `work:<name>`
 *      key, so a hit on any of them brings the whole work back. This is the structural
 *      edge that makes "同一个工作中的几条信息" recall together. `work` carries no date
 *      (see work.js), so the same work across days/sessions stays one family.
 *   2. `subject` is a dotted namespace (`config.retain_tokens`), so everything before
 *      the last dot is the family.
 *   3. Otherwise the first source session: two facts learned in the same session are
 *      often about the same task — the fallback when neither work nor subject exists.
 *
 * @param {object} record - LTM record.
 * @returns {string|null} family key.
 */
function familyOf(record) {
  // v8: work is the strongest edge — a work summary and its members all share it.
  const work = typeof record?.work === "string" ? record.work : "";
  if (work !== "") return `work:${work}`;
  const subject = typeof record?.subject === "string" ? record.subject : "";
  if (subject !== "") {
    const dot = subject.lastIndexOf(".");
    return `subject:${dot === -1 ? subject : subject.slice(0, dot)}`;
  }
  const sessionId = record?.sources?.[0]?.sessionId;
  return typeof sessionId === "string" ? `session:${sessionId}` : null;
}

/**
 * Expand a seed set with records from the same families — one hop, capped.
 *
 * This is what stands in for "graph expansion" in the plan. It does not fix
 * paraphrase; it answers "I matched one fact about config, what else is under config".
 * One hop only: a multi-hop walk over a store this small creates false relationships
 * faster than it finds real ones.
 *
 * @param {object[]} records - LTM records.
 * @param {string[]} seedIds - ids already recalled.
 * @param {object} [options] - expansion limits.
 * @param {number} [options.maxExtra] - extra records allowed; 0 disables expansion.
 * @returns {string[]} ids to add, best first.
 */
export function expandRecall(records, seedIds, options = {}) {
  const maxExtra = Number.isFinite(options.maxExtra) ? options.maxExtra : 2;
  if (!Array.isArray(seedIds) || seedIds.length === 0) return [];
  if (maxExtra <= 0) return [];
  if (!Array.isArray(records) || records.length === 0) return [];

  const searchable = records.filter(isSearchable);
  const byId = new Map(searchable.map((record) => [record.id, record]));

  const wanted = new Set();
  for (const id of seedIds) {
    const seed = byId.get(id);
    if (!seed) continue;
    const key = familyOf(seed);
    if (key != null) wanted.add(key);
  }
  if (wanted.size === 0) return [];

  const seedSet = new Set(seedIds);
  const candidates = searchable
    .filter((record) => !seedSet.has(record.id))
    .sort((left, right) => {
      const byWeight = (right.weight ?? 0) - (left.weight ?? 0);
      if (byWeight !== 0) return byWeight;
      // Plain comparison, not localeCompare: the latter depends on the process locale
      // and would make the render non-reproducible across machines.
      return String(left.id) < String(right.id) ? -1 : String(left.id) > String(right.id) ? 1 : 0;
    });

  const picked = [];
  const pushIfRoom = (record) => {
    if (picked.length >= maxExtra) return;
    if (record == null) return;
    if (seedSet.has(record.id) || picked.includes(record.id)) return;
    picked.push(record.id);
  };

  // (a) v8: a hit on a work member should first bring its pivot (the work outline),
  // because the pivot is the readable "what else is in this work" anchor. Explicit
  // parentId beats a generic family match, so pivot selection is not left to weight ties.
  const byIdAll = new Map(searchable.map((record) => [record.id, record]));
  for (const id of seedIds) {
    if (picked.length >= maxExtra) break;
    const seed = byIdAll.get(id);
    if (!seed) continue;
    const pid = typeof seed.parentId === "string" ? seed.parentId : null;
    if (pid != null) pushIfRoom(byIdAll.get(pid));
  }

  // (b) then fill from the same families (work/subject/session), best (weight) first.
  for (const record of candidates) {
    if (picked.length >= maxExtra) break;
    const key = familyOf(record);
    if (key != null && wanted.has(key)) pushIfRoom(record);
  }
  return picked;
}

/**
 * Render recalled records as a framed recall zone.
 *
 * Empty results render to `""` rather than an empty block: an empty block still
 * occupies a surface slot and would be re-sent every turn for nothing.
 *
 * Deliberately minimal — title, then body only when there is one. No ids, no scores,
 * no provenance: `sources` is audit material and putting it here would both cost
 * tokens and teach the model to cite things the user cannot see. Input order is
 * preserved so the caller's ranking survives.
 *
 * @param {object[]} records - selected records, best first.
 * @returns {string} framed block, or `""` when there is nothing to show.
 */
export function renderRecallBlock(records) {
  if (!Array.isArray(records) || records.length === 0) return "";
  const lines = [];
  for (const record of records) {
    const title = String(record?.title ?? "").trim();
    const body = String(record?.body ?? "").trim();
    if (title === "" && body === "") continue;
    // v8: a work summary is an outline of related items; render it as a header line so
    // the model reads it as "these belong to one work", not as one more flat fact.
    if (record?.kind === "work-summary") {
      lines.push(body === "" ? `- ${title}` : `- ${title}（${body}）`);
      continue;
    }
    if (body === "") lines.push(`- ${title}`);
    else if (title === "") lines.push(`- ${body}`);
    else lines.push(`- ${title}：${body}`);
  }
  if (lines.length === 0) return "";
  return frameZone("recall", lines.join("\n"));
}

/**
 * Cosine similarity between two already-normalised vectors.
 *
 * The embedder normalises on encode (`normalize: true`), so the dot product IS the
 * cosine and no extra sqrt is needed. Kept here rather than in `embedder.js` so that
 * `vectorRank` is a pure function testable without any model.
 *
 * @param {ArrayLike<number>} a - first vector.
 * @param {ArrayLike<number>} b - second vector.
 * @returns {number} cosine similarity (dot product of unit vectors), in [-1, 1].
 */
export function cosine(a, b) {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) s += a[i] * b[i];
  return s;
}

/**
 * Rank documents by cosine similarity to a query vector (the 4th recall signal).
 *
 * Pure and synchronous: it is handed vectors that were already computed outside this
 * module (encoding is async and lives in `embedder.js`). This keeps the whole of
 * `recall.js` synchronous and deterministic, which the provider-cache contract
 * (§1 of the module header) depends on — two identical calls still produce
 * byte-identical output because the vectors are a deterministic function of the text.
 *
 * A document with no vector is skipped entirely: that signal simply does not vote for
 * it, exactly like a doc absent from BM25's postings. This is what lets a partially
 * warmed index degrade gracefully instead of failing the turn.
 *
 * @param {{id: string}[]} docs - searchable documents.
 * @param {ArrayLike<number>} queryVector - normalised query embedding.
 * @param {Map<string, ArrayLike<number>>} docVectors - id → normalised embedding.
 * @param {object} [options] - tuning.
 * @param {number} [options.topK] - maximum hits; default all docs.
 * @param {number} [options.minCos] - similarity floor; default 0 (no floor).
 * @returns {{id: string, score: number}[]} hits, highest cosine first.
 */
export function vectorRank(docs, queryVector, docVectors, options = {}) {
  const topK = Number.isFinite(options.topK) ? options.topK : docs.length;
  const minCos = Number.isFinite(options.minCos) ? options.minCos : 0;
  if (!Array.isArray(docs) || docs.length === 0) return [];
  if (!queryVector || !(docVectors instanceof Map)) return [];
  const scored = [];
  for (const doc of docs) {
    const v = docVectors.get(doc.id);
    if (!v) continue;
    const s = cosine(queryVector, v);
    if (s >= minCos) scored.push({ id: doc.id, score: s });
  }
  // Stable: equal cosines keep the original doc order (same tie rule as bm25Rank).
  scored.sort((left, right) => right.score - left.score);
  return scored.slice(0, topK);
}

/**
 * Hybrid lexical ranking (v11 / P0): fuse three independent signals with Reciprocal
 * Rank Fusion, so a document only has to be *strong on one axis* to surface.
 *
 * Why RRF and not a weighted score: BM25 scores and a Dice coefficient live on
 * different scales and the right weight depends on the corpus, which we cannot know
 * at call time. RRF only compares ranks, so it needs no scale calibration and stays
 * deterministic (ties broken by the stable input order, like `bm25Rank`).
 *
 * The three signals, each covering a failure the others miss:
 *   1. **BM25 bigram** — exact identifiers and rare shared terms ("retainTokens").
 *   2. **Unigram Dice** — a colloquial query that shares characters but not bigrams
 *      with the memory ("我爸" vs "你爸", "全名咋写" vs "我叫沈知夏"). Length-normalised
 *      so a long node cannot win by sheer character count.
 *   3. **Longest shared substring** — rewards a contiguous run ("夜班见闻") that both
 *      a bigram match and a scattered unigram overlap would understate.
 *
 * A document enters the candidate pool if ANY signal fires above its floor. The floor
 * for Dice/lcs is deliberately low but non-zero: a single shared character is noise,
 * and this store is full of them (量, 的, 了).
 *
 * @param {{id: string, text: string}[]} docs - searchable documents.
 * @param {string} query - free text.
 * @param {object} [options] - tuning.
 * @param {number} [options.topK] - maximum hits returned.
 * @param {number} [options.minDice] - unigram-Dice floor; default 0.2.
 * @param {number} [options.minLcs] - longest-shared-substring floor in chars; default 2.
 * @param {number} [options.rrfK] - RRF rank constant; default 60 (standard).
 * @param {ArrayLike<number>} [options.queryVector] - 4th-signal query embedding.
 * @param {Map<string, ArrayLike<number>>} [options.docVectors] - 4th-signal doc embeddings.
 * @param {number} [options.vectorWeight] - votes the vector axis casts; default 1.
 * @param {number} [options.minCos] - cosine floor for the vector axis; default 0.
 * @returns {{id: string, score: number}[]} hits, highest fused score first.
 */
export function hybridRank(docs, query, options = {}) {
  const topK = Number.isFinite(options.topK) ? options.topK : 5;
  const minDice = Number.isFinite(options.minDice) ? options.minDice : 0.2;
  const minLcs = Number.isFinite(options.minLcs) ? options.minLcs : 2;
  const rrfK = Number.isFinite(options.rrfK) ? options.rrfK : 60;
  if (!Array.isArray(docs) || docs.length === 0) return [];

  const qUni = unigrams(query);
  if (qUni.length === 0) return [];
  const qBig = [...new Set(bigrams(query))];
  const qNorm = String(query ?? "").toLowerCase().replace(/\s+/g, "");

  // Signal 1: BM25 bigram (reuse the tuned ranker, rank over the whole corpus).
  const bm = bm25Rank(docs, query, { topK: docs.length });

  // Signal 2: unigram Dice over every doc.
  const docUni = docs.map((doc) => unigrams(doc?.text));
  const dice = docs.map((_, i) => unigramDice(qUni, docUni[i]));

  // Signal 3: longest shared contiguous substring (char-level), floored.
  const lcs = docs.map((doc) => longestSharedRun(qNorm, String(doc?.text ?? "").toLowerCase().replace(/\s+/g, "")));

  // Rank each signal independently (1-based), then fuse. A doc absent from a signal's
  // ranking contributes nothing from it — that is the point: one strong axis suffices.
  const rankBy = (values, floor) => {
    const idx = values
      .map((v, i) => [i, v])
      .filter(([, v]) => v > floor)
      .sort((x, y) => (y[1] - x[1]) || (x[0] - y[0]));
    const map = new Map();
    idx.forEach(([i], rank) => map.set(i, rank + 1));
    return map;
  };
  // BM25's natural floor is 0 (score>0 means a shared bigram exists); the caller's
  // minScore gate is applied later by `selectRecall`, not here, to keep the two
  // strategies' gating policy in one place.
  const bmRank = new Map(bm.map((h, rank) => [docs.findIndex((d) => d.id === h.id), rank + 1]));
  const diceRank = rankBy(dice, minDice);
  const lcsRank = rankBy(lcs, minLcs - 1); // lcs is an integer; >floor means >=minLcs

  const fused = new Map();
  const add = (rankMap, weight = 1) => {
    for (const [i, rank] of rankMap) fused.set(i, (fused.get(i) ?? 0) + weight / (rrfK + rank));
  };
  add(bmRank);
  add(diceRank);
  add(lcsRank);

  // Signal 4 (v12): cosine over embeddings. Only fires when the caller pre-computed
  // vectors (the async encode lives in `embedder.js`; without vectors this whole block
  // is skipped and the result is byte-identical to the 3-signal hybridRank above).
  //
  // The vector axis casts `vectorWeight` votes instead of 1. This is NOT cosmetic: the
  // stage-0 study measured that one semantic vote against three lexical votes lets the
  // lexical noise outvote a correct semantic hit — equal weight lost ground, w=3 (= the
  // number of lexical paths) gained +5.32pp over 489 questions with zero per-persona
  // regression. Do not "simplify" this back to 1.
  if (options.queryVector && options.docVectors instanceof Map) {
    const vecHits = vectorRank(docs, options.queryVector, options.docVectors, {
      topK: docs.length,
      minCos: options.minCos,
    });
    const vecRank = new Map();
    for (const hit of vecHits) {
      const i = docs.findIndex((doc) => doc.id === hit.id);
      if (i >= 0) vecRank.set(i, vecRank.size + 1);
    }
    const vectorWeight = Number.isFinite(options.vectorWeight) ? options.vectorWeight : 1;
    add(vecRank, vectorWeight);
  }

  const hits = [];
  for (const [i, score] of fused) {
    if (score <= 0) continue;
    hits.push({ id: docs[i].id, score });
  }
  // Stable: equal fused scores keep the original doc order.
  hits.sort((left, right) => right.score - left.score);
  return hits.slice(0, topK);
}

/**
 * Longest contiguous run of characters shared between two already-normalised strings.
 * O(n·m) DP with a rolling row; strings here are a query (<40 chars) and one record
 * (<1k chars), so this is microseconds and needs no index.
 *
 * @param {string} a - normalised string.
 * @param {string} b - normalised string.
 * @returns {number} length of the longest common substring, in characters.
 */
export function longestSharedRun(a, b) {
  if (!a || !b) return 0;
  const s1 = [...a];
  const s2 = [...b];
  if (s1.length === 0 || s2.length === 0) return 0;
  let prev = new Array(s2.length + 1).fill(0);
  let best = 0;
  for (let i = 1; i <= s1.length; i += 1) {
    const cur = new Array(s2.length + 1).fill(0);
    for (let j = 1; j <= s2.length; j += 1) {
      if (s1[i - 1] === s2[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      }
    }
    prev = cur;
  }
  return best;
}

/**
 * Select the records to recall: filter, rank, then trim to a token budget.
 *
 * Filtering uses `isSearchable` from `promote.js` — retirement is a property of the
 * record, and `mergeLtm` only *marks* records, never removes them. A recall path that
 * skipped this check would keep serving superseded values while the store looked
 * correct.
 *
 * Two strategies:
 *   - `"bm25"` (default): unchanged bigram BM25 with a score floor. Byte-for-byte the
 *     pre-v11 behaviour, so existing callers and the provider-cache contract are safe.
 *   - `"hybrid"` (v11 / P0): RRF-fused BM25 + unigram-Dice + longest-shared-run. The
 *     `minScore` floor does not apply (RRF scores are ~0.0x and not comparable); a doc
 *     is admitted only if it clears the per-signal floors instead.
 *
 * @param {object[]} records - LTM records.
 * @param {string} query - free text.
 * @param {object} [options] - gating.
 * @param {string} [options.strategy] - "bm25" (default) | "hybrid" | "vector" | "hybrid+vector".
 * @param {number} [options.topK] - candidates to rank.
 * @param {number} [options.minScore] - BM25 score floor (bm25 strategy only).
 * @param {number} [options.minDice] - unigram-Dice floor (hybrid only).
 * @param {number} [options.minLcs] - longest-shared-run floor in chars (hybrid only).
 * @param {ArrayLike<number>} [options.queryVector] - query embedding (vector strategies).
 * @param {Map<string, ArrayLike<number>>} [options.docVectors] - doc embeddings (vector strategies).
 * @param {number} [options.vectorWeight] - vector-axis votes in RRF (hybrid+vector only).
 * @param {number} [options.minCos] - cosine floor (vector strategies).
 * @param {number} [options.budget] - token ceiling for the selected records.
 * @returns {object[]} selected records, best first.
 */
export function selectRecall(records, query, options = {}) {
  if (typeof query !== "string" || query.trim() === "") return [];
  if (!Array.isArray(records) || records.length === 0) return [];

  // A vector strategy without vectors is not an error, it is an un-warmed index: fall
  // back to the pure lexical path it is built on, so recall never fails because the
  // embedder did not load. That is the whole point of making the vector axis optional.
  //
  // "hybrid+vector" routes to the "hybrid" branch: hybridRank itself applies the vector
  // axis only when queryVector && docVectors are present, so one ranker covers both the
  // 3-signal and 4-signal cases with identical lexical logic.
  const hasVectors = options.queryVector != null && options.docVectors instanceof Map;
  let strategy = options.strategy;
  if (strategy === "hybrid+vector") strategy = "hybrid";
  if (strategy === "vector" && !hasVectors) strategy = "hybrid";
  if (strategy !== "hybrid" && strategy !== "vector") strategy = "bm25";

  const topK = Number.isFinite(options.topK) ? options.topK : 5;
  const budget = Number.isFinite(options.budget) ? options.budget : 1200;

  const searchable = records.filter(isSearchable);
  if (searchable.length === 0) return [];

  const byId = new Map(searchable.map((record) => [record.id, record]));
  const docs = searchable.map((record) => ({ id: record.id, text: indexText(record) }));

  let ranked;
  if (strategy === "vector") {
    ranked = vectorRank(docs, options.queryVector, options.docVectors, {
      topK,
      minCos: options.minCos,
    });
  } else if (strategy === "hybrid") {
    ranked = hybridRank(docs, query, {
      topK,
      minDice: options.minDice,
      minLcs: options.minLcs,
      queryVector: options.queryVector,
      docVectors: options.docVectors,
      vectorWeight: options.vectorWeight,
      minCos: options.minCos,
    });
  } else {
    const minScore = Number.isFinite(options.minScore) ? options.minScore : 1.0;
    ranked = bm25Rank(docs, query, { topK }).filter((hit) => hit.score >= minScore);
  }

  const selected = [];
  let used = 0;
  for (const hit of ranked) {
    const record = byId.get(hit.id);
    if (!record) continue;
    const cost = priceString(`${record.title ?? ""}: ${record.body ?? ""}`);
    if (selected.length > 0 && used + cost > budget) break;
    if (selected.length === 0 && cost > budget) break;
    selected.push(record);
    used += cost;
  }
  return selected;
}

/**
 * The whole recall pipeline behind one call: filter → rank → trim → expand → render.
 *
 * One entry point so the pre-step hook and the `memory_recall` tool cannot drift: the
 * block the model sees automatically is produced by exactly the same code an explicit
 * tool call would run.
 *
 * `maxExtra: 0` disables expansion. Expansion runs *after* the budget trim so a large
 * family cannot push the seed set out of budget; the expanded records get whatever
 * room is left and are capped by `maxExtra` (default 2).
 *
 * @param {object[]} records - LTM records.
 * @param {string} query - free text.
 * @param {object} [options] - gating.
 * @param {boolean} [options.enabled] - when false, recalls nothing (config switch).
 * @param {string} [options.strategy] - "bm25" | "hybrid" | "vector" | "hybrid+vector".
 * @param {number} [options.topK] - candidates to rank.
 * @param {number} [options.minScore] - BM25 score floor.
 * @param {number} [options.budget] - token ceiling.
 * @param {number} [options.maxExtra] - family-expansion limit; 0 disables.
 * @param {ArrayLike<number>} [options.queryVector] - query embedding (vector strategies).
 * @param {Map<string, ArrayLike<number>>} [options.docVectors] - doc embeddings (vector strategies).
 * @param {number} [options.vectorWeight] - vector-axis votes in RRF.
 * @param {number} [options.minCos] - cosine floor (vector strategies).
 * @returns {{hits: object[], expanded: object[], block: string}} result.
 */
export function recall(records, query, options = {}) {
  const empty = { hits: [], expanded: [], block: "" };
  if (options.enabled === false) return empty;

  const hits = selectRecall(records, query, {
    strategy: options.strategy,
    topK: options.topK,
    minScore: options.minScore,
    minDice: options.minDice,
    minLcs: options.minLcs,
    budget: options.budget,
    queryVector: options.queryVector,
    docVectors: options.docVectors,
    vectorWeight: options.vectorWeight,
    minCos: options.minCos,
  });
  if (hits.length === 0) return empty;

  const maxExtra = Number.isFinite(options.maxExtra) ? options.maxExtra : 2;
  const extraIds = expandRecall(records, hits.map((record) => record.id), { maxExtra });
  const byId = new Map(records.filter(isSearchable).map((record) => [record.id, record]));
  const expanded = extraIds.map((id) => byId.get(id)).filter(Boolean);

  return { hits, expanded, block: renderRecallBlock([...hits, ...expanded]) };
}
