#!/usr/bin/env node
/**
 * P0 前置诊断：20 道「证据已出近窗口」的题，失败到底坏在哪一层？
 *
 *   层 A（蒸馏损失）：记忆节点里根本没有那条事实 —— 改召回的 P0 救不了。
 *   层 B（召回失配）：记忆节点里有（字面还在），但 BM25 没匹配上 —— P0 能救。
 *
 * 判据：锚点轮原文的 6+ 字开头，是否作为子串出现在任一记忆节点的
 *       title/body/subject 里。
 *
 * 用法：node bench/probe-p0-diagnose.mjs --persona P01 --limit 30 --retain-tokens 800
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { createFilters, createStats, foldIfNeeded, publishSelf } from "../lib/pipeline.js";
import { recall, bm25Rank, hybridRank } from "../lib/recall.js";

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
  retainTokens: RETAIN_TOKENS,
  volatileBudget: 2500,
  minNodesToFold: 2,
  admitKinds: ["user", "agent-message", "goal"],
  barrierKinds: ["skill-catalog", "agent-instructions"],
  selfEnabled: true,
  distillPolicy: "rules",
  verbose: false,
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
const head = (s, n = 0) => norm(s).slice(0, n);

let cursor = 0;
const TOPK = Number(arg("topk", "5"));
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
  const key = keyById.get(q.id);
  const anchorTurns = [...new Set((key?.anchors ?? []).map((x) => x.last_turn))];
  const recentFrom = Math.max(0, cursor - RECENT_TURNS);

  const needRecall = anchorTurns.some((t) => t - 1 < recentFrom);

  const details = anchorTurns.map((t) => {
    const round = history[t - 1];
    if (!round) return { turn: t, inRecent: false, factInMemory: false, bmRank: -1, hyRank: -1 };
    const inRecent = t - 1 >= recentFrom;
    const hu = head(round["用户消息"], 8);
    const ha = head(round["助手回复"], 8);
    const hitRec = records.find((r) => {
      const t2 = norm([r.title, r.body, r.subject].join(" "));
      return (hu.length >= 6 && t2.includes(hu)) || (ha.length >= 6 && t2.includes(ha));
    });
    const docs = records.map((r) => ({ id: r.id, text: [r.title, r.body, r.subject].join(" ") }));
    const bmRanked = bm25Rank(docs, q.question, { topK: records.length });
    const hyRanked = hybridRank(docs, q.question, { topK: records.length });
    const at = (arr) => (hitRec ? arr.findIndex((h) => h.id === hitRec.id) : -1);
    const bmRank = at(bmRanked);
    const hyRank = at(hyRanked);
    return {
      turn: t,
      inRecent,
      factInMemory: !!hitRec,
      memTitle: hitRec ? String(hitRec.title).slice(0, 42) : null,
      bmRank,
      bmScore: bmRank >= 0 ? Number(bmRanked[bmRank].score.toFixed(3)) : 0,
      hyRank,
      hyScore: hyRank >= 0 ? Number(hyRanked[hyRank].score.toFixed(4)) : 0,
      inTopBM: bmRank >= 0 && bmRank < TOPK,
      inTopHy: hyRank >= 0 && hyRank < TOPK,
    };
  });

  rows.push({
    id: q.id,
    interval: q.id.split("/")[1],
    question: q.question.replace(/\n/g, " / "),
    cutoff: q.cutoff_turn,
    memRecords: records.length,
    needRecall,
    details,
  });
}

const TOPKS = 5;
// ---- 汇总 ----
const need = rows.filter((r) => r.needRecall);
const tab = { baseOK: [], hybOK: [], classA: [], classB_base: [], classB_fixed: [] };
for (const r of need) {
  const d = r.details.filter((x) => !x.inRecent);
  const allInMem = d.length > 0 && d.every((x) => x.factInMemory);
  const allBM = d.length > 0 && d.every((x) => x.inTopBM);
  const allHy = d.length > 0 && d.every((x) => x.inTopHy);
  if (!allInMem) { tab.classA.push({ r, d }); continue; }
  if (allBM) { tab.baseOK.push({ r, d }); continue; }
  // 基线失败（在记忆里但没排进 topK）
  tab.classB_base.push({ r, d });
  if (allHy) tab.classB_fixed.push({ r, d });
}

const pct = (n) => Math.round((100 * n) / need.length);
console.log(`\n========== P0 诊断（${PERSONA}, retainTokens=${RETAIN_TOKENS}, topK=${TOPKS}）==========`);
console.log(`总题数 ${rows.length} | 需要召回 ${need.length}`);
console.log(`  A 蒸馏损失（事实不在记忆里，召回救不了） : ${tab.classA.length}  [${pct(tab.classA.length)}%]`);
console.log(`  B 召回失配（在记忆里但 BM25 排不进 topK）: ${tab.classB_base.length}  [${pct(tab.classB_base.length)}%]`);
console.log(`    其中 hybrid 能排进 topK 的             : ${tab.classB_fixed.length}`);
console.log(`  基线成功（BM25 已能排进 topK）          : ${tab.baseOK.length}`);

const baseTotal = tab.baseOK.length;
const hybTotal = tab.baseOK.length + tab.classB_fixed.length;
console.log(`\n---------- viaRecall（同 20 题分母）----------`);
console.log(`  基线 BM25   : ${baseTotal}/20 = ${pct(baseTotal)}%`);
console.log(`  P0 hybrid   : ${hybTotal}/20 = ${pct(hybTotal)}%`);
console.log(`  理论上限（含 A 类若修好蒸馏）: 20/20 = 100%`);

const show = (label, list) => {
  if (!list.length) return;
  console.log(`\n----- ${label} -----`);
  for (const { r, d } of list) {
    console.log(`\n[${r.id}] Q="${r.question}"  memRecs=${r.memRecords}`);
    for (const x of d) {
      console.log(`   turn=${x.turn} fact=${x.factInMemory} BM#${x.bmRank}(${x.bmScore}) HY#${x.hyRank}(${x.hyScore}) ${x.inTopHy ? "→HY✓" : "→HY✗"}`);
      if (x.memTitle) console.log(`      memNode="${x.memTitle}"`);
    }
  }
};
show("B · hybrid 救不回的（仍是失配）", tab.classB_base.filter((x) => !tab.classB_fixed.includes(x)));
show("B · hybrid 救回的", tab.classB_fixed.slice(0, 12));
show("A · 蒸馏损失", tab.classA.slice(0, 8));

