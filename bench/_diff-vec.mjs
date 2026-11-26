import { readFileSync } from "node:fs";
const J = (n) => new Map(JSON.parse(readFileSync(`bench/${n}.json`, "utf8")).results.map((r) => [r.id, r.recoverable]));
const bm = J("judge-hybwide");
const variants = {
  "3路hybrid": bm,
  "纯向量": J("judge-p0-vec-v"),
  "4路w1": J("judge-p0-vec-hv"),
  "4路w2": J("judge-p0-vec-hv2"),
  "4路w3": J("judge-p0-vec-hv3"),
  "bm25+v": J("judge-p0-vec-bv"),
};
try { variants["4路w4"] = J("judge-p0-vec-hv4"); variants["4路w5"] = J("judge-p0-vec-hv5"); } catch {}

const ids = [...bm.keys()];
const f = (x) => (x ? "✓" : "·");
const names = Object.keys(variants);
console.log("题号".padEnd(22) + names.map((n) => n.padStart(9)).join(""));
for (const id of ids) {
  console.log(id.padEnd(22) + names.map((n) => ("     " + f(variants[n].get(id)) + "   ").slice(-9)).join(""));
}
console.log("");
for (const n of names) {
  const s = [...variants[n].values()].filter(Boolean).length;
  console.log(`${n.padEnd(12)} = ${s}/20 = ${Math.round(s * 5)}%`);
}
// 命中差集：w3 vs 3路
const w3 = variants["4路w3"];
const gain = ids.filter((i) => w3.get(i) && !bm.get(i));
const lose = ids.filter((i) => bm.get(i) && !w3.get(i));
console.log(`\n4路w3 相对 3路hybrid: +${gain.length} -${lose.length}`);
console.log(`  新增: ${gain.join(", ") || "无"}`);
console.log(`  丢失: ${lose.join(", ") || "无"}`);
