import { readFileSync } from "node:fs";
// 配对检验：同题 hybrid vs hv3，McNemar + 逐题翻转方向
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
let b = 0, c = 0; // b = hy fail & hv3 pass (改善), c = hy pass & hv3 fail (退化)
const perPersona = [];
for (const p of P) {
  const lp = p.toLowerCase();
  const hy = JSON.parse(readFileSync(`bench/judge-full-hy-${lp}.json`, "utf8"));
  const hv = JSON.parse(readFileSync(`bench/judge-full-hv3-${lp}.json`, "utf8"));
  const mapHy = new Map(hy.results.map(r => [r.id, r.recoverable]));
  const mapHv = new Map(hv.results.map(r => [r.id, r.recoverable]));
  let pb = 0, pc = 0, same = 0;
  for (const [id, h] of mapHy) {
    if (!mapHv.has(id)) { console.error(`缺 ${id}`); continue; }
    const v = mapHv.get(id);
    if (!h && v) { b++; pb++; }
    else if (h && !v) { c++; pc++; }
    else same++;
  }
  perPersona.push({ p, win: pb, lose: pc, same });
}
console.log("逐人物翻转：改善(hy失→融合得) / 退化(hy得→融合失) / 不变");
for (const r of perPersona) console.log(`  ${r.p}: +${r.win} / -${r.lose} / =${r.same}`);
const n = b + c;
// McNemar 卡方（连续校正）与精确二项 p
const chi2 = n > 0 ? Math.pow(Math.abs(b - c) - 1, 2) / n : 0;
// 精确二项双尾 p（b ~ Binom(n, 0.5)）
function binomTwoSidedP(k, nn) {
  // P(X>=k) + P(X<=...) 双尾，用较小侧
  const logC = (n, k) => { let s = 0; for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i); return s; };
  const pmf = (i) => Math.exp(logC(nn, i) - nn * Math.log(2));
  let p = 0;
  const hi = Math.max(b, c), lo = Math.min(b, c);
  // 双尾：2 * min(P(X<=lo), P(X>=hi)) 截断到1
  let pLow = 0; for (let i = 0; i <= lo; i++) pLow += pmf(i);
  let pHigh = 0; for (let i = hi; i <= nn; i++) pHigh += pmf(i);
  return Math.min(1, 2 * Math.min(pLow, pHigh));
}
const pExact = binomTwoSidedP(Math.max(b, c), n);
console.log(`\n不一致对数 n = ${b} + ${c} = ${n}`);
console.log(`  改善 b = ${b}，退化 c = ${c}`);
console.log(`McNemar χ²(连续校正) = ${chi2.toFixed(2)}`);
console.log(`精确二项双尾 p = ${pExact.toExponential(3)}`);
console.log(`净改善 = +${b - c} 题`);
console.log(`\n判读: ${pExact < 0.001 ? "p<0.001 极显著" : pExact < 0.05 ? "p<0.05 显著" : "不显著"}`);
console.log(`退化题占比 = ${c} / 489 = ${(100*c/489).toFixed(2)}%`);
console.log(`\n95% CI of net gain (approx, Wald on paired diff):`);
const N = 489;
const phat = (b - c) / N;
const se = Math.sqrt((b + c - Math.pow(b - c, 2)/N)) / N;
console.log(`  +${(100*phat).toFixed(2)}pp  [${(100*(phat-1.96*se)).toFixed(2)}, ${(100*(phat+1.96*se)).toFixed(2)}] pp`);
