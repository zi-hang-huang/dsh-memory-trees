import { readFileSync } from "node:fs";
// 全集汇总：hybrid（基线） vs hybrid+vector w3
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const g = (name) => {
  const j = JSON.parse(readFileSync(`bench/${name}.json`, "utf8"));
  return { rec: j.recoverable, need: j.need, pct: j.pct, errs: j.results.filter(r => r?.error).length };
};
const rows = [];
let tot = { need: 0, hy: 0, hv: 0 };
let anyErr = 0;
for (const p of P) {
  const lp = p.toLowerCase();
  const hy = g(`judge-full-hy-${lp}`);
  const hv = g(`judge-full-hv3-${lp}`);
  anyErr += hy.errs + hv.errs;
  tot.need += hy.need; tot.hy += hy.rec; tot.hv += hv.rec;
  rows.push({ p, need: hy.need, hy: hy.rec, hv: hv.rec, hyPct: Math.round(100*hy.rec/hy.need), hvPct: Math.round(100*hv.rec/hv.need) });
}
const W = (s, n) => String(s).padStart(n);
console.log("人物".padEnd(6) + W("needRecall", 11) + W("hybrid", 15) + W("融合w3", 15) + W("差值(题)", 11) + W("差值(pp)", 11));
for (const r of rows) {
  const d = r.hv - r.hy;
  const dpp = (100*d/r.need).toFixed(1);
  console.log(
    r.p.padEnd(6) +
    W(r.need, 11) +
    W(`${r.hy} (${r.hyPct}%)`, 15) +
    W(`${r.hv} (${r.hvPct}%)`, 15) +
    W((d>=0?"+":"")+d, 11) +
    W((d>=0?"+":"")+dpp, 11)
  );
}
const tp = (x) => (100*x/tot.need).toFixed(2);
console.log("".padEnd(69, "-"));
console.log("合计".padEnd(6) + W(tot.need, 11) + W(`${tot.hy} (${tp(tot.hy)}%)`, 15) + W(`${tot.hv} (${tp(tot.hv)}%)`, 15) + W((tot.hv-tot.hy>=0?"+":"")+(tot.hv-tot.hy), 11) + W((tot.hv-tot.hy>=0?"+":"")+(100*(tot.hv-tot.hy)/tot.need).toFixed(2), 11));
console.log(`\n判官错误数（应为0，非0则统计失真）: ${anyErr}`);
console.log(`\n结论: 全集 ${tot.need} 题, ${tp(tot.hy)}% -> ${tp(tot.hv)}% (${(100*(tot.hv-tot.hy)/tot.need).toFixed(2)}pp, ${tot.hv-tot.hy} 题)`);
console.log(`逐人物退化检查: ${rows.map(r=>`${r.p}:${r.hv-r.hy>=0?"+":""}${r.hv-r.hy}`).join(" ")}`);
const regress = rows.filter(r => r.hv - r.hy < 0);
console.log(regress.length ? `⚠ 退化人物: ${regress.map(r=>r.p).join(",")}` : "✅ 零退化");
