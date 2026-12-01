import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const intervalOf = (id) => { const m = id.match(/\/d(\d+)$/); return m ? +m[1] : null; };

const byInt = {}; // 仅非空(recs>0)
const emptyByInt = {};
for (const p of P) {
  const data = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`);
  const blk = rd(`bench/judge-full-hv3-${p.toLowerCase()}.json`);
  const mem = rd(`bench/judge-mem-${p.toLowerCase()}.json`);
  const bm = new Map(blk.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const mm = new Map(mem.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const byId = new Map(data.rows.map((r) => [r.id, r]));
  for (const [id, b] of bm) {
    if (!mm.has(id) || !byId.has(id)) continue;
    const row = byId.get(id); const it = intervalOf(id);
    const miss = b === false && mm.get(id) === false;
    if (row.memRecords === 0) { (emptyByInt[it] ??= { n: 0, miss: 0 }); emptyByInt[it].n++; if (miss) emptyByInt[it].miss++; continue; }
    const o = (byInt[it] ??= { n: 0, miss: 0, recs: 0, len: 0 });
    o.n++; o.recs += row.memRecords; o.len += row.memBlob.length; if (miss) o.miss++;
  }
}
const pct = (a, b) => (b ? (100 * a / b).toFixed(1) : "-");
console.log("=== 空记忆(recs=0) 按间隔 ===");
console.log(JSON.stringify(emptyByInt));
console.log("\n=== 非空记忆 按保留深度 interval（0=最少 .. 45=最多历史）===");
console.log("interval  n    缺失率     平均节点   平均字数");
for (const k of Object.keys(byInt).map(Number).sort((a, b) => a - b)) {
  const v = byInt[k];
  console.log(`d${String(k).padEnd(6)} ${String(v.n).padStart(3)}  ${(pct(v.miss,v.n)+"%").padEnd(8)} ${(v.recs/v.n).toFixed(0).padStart(6)}  ${(v.len/v.n).toFixed(0).padStart(7)}`);
}
