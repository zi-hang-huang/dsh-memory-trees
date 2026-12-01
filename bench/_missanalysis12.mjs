import fs from "node:fs";
const D = JSON.parse(fs.readFileSync("bench/_miss_final.json", "utf8"));
const iv = (id) => { const m = id.match(/\/d(\d+)$/); return m ? +m[1] : -1; };
const tab = {};
for (const c of D.recentMiss) { const k = iv(c.id); (tab[k] ??= { recent: 0, loss: 0 }); tab[k].recent++; }
for (const c of D.needRecallMiss) { const k = iv(c.id); (tab[k] ??= { recent: 0, loss: 0 }); tab[k].loss++; }
// 总题数分母
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const tot = {};
for (const p of P) { const d = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`); for (const r of d.rows) { const k = iv(r.id); tot[k] = (tot[k] || 0) + 1; } }
console.log("interval | 总题 | 缺失=还在最近窗 | 缺失=真丢失 | 真丢失率");
for (const k of Object.keys(tab).map(Number).sort((a, b) => a - b))
  console.log(`d${k}`.padEnd(8), String(tot[k]||0).padStart(4), String(tab[k].recent).padStart(12), String(tab[k].loss).padStart(11), "  ", (100*tab[k].loss/(tot[k]||1)).toFixed(1)+"%");
