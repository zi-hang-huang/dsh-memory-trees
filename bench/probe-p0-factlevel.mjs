#!/usr/bin/env node
/**
 * P0 真实口径评测：按 benchmark 的 rubric.required 判「事实是否进了召回块」。
 *
 * 为什么不用 cmb-retrieval 的 viaRecall：那个指标要求「锚点轮原话前 N 字」出现在
 * 召回块里。但记忆节点是蒸馏/摘录后的文本，原话必然被改写，于是它对「事实确实
 * 被召回、但换了措辞」的情况一律判 0 —— 会系统性低估真实可达性。
 *
 * 本脚本按答案 key 的真实评分项打分：
 *   - rubric.required 里的每个条目（如「姓名沈知夏」「24岁」）归一化后
 *   - 是否作为子串出现在该题的召回块里
 *   - 全部 required 命中 => 该题「事实可达」
 * 只统计「证据已出近窗口」的题（真正依赖记忆的题）。
 *
 * 用法：
 *   node bench/probe-p0-factlevel.mjs --persona P01 --limit 30 --retain-tokens 800 --strategy bm25
 *   node bench/probe-p0-factlevel.mjs ... --strategy hybrid --min-dice 0.15
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { createFilters, createStats, foldIfNeeded, publishSelf } from "../lib/pipeline.js";
import { recall, bigrams } from "../lib/recall.js";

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
const RECALL_BUDGET = Number(arg("recall-budget", "1200"));
const RECALL_MAX_EXTRA = Number(arg("recall-max-extra", "2"));
const RECALL_TOPK = Number(arg("recall-topk", "5"));
const STRATEGY = arg("strategy", "bm25");
const MINSCORE = Number(arg("min-score", "1.0"));
const MINDICE = Number(arg("min-dice", "0.2"));
const MINLCS = Number(arg("min-lcs", "2"));
const OUT = resolve(arg("out", ""));

const DS = join(REPO, "datasets/natural-timegrid-20261101-v2");
const readJsonl = (p) => readFileSync(p, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));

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
        out.push({ id: n.id ?? "", title: n.title ?? "", body: n.body ?? "", subject: n.subject ?? "" });
      }
    }
  }
  return out;
};

const norm = (s) => String(s ?? "").replace(/\s+/g, "").trim();

/**
 * 一个 required 条目在 block 中「命中」的判据：bigram 覆盖率 >= 阈值。
 * 用覆盖率而非精确子串，是因为记忆节点是改写文本（"公历7月12日" vs "7月12 公历"、
 * "苏州做夜间客服" vs "苏州的夜间在线客服"），精确子串会把这些真命中判成失败。
 */
const COVER = Number(process.env.FACT_COVER || "0.6");
const factCover = (blockNorm, req) => {
  const rb = [...new Set(bigrams(norm(req)))];
  if (rb.length === 0) return 1;
  const bb = new Set(bigrams(blockNorm));
  let hit = 0;
  for (const b of rb) if (bb.has(b)) hit += 1;
  return hit / rb.length;
};
const factHit = (blockNorm, req) => factCover(blockNorm, req) >= COVER;

let cursor = 0;
const rows = [];
for (const q of picked) {
  while (cursor < q.cutoff_turn && cursor < history.length) {
    const r = history[cursor];
    session.append("user/message", u(r["用户消息"]), { surfaceOp: "append" });
    if (r["助手回复"]) session.append("user/message", a(r["助手回复"]), { surfaceOp: "append" });
    cursor += 1;
    try { await foldIfNeeded(agent, undefined, { ...filters, config, stats }); publishSelf(agent, stats, nodes); } catch {}
  }

  const records = memRecords();
  const block = records.length
    ? recall(records, q.question, {
        budget: RECALL_BUDGET, maxExtra: RECALL_MAX_EXTRA, topK: RECALL_TOPK,
        minScore: MINSCORE, strategy: STRATEGY, minDice: MINDICE, minLcs: MINLCS,
      }).block
    : "";
  const blockNorm = norm(block);

  const key = keyById.get(q.id);
  const required = key?.rubric?.required ?? [];
  const anchorTurns = [...new Set((key?.anchors ?? []).map((x) => x.last_turn))];
  const recentFrom = Math.max(0, cursor - RECENT_TURNS);
  const needRecall = anchorTurns.some((t) => t - 1 < recentFrom);

  const memBlob = norm(records.map(r => [r.title, r.body, r.subject].join(" ")).join(" | "));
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
  });
}

const need = rows.filter((r) => r.needRecall);
const ok = need.filter((r) => r.factReachable);
const rate = Math.round((100 * ok.length) / (need.length || 1));

console.log(`\n========== 事实级口径（${PERSONA}, ${STRATEGY}, retain=${RETAIN_TOKENS}, topK=${RECALL_TOPK}, budget=${RECALL_BUDGET}, minDice=${MINDICE}, minLcs=${MINLCS}）==========`);
console.log(`需要召回的题 ${need.length} | 事实进到召回块(覆盖率>=${COVER}) ${ok.length} => ${rate}%`);
console.log(`\n逐题：`);
for (const r of need) {
  const f = r.factReachable ? "✓" : ".";
  const detail = r.hits.map((h) => `${h.req}:${h.cov}`).join(" ");
  console.log(`  ${f} ${r.id.padEnd(20)} chars=${String(r.recallChars).padStart(4)}  [${detail}]  Q="${r.question.slice(0, 26)}"`);
}

{
  const inMem = need.filter(r => r.hits.every(h => h.inMem));
  const inMemButNotBlock = inMem.filter(r => !r.factReachable);
  console.log(`\n---------- 天花板分解（覆盖率>=${COVER} 视为"事实存在"）----------`);
  console.log(`  记忆节点里确有该事实（上界，召回最多能到手里）：${inMem.length}/${need.length} = ${Math.round(100*inMem.length/need.length)}%`);
  console.log(`  其中已被召回块捞出（当前）：${inMem.filter(r=>r.factReachable).length}/${need.length}`);
  console.log(`  在记忆里但没捞进召回块（P0 可争取的空间）：${inMemButNotBlock.length}`);
  console.log(`  记忆里压根没有（蒸馏/存储丢失，P0 无解）：${need.length-inMem.length}`);
}
if (OUT) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, `factlevel-${PERSONA}.json`), JSON.stringify({
    persona: PERSONA, strategy: STRATEGY, retainTokens: RETAIN_TOKENS, topK: RECALL_TOPK,
    budget: RECALL_BUDGET, minDice: MINDICE, minLcs: MINLCS,
    needRecall: need.length, factReachable: ok.length, pct: rate, rows,
  }, null, 2), "utf8");
  console.log(`\n已写出 ${join(OUT, `factlevel-${PERSONA}.json`)}`);
}
