import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

// 最长公共子串，用于在 memBlob 中定位"最像"的位置
function lcsRange(a, b) {
  // 返回 [len, aStart, bStart]
  let best = [0, 0, 0];
  const n = a.length, m = b.length;
  let prev = new Int32Array(m + 1), cur = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best[0]) best = [cur[j], i - cur[j], j - cur[j]];
      } else cur[j] = 0;
    }
    [prev, cur] = [cur, prev]; cur.fill(0);
  }
  return best;
}

const inMemStat = { have: 0, none: 0 };
const detail = [];   // 每缺失条目：类别 + 证据
const cat = { "完全没提": 0, "有错版本/被纠正前": 0, "部分残缺": 0, "有近似但语义不同": 0 };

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
    const row = byId.get(id);
    for (const h of row.hits || []) {
      if (h.inMem) { inMemStat.have++; continue; }   // 词法说在记忆里
      inMemStat.none++;
      const [len, , pos] = lcsRange(h.req, row.memBlob);
      const ctx = pos >= 0 ? row.memBlob.slice(Math.max(0, pos - 25), pos + len + 25).replace(/\n/g, " ") : "";
      const ratio = len / h.req.length;
      let cls;
      if (len <= 2) cls = "完全没提";
      else if (ratio >= 0.7) cls = "有近似但语义不同";
      else cls = "部分残缺";
      cat[cls]++;
      detail.push({ id, req: h.req, memCov: h.memCov, inMem: h.inMem, lcsLen: len, ratio: +ratio.toFixed(2), cls, ctx });
    }
  }
}
console.log("=== 缺失条目中，词法 inMem 判定 ===");
console.log(`inMem=true: ${inMemStat.have} | inMem=false: ${inMemStat.none}`);
console.log("\n=== 对 inMem=false 的条目，在 memBlob 里找最长公共子串（看是真没提还是近似）===");
for (const [k, v] of Object.entries(cat).sort((a, b) => b[1] - a[1])) console.log(`${k}: ${v}`);

console.log("\n=== 抽样（ratio 高的容易是'错版本'陷阱）===");
const sortd = detail.sort((a, b) => b.ratio - a.ratio);
for (const d of sortd.slice(0, 12))
  console.log(`[${d.cls} r=${d.ratio}] 缺="${d.req}" | memBlob片段: …${d.ctx}…`);
console.log("\n--- 低 ratio（彻底没提）样本 ---");
for (const d of sortd.slice(-6))
  console.log(`[${d.cls} r=${d.ratio}] 缺="${d.req}" | memBlob片段: …${d.ctx}…`);
fs.writeFileSync("bench/_miss_detail.json", JSON.stringify(detail, null, 1));
