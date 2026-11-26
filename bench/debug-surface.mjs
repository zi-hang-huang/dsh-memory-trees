// Isolate surface mechanics: feed with RULES distillation (no LLM), dump surface node kinds.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createFilters, createStats, foldIfNeeded, publishSelf, MEMORY_SOURCE_KIND } from "../lib/pipeline.js";

const REPO = resolve(process.argv[2] || "../_cmb/repo");
const PERSONA = process.argv[3] || "P01";
const LIMIT = Number(process.argv[4] || "120");
const RETAIN = Number(process.argv[5] || "800");
const DS = join(REPO, "datasets/natural-timegrid-20261101-v2");
const readJsonl = (p) => readFileSync(p, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
const history = readJsonl(join(DS, "histories", `${PERSONA}.jsonl`));

const config = {
  retainTokens: RETAIN, volatileBudget: 2500, minNodesToFold: 2,
  admitKinds: ["user", "agent-message", "goal"], barrierKinds: ["skill-catalog", "agent-instructions"],
  selfEnabled: true, distillPolicy: "rules",
};
const filters = createFilters(config); const stats = createStats();
const nodes = []; const bySeq = new Map(); let nextSeq = 0;
const der = (e) => e ? (e.data?.message ?? e.data) : null;
const session = {
  get surface() { return { nodes }; }, eventAt: s => bySeq.get(s) ?? null, deriveEventMessage: e => der(e),
  requestHeader: () => ({ config: { provider: "bench", model: "x" } }),
  append(type, data, intent) {
    const seq = nextSeq++; const ev = { seq, type, data, surfaceOp: intent?.surfaceOp }; bySeq.set(seq, ev);
    const op = intent?.surfaceOp;
    if (op === "append") { nodes.push(seq); return ev; }
    if (op && op.replace) { const a = nodes.indexOf(op.startSeq), b = nodes.indexOf(op.endSeq); if (a < 0 || b < a) { console.log("BAD replace", op, "nodes=", nodes.length); throw new Error("bad"); } nodes.splice(a, b - a + 1, seq); return ev; }
    return ev;
  },
};
const agent = { session, options: { provider: "bench", model: "x" } };
const u = t => ({ role: "user", content: [{ type: "text", text: t }], source: { kind: "user" } });
const a = t => ({ role: "assistant", content: [{ type: "text", text: t }], source: { kind: "agent-message" } });

const N = Math.min(LIMIT, history.length);
for (let i = 0; i < N; i++) {
  const r = history[i];
  session.append("user/message", u(r["用户消息"]), { surfaceOp: "append" });
  if (r["助手回复"]) session.append("user/message", a(r["助手回复"]), { surfaceOp: "append" });
  try { await foldIfNeeded(agent, undefined, { ...filters, config, stats }); publishSelf(agent, stats, nodes); } catch (e) { console.log("foldErr", e.message); }
}
console.log(`fed ${N} turns | folds=${stats.folds} | surface nodes=${nodes.length} | total events=${nextSeq}`);
const kindCount = {};
let memNodeTotal = 0;
for (const s of nodes) {
  const m = der(bySeq.get(s));
  const k = m?.source?.kind ?? "(none)";
  kindCount[k] = (kindCount[k] || 0) + 1;
  if (k === MEMORY_SOURCE_KIND) memNodeTotal += (m.source.nodes ?? []).length;
}
console.log("surface node kinds:", JSON.stringify(kindCount));
console.log(`MEMORY_SOURCE_KIND="${MEMORY_SOURCE_KIND}" total child nodes in surface memory msgs: ${memNodeTotal}`);
// also scan ALL events (not just surface) for memory messages ever created
let everMem = 0, everChild = 0;
for (const [seq, ev] of bySeq) { const m = der(ev); if (m?.source?.kind === MEMORY_SOURCE_KIND) { everMem++; everChild += (m.source.nodes ?? []).length; } }
console.log(`ever-created memory msgs: ${everMem}, children total: ${everChild}`);
console.log("skipped reasons:", JSON.stringify(stats.skipped));
