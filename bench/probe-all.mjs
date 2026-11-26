// Decisive single test: feed a persona's ENTIRE history through the REAL pipeline
// with LLM distillation, dump every memory node, then run recall for a target question.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createFilters, createStats, foldIfNeeded, publishSelf } from "../lib/pipeline.js";
import { recall } from "../lib/recall.js";

const BASE = (process.env.DSH_BENCH_BASE_URL || "").replace(/\/$/, "");
const KEY = process.env.DSH_BENCH_API_KEY;
const MODEL = process.env.DSH_BENCH_MODEL;
if (!BASE || !KEY || !MODEL) { console.error("no env"); process.exit(2); }

const REPO = resolve(process.argv[2] || "../_cmb/repo");
const PERSONA = process.argv[3] || "P01";
const LIMIT = Number(process.argv[4] || "0");
const RETAIN = Number(process.argv[5] || "3000");
const MINSPAN = Number(process.argv[6] || "800");
const QUESTION = process.argv[7] || "我全名咋写 多大来着";

const DS = join(REPO, "datasets/natural-timegrid-20261101-v2");
const readJsonl = (p) => readFileSync(p, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
const history = readJsonl(join(DS, "histories", `${PERSONA}.jsonl`));

const textOf = (c) => Array.isArray(c) ? c.filter(p => p?.type === "text").map(p => p.text ?? "").join("\n") : String(c ?? "");
let calls = 0, fails = 0, empty = 0;
const llm = {
  async *stream(o) {
    calls += 1;
    const res = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
      body: JSON.stringify({
        model: MODEL, temperature: 0, max_tokens: Math.max(o.maxTokens ?? 1200, 4096), stream: true,
        messages: o.messages.map(m => ({ role: m.role, content: textOf(m.content) })),
      }),
      signal: o.signal,
    });
    if (!res.ok) { fails += 1; throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 160)}`); }
    let any = false;
    const dec = new TextDecoder(); let buf = "";
    for await (const c of res.body) {
      buf += dec.decode(c, { stream: true }); let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith("data:")) continue;
        const p = line.slice(5).trim();
        if (p === "[DONE]") { if (!any) empty++; return; }
        try { const j = JSON.parse(p); const d = j.choices?.[0]?.delta?.content; if (d) { any = true; yield { type: "text-delta", text: d }; } } catch {}
      }
    }
    if (!any) empty++;
  },
};

const config = {
  retainTokens: RETAIN, volatileBudget: 2500, minNodesToFold: 2,
  admitKinds: ["user", "agent-message", "goal"], barrierKinds: ["skill-catalog", "agent-instructions"],
  selfEnabled: true, distillPolicy: "llm", llmMinSpan: MINSPAN, llmMaxNodes: 8,
  llmMaxInputTokens: 12000, llmTimeoutMs: 60000,
};
const filters = createFilters(config); const stats = createStats();
const nodes = []; const bySeq = new Map(); let nextSeq = 0;
const der = (e) => e ? (e.data?.message ?? e.data) : null;
const session = {
  get surface() { return { nodes }; }, eventAt: s => bySeq.get(s) ?? null, deriveEventMessage: e => der(e),
  requestHeader: () => ({ config: { provider: "bench", model: MODEL } }),
  append(type, data, intent) {
    const seq = nextSeq++; const ev = { seq, type, data, surfaceOp: intent?.surfaceOp }; bySeq.set(seq, ev);
    const op = intent?.surfaceOp;
    if (op === "append") { nodes.push(seq); return ev; }
    if (op && op.replace) { const a = nodes.indexOf(op.startSeq), b = nodes.indexOf(op.endSeq); if (a < 0 || b < a) throw new Error("bad"); nodes.splice(a, b - a + 1, seq); return ev; }
    return ev;
  },
};
const agent = { session, options: { provider: "bench", model: MODEL } };
const u = t => ({ role: "user", content: [{ type: "text", text: t }], source: { kind: "user" } });
const a = t => ({ role: "assistant", content: [{ type: "text", text: t }], source: { kind: "agent-message" } });

const N = LIMIT > 0 ? Math.min(LIMIT, history.length) : history.length;
for (let i = 0; i < N; i++) {
  const r = history[i];
  session.append("user/message", u(r["用户消息"]), { surfaceOp: "append" });
  if (r["助手回复"]) session.append("user/message", a(r["助手回复"]), { surfaceOp: "append" });
  try { await foldIfNeeded(agent, undefined, { ...filters, config, stats, llm }); publishSelf(agent, stats, nodes); } catch {}
}
const mintxt = [];
for (const s of nodes) {
  const m = der(bySeq.get(s));
  if (m?.source?.kind === "memory") for (const n of m.source.nodes ?? []) mintxt.push({ title: n.title, body: n.body, kind: n.kind });
}
console.log(`=== fed ${N}/${history.length} turns | folds=${stats.folds} llmReq=${stats.llmRequested} llmUsed=${stats.llmUsed} llmFailed=${stats.llmFailed} rejected=${stats.llmRejected} calls=${calls} empty=${empty} ===`);
console.log(`=== MEMORY NODES: ${mintxt.length} ===`);
mintxt.slice(0, 20).forEach((n, i) => console.log(`[${i}] ${n.kind}: ${n.title}\n     ${String(n.body).slice(0, 220)}`));
const hasName = mintxt.some(n => (n.title || "").includes("沈知夏") || (n.body || "").includes("沈知夏"));
const hasAge = mintxt.some(n => (n.title || "").includes("24") || (n.body || "").includes("24"));
console.log(`\n>>> memory contains name(沈知夏): ${hasName} | age(24): ${hasAge}`);
const recs = mintxt.map((n, i) => ({ id: `n${i}`, title: `${n.title ?? ""} ${n.body ?? ""}`, body: "" }));
const r = recall(recs, QUESTION, { budget: 1200 });
console.log(`\n=== RECALL "${QUESTION}" hits=${r.hits.length} exp=${r.expanded.length} blockLen=${r.block.length} ===`);
console.log(r.block.slice(0, 900) || "(empty)");
