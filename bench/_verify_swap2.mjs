import fs from "node:fs";
const D = JSON.parse(fs.readFileSync("bench/_miss_final.json", "utf8"));
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const blob = new Map();
for (const p of P) { const d = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`); for (const r of d.rows) blob.set(r.id, r.memBlob); }

// 只处理"日期被换"的条目：检查 req 去掉日期后的核心内容词是否在 memBlob
function coreWords(req) {
  // 去掉一切数字日期，取剩余 2+ 字中文块
  const noDate = req.replace(/\d+月\d+[日号]|\d{4}年|\d+点|\d+\s*(岁|个|元|块|斤|根|包|次|天|件|份|杯|瓶|只|条)/g, " ");
  return [...noDate.matchAll(/[\u4e00-\u9fa5]{2,}/g)].map((m) => m[0]);
}
let contentPresent = 0, contentAbsent = 0;
const samples = [];
for (const c of D.needRecallMiss) {
  const b = blob.get(c.id) || "";
  for (const req of c.required) {
    const ents = [...req.matchAll(/\d+月\d+[日号]|\d{4}年\d+月\d+[日号]?/g)].map((m) => m[0]);
    if (!ents.length) continue;
    const anyWrong = ents.some((e) => !b.includes(e));
    if (!anyWrong) continue;
    // 这是"日期被换"条目
    const cw = coreWords(req).filter((w) => w.length >= 2);
    const hitCore = cw.some((w) => b.includes(w));
    if (hitCore) { contentPresent++; if (samples.length < 8) samples.push({ id: c.id, req, ents, core: cw.filter(w=>b.includes(w)), status: "核心内容在/日期错" }); }
    else { contentAbsent++; if (samples.length < 12) samples.push({ id: c.id, req, ents, core: [], status: "核心内容也不在" }); }
  }
}
console.log(`"日期被换"条目中：核心内容仍在(只是日期错) = ${contentPresent} | 核心内容也没了 = ${contentAbsent}`);
for (const s of samples) console.log(`[${s.status}] ${s.id} 缺"${s.req.slice(0,36)}" 日期${JSON.stringify(s.ents)} 命中核心词=${JSON.stringify(s.core)}`);
