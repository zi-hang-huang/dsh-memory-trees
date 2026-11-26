#!/usr/bin/env node
/**
 * Retrieval-ceiling measurement for the chat-memory-benchmark adapter.
 *
 * For every question it answers ONE question offline, with no model calls:
 *   "Could any system possibly answer this, given what dsh-memory surfaces?"
 *
 * A question is REACHABLE when the round that carries the scored fact (the
 * answer-key `anchors[].last_turn`) is available to the model, either
 *   - inside the short-term window (the last N rounds), or
 *   - through a recall hit (the recall block quotes that round's text).
 *
 * Anything else is UNREACHABLE: no amount of model quality can recover it,
 * because the text never reaches the prompt. This is the hard ceiling, and it
 * is the honest thing to measure before paying for 714 answers.
 *
 * Usage:
 *   node bench/cmb-retrieval.mjs --repo ../_cmb/repo --persona P01 --limit 40
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { createFilters, createStats, foldIfNeeded, publishSelf } from "../lib/pipeline.js";
import { recall } from "../lib/recall.js";

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d;
};
const REPO = resolve(arg("repo", "../_cmb/repo"));
const PERSONA = arg("persona", "P01");
const LIMIT = Number(arg("limit", "40"));
const RECENT_TURNS = Number(arg("recent-turns", "6"));
const RETAIN_TOKENS = Number(arg("retain-tokens", "12000"));
const RECALL_BUDGET = Number(arg("recall-budget", "1200"));
const RECALL_MAX_EXTRA = Number(arg("recall-max-extra", "2"));
const RECALL_TOPK = Number(arg("recall-topk", "5"));
const RECALL_MINSCORE = Number(arg("recall-min-score", "1.0"));
const RECALL_STRATEGY = arg("recall-strategy", "bm25");
const RECALL_MINDICE = Number(arg("recall-min-dice", "0.2"));
const RECALL_MINLCS = Number(arg("recall-min-lcs", "2"));
const OUT = resolve(arg("out", "bench/out"));

const DS = join(REPO, "datasets/natural-timegrid-20261101-v2");
const readJsonl = (p) =>
  readFileSync(p, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));

const history = readJsonl(join(DS, "histories", `${PERSONA}.jsonl`));
const inputs = readJsonl(join(DS, "exam-inputs.jsonl")).filter((q) => q.persona === PERSONA);
const keyById = new Map(readJsonl(join(DS, "review-only", "answer-key.jsonl")).map((k) => [k.id, k]));

// spread sample across time buckets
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

// ---- replay scaffolding (same contract as cmb-run.mjs) ----
const config = {
  retainTokens: RETAIN_TOKENS,
  volatileBudget: Number(arg("volatile-budget", "2500")),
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
const head = (s, n = 18) => norm(s).slice(0, n);

/**
 * Everything the model can actually see right now, as one blob:
 *   - raw user/assistant messages still resident on the surface (not yet folded),
 *   - the text of every folded checkpoint (which is what replaced them),
 *   - the recall block for this question.
 * A fact is reachable iff its bearing round's text survives in this blob.
 * This is deliberately generous: it counts anything on screen, so a high number
 * here is an upper bound on what a good model could answer.
 */
const visibleBlob = (block) => {
  const parts = [];
  for (const seq of nodes) {
    const m = der(bySeq.get(seq));
    if (!m) continue;
    const src = m.source;
    if (src?.kind === "memory") {
      for (const n of src.nodes ?? []) parts.push(`${n.title ?? ""}\n${n.body ?? ""}`);
      continue;
    }
    // raw message still on surface
    const c = m.content;
    if (Array.isArray(c)) for (const part of c) if (part?.type === "text") parts.push(part.text ?? "");
    else if (typeof c === "string") parts.push(c);
  }
  parts.push(block);
  return norm(parts.join("\n"));
};

/** Does the visible blob quote this round's user message (or its opening)? */
const quoted = (blob, round) => {
  const hu = head(round["用户消息"]);
  const ha = head(round["助手回复"]);
  return (hu.length >= 6 && blob.includes(hu)) || (ha.length >= 6 && blob.includes(ha));
};

const rows = [];
let cursor = 0;
for (const q of picked) {
  while (cursor < q.cutoff_turn && cursor < history.length) {
    const r = history[cursor];
    session.append("user/message", u(r["用户消息"]), { surfaceOp: "append" });
    if (r["助手回复"]) session.append("user/message", a(r["助手回复"]), { surfaceOp: "append" });
    cursor += 1;
    try { await foldIfNeeded(agent, undefined, { ...filters, config, stats }); publishSelf(agent, stats, nodes); } catch {}
  }

  const records = memRecords();
  const block = records.length ? recall(records, q.question, { budget: RECALL_BUDGET, maxExtra: RECALL_MAX_EXTRA, topK: RECALL_TOPK, minScore: RECALL_MINSCORE, strategy: RECALL_STRATEGY, minDice: RECALL_MINDICE, minLcs: RECALL_MINLCS }).block : "";
  const blob = visibleBlob(block);
  const key = keyById.get(q.id);
  const anchorTurns = [...new Set((key?.anchors ?? []).map((x) => x.last_turn))];
  const recentFrom = Math.max(0, cursor - RECENT_TURNS); // 0-based rounds fed

  const perAnchor = anchorTurns.map((t) => {
    const idx = t - 1; // last_turn is 1-based round number
    const round = history[idx];
    if (!round) return { turn: t, inRecent: false, inRecall: false, reachable: false };
    const inRecent = idx >= recentFrom;
    const inBlob = quoted(blob, round);
    const inRecallOnly = quoted(norm(block), round);
    return { turn: t, inRecent, inRecall: inRecallOnly, inBlob, reachable: inBlob };
  });
  const reachable = perAnchor.length === 0 ? null : perAnchor.every((x) => x.reachable);
  const reachableByRecentOnly = perAnchor.length > 0 && perAnchor.every((x) => x.inRecent);
  const reachableByRecall = perAnchor.length > 0 && perAnchor.every((x) => x.inRecall);

  rows.push({
    id: q.id,
    interval: q.id.split("/")[1],
    tags: key?.rubric?.content_tags ?? [],
    cutoff: q.cutoff_turn,
    anchorCount: anchorTurns.length,
    reachable,                                  // upper bound: text anywhere on screen
    reachableByRecentOnly,                      // answered purely from window (long-context, not memory)
    reachableByRecall,                          // survived into the recall block (real memory path    memRecords: records.length,
    recallChars: block.length,
    blobChars: blob.length,
  });
}

// ---- aggregate ----
const rate = (list) => {
  const known = list.filter((r) => r.reachable !== null);
  const ok = known.filter((r) => r.reachable);
  return { passed: ok.length, total: known.length, pct: known.length ? Math.round((100 * ok.length) / known.length) : 0 };
};

const byInterval = {};
for (const r of rows) (byInterval[r.interval] ??= []).push(r);
const byTag = {};
for (const r of rows) for (const t of r.tags) (byTag[t] ??= []).push(r);

const summary = {
  persona: PERSONA,
  retainTokens: RETAIN_TOKENS,
  recentTurns: RECENT_TURNS,
  questions: rows.length,
  // upper bound: the bearing text is somewhere on screen (raw, folded, or recall)
  upperBound: rate(rows),
  // of those, how many could ONLY be answered from the last-N window (i.e. it is
  // long-context, not memory, doing the work)
  recentOnly: rate(rows.map((r) => ({ ...r, reachable: r.reachableByRecentOnly }))),
  // survived into the recall block — the genuine memory path
  viaRecall: rate(rows.map((r) => ({ ...r, reachable: r.reachableByRecall }))),
  byInterval: Object.fromEntries(Object.entries(byInterval).map(([k, v]) => [k, rate(v)])),
  byTag: Object.fromEntries(
    Object.entries(byTag)
      .map(([k, v]) => [k, { ...rate(v), n: v.length }])
      .sort((x, y) => x[1].pct - y[1].pct),
  ),
};

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, `retrieval-${PERSONA}.json`), JSON.stringify({ summary, rows }, null, 2), "utf8");
console.log(JSON.stringify(summary, null, 2));
