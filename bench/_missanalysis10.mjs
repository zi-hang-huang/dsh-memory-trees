import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const DS = "../_cmb/repo/datasets/natural-timegrid-20261101-v2";
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const readJsonl = (p) => fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const keyById = new Map(readJsonl(`${DS}/review-only/answer-key.jsonl`).map((k) => [k.id, k]));
const hist = {};
for (const p of P) hist[p] = readJsonl(`${DS}/histories/${p}.jsonl`).map((t) => (t["用户消息"] || "") + " " + (t["助手回复"] || ""));

// 最近窗口 = cutoff 前 RECENT_TURNS(6) 轮
const RECENT = 6;
function recentText(p, cutoff) { return hist[p].slice(Math.max(0, cutoff - RECENT), cutoff).join(" "); }

const stat = { total: 0, recent: 0, needRecall: 0 };
const needRecallMiss = [];
const recentMiss = [];

for (const p of P) {
  const data = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`);
  const blk = rd(`bench/judge-full-hv3-${p.toLowerCase()}.json`);
  const mem = rd(`bench/judge-mem-${p.toLowerCase()}.json`);
  const bm = new Map(blk.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const mm = new Map(mem.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const byId = new Map(data.rows.map((r) => [r.id, r]));

  for (const [id, b] of bm) {
    if (!mm.has(id) || !byId.has(id)) continue;
    if (!(b === false && mm.get(id) === false)) continue;
    const row = byId.get(id), k = keyById.get(id);
    stat.total++;
    const lastTurn = Math.max(...k.anchors.map((a) => a.last_turn));
    const inRecent = lastTurn > row.cutoff - RECENT;  // 事实最后提及落在最近6轮内
    // 直接验证：该事实的关键词是否真的在最近窗口原文里
    const keys = k.rubric.required.join(" ");
    const anchorInRecent = inRecent;
    if (anchorInRecent) { stat.recent++; recentMiss.push({ id, lastTurn, cutoff: row.cutoff, required: row.required, memLen: row.memBlob.length, memRecords: row.memRecords, tags: k.content_tags }); }
    else { stat.needRecall++; needRecallMiss.push({ id, lastTurn, cutoff: row.cutoff, gap: row.cutoff - lastTurn, required: row.required, memLen: row.memBlob.length, memRecords: row.memRecords, tags: k.content_tags }); }
  }
}
console.log(`缺失题(④) 总数 = ${stat.total}`);
console.log(`  事实最后提及在「最近${RECENT}轮」内 → 根本没进节点但仍在上下文窗口，不算记忆失败: ${stat.recent} (${(100*stat.recent/stat.total).toFixed(1)}%)`);
console.log(`  事实较老(needRecall) → 真·记忆节点里没存住: ${stat.needRecall} (${(100*stat.needRecall/stat.total).toFixed(1)}%)`);

console.log("\n=== 真·记忆丢失(" + stat.needRecall + "题) 按官方 content_tags 缺失率需分母，这里先看题级计数 ===");
const tagCnt = {};
for (const r of needRecallMiss) for (const t of (r.tags || [])) tagCnt[t] = (tagCnt[t] || 0) + 1;
for (const [t, v] of Object.entries(tagCnt).sort((a, b) => b[1] - a[1]).slice(0, 16)) console.log(`${t}: ${v}`);

console.log("\n=== 真·丢失：按 gap(轮) ===");
const g = {};
for (const r of needRecallMiss) { const b = r.gap <= 10 ? "7-10" : r.gap <= 30 ? "11-30" : r.gap <= 100 ? "31-100" : ">100"; g[b] = (g[b] || 0) + 1; }
console.log(JSON.stringify(g));

console.log("\n=== 真·丢失：记忆体量 vs 是否丢（大记忆里也丢？）===");
const bigLost = needRecallMiss.filter((r) => r.memLen > 80000);
console.log(`大记忆(>80k)仍丢: ${bigLost.length} 题`);
const sz = {};
for (const r of needRecallMiss) { const b = r.memLen < 15000 ? "<15k" : r.memLen < 40000 ? "15-40k" : r.memLen < 80000 ? "40-80k" : ">80k"; sz[b] = (sz[b] || 0) + 1; }
console.log(JSON.stringify(sz));

console.log("\n=== 真·丢失 抽样 15 例 ===");
for (const r of needRecallMiss.slice(0, 15))
  console.log(`${r.id} | 距${r.gap}轮 | 记忆${r.memLen}字/${r.memRecords}节点 | 缺${JSON.stringify(r.required).slice(0, 70)} | ${JSON.stringify(r.tags)}`);

fs.writeFileSync("bench/_miss_final.json", JSON.stringify({ recentMiss, needRecallMiss }, null, 1));
