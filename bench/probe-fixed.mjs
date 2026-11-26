// Final probe: correct surface append, dump LLM node text, check fact preservation.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createFilters, createStats, foldIfNeeded, publishSelf, MEMORY_SOURCE_KIND } from "../lib/pipeline.js";
import { recall } from "../lib/recall.js";

const BASE = (process.env.DSH_BENCH_BASE_URL || "").replace(/\/$/, "");
const KEY = process.env.DSH_BENCH_API_KEY;
const MODEL = process.env.DSH_BENCH_MODEL;
const REPO = resolve(process.argv[2] || "../_cmb/repo");
const PERSONA = process.argv[3] || "P01";
const LIMIT = Number(process.argv[4] || "100");
const DS = join(REPO, "datasets/natural-timegrid-20261101-v2");
const readJsonl = (p) => readFileSync(p, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
const history = readJsonl(join(DS, "histories", `${PERSONA}.jsonl`));

const textOf = (c) => Array.isArray(c) ? c.filter(p => p?.type === "text").map(p => p.text ?? "").join("\n") : String(c ?? "");
let calls = 0, empty = 0, ok = 0;
const llm = {
  async *stream(o) {
    calls += 1;
    const res = await fetch(`${BASE}/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ model: MODEL, temperature: 0, max_tokens: Math.max(o.maxTokens ?? 1200, 4096), stream: true,
        messages: o.messages.map(m => ({ role: m.role, content: textOf(m.content) })) }), signal: o.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let any = false; const dec = new TextDecoder(); let buf = "";
    for await (const c of res.body) { buf += dec.decode(c, { stream: true }); let i;
      while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith("data:")) continue; const p = line.slice(5).trim(); if (p === "[DONE]") { if (!any) empty++; else ok++; return; }
        try { const j = JSON.parse(p); const d = j.choices?.[0]?.delta?.content; if (d) { any = true; yield { type: "text-delta", text: d }; } } catch {} } }
    if (!any) empty++; else ok++;
  },
};

const config = { retainTokens: 800, volatileBudget: 2500, minNodesToFold: 2,
  admitKinds: ["user", "agent-message", "goal"], barrierKinds: ["skill-catalog", "agent-instructions"],
  selfEnabled: true, distillPolicy: "llm", llmMinSpan: 200, llmMaxNodes: 8, llmMaxInputTokens: 12000, llmTimeoutMs: 60000 };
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
    if (op && op.op === "replace") {                       // <-- correct check
      const a = nodes.indexOf(op.startSeq), b = nodes.indexOf(op.endSeq);
      if (a < 0 || b < a) throw new Error("bad replace");
      nodes.splice(a, b - a + 1, seq); return ev;
    }
    return ev;
  },
};
const agent = { session, options: { provider: "bench", model: MODEL } };
const u = t => ({ role: "user", content: [{ type: "text", text: t }], source: { kind: "user" } });
const a = t => ({ role: "assistant", content: [{ type: "text", text: t }], source: { kind: "agent-message" } });

const N = Math.min(LIMIT, history.length);
for (let i = 0; i < N; i++) {
  const r = history[i];
  session.append("user/message", u(r["用户消息"]), { surfaceOp: "append" });
  if (r["助手回复"]) session.append("user/message", a(r["助手回复"]), { surfaceOp: "append" });
  try { await foldIfNeeded(agent, undefined, { ...filters, config, stats, llm }); publishSelf(agent, stats, nodes); } catch (e) { console.log("foldErr", e.message); }
}

// Collect ALL child nodes across every memory message present on the surface
const all = [];
for (const s of nodes) { const m = der(bySeq.get(s)); if (m?.source?.kind === MEMORY_SOURCE_KIND) for (const n of m.source.nodes ?? []) all.push(n); }
console.log(`fed ${N} turns | llmCalls=${calls} ok=${ok} empty=${empty} | folds=${stats.folds} | surface nodes=${nodes.length} | memory child nodes on surface=${all.length}`);

const factNodes = all.filter(n => /沈知夏|知夏|24岁|今年24|，24/.test(`${n.title || ""} ${n.body || ""}`));
console.log(`\n>>> nodes mentioning identity/age: ${factNodes.length}`);
factNodes.slice(0, 6).forEach((n, i) => console.log(`  [${i}] ${n.title} -> ${String(n.body).slice(0, 180)}`));

console.log(`\n--- sample of 8 nodes (quality look) ---`);
all.slice(0, 8).forEach((n, i) => console.log(`[${i}] ${n.kind || ""} | ${n.title}\n     ${String(n.body).slice(0, 160)}`));

const recs = all.map((n, i) => ({ id: `n${i}`, title: `${n.title ?? ""} ${n.body ?? ""}`, body: "" }));
for (const q of ["我全名咋写 多大来着", "我叫什么名字", "我今年多大"]) {
  const r = recall(recs, q, { budget: 1200 });
  console.log(`\n=== RECALL "${q}" hits=${r.hits.length} blockLen=${r.block.length} ===`);
  if (r.block) console.log("   " + r.block.replace(/\n/g, " ⏎ ").slice(0, 300));
}
writeFileSync("bench/_nodepack.json", JSON.stringify(all, null, 2));
console.log("\n(full node pack saved to bench/_nodepack.json)");
