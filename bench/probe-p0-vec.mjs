#!/usr/bin/env node
/**
 * 阶段 0：向量召回离线验证。**不改插件**，只在 bench 里跑「3 路 vs 4 路」的 30 题对比。
 *
 * 与 probe-p0-factlevel.mjs 的关系：
 *   - 回放骨架、选题、needRecall 判定、输出 schema **逐字照抄**，保证同一个 judge-p0.mjs
 *     能直接判、数字可比。
 *   - 唯一区别在排序层：这里不调 `recall()`，而是自己复刻 selectRecall 的
 *     filter → rank → 预算裁剪 → expand → render，并在 rank 处插入第 4 路（向量）。
 *
 * 为什么复刻而不是改 recall.js：阶段 0 的纪律是「插件零改动」。一旦在 lib 里加参数，
 * 就变成了阶段 1 的接入改造，而闸门还没过。复刻能保证产物和线上行为 1:1 可比：
 *   - hybrid 路径直接调 lib 的 `hybridRank`（同一函数，不是手抄）
 *   - 预算裁剪用 lib 的 `priceString`，与 selectRecall 逐字一致
 *   - 过滤用 lib 的 `isSearchable`，渲染用 lib 的 `renderRecallBlock`
 *
 * 策略：
 *   hybrid         = 3 路（对照，应复现 50%）
 *   vector         = 只有向量 1 路
 *   hybrid+vector  = 4 路 RRF（主角）
 *
 * 用法：
 *   node bench/probe-p0-vec.mjs --persona P01 --limit 30 --retain-tokens 800 \
 *     --strategy hybrid+vector --recall-topk 20 --recall-budget 4000 --min-dice 0.05 \
 *     --min-cos 0.30 --out bench/p0-vec-hv
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { createFilters, createStats, foldIfNeeded, publishSelf } from "../lib/pipeline.js";
import {
  recall,
  hybridRank,
  renderRecallBlock,
  expandRecall,
  bigrams,
} from "../lib/recall.js";
import { isSearchable } from "../lib/promote.js";
import { priceString } from "../lib/pricing.js";
import { Embedder, indexText, cosine } from "./vector-rank.mjs";

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d;
};
const REPO = resolve(arg("repo", "../_cmb/repo"));
const PERSONA = arg("persona", "P01");
const LIMIT = Number(arg("limit", "30"));
const RECENT_TURNS = Number(arg("recent-turns", "6"));
const RETAIN_TOKENS = Number(arg("retain-tokens", "800"));
const RECALL_BUDGET = Number(arg("recall-budget", "4000"));
const RECALL_MAX_EXTRA = Number(arg("recall-max-extra", "2"));
const RECALL_TOPK = Number(arg("recall-topk", "20"));
const STRATEGY = arg("strategy", "hybrid+vector"); // hybrid | vector | hybrid+vector
const MINSCORE = Number(arg("min-score", "1.0"));
const MINDICE = Number(arg("min-dice", "0.05"));
const MINLCS = Number(arg("min-lcs", "2"));
const MINCOS = Number(arg("min-cos", "0.30"));       // 向量路入池门槛
const RRFK = Number(arg("rrf-k", "60"));
const VECW = Number(arg("vector-weight", "1"));      // 向量路在 RRF 里投几票（1=等权）
const OUT = resolve(arg("out", "bench/p0-vec"));

// ---------- 与 factlevel 完全一致的选题 ----------
const DS = join(REPO, "datasets/natural-timegrid-20261101-v2");
const readJsonl = (p) =>
  readFileSync(p, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));

const history = readJsonl(join(DS, "histories", `${PERSONA}.jsonl`));
const inputs = readJsonl(join(DS, "exam-inputs.jsonl")).filter((q) => q.persona === PERSONA);
const keyById = new Map(readJsonl(join(DS, "review-only", "answer-key.jsonl")).map((k) => [k.id, k]));

const buckets = new Map();
for (const q of inputs) {
  const k = q.id.split("/")[1];
  (buckets.get(k) ?? buckets.set(k, []).get(k)).push(q);
}
const picked = [];
for (let i = 0; picked.length < LIMIT; i += 1) {
  let added = false;
  for (const k of [...buckets.keys()].sort()) {
    const list = buckets.get(k);
    if (i < list.length && picked.length < LIMIT) (picked.push(list[i]), (added = true));
  }
  if (!added) break;
}
picked.sort((a, b) => a.cutoff_turn - b.cutoff_turn || a.id.localeCompare(b.id));

// ---------- 回放脚手架（与 factlevel 一致） ----------
const config = {
  retainTokens: RETAIN_TOKENS, volatileBudget: 2500, minNodesToFold: 2,
  admitKinds: ["user", "agent-message", "goal"],
  barrierKinds: ["skill-catalog", "agent-instructions"],
  selfEnabled: true, distillPolicy: "rules", verbose: false,
};
const filters = createFilters(config);
const stats = createStats();
const nodes = [];
const bySeq = new Map();
let nextSeq = 0;
const der = (e) => (e ? (e.data?.message ?? e.data) : null);
const session = {
  get surface() { return { nodes }; },
  eventAt: (s) => bySeq.get(s) ?? null,
  deriveEventMessage: (e) => der(e),
  append(type, data, intent) {
    const seq = nextSeq++;
    const ev = { seq, type, data, surfaceOp: intent?.surfaceOp };
    bySeq.set(seq, ev);
    const op = intent?.surfaceOp;
    if (op === "append") { nodes.push(seq); return ev; }
    if (op && op.op === "replace") {
      const a = nodes.indexOf(op.startSeq);
      const b = nodes.indexOf(op.endSeq);
      if (a < 0 || b < a) throw new Error("bad replace");
      nodes.splice(a, b - a + 1, seq);
      return ev;
    }
    return ev;
  },
};
const agent = { session };
const u = (t) => ({ role: "user", content: [{ type: "text", text: t }], source: { kind: "user" } });
const a = (t) => ({ role: "assistant", content: [{ type: "text", text: t }], source: { kind: "agent-message" } });

const memRecords = () => {
  const out = [];
  for (const s of nodes) {
    const m = der(bySeq.get(s));
    const src = m?.source;
    if (src?.kind === "memory" && Array.isArray(src.nodes)) {
      for (const n of src.nodes) {
        if (n.kind === "episode") continue;
        // 与 probe-p0-factlevel.mjs 逐字一致：不带 kind。带 kind 会让 renderRecallBlock
        // 走 work-summary 分支、改变块长，从而与 40/45/50% 基线不可比。
        out.push({ id: n.id ?? "", title: n.title ?? "", body: n.body ?? "", subject: n.subject ?? "" });
      }
    }
  }
  return out;
};

// ---------- 评分（与 factlevel 完全一致） ----------
const norm = (s) => String(s ?? "").replace(/\s+/g, "").trim();
const COVER = Number(process.env.FACT_COVER || "0.6");
const factCover = (blockNorm, req) => {
  const rb = [...new Set(bigrams(norm(req)))];
  if (rb.length === 0) return 1;
  const bb = new Set(bigrams(blockNorm));
  let hit = 0;
  for (const b of rb) if (bb.has(b)) hit += 1;
  return hit / rb.length;
};

// ---------- 第 4 路：向量 ----------
/** 纯函数：返回 [{id, score}]，按余弦降序；缺向量的 doc 直接跳过（该路不投票）。 */
export function vectorRank(docs, queryVector, docVectors, options = {}) {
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

/**
 * 复刻 selectRecall 的 filter → rank → 预算裁剪，rank 处按策略换信号。
 * 返回选中的 record（best first），与 selectRecall 语义一致。
 */
function selectWithStrategy(records, query, opts) {
  if (typeof query !== "string" || query.trim() === "") return [];
  const searchable = records.filter(isSearchable);
  if (searchable.length === 0) return [];
  const byId = new Map(searchable.map((r) => [r.id, r]));
  const docs = searchable.map((r) => ({ id: r.id, text: indexText(r) }));

  let ranked;
  if (opts.strategy === "vector") {
    ranked = vectorRank(docs, opts.queryVector, opts.docVectors, { topK: opts.topK, minCos: opts.minCos });
  } else if (opts.strategy === "hybrid+vector") {
    ranked = hybridPlusVectorRank(docs, query, { ...opts, lexical3: true });
  } else if (opts.strategy === "bm25+vector") {
    // 词法只留 bm25 一路（1 票），与向量 1 票对称。验证「票数不对等」假说。
    ranked = hybridPlusVectorRank(docs, query, { ...opts, lexical3: false });
  } else if (opts.strategy === "hybrid+minrank") {
    // 无参数融合：取两路里更好的那个名次（min-rank）。哲学是 hybridRank 自己写在注释里的
    // 「一条文档只要在一个轴上足够强就能浮上来」。不做权重，因此没有可拟合的旋钮。
    const lex = hybridRank(docs, query, { topK: docs.length, minDice: opts.minDice, minLcs: opts.minLcs });
    const vecHits = vectorRank(docs, opts.queryVector, opts.docVectors, { topK: docs.length, minCos: opts.minCos });
    const lexRank = new Map(lex.map((h, i) => [h.id, i + 1]));
    const vecRank = new Map(vecHits.map((h, i) => [h.id, i + 1]));
    const rrfK = opts.rrfK ?? 60;
    const fused = new Map();
    for (const [id, r] of lexRank) fused.set(id, 1 / (rrfK + r));
    for (const [id, r] of vecRank) fused.set(id, Math.max(fused.get(id) ?? 0, 1 / (rrfK + r)));
    const hits = [...fused.entries()].map(([id, score]) => ({ id, score }));
    hits.sort((a, b) => b.score - a.score);
    ranked = hits.slice(0, opts.topK);
  } else if (opts.strategy === "hybrid+rescue") {
    // 向量不投票，只做补盲注入：词法排序原样保留，再把「词法没选、但向量高置信」的
    // 节点插到最前面。无权重可调，概念上就是设计稿说的「补字面零重叠的死穴」。
    const lex = hybridRank(docs, query, { topK: opts.topK, minDice: opts.minDice, minLcs: opts.minLcs });
    const rescueCos = Number.isFinite(opts.rescueCos) ? opts.rescueCos : 0.45;
    const vecHits = vectorRank(docs, opts.queryVector, opts.docVectors, { topK: opts.rescueTopN ?? 3, minCos: rescueCos });
    const seen = new Set(lex.map((h) => h.id));
    const rescued = vecHits.filter((vh) => !seen.has(vh.id));
    ranked = [...rescued.map((h) => ({ id: h.id, score: 1 })), ...lex];
  } else {
    ranked = hybridRank(docs, query, { topK: opts.topK, minDice: opts.minDice, minLcs: opts.minLcs });
  }

  const selected = [];
  let used = 0;
  for (const hit of ranked) {
    const record = byId.get(hit.id);
    if (!record) continue;
    const cost = priceString(`${record.title ?? ""}: ${record.body ?? ""}`);
    if (selected.length > 0 && used + cost > opts.budget) break;
    if (selected.length === 0 && cost > opts.budget) break;
    selected.push(record);
    used += cost;
  }
  return selected;
}

/**
 * 4 路 RRF。前 3 路与 `hybridRank` 逐字同源（bm25Rank / unigram-Dice / longestSharedRun
 * 的 floor 与 rank 语义都照抄），第 4 路是余弦。这里手写而非调 hybridRank，是因为
 * hybridRank 没有暴露「再塞一个 rankMap」的口子；手写时严格对齐它的实现细节：
 *   - bm25 floor=0（score>0）；
 *   - dice floor=minDice；lcs floor=minLcs-1；
 *   - RRF 常数 rrfK=60；同分保持原 doc 顺序（稳定排序）。
 */
function hybridPlusVectorRank(docs, query, opts) {
  const { bm25Rank, unigrams, unigramDice, longestSharedRun } = recallPrims;
  const topK = opts.topK;
  const minDice = opts.minDice;
  const minLcs = opts.minLcs;
  const rrfK = opts.rrfK ?? 60;

  const qUni = unigrams(query);
  if (qUni.length === 0) return [];
  const qNorm = String(query ?? "").toLowerCase().replace(/\s+/g, "");

  const bm = bm25Rank(docs, query, { topK: docs.length });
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

  // 第 4 路：向量。score 降序转 rank。
  const vecHits = vectorRank(docs, opts.queryVector, opts.docVectors, { topK: docs.length, minCos: opts.minCos });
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
  if (opts.lexical3 !== false) { add(diceRank); add(lcsRank); }
  // 向量路可加权：weight=1 等权，>1 让语义票压过词法噪音票。
  const vecW = Number.isFinite(opts.vectorWeight) ? opts.vectorWeight : 1;
  add(vecRank, vecW);

  const hits = [];
  for (const [i, score] of fused) {
    if (score <= 0) continue;
    hits.push({ id: docs[i].id, score });
  }
  hits.sort((x, y) => y.score - x.score);
  return hits.slice(0, topK);
}

// 需要从 lib 拿的 3 路原语（保证与 hybridRank 同源）
import * as _recall from "../lib/recall.js";
const recallPrims = {
  bm25Rank: _recall.bm25Rank,
  unigrams: _recall.unigrams,
  unigramDice: _recall.unigramDice,
  longestSharedRun: _recall.longestSharedRun,
};

// ---------- 主循环 ----------
const needEmbed = STRATEGY === "vector" || STRATEGY === "hybrid+vector";
const embedder = needEmbed ? new Embedder() : null;
if (embedder) {
  await embedder.load();
  console.error(`[embed] 模型就绪 ${embedder.loadMs}ms`);
}

const cache = new Map(); // q.id -> {needRecall, block, extras}
let cursor = 0;
const rows = [];
const tStart = Date.now();

for (const q of picked) {
  while (cursor < q.cutoff_turn && cursor < history.length) {
    const r = history[cursor];
    session.append("user/message", u(r["用户消息"]), { surfaceOp: "append" });
    if (r["助手回复"]) session.append("user/message", a(r["助手回复"]), { surfaceOp: "append" });
    cursor += 1;
    try { await foldIfNeeded(agent, undefined, { ...filters, config, stats }); publishSelf(agent, stats, nodes); } catch { /* 与 factlevel 一致：忽略折叠异常 */ }
  }

  const records = memRecords();
  let block = "";
  let vecStats = null;
  if (records.length) {
    const baseOpts = {
      strategy: STRATEGY, topK: RECALL_TOPK, minScore: MINSCORE,
      minDice: MINDICE, minLcs: MINLCS, minCos: MINCOS, rrfK: RRFK,
      vectorWeight: VECW, rescueCos: Number(arg("rescue-cos", "0.45")),
      rescueTopN: Number(arg("rescue-topn", "3")), budget: RECALL_BUDGET,
    };
    if (needEmbed) {
      const queryVector = await embedder.encodeQuery(q.question);
      const docVectors = await embedder.encodeDocs(records);
      vecStats = { docs: docVectors.size, corpus: records.length };
      const hits = selectWithStrategy(records, q.question, { ...baseOpts, queryVector, docVectors });
      const extraIds = expandRecall(records, hits.map((r) => r.id), { maxExtra: RECALL_MAX_EXTRA });
      const byId = new Map(records.filter(isSearchable).map((r) => [r.id, r]));
      const expanded = extraIds.map((id) => byId.get(id)).filter(Boolean);
      block = renderRecallBlock([...hits, ...expanded]);
    } else {
      // 对照：走线上原函数，逐字一致
      block = recall(records, q.question, {
        budget: RECALL_BUDGET, maxExtra: RECALL_MAX_EXTRA, topK: RECALL_TOPK,
        minScore: MINSCORE, strategy: STRATEGY, minDice: MINDICE, minLcs: MINLCS,
      }).block;
    }
  }
  const blockNorm = norm(block);

  const key = keyById.get(q.id);
  const required = key?.rubric?.required ?? [];
  const anchorTurns = [...new Set((key?.anchors ?? []).map((x) => x.last_turn))];
  const recentFrom = Math.max(0, cursor - RECENT_TURNS);
  const needRecall = anchorTurns.some((t) => t - 1 < recentFrom);

  const memBlob = norm(records.map((r) => [r.title, r.body, r.subject].join(" ")).join(" | "));
  const hits = required.map((req) => {
    const cov = factCover(blockNorm, req);
    const memCov = factCover(memBlob, req);
    return { req, cov: Number(cov.toFixed(2)), memCov: Number(memCov.toFixed(2)), hit: cov >= COVER, inMem: memCov >= COVER };
  });
  const allHit = hits.length > 0 && hits.every((h) => h.hit);

  rows.push({
    id: q.id, interval: q.id.split("/")[1], cutoff: q.cutoff_turn,
    needRecall, memRecords: records.length, recallChars: block.length,
    required, hits, factReachable: allHit, block, memBlob,
    question: q.question.replace(/\n/g, " / "),
    vecStats,
  });
  console.error(`  [${rows.length}/${picked.length}] ${q.id} records=${records.length} block=${block.length}ch`);
}

const need = rows.filter((r) => r.needRecall);
const ok = need.filter((r) => r.factReachable);
const rate = Math.round((100 * ok.length) / (need.length || 1));

console.log(`\n========== 向量召回阶段0（${PERSONA}, ${STRATEGY}, retain=${RETAIN_TOKENS}, topK=${RECALL_TOPK}, budget=${RECALL_BUDGET}, minDice=${MINDICE}, minCos=${MINCOS}）==========`);
console.log(`需要召回的题 ${need.length} | 事实进到召回块(覆盖率>=${COVER}) ${ok.length} => ${rate}%`);
console.log(`\n逐题：`);
for (const r of need) {
  const f = r.factReachable ? "✓" : ".";
  const detail = r.hits.map((h) => `${h.req}:${h.cov}`).join(" ");
  console.log(`  ${f} ${r.id.padEnd(20)} chars=${String(r.recallChars).padStart(4)}  [${detail}]  Q="${r.question.slice(0, 26)}"`);
}
{
  const inMem = need.filter((r) => r.hits.every((h) => h.inMem));
  const inMemButNotBlock = inMem.filter((r) => !r.factReachable);
  console.log(`\n---------- 天花板分解（覆盖率>=${COVER} 视为"事实存在"）----------`);
  console.log(`  记忆节点里确有该事实（上界）：${inMem.length}/${need.length} = ${Math.round(100 * inMem.length / need.length)}%`);
  console.log(`  其中已被召回块捞出（当前）：${inMem.filter((r) => r.factReachable).length}/${need.length}`);
  console.log(`  在记忆里但没捞进召回块：${inMemButNotBlock.length}`);
  console.log(`  记忆里压根没有：${need.length - inMem.length}`);
}

if (embedder) {
  console.log(`\n[embed] 编码调用 ${embedder.encodeCalls} 次 / ${embedder.encodedItems} 条, 耗时 ${Date.now() - tStart}ms`);
}
if (OUT) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, `factlevel-${PERSONA}.json`), JSON.stringify({
    persona: PERSONA, strategy: STRATEGY, retainTokens: RETAIN_TOKENS, topK: RECALL_TOPK,
    budget: RECALL_BUDGET, minDice: MINDICE, minLcs: MINLCS, minCos: MINCOS, rrfK: RRFK,
    needRecall: need.length, factReachable: ok.length, pct: rate, rows,
  }, null, 2), "utf8");
  console.log(`\n已写出 ${join(OUT, `factlevel-${PERSONA}.json`)}`);
}
