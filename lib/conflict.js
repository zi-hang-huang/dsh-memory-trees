/**
 * v10 阶段1：冲突检测的纯逻辑（不接模型）。
 *
 * 解决的问题（v10 方案 §0–§2）：supersede 的唯一入口是 `subject`，而 `subject` 只有
 * 规则能产（配置标识符 / 引号短键），散文事实（"评审改到周三"）永远拿不到 subject，
 * 于是"改口"在记忆里表现为两条并存。方案把识别交给模型：
 *
 *   ① 本地检索找出"疑似同一对象"的旧候选（本文件 `findConflictCandidates`）；
 *   ② 把 (新事实, 候选) 摆给模型判三态（`buildConflictPrompt` / `parseConflictAnswer`）；
 *   ③ revise 才落地 supersede；add / conflict 不动（阶段2 的活）。
 *
 * 本文件只做 ①② 的纯逻辑：零模型、零 IO、零随机。同一输入必得同一输出
 * （provider 缓存契约，recall.js §1 同款）。任何一步失败都向下游给出
 * "没有候选 / 解析为空"，由调用方降级为不合并——绝不让解析错误变成误合并。
 *
 * 检索口径与 recall 完全一致：`isSearchable` 过滤 + `indexTextForEmbedding` 拼文本 +
 * `hybridRank` 打分。`minCos` 语义与 recall.js 相同：只作用于向量轴（有向量时生效），
 * 无向量自动降级、不改变词法候选。
 *
 * @module dsh-memory/conflict
 */

import { isSearchable } from "./promote.js";
import { hybridRank } from "./recall.js";
import { indexTextForEmbedding } from "./embedder.js";

/** 三态：revise=新替换旧；add=新信息不冲突；conflict=真矛盾不自动解决。 */
export const RELATIONS = Object.freeze(["revise", "add", "conflict"]);

/** 每条新记录最多取几个候选丢给模型（v10 方案 §3.2 数据流：topK=3）。 */
export const CONFLICT_TOP_K = 3;

/** 向量轴余弦下限：低于它不算"疑似同对象"，直接按现状写入（v10 方案 §3.2）。 */
export const CONFLICT_MIN_COS = 0.72;

/**
 * subject 命中时额外加几票（单位与 hybridRank 的一个词法信号相同）。
 *
 * 为什么需要它（v10 实测缺陷）：候选检索原先只按文本相似度排序，于是「新事实改了口」
 * 会被配给"正文里恰好提过这句话"的流水账，而不是 subject 相同的那条结构化决策。
 * 台账里 LanceDB 那条被配给「工作：精读人工嗅觉神经系统」（subject=null）就是实例。
 *
 * 取 3 的理由：hybridRank 的融合分是 `Σ weight/(60+rank)`，一个词法信号首名约 1/61≈0.0164，
 * 三个信号全中约 0.049。给 subject 命中加 3 票（≈0.049）正好等于"三个词法信号全中"，
 * 足以把同 subject 的记录顶到无关流水账之前，但**不会**压过文本高度相似的强命中
 * （词法 3 票 + 向量 3 票 ≈ 0.098），所以它只在"文本相似度分不开"时才起作用。
 */
export const CONFLICT_SUBJECT_BOOST = 3;

/** 候选文本展示上限（prompt 只喂 gist，正文再长也要截）。 */
const CLIP_TITLE = 140;
const CLIP_BODY = 300;
const MAX_WHY = 200;

/** Clip a string to `n` chars, marking truncation so the model knows text was cut. */
function clip(value, n) {
  const s = String(value ?? "");
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

/**
 * Canonicalise a `subject` for equality tests.
 *
 * Must match how `promote.js` stamps it (`trim().toLowerCase() || null`), otherwise a
 * record written by an older path with different casing would never match its twin and
 * the boost would silently do nothing. Empty/absent subject is `""`, never `null`, so
 * the caller can use one string comparison for both sides.
 *
 * @param {unknown} value - raw `record.subject`.
 * @returns {string} lower-cased, trimmed subject, or `""` when there is none.
 */
function normalizeSubject(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * For each new record, find the old records it might *replace*.
 *
 * Pure and synchronous: it reuses the exact ranking pipeline the rest of the plugin
 * recalls with (`hybridRank` over `indexTextForEmbedding`, `isSearchable` gating), so
 * a candidate here is exactly the record a user-side query would surface. The result
 * is deliberately **not** a merge decision: no record is written, no subject is
 * stamped, nothing is superseded. This file only proposes candidates — the model
 * judges (stage 2), the user decides (conflict), and the rules only ever land a
 * `revise` verdict.
 *
 * `minCos` keeps `recall.js` semantics: it floors only the vector axis when vectors
 * are supplied and has no effect on the lexical path, so an un-warmed index degrades
 * to exactly today's lexical behaviour instead of dropping every candidate.
 *
 * @param {object|object[]} incoming - new record(s) being promoted.
 * @param {object[]} existing - current LTM store.
 * @param {object} [options] - gating, mirrors recall.js.
 * @param {number} [options.topK] - candidates per new record (default `CONFLICT_TOP_K`).
 * @param {number} [options.minCos] - cosine floor for the vector axis (default `CONFLICT_MIN_COS`).
 * @param {number} [options.minDice] - unigram-Dice floor (hybrid only, same defaults as recall).
 * @param {number} [options.minLcs] - longest-shared-substring floor in chars.
 * @param {ArrayLike<number>} [options.queryVector] - query embedding (vector strategies).
 * @param {Map<string, ArrayLike<number>>} [options.docVectors] - doc embeddings.
 * @param {(record: object) => boolean} [options.visible] - v14: partition gate. When given,
 *   a candidate must ALSO satisfy this predicate, so a record in another (private)
 *   partition can never be proposed as a conflict partner for this one.
 * @returns {{newRec: object, candidates: {record: object, score: number}[]}[]}
 *   one entry per non-empty incoming record, best candidates first. Records with no
 *   id, or whose index text is empty, are skipped entirely.
 */
export function findConflictCandidates(incoming, existing, options = {}) {
  const topK = Number.isFinite(options.topK) && options.topK > 0 ? options.topK : CONFLICT_TOP_K;
  const minCos = Number.isFinite(options.minCos) ? options.minCos : CONFLICT_MIN_COS;
  const minDice = Number.isFinite(options.minDice) ? options.minDice : 0.2;
  const minLcs = Number.isFinite(options.minLcs) ? options.minLcs : 2;
  // v14: the partition gate is applied ONCE here, at the same place `isSearchable`
  // already filters, so every downstream path (vector hits, subject boost, ranking)
  // only ever sees records this partition is allowed to compare against. Applying it
  // later — e.g. only to the final topK — would let a cross-partition record win a
  // slot and then get dropped, silently shrinking the candidate pool.
  const visible = typeof options.visible === "function" ? options.visible : null;

  const items = Array.isArray(incoming) ? incoming : [incoming];
  const searchable = (existing ?? []).filter((record) => isSearchable(record) && (visible === null || visible(record)));
  if (items.length === 0 || searchable.length === 0) return [];

  const byId = new Map(searchable.map((record) => [record.id, record]));
  const docs = searchable.map((record) => ({ id: record.id, text: indexTextForEmbedding(record) }));

  const out = [];
  for (const newRec of items) {
    if (newRec == null || typeof newRec.id !== "string" || newRec.id === "") continue;
    const query = indexTextForEmbedding(newRec);
    if (query.trim() === "") continue;

    const hits = hybridRank(docs, query, { topK, minDice, minLcs, queryVector: options.queryVector, docVectors: options.docVectors, minCos });

    // subject 命中加权：把「同一 subject」这个结构化信号补进候选排序。
    //
    // 只加票、不做硬过滤，原因有两个：
    //   ① 新记录常常没有 subject（散文事实拿不到），此时这个信号整体不存在，
    //      排序必须原样退回纯文本相似度——硬过滤会让这类记录永远找不到候选；
    //   ② subject 相同也不一定是改口（同一属性补充细节就是 add），判定权仍在模型，
    //      这里只负责让它**看见**该看的那条。
    //
    // topK 之外的 subject 命中要能被捞回来，所以这里不是在 hits 上排序，而是把
    // subject 命中的记录先并进来再统一排序：否则一条文本相似度排第 4 的同 subject
    // 记录会被 topK 截断，加权也就无从谈起。
    const newSubject = normalizeSubject(newRec.subject);
    const scored = new Map();
    for (const hit of hits) {
      if (hit.id === newRec.id) continue;
      scored.set(hit.id, hit.score);
    }
    if (newSubject !== "") {
      for (const record of searchable) {
        if (record.id === newRec.id) continue;
        if (normalizeSubject(record.subject) !== newSubject) continue;
        const base = scored.get(record.id) ?? 0;
        scored.set(record.id, base + CONFLICT_SUBJECT_BOOST / (60 + 1));
      }
    }

    const ranked = [...scored.entries()].sort((left, right) => right[1] - left[1]);
    const candidates = [];
    for (const [id, score] of ranked.slice(0, topK)) {
      const record = byId.get(id);
      if (!record) continue;
      candidates.push({ record, score });
    }
    out.push({ newRec, candidates });
  }
  return out;
}

/**
 * Build the one user message that asks the model to classify new-vs-old pairs.
 *
 * One call per batch: every new record and its candidates are inlined, so the model
 * answers in a single JSON array instead of one request per record — the bounded-cost
 * property of the design (v10 §3.3). Each entry carries ids so answers can be matched
 * back without relying on order; bodies are clipped hard because a decision only
 * needs the gist.
 *
 * @param {{newRec: object, candidates: {record: object, score: number}[]}[]} pairs
 *   output of {@link findConflictCandidates}.
 * @returns {string} prompt, or `""` when there is nothing to ask about.
 */
export function buildConflictPrompt(pairs) {
  const blocks = [];
  (pairs ?? []).forEach((pair, index) => {
    const rec = pair?.newRec;
    if (rec == null || typeof rec.id !== "string" || rec.id === "") return;
    const title = String(rec.title ?? "");
    const body = String(rec.body ?? "");
    const lines = [`${index + 1}. 新事实 [${rec.id}]`];
    lines.push(`   内容：${title === "" && body === "" ? "（空）" : [title, body].filter(Boolean).join("：")}`);

    const candidates = Array.isArray(pair?.candidates) ? pair.candidates : [];
    if (candidates.length === 0) {
      lines.push("   候选旧记录：无");
    } else {
      lines.push("   候选旧记录：");
      for (const cand of candidates) {
        const old = cand?.record;
        if (old == null || typeof old.id !== "string") continue;
        const score = Number.isFinite(cand?.score) ? cand.score.toFixed(3) : "?";
        const oldTitle = clip(old.title, CLIP_TITLE);
        const oldBody = clip(old.body, CLIP_BODY);
        const text = oldTitle === "" && oldBody === "" ? "（空）" : [oldTitle, oldBody].filter(Boolean).join("：");
        lines.push(`     - [${old.id}]（相似度 ${score}）${text}`);
      }
    }
    blocks.push(lines.join("\n"));
  });
  if (blocks.length === 0) return "";

  return [
    "下面有若干条「新事实」，每条新事实配了若干条「记忆库里的旧记录」。请逐条判断：",
    "新事实是不是对某条旧记录的修正/更新（同一对象、同一属性，值变了）？",
    "",
    "三种关系：",
    "- revise：同一对象、同一属性、值变了（时间改期、方案改选型、负责人更换）。replaces 填被替换的旧记录 id；",
    "- add：只是同一话题的新信息、不冲突（补充细节、另一属性）。replaces 留空；",
    "- conflict：明显矛盾但你无法判断谁对（用户前后自相矛盾）。replaces 留空，两条都留。",
    "",
    "只输出一个 JSON 数组，不要任何解释文字。格式：",
    '[{"newId":"...","relation":"revise|add|conflict","replaces":["oldId"],"confidence":0~1,"why":"一句话理由"}]',
    "",
    "拿不准就 relation=add 且 replaces=[]——宁可不合并，也不要错合并。",
    "",
    ...blocks,
  ].join("\n");
}

/**
 * Salvage completed `{ "newId": ..., ... }` rows from a JSON array whose tail was cut
 * off (the output budget ran out mid-array). Same approach as `ltm-title.js`:
 * scan for balanced top-level objects and parse each independently, so rows before the
 * truncation point survive; the half-written last row is dropped.
 *
 * @param {string} arrayText - text starting at (or near) the opening `[`.
 * @returns {object[]} the parseable rows (possibly empty).
 */
function salvageTruncatedRows(arrayText) {
  const src = typeof arrayText === "string" ? arrayText : "";
  const rows = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objStart = -1;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") {
      if (depth === 0) objStart = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && objStart >= 0) {
        try {
          const row = JSON.parse(src.slice(objStart, i + 1));
          if (row !== null && typeof row === "object") rows.push(row);
        } catch {
          /* skip a malformed object, keep scanning */
        }
        objStart = -1;
      }
      if (depth < 0) break;
    }
  }
  return rows;
}

/**
 * Parse the model's judgement into `Map<newId, verdict>`.
 *
 * Tolerant by contract (same style as `parseTitles`): accepts a bare JSON array, a
 * fenced block, or an array embedded in prose; a truncated array is salvaged row by
 * row. Safety is strict where it matters:
 *
 *   - only rows for newIds we actually asked about are kept;
 *   - `replaces` is filtered to the candidate ids we offered — the model cannot make
 *     us supersede a record it never saw;
 *   - a `revise` verdict with an empty `replaces` is downgraded to `add` (the model
 *     said "replace" but pointed at nothing — that is not confident enough to act on);
 *   - an unknown/blank `relation` defaults to `add` (the conservative no-merge state).
 *
 * The first answer for a newId wins, so a duplicate row cannot flip it.
 *
 * @param {string} text - raw model output.
 * @param {Map<string, string[]>} expected - newId → the candidate old ids offered for
 *   it. Rows for other newIds are ignored; `replaces` is clamped to these sets.
 * @returns {Map<string, {relation: string, replaces: string[], confidence: number|null, why: string}>}
 */
export function parseConflictAnswer(text, expected) {
  const out = new Map();
  if (typeof text !== "string" || text.trim() === "") return out;
  const expectedMap = expected instanceof Map ? expected : new Map();
  if (expectedMap.size === 0) return out;

  const candidateSets = new Map();
  for (const [id, list] of expectedMap) {
    candidateSets.set(id, new Set(Array.isArray(list) ? list : []));
  }

  const fenced = text.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  const candidate = (fenced ? fenced[1] : text).trim();
  if (candidate === "") return out;

  let rows;
  try {
    rows = JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("[");
    if (start < 0) {
      rows = salvageTruncatedRows(candidate);
    } else {
      // The array's closing `]` may not be the cut point we think: a verdict row can
      // contain `[]` itself (`"replaces":["oldId"]`), so `lastIndexOf("]")` can slice
      // the text in the middle of an object and throw away rows that DID complete.
      // Try the slice for the common "JSON embedded in prose" case; on failure, scan
      // from the first `[` with the object-balance recovery instead of trusting the
      // last `]` — it only counts `{`/`}` and salvages every complete row.
      const end = candidate.lastIndexOf("]");
      try {
        rows = JSON.parse(end > start ? candidate.slice(start, end + 1) : candidate.slice(start));
      } catch {
        rows = salvageTruncatedRows(candidate.slice(start));
      }
    }
  }
  if (!Array.isArray(rows)) return out;

  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const newId = typeof row.newId === "string" ? row.newId.trim() : "";
    if (!candidateSets.has(newId)) continue; // only judge what we asked about
    if (out.has(newId)) continue; // first answer wins

    const relation = typeof row.relation === "string" ? row.relation.trim().toLowerCase() : "add";
    const safeRelation = RELATIONS.includes(relation) ? relation : "add";

    const replaces = [];
    if (Array.isArray(row.replaces)) {
      const allowed = candidateSets.get(newId);
      for (const id of row.replaces) {
        if (typeof id === "string" && allowed.has(id) && !replaces.includes(id)) replaces.push(id);
      }
    }
    // "revise" that points at nothing is not confident enough to act on.
    const finalRelation = safeRelation === "revise" && replaces.length === 0 ? "add" : safeRelation;

    const confidence = Number.isFinite(row.confidence) ? Math.min(1, Math.max(0, row.confidence)) : null;
    const why = typeof row.why === "string" ? row.why.trim().slice(0, MAX_WHY) : "";

    out.set(newId, { relation: finalRelation, replaces, confidence, why });
  }
  return out;
}