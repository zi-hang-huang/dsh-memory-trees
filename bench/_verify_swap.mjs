import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const DS = "../_cmb/repo/datasets/natural-timegrid-20261101-v2";
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const readJsonl = (p) => fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const hist = {};
for (const p of P) hist[p] = readJsonl(`${DS}/histories/${p}.jsonl`);
const blob = new Map();
for (const p of P) { const d = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`); for (const r of d.rows) blob.set(r.id, r.memBlob); }

const targets = ["P16-CASE-batch-shift_date/d03", "P01-ADD-004/d03", "P17-CASE-012/d03"];
for (const id of targets) {
  const persona = id.split("-")[0];
  const H = hist[persona];
  console.log("\n========================================");
  console.log(id);
  const b = blob.get(id) || "";
  console.log("【memBlob 里所有日期片段】:", [...b.matchAll(/\d+月\d+[日号]|\d{4}年\d+月\d+[日号]?/g)].map(m => m[0]).slice(0, 20).join(", "));
  // 在历史里找相关片段（含日期词）
  const keyDay = id.includes("shift") ? "替班" : id.includes("012") ? "书宁" : "6月5";
  console.log("【历史中含关键词的轮次】:");
  let n = 0;
  H.forEach((t, i) => {
    const s = (t["用户消息"] || "") + " / " + (t["助手回复"] || "");
    if (s.includes(keyDay) && n < 6) { console.log(`  轮${t["轮次"]}: ${s.slice(0, 150)}`); n++; }
  });
}
