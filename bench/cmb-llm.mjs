#!/usr/bin/env node
/**
 * Run the chat-memory-benchmark with `distillPolicy: "llm"` �?the one knob that
 * can actually raise recall, because it replaces "raw message excerpts" with
 * model-written semantic summaries (which is what a lexical recall can then match
 * against a paraphrased question).
 *
 * This drives the REAL pipeline (`lib/pipeline.js`) with a real `llm` service
 * shimmed over any OpenAI-compatible /chat/completions endpoint.
 *
 *   DSH_BENCH_BASE_URL=https://... DSH_BENCH_API_KEY=sk-... DSH_BENCH_MODEL=... \
 *     node bench/cmb-llm.mjs --repo ../_cmb/repo --persona P01 --limit 40 \
 *       --retain-tokens 3000 --out bench/llm
 *
 * Compare the printed table with `cmb-retrieval.mjs` at the same retainTokens.
 * It reports BOTH:
 *   - viaRecall  : evidence round text reached the recall block
 *   - viaSummary : a model-written summary node mentions key tokens of the fact
 *                  (the fairer test for llm distillation, since the wording differs)
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { createFilters, createStats, foldIfNeeded, publishSelf } from "../lib/pipeline.js";
import { recall } from "../lib/recall.js";

// load bench/.env.local if process env is not set (never committed)
{
  const envPath = new URL("./.env.local", import.meta.url);
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d;
};
const REPO = resolve(arg("repo", "../_cmb/repo"));
const PERSONA = arg("persona", "P01");
const LIMIT = Number(arg("limit", "40"));
const RECENT_TURNS = Number(arg("recent-turns", "6"));
const RETAIN_TOKENS = Number(arg("retain-tokens", "3000"));
const OUT = resolve(arg("out", "bench/llm"));

const BASE = process.env.DSH_BENCH_BASE_URL;
const KEY = process.env.DSH_BENCH_API_KEY;
const MODEL = process.env.DSH_BENCH_MODEL;
if (!BASE || !KEY || !MODEL) {
  console.error("需�?DSH_BENCH_BASE_URL / DSH_BENCH_API_KEY / DSH_BENCH_MODEL");
  process.exit(2);
}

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

// ---------------------------------------------------------------------------
// llm service shim: llm.stream(options) -> async iterable of {type:"text-delta",text}
// ---------------------------------------------------------------------------
const textOfContent = (content) =>
  Array.isArray(content)
    ? content.filter((p) => p?.type === "text").map((p) => p.text ?? "").join("\n")
    : String(content ?? "");

let llmCalls = 0;
let llmFail = 0;
const llm = {
  async *stream(options) {
    llmCalls += 1;
    const messages = (options.messages ?? []).map((m) => ({
      role: m.role,
      content: textOfContent(m.content),
    }));
    const res = await fetch(`${BASE.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0,
        max_tokens: Math.max(options.maxTokens ?? 1200, 4096),
        stream: true,
        messages,
      }),
      signal: options.signal,
    });
    if (!res.ok) {
      llmFail += 1;
      throw new Error(`llm HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    // SSE parse
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") return;
        try {
          const j = JSON.parse(payload);
          const delta = j.choices?.[0]?.delta?.content;
          if (delta) yield { type: "text-delta", text: delta };
        } catch {
          /* ignore keep-alives */
        }
      }
    }
  },
};

// ---------------------------------------------------------------------------
// scaffolding
// ---------------------------------------------------------------------------
const config = {
  retainTokens: RETAIN_TOKENS,
  volatileBudget: Number(arg("volatile-budget", "2500")),
  minNodesToFold: 2,
  admitKinds: ["user", "agent-message", "goal"],
  barrierKinds: ["skill-catalog", "agent-instructions"],
  selfEnabled: true,
  distillPolicy: "llm",
  llmMinSpan: Number(arg("llm-min-span", "800")),
  llmMaxNodes: 8,
  llmMaxInputTokens: 12000,
  llmTimeoutMs: 60000,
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
  requestHeader: () => ({ config: { provider: "bench", model: MODEL } }),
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
const agent = { session, options: { provider: "bench", model: MODEL } };
const u = (t) => ({ role: "user", content: [{ type: "text", text: t }], source: { kind: "user" } });
const a = (t) => ({ role: "assistant", content: [{ type: "text", text: t }], source: { kind: "agent-message" } });

const norm = (s) => String(s ?? "").replace(/\s+/g, "");
const head = (s, n = 16) => norm(s).slice(0, n);

let cursor = 0, feedFail = 0;
const rows = [];
for (const q of picked) {
  while (cursor < q.cutoff_turn && cursor < history.length) {
    const r = history[cursor];
    session.append("user/message", u(r["用户消息"]), { surfaceOp: "append" });
    if (r["助手回复"]) session.append("user/message", a(r["助手回复"]), { surfaceOp: "append" });
    cursor += 1;
    try {
      await foldIfNeeded(agent, undefined, { ...filters, config, stats, llm });
      publishSelf(agent, stats, nodes);
    } catch (e) {
      feedFail += 1;
    }
  }

  // collect memory nodes (now LLM summaries)
  const nodeTexts = [];
  for (const s of nodes) {
    const m = der(bySeq.get(s));
    if (m?.source?.kind === "memory") for (const n of m.source.nodes ?? []) nodeTexts.push(`${n.title ?? ""} ${n.body ?? ""}`);
  }
  const recs = nodeTexts.map((t, i) => ({ id: `n${i}`, title: t, body: "" }));
  const block = recs.length ? recall(recs, q.question, { budget: 1200 }).block : "";

  const key = keyById.get(q.id);
  const turns = [...new Set((key?.anchors ?? []).map((x) => x.last_turn))];
  const recentFrom = cursor - RECENT_TURNS;
  const outside = turns.filter((t) => t - 1 < recentFrom);
  const nb = norm(nodeTexts.join("\n"));
  const rb = norm(block);

  const viaSummary = outside.length
    ? outside.every((t) => {
        const msg = norm(String(history[t - 1]["用户消息"] ?? ""));
        // require at least one distinctive 4-gram of the original fact to appear
        for (let i = 0; i + 4 <= msg.length; i += 2) if (nb.includes(msg.slice(i, i + 4))) return true;
        return false;
      })
    : null;
  const viaRecall = outside.length
    ? outside.every((t) => rb.includes(head(String(history[t - 1]["用户消息"] ?? ""))))
    : null;

  rows.push({ id: q.id, interval: q.id.split("/")[1], outside: outside.length, viaRecall, viaSummary, nodeCount: nodeTexts.length, blockChars: block.length, block, question: q.question });
}

const rate = (f) => {
  const applicable = rows.filter((r) => r.outside > 0);
  const okRecall = applicable.filter((r) => r.viaRecall).length;
  const okSummary = applicable.filter((r) => r.viaSummary).length;
  return { applicable: applicable.length, viaRecall: okRecall, viaSummary: okSummary };
};
const byInterval = {};
for (const r of rows) (byInterval[r.interval] ??= []).push(r);
const perInterval = Object.fromEntries(
  Object.entries(byInterval).map(([k, v]) => {
    const ap = v.filter((r) => r.outside > 0);
    return [k, { applicable: ap.length, viaRecall: ap.filter((r) => r.viaRecall).length, viaSummary: ap.filter((r) => r.viaSummary).length }];
  }),
);

const summary = {
  persona: PERSONA,
  retainTokens: RETAIN_TOKENS,
  distillPolicy: "llm",
  questions: rows.length,
  llmCalls,
  llmFail,
  feedFail,
  folds: stats.folds,
  llmRequested: stats.llmRequested,
  llmUsed: stats.llmUsed,
  llmRejected: stats.llmRejected,
  overall: rate(rows),
  byInterval: perInterval,
};
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, `llm-${PERSONA}.json`), JSON.stringify({ summary, rows }, null, 2), "utf8");
console.log(JSON.stringify(summary, null, 2));
