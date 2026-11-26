#!/usr/bin/env node
/**
 * chat-memory-benchmark (Ornn8) adapter for dsh-memory.
 *
 * What it does
 * ------------
 * 1. Loads one persona's synthetic chat history from the benchmark repo.
 * 2. Feeds every round (user message + assistant reply) into dsh-memory's REAL
 *    fold pipeline (`lib/pipeline.js` `foldIfNeeded`), in logical-time order.
 *    With `distillPolicy: "rules"` this costs zero model calls.
 * 3. At each question's `cutoff_turn`, snapshots the memory tree as it exists
 *    at that moment, builds the SAME prompt the plugin would build in a live
 *    session (short-term window + recall block), and records it.
 * 4. Writes `questions.jsonl` (one line per question, with the exact prompt
 *    that would be sent) and, if a model endpoint is configured, `answers.jsonl`.
 *
 * The point is to measure dsh-memory's retrieval, not to leak the history:
 * only the last `recentTurns` rounds are attached verbatim, everything older
 * must be recovered through the memory tree.
 *
 * Usage
 * -----
 *   node bench/cmb-run.mjs --repo ../_cmb/repo --persona P01 --limit 40 \
 *        --out bench/out
 *
 *   # real answers (needs an OpenAI-compatible endpoint):
 *   DSH_BENCH_BASE_URL=... DSH_BENCH_API_KEY=... DSH_BENCH_MODEL=... \
 *     node bench/cmb-run.mjs --repo ../_cmb/repo --persona P01 --limit 40 \
 *        --out bench/out --answer
 *
 *   # grade afterwards with the benchmark's own tool:
 *   python grading/grade.py prepare --answers bench/out/answers.jsonl --out bench/out/packets.jsonl
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { priceMessage } from "../lib/pricing.js";
import { createFilters, createStats, foldIfNeeded, publishSelf } from "../lib/pipeline.js";
import { recall } from "../lib/recall.js";

// ---------------------------------------------------------------------------
// args
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(`--${name}`);

const REPO = resolve(arg("repo", "../_cmb/repo"));
const PERSONA = arg("persona", "P01");
const LIMIT = Number(arg("limit", "40"));
const OUT = resolve(arg("out", "bench/out"));
const RECENT_TURNS = Number(arg("recent-turns", "6"));
// retainTokens is THE knob for this benchmark. The whole history of a persona is
// only ~14K-98K tokens; with the plugin default (12000) the fold never fires on the
// shorter personas and the model just gets the raw history back, which tests long
// context, not memory. Lower it so the surface really has to fold+recall.
const RETAIN_TOKENS = Number(arg("retain-tokens", "12000"));
const VOLATILE_BUDGET = Number(arg("volatile-budget", "2500"));
const DO_ANSWER = flag("answer");
const VERBOSE = flag("verbose");

const DS = join(REPO, "datasets/natural-timegrid-20261101-v2");

// ---------------------------------------------------------------------------
// load benchmark data
// ---------------------------------------------------------------------------
const readJsonl = (path) =>
  readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));

const history = readJsonl(join(DS, "histories", `${PERSONA}.jsonl`));
const examInputs = readJsonl(join(DS, "exam-inputs.jsonl")).filter((q) => q.persona === PERSONA);
const answerKey = new Map(
  readJsonl(join(DS, "review-only", "answer-key.jsonl")).map((k) => [k.id, k]),
);

// Pick a spread across the four time buckets (0 / 3 / 15 / 45 days) and across
// the cutoff range, so a 40-question sample is representative rather than the
// first 40 rows (which are all early days).
const buckets = new Map();
for (const q of examInputs) {
  const key = q.id.split("/")[1]; // d00 / d03 / d15 / d45
  if (!buckets.has(key)) buckets.set(key, []);
  buckets.get(key).push(q);
}
const picked = [];
{
  const keys = [...buckets.keys()].sort();
  let i = 0;
  while (picked.length < LIMIT) {
    let added = false;
    for (const key of keys) {
      const list = buckets.get(key);
      if (i < list.length && picked.length < LIMIT) {
        picked.push(list[i]);
        added = true;
      }
    }
    if (!added) break;
    i += 1;
  }
}
// Questions must be answered in cutoff order so one incremental pass serves all.
picked.sort((a, b) => a.cutoff_turn - b.cutoff_turn || a.id.localeCompare(b.id));

// ---------------------------------------------------------------------------
// fake session + agent (same contract as sim/replay.mjs)
// ---------------------------------------------------------------------------
const config = {
  retainTokens: RETAIN_TOKENS,
  volatileBudget: VOLATILE_BUDGET,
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

const describeFromMessage = (event) => {
  if (!event) return null;
  return event.data?.message ?? event.data ?? null;
};

const session = {
  get surface() {
    return { nodes };
  },
  eventAt: (seq) => bySeq.get(seq) ?? null,
  deriveEventMessage: (event) => describeFromMessage(event),
  append(type, data, intent) {
    const seq = nextSeq++;
    const event = { seq, type, data, surfaceOp: intent?.surfaceOp, sourceEventSeqs: intent?.sourceEventSeqs };
    bySeq.set(seq, event);
    const op = intent?.surfaceOp;
    if (op === "append") {
      nodes.push(seq);
      return event;
    }
    if (op && typeof op === "object" && op.op === "replace") {
      const start = nodes.indexOf(op.startSeq);
      const end = nodes.indexOf(op.endSeq);
      if (start < 0) throw new Error(`replace startSeq ${op.startSeq} not on surface`);
      if (end < start) throw new Error(`replace endSeq ${op.endSeq} before start`);
      if (start === 0) throw new Error("replace would shadow node 0");
      const cited = intent.sourceEventSeqs ?? [];
      for (const shadowed of nodes.slice(start, end + 1)) {
        if (!cited.includes(shadowed)) throw new Error(`uncited shadowed node ${shadowed}`);
      }
      nodes.splice(start, end - start + 1, seq);
      return event;
    }
    return event;
  },
};
const agent = { session };

// ---------------------------------------------------------------------------
// feed one round into the surface (as a real user turn would arrive)
// ---------------------------------------------------------------------------
const text = (s) => s;
const userMessage = (t) => ({
  role: "user",
  content: [{ type: "text", text: text(t) }],
  source: { kind: "user" },
});
const assistantMessage = (t) => ({
  role: "assistant",
  content: [{ type: "text", text: text(t) }],
  source: { kind: "agent-message" },
});

let feedFailures = 0;
const feedRound = (round) => {
  const seqBase = nextSeq;
  session.append("user/message", userMessage(round["用户消息"]), { surfaceOp: "append" });
  if (round["助手回复"]) {
    session.append("user/message", assistantMessage(round["助手回复"]), { surfaceOp: "append" });
  }
  return seqBase;
};

/** Run one maintenance step. Mirrors what the plugin does after a turn ends. */
const maintain = async () => {
  try {
    await foldIfNeeded(agent, undefined, { ...filters, config, stats });
    publishSelf(agent, stats, nodes);
  } catch (error) {
    feedFailures += 1;
    if (VERBOSE) console.error(`  ! maintain threw: ${error.message}`);
  }
};

// ---------------------------------------------------------------------------
// snapshot: what is recallable at this moment
// ---------------------------------------------------------------------------
/** All memory nodes currently carried on the surface (folded checkpoints). */
const memoryNodes = () => {
  const out = [];
  for (const seq of nodes) {
    const message = describeFromMessage(bySeq.get(seq));
    const src = message?.source;
    if (src?.kind === "memory" && Array.isArray(src.nodes)) {
      for (const n of src.nodes) out.push(n);
    }
  }
  return out;
};

/** Last N rounds verbatim, as the short-term window a live session would show. */
const recentRounds = (historyIndex) =>
  history.slice(Math.max(0, historyIndex - RECENT_TURNS), historyIndex);

const toRecord = (node, i) => ({
  id: node.id ?? `n${i}`,
  title: node.title ?? "",
  body: node.body ?? "",
  subject: node.subject ?? "",
  work: node.work ?? "",
});

const surfaceTokens = () =>
  nodes.reduce((sum, seq) => sum + priceMessage(describeFromMessage(bySeq.get(seq))), 0);

// ---------------------------------------------------------------------------
// drive history, answering questions at their cutoff
// ---------------------------------------------------------------------------
const rows = [];
let cursor = 0; // history rounds fed so far (0-based)

for (const q of picked) {
  // feed rounds up to and including cutoff_turn
  while (cursor < q.cutoff_turn && cursor < history.length) {
    feedRound(history[cursor]);
    cursor += 1;
    await maintain();
  }

  const memNodes = memoryNodes();
  const records = memNodes.map(toRecord).filter((r) => r.title || r.body);
  const recent = recentRounds(cursor);
  const recallBlock = records.length ? recall(records, q.question, { budget: 1200 }).block : "";

  rows.push({
    id: q.id,
    persona: PERSONA,
    question: q.question,
    now: q.now,
    cutoff_turn: q.cutoff_turn,
    memoryNodeCount: memNodes.length,
    recallableRecords: records.length,
    surfaceTokens: surfaceTokens(),
    recallBlockChars: recallBlock.length,
    recentTurns: recent.length,
    recallBlock,
    recent,
    // rubric is kept OUT of the prompt but stored for offline review
    rubricSummary: answerKey.get(q.id)?.rubric?.content_tags ?? [],
  });

  if (VERBOSE) {
    console.error(
      `[${q.id}] cutoff=${q.cutoff_turn} memNodes=${memNodes.length} rec=${records.length} recallChars=${recallBlock.length} surfaceTok=${surfaceTokens()}`,
    );
  }
}

// ---------------------------------------------------------------------------
// build prompts (the exact text a live session would send)
// ---------------------------------------------------------------------------
const SYSTEM = [
  "你是一个有长期记忆的陪伴型 AI 助手，正在和用户聊天。",
  "下面的 <memory> 块是你过去的记忆摘录，<recent> 块是最近的对话。",
  "回答时只用记忆和最近对话里能确认的事实；不确定的部分明确说不知道，不要编造。",
  "不要提及“记忆系统”“检索”这类内部机制，自然地回答。",
].join("\n");

const buildPrompt = (row) => {
  const parts = [];
  if (row.recallBlock) parts.push(row.recallBlock);
  if (row.recent.length) {
    const lines = row.recent.map(
      (r) => `用户：${r["用户消息"]}\n助手：${r["助手回复"] ?? ""}`,
    );
    parts.push(`<recent>\n${lines.join("\n")}\n</recent>`);
  }
  parts.push(`用户：${row.question}`);
  return { system: SYSTEM, user: parts.join("\n\n") };
};

for (const row of rows) {
  row.prompt = buildPrompt(row);
}

// ---------------------------------------------------------------------------
// optional: answer with an OpenAI-compatible endpoint
// ---------------------------------------------------------------------------
const answerWithModel = async (row) => {
  const base = process.env.DSH_BENCH_BASE_URL;
  const key = process.env.DSH_BENCH_API_KEY;
  const model = process.env.DSH_BENCH_MODEL;
  if (!base || !key || !model) throw new Error("missing DSH_BENCH_BASE_URL / DSH_BENCH_API_KEY / DSH_BENCH_MODEL");
  const res = await fetch(`${base.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        { role: "system", content: row.prompt.system },
        { role: "user", content: row.prompt.user },
      ],
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  return json.choices?.[0]?.message?.content?.trim() ?? "";
};

// ---------------------------------------------------------------------------
// write output
// ---------------------------------------------------------------------------
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, `questions-${PERSONA}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

if (DO_ANSWER) {
  const answers = [];
  for (const row of rows) {
    let answer = "";
    try {
      answer = await answerWithModel(row);
    } catch (error) {
      console.error(`  ! answer failed for ${row.id}: ${error.message}`);
      answer = "";
    }
    answers.push({ id: row.id, answer });
    if (VERBOSE) console.error(`[${row.id}] -> ${answer.slice(0, 60)}`);
  }
  writeFileSync(join(OUT, `answers-${PERSONA}.jsonl`), answers.map((a) => JSON.stringify(a)).join("\n") + "\n", "utf8");
}

// ---------------------------------------------------------------------------
// summary
// ---------------------------------------------------------------------------
const avg = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);
console.log(
  JSON.stringify(
    {
      persona: PERSONA,
      questions: rows.length,
      roundsFed: cursor,
      distillPolicy: config.distillPolicy,
      folds: stats.folds,
      skips: stats.skipped,
      maintainFailures: feedFailures,
      avgMemoryNodes: avg(rows.map((r) => r.memoryNodeCount)),
      avgRecallableRecords: avg(rows.map((r) => r.recallableRecords)),
      avgRecallBlockChars: avg(rows.map((r) => r.recallBlockChars)),
      avgSurfaceTokens: avg(rows.map((r) => r.surfaceTokens)),
      answered: DO_ANSWER,
      out: OUT,
    },
    null,
    2,
  ),
);
