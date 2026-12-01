import fs from "fs";
import crypto from "crypto";
const h=(s)=>crypto.createHash("md5").update(s).digest("hex");
let totalRows=0, totalTok=0, dedupTok=0;
const rows=[];
for (const d of fs.readdirSync("bench")) {
  if (!/^full-hv3-p\d+$/.test(d)) continue;
  const file = fs.readdirSync("bench/"+d).find(x=>x.startsWith("factlevel-"));
  const j = JSON.parse(fs.readFileSync("bench/"+d+"/"+file,"utf8"));
  const need=(j.rows||[]).filter(r=>r.needRecall);
  const groups=new Map();
  let sumTok=0;
  for(const r of need){
    const tok=Math.round((r.memBlob||"").length/1.6);
    sumTok+=tok;
    const k=h(r.memBlob||"");
    if(!groups.has(k)) groups.set(k,{len:(r.memBlob||"").length,tok,qs:[]});
    groups.get(k).qs.push(r.id);
  }
  let onceTok=0;
  for(const g of groups.values()) onceTok+=g.tok;
  const qTok=need.reduce((a,r)=>a+Math.round(((r.question||"").length+JSON.stringify(r.required||[]).length)/1.6),0);
  rows.push({p:d.slice(-3), q:need.length, distinct:groups.size, sumTok, onceTok, qTok});
  totalRows+=need.length; totalTok+=sumTok; dedupTok+=onceTok+qTok;
}
console.log("persona | 需召回题 | 不同memBlob快照数 | 逐题重发tokens | 去重后tokens+题目");
for(const r of rows) console.log(`${r.p}  ${String(r.q).padStart(5)}  ${String(r.distinct).padStart(10)}  ${String(r.sumTok).padStart(12)}  ${String(r.onceTok+r.qTok).padStart(10)}`);
console.log(`\n合计需召回 ${totalRows} 题`);
console.log(`逐题重发 memBlob  : ${totalTok.toLocaleString()} tokens`);
console.log(`按快照去重+题目    : ${dedupTok.toLocaleString()} tokens`);
console.log(`省 ${(totalTok/dedupTok).toFixed(1)}x`);
