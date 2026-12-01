import fs from "node:fs";
const D = JSON.parse(fs.readFileSync("bench/_miss_final.json", "utf8"));
const DS = "../_cmb/repo/datasets/natural-timegrid-20261101-v2";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const readJsonl = (p) => fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const keyById = new Map(readJsonl(`${DS}/review-only/answer-key.jsonl`).map((k) => [k.id, k]));

// 全部题按 tag 分母
const allByTag = {};
const allRows = [];
for (const p of P) { const d = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`); for (const r of d.rows) allRows.push(r); }
for (const r of allRows) { const k = keyById.get(r.id); if (!k) continue; for (const t of (k.content_tags || [])) (allByTag[t] ??= { all: 0, miss: 0 }).all++; }
// needRecall 真丢失按 tag
for (const c of D.needRecallMiss) { const k = keyById.get(c.id); if (!k) continue; for (const t of (k.content_tags || [])) if (allByTag[t]) allByTag[t].miss++; }

console.log("=== 真·记忆丢失：按官方 content_tags 缺失率（分母=该tag全部题）===");
const arr = Object.entries(allByTag).filter(([t, v]) => v.all >= 8).sort((a, b) => b[1].miss / b[1].all - a[1].miss / a[1].all);
for (const [t, v] of arr) console.log(`${t.padEnd(16)} ${String(v.miss).padStart(3)}/${String(v.all).padStart(3)} = ${(100 * v.miss / v.all).toFixed(1)}%`);

// 日期/时间类 vs 其他 汇总
const timeTags = new Set(["相对日期", "时间题", "时间约定", "生日", "计划"]);
let tMiss = 0, tAll = 0, oMiss = 0, oAll = 0;
for (const [t, v] of Object.entries(allByTag)) { if (timeTags.has(t)) { tMiss += v.miss; tAll += v.all; } else { oMiss += v.miss; oAll += v.all; } }
console.log(`\n时间/日期类: ${tMiss}/${tAll} = ${(100*tMiss/tAll).toFixed(1)}%   |   其他类: ${oMiss}/${oAll} = ${(100*oMiss/oAll).toFixed(1)}%`);
