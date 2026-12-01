import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
let shown = 0;
for (const p of P) {
  const j = JSON.parse(fs.readFileSync(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`, "utf8"));
  for (const r of j.rows.filter((x) => x.needRecall)) {
    const allBlock = r.hits.every((h) => h.cov >= 0.6);
    const allMem = r.hits.every((h) => h.memCov > 0);
    if (!allBlock && allMem && shown < 4) {
      shown++;
      console.log(`=== ${r.id} | 召回块 ${r.recallChars} 字 | 记忆全量 ${r.memBlob.length} 字`);
      console.log(`  required: ${JSON.stringify(r.required)}`);
      console.log(`  块内覆盖: ${r.hits.map((h) => h.req + "=" + h.cov.toFixed(2)).join(", ")}`);
      console.log(`  记忆内覆盖: ${r.hits.map((h) => h.req + "=" + h.memCov.toFixed(2)).join(", ")}`);
      console.log(`  召回块: ${r.block.slice(0, 200).replace(/\n/g, " ")}`);
      const kw = r.required[0].slice(0, 4);
      const idx = r.memBlob.indexOf(kw);
      console.log(`  记忆里 "${kw}" 在第 ${idx} 字: ...${r.memBlob.slice(Math.max(0, idx - 40), idx + 60).replace(/\n/g, " ")}...`);
      console.log("");
    }
  }
  if (shown >= 4) break;
}
