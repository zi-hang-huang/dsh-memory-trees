import fs from "fs";
let totBlock=0, totMem=0, totQ=0, nAll=0;
const out=[];
for (const d of fs.readdirSync("bench")) {
  if (!/^full-hv3-p\d+$/.test(d)) continue;
  const file = fs.readdirSync("bench/"+d).find(x=>x.startsWith("factlevel-"));
  if (!file) continue;
  const j = JSON.parse(fs.readFileSync("bench/"+d+"/"+file,"utf8"));
  const all = j.rows || [];
  const need = all.filter(r=>r.needRecall);
  let b=0, m=0;
  for (const r of need){ b+=(r.block||"").length; m+=(r.memBlob||"").length; }
  out.push({p:d.slice(-3), all:all.length, need:need.length,
    avgBlock:Math.round(b/need.length), avgMem:Math.round(m/need.length),
    blockTok:Math.round(b/1.6), memTok:Math.round(m/1.6)});
  totBlock+=b; totMem+=m; totQ+=need.length; nAll+=all.length;
}
console.log("per 题数 | 需召回 | 平均block字 | 平均memBlob字 | block总token | memBlob总token");
for(const r of out){
  console.log(`${r.p}  ${String(r.all).padStart(4)} ${String(r.need).padStart(5)}  ${String(r.avgBlock).padStart(8)}  ${String(r.avgMem).padStart(10)}  ${String(r.blockTok).padStart(10)}  ${String(r.memTok).padStart(12)}`);
}
const tkB=Math.round(totBlock/1.6), tkM=Math.round(totMem/1.6);
console.log(`\n合计: 总题 ${nAll} | 需召回 ${totQ}`);
console.log(`block  模式(逐题小上下文) 输入 ≈ ${tkB.toLocaleString()} tokens`);
console.log(`memBlob模式(每题整份记忆) 输入 ≈ ${tkM.toLocaleString()} tokens`);
console.log(`倍数 ${(tkM/tkB).toFixed(1)}x`);
