import fs from "node:fs";
const D = JSON.parse(fs.readFileSync("bench/_miss_final.json", "utf8"));
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const byIdBlob = new Map();
for (const p of P) {
  const data = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`);
  for (const r of data.rows) byIdBlob.set(r.id, r.memBlob);
}
function lcs(a, b) {
  const n = a.length, m = b.length; let best = 0;
  let prev = new Int32Array(m + 1), cur = new Int32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) { if (a[i - 1] === b[j - 1]) { cur[j] = prev[j - 1] + 1; if (cur[j] > best) best = cur[j]; } else cur[j] = 0; }
    [prev, cur] = [cur, prev]; cur.fill(0);
  }
  return best;
}
// 数字/日期实体抽取
const ent = (s) => [...s.matchAll(/\d+月\d+[日号]|\d+年|\d+点|\d+\s*(?:岁|个|元|块|斤|根|包|次|天|件|份|杯|瓶|只|条)/g)].map((m) => m[0].replace(/\s/g, ""));

const cls = { "完全没进节点": 0, "进了一半(残缺/被改写)": 0, "数字/日期被换成了别的": 0, "进了节点但判官仍判缺": 0 };
const examples = { "完全没进节点": [], "进了一半(残缺/被改写)": [], "数字/日期被换成了别的": [] };

for (const c of D.needRecallMiss) {
  const blob = byIdBlob.get(c.id) || "";
  for (const req of c.required) {
    const best = lcs(req, blob);
    const ratio = best / req.length;
    // 数字/日期实体是否被换
    const ents = ent(req);
    let swapped = false, swapDetail = "";
    for (const e of ents) {
      if (!blob.includes(e)) {
        // 找同类近似（同"X月Y日"结构但不同日期）
        const mm = e.match(/^(\d+)月(\d+)[日号]$/);
        if (mm) {
          const re = new RegExp(mm[1] + "月\\d+[日号]");
          const near = blob.match(re);
          if (near) { swapped = true; swapDetail = `${e} → 记忆里是 ${near[0]}`; }
        }
      }
    }
    let k;
    if (swapped) k = "数字/日期被换成了别的";
    else if (ratio >= 0.6) k = "进了节点但判官仍判缺";
    else if (ratio >= 0.34) k = "进了一半(残缺/被改写)";
    else k = "完全没进节点";
    cls[k]++;
    if (examples[k] && examples[k].length < 8) examples[k].push({ id: c.id, req, ratio: +ratio.toFixed(2), swapDetail, tags: c.tags });
  }
}
const tot = Object.values(cls).reduce((a, b) => a + b, 0);
console.log(`真丢失85题的 required 条目级归类（共 ${tot} 条）:`);
for (const [k, v] of Object.entries(cls).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${v} (${(100 * v / tot).toFixed(1)}%)`);
for (const [k, arr] of Object.entries(examples)) {
  if (!arr.length) continue;
  console.log(`\n--- ${k} 样本 ---`);
  for (const e of arr) console.log(`  ${e.id} r=${e.ratio} 缺"${e.req.slice(0, 34)}" ${e.swapDetail ? "[换版] " + e.swapDetail : ""} ${JSON.stringify(e.tags)}`);
}
