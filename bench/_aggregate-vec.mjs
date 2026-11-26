import { readFileSync } from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const g = (n) => {
  const j = JSON.parse(readFileSync(`bench/judge-${n}.json`, "utf8"));
  return { rec: j.recoverable, need: j.need, pct: j.pct };
};
const rows = [];
const prefix = { P01: "p0", P12: "p12", P14: "p14", P16: "p16", P17: "p17", P20: "p20" };
for (const p of P) {
  const lp = prefix[p];
  const hy = g(`${lp}-vec-hy`);
  const v = g(`${lp}-vec-v`);
  const hv = g(`${lp}-vec-hv3`);
  rows.push({ p, need: hy.need, hy: hy.rec, v: v.rec, hv: hv.rec });
}
let tot = { need: 0, hy: 0, v: 0, hv: 0 };
console.log("人物".padEnd(6) + "需要召回".padStart(8) + "hybrid".padStart(12) + "纯向量".padStart(12) + "融合w3".padStart(12) + "  融合-词法");
for (const r of rows) {
  tot.need += r.need; tot.hy += r.hy; tot.v += r.v; tot.hv += r.hv;
  const d = r.hv - r.hy;
  console.log(
    r.p.padEnd(6) +
    String(r.need).padStart(8) +
    `${r.hy} (${Math.round(100 * r.hy / r.need)}%)`.padStart(12) +
    `${r.v} (${Math.round(100 * r.v / r.need)}%)`.padStart(12) +
    `${r.hv} (${Math.round(100 * r.hv / r.need)}%)`.padStart(12) +
    `  ${d >= 0 ? "+" : ""}${d} 题 (${d >= 0 ? "+" : ""}${Math.round(100 * d / r.need)}pp)`
  );
}
const pct = (x) => (100 * x / tot.need).toFixed(1);
console.log("".padEnd(55, "-"));
console.log(
  "合计".padEnd(6) + String(tot.need).padStart(8) +
  `${tot.hy} (${pct(tot.hy)}%)`.padStart(12) +
  `${tot.v} (${pct(tot.v)}%)`.padStart(12) +
  `${tot.hv} (${pct(tot.hv)}%)`.padStart(12)
);
console.log(`\n融合w3 vs 词法: ${tot.hv - tot.hy} 题, +${(100 * (tot.hv - tot.hy) / tot.need).toFixed(1)}pp`);
console.log(`纯向量 vs 词法: ${tot.v - tot.hy} 题, +${(100 * (tot.v - tot.hy) / tot.need).toFixed(1)}pp`);
console.log(`\n逐人物「融合是否退化」: ${rows.map(r => `${r.p}:${r.hv - r.hy >= 0 ? "+" + (r.hv - r.hy) : (r.hv - r.hy)}`).join(" ")}`);
