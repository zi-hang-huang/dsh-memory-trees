import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const intervalOf = (id) => { const m = id.match(/\/d(\d+)$/); return m ? +m[1] : null; };
const baseOf = (id) => id.replace(/\/d\d+$/, "");

// 每道案卷：记录 [interval, miss, cutoff, recs]
const cases = new Map();
for (const p of P) {
  const data = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`);
  const blk = rd(`bench/judge-full-hv3-${p.toLowerCase()}.json`);
  const mem = rd(`bench/judge-mem-${p.toLowerCase()}.json`);
  const bm = new Map(blk.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const mm = new Map(mem.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const byId = new Map(data.rows.map((r) => [r.id, r]));
  for (const [id, b] of bm) {
    if (!mm.has(id) || !byId.has(id)) continue;
    const row = byId.get(id), it = intervalOf(id), base = baseOf(id);
    const miss = b === false && mm.get(id) === false;
    if (!cases.has(base)) cases.set(base, []);
    cases.get(base).push({ it, miss, cutoff: row.cutoff, recs: row.memRecords, q: row.question, req: row.required });
  }
}

// 统计：同一案卷内，缺失是否随 interval 单调下降（即"早问=没说过"）
let total = 0, mono_fix = 0, other = 0;
const patterns = {};
const earlyMissLateOK = [];
for (const [base, arr] of cases) {
  arr.sort((a, b) => a.it - b.it);
  if (arr.length < 2) continue;
  total++;
  const key = arr.map((x) => (x.miss ? "M" : "R")).join("");
  patterns[key] = (patterns[key] || 0) + 1;
  const first = arr[0].miss, last = arr[arr.length - 1].miss;
  if (first && !last) { mono_fix++; if (earlyMissLateOK.length < 6) earlyMissLateOK.push({ base, arr }); }
  else other++;
}
console.log(`多 interval 案卷数=${total}`);
console.log("\n=== 缺失模式（按 d0→d3→d15→d45, M=缺 R=有）===");
for (const [k, v] of Object.entries(patterns).sort((a, b) => b[1] - a[1])) console.log(`${k}: ${v}`);
console.log(`\n早问缺、晚问有（M...R）= ${mono_fix} 个案卷 / 其它 = ${other}`);

console.log("\n=== 典型：早期缺、后期恢复（说明该事实在低cutoff时还未说出）===");
for (const { base, arr } of earlyMissLateOK)
  console.log(`${base}: ` + arr.map((x) => `d${x.it}(cutoff${x.cutoff},recs${x.recs})=${x.miss ? "缺" : "有"}`).join("  ") + ` | req=${JSON.stringify(arr[0].req).slice(0, 60)}`);

// 关键：低 interval 的题，事实是否根本没在当时的记录里出现
console.log("\n=== 对 d0/d3 的缺失题：memBlob(当时全部记录)里是否连关键词都找不到 ===");
let lowN = 0, lowAbsent = 0;
for (const [base, arr] of cases) {
  for (const x of arr) {
    if (x.it > 3 || !x.miss) continue;
    lowN++;
  }
}
console.log(`d0/d3 缺失题数 = ${lowN}`);
