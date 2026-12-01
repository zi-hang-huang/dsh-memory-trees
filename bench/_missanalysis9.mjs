import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const DS = "../_cmb/repo/datasets/natural-timegrid-20261101-v2";
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const readJsonl = (p) => fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const keyById = new Map(readJsonl(`${DS}/review-only/answer-key.jsonl`).map((k) => [k.id, k]));

// 对每个缺失题：取 anchors 的 last_turn（评分事实最后一次提及）；比较 cutoff
const res = { said_before_decayed: 0, said_before_near: 0, total: 0, noAnchor: 0 };
const rows = [];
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
    res.total++;
    if (!k || !k.anchors || !k.anchors.length) { res.noAnchor++; rows.push({ id, status: "无锚" }); continue; }
    const lastTurn = Math.max(...k.anchors.map((a) => a.last_turn));
    const cutoff = row.cutoff;
    const gap = cutoff - lastTurn; // 事实最后提及 → 提问 经过的轮数
    const status = lastTurn <= cutoff ? "提问前已说过" : "锚在cutoff之后(数据不一致)";
    if (lastTurn <= cutoff) res.said_before_decayed++;
    rows.push({ id, lastTurn, cutoff, gap, interval: row.interval, memLen: row.memBlob.length, recs: row.memRecords, status, required: row.required, tags: k.content_tags, source_origin: k.source_origin });
  }
}
console.log(`缺失题 ${res.total} | 有锚让"提问前已说过" ${res.said_before_decayed} | 无锚 ${res.noAnchor}`);
const after = rows.filter((r) => r.status && r.status.includes("之后"));
console.log(`锚在cutoff之后（异常）: ${after.length}`);

// gap 分布
const bk = { "0-1": 0, "2-5": 0, "6-15": 0, "16-40": 0, "41-100": 0, ">100": 0 };
for (const r of rows) if (typeof r.gap === "number") {
  const g = r.gap;
  const k = g <= 1 ? "0-1" : g <= 5 ? "2-5" : g <= 15 ? "6-15" : g <= 40 ? "16-40" : g <= 100 ? "41-100" : ">100";
  bk[k]++;
}
console.log("\n=== 缺失题：评分事实最后提及 → 提问，间隔(轮数) 分布 ===");
for (const [k, v] of Object.entries(bk)) if (v) console.log(`${k.padEnd(7)} ${v}`);

// 按 interval_days 分
console.log("\n=== 缺失题按 interval_days ===");
const byInt = {};
for (const r of rows) { if (typeof r.gap !== "number") continue; byInt[r.interval] = (byInt[r.interval] || 0) + 1; }
console.log(JSON.stringify(byInt));

// 按 content_tags 分（真实"信息类型"分类，来自官方）
console.log("\n=== 缺失题按官方 content_tags（题级）===");
const byTag = {};
for (const r of rows) { if (!r.tags) continue; for (const t of r.tags) byTag[t] = (byTag[t] || 0) + 1; }
for (const [k, v] of Object.entries(byTag).sort((a, b) => b[1] - a[1])) console.log(`${k}: ${v}`);

console.log("\n=== 各 tag 的缺失率（需要分母=该tag总题数）===");
const allByTag = {};
for (const p of P) {
  const data = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`);
  for (const row of data.rows) {
    const k = keyById.get(row.id); if (!k) continue;
    for (const t of (k.content_tags || [])) (allByTag[t] ??= { all: 0, miss: 0 }).all++;
  }
}
for (const r of rows) { if (!r.tags) continue; for (const t of r.tags) { if (allByTag[t]) allByTag[t].miss++; } }
for (const [k, v] of Object.entries(allByTag).sort((a, b) => b[1].miss / b[1].all - a[1].miss / a[1].all))
  console.log(`${k.padEnd(14)} ${v.miss}/${v.all} = ${(100 * v.miss / v.all).toFixed(1)}%`);

fs.writeFileSync("bench/_miss_truth.json", JSON.stringify(rows, null, 1));
