import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

// id 形如 P01-CASE-003/d03 —— d 后的数字是"间隔"（天）
function intervalOf(id) { const m = id.match(/\/d(\d+)$/); return m ? +m[1] : null; }
// 案卷类型：CASE / NEW / ADD
function kindOf(id) { const m = id.match(/-([A-Z]+)-\d+/); return m ? m[1] : "?"; }

const byInt = {}, byKind = {}, byIntAll = {};
let notFound = 0;
const missRows = [];

for (const p of P) {
  const data = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`);
  const blk = rd(`bench/judge-full-hv3-${p.toLowerCase()}.json`);
  const mem = rd(`bench/judge-mem-${p.toLowerCase()}.json`);
  const bm = new Map(blk.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const mm = new Map(mem.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const byId = new Map(data.rows.map((r) => [r.id, r]));

  for (const [id, b] of bm) {
    if (!mm.has(id) || !byId.has(id)) { notFound++; continue; }
    const miss = b === false && mm.get(id) === false;
    const it = intervalOf(id), kd = kindOf(id);
    const row = byId.get(id);
    (byIntAll[it] ??= { all: 0, miss: 0 }); byIntAll[it].all++; if (miss) byIntAll[it].miss++;
    if (it !== null) { (byInt[it] ??= { all: 0, miss: 0 }); byInt[it].all++; if (miss) byInt[it].miss++; }
    if (kd) { (byKind[kd] ??= { all: 0, miss: 0 }); byKind[kd].all++; if (miss) byKind[kd].miss++; }
    if (miss) missRows.push({ id, it, kd, memLen: row.memBlob.length, recs: row.memRecords, required: row.required });
  }
}
const pct = (a, b) => (b ? (100 * a / b).toFixed(1) : "-");
console.log("=== 缺失率 按「事实引入→提问」间隔 d（天）===");
for (const k of Object.keys(byInt).map(Number).sort((a, b) => a - b))
  console.log(`d${String(k).padEnd(3)} ${String(byInt[k].miss).padStart(3)}/${String(byInt[k].all).padStart(3)} = ${pct(byInt[k].miss, byInt[k].all)}%`);

console.log("\n=== 缺失率 按案卷类型（CASE=原始对话 / NEW=新场景 / ADD=追加事实）===");
for (const [k, v] of Object.entries(byKind).sort((a, b) => b[1].miss / b[1].all - a[1].miss / a[1].all))
  console.log(`${k.padEnd(5)} ${String(v.miss).padStart(3)}/${String(v.all).padStart(3)} = ${pct(v.miss, v.all)}%`);

// 大记忆 vs 小记忆里，缺失信息在"时间轴上"的位置：用 memBlob 内出现的最早线索判断
// 直接检验：缺失是否与"记录数"强相关（记录越多=折叠越多）
console.log("\n=== 对照：大记忆(>40k)里还缺失的题，看它们缺什么 ===");
const bigMiss = missRows.filter((r) => r.memLen > 40000);
console.log(`大记忆仍缺失: ${bigMiss.length} 题`);
for (const r of bigMiss.slice(0, 10)) console.log(`  ${r.id} ${r.memLen}字/${r.recs}节点 缺=${JSON.stringify(r.required).slice(0, 90)}`);

console.log("\n=== 按 required 条目数（单事实 vs 多事实）===");
const byNeed = (missRows, all) => { };
// 重新统计 need 分组
const needStat = {};
{
  for (const p of P) {
    const data = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`);
    const blk = rd(`bench/judge-full-hv3-${p.toLowerCase()}.json`);
    const mem = rd(`bench/judge-mem-${p.toLowerCase()}.json`);
    const bm = new Map(blk.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
    const mm = new Map(mem.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
    for (const row of data.rows) {
      if (!bm.has(row.id) || !mm.has(row.id)) continue;
      const miss = bm.get(row.id) === false && mm.get(row.id) === false;
      const n = row.required.length;
      const key = n <= 1 ? "单事实" : n <= 2 ? "两事实" : "3+事实";
      (needStat[key] ??= { all: 0, miss: 0 }); needStat[key].all++; if (miss) needStat[key].miss++;
    }
  }
}
for (const [k, v] of Object.entries(needStat)) console.log(`${k.padEnd(6)} ${v.miss}/${v.all} = ${pct(v.miss, v.all)}%`);
