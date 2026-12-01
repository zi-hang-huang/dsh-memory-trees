import fs from "fs";
import crypto from "crypto";
const h=(s)=>crypto.createHash("md5").update(s).digest("hex");
// 每题所需的 memBlob 快照各不相同 → 「多题合并成一次调用」能合多少？
let totalQ=0, totalSnap=0;
const dist={};
for (const p of ["p01","p12","p14","p16","p17","p20"]) {
  const dir="bench/full-hv3-"+p;
  const file=fs.readdirSync(dir).find(x=>x.startsWith("factlevel-"));
  const j=JSON.parse(fs.readFileSync(dir+"/"+file,"utf8"));
  const need=(j.rows||[]).filter(r=>r.needRecall);
  const g=new Map();
  for(const r of need){ const k=h(r.memBlob||""); g.set(k,(g.get(k)||0)+1); }
  const sizes=[...g.values()].sort((a,b)=>b-a);
  sizes.forEach(s=>dist[s]=(dist[s]||0)+1);
  totalQ+=need.length; totalSnap+=g.size;
  console.log(`${p}: ${need.length}题 → ${g.size}个不同快照, 最大组${sizes[0]}题, 平均${(need.length/g.size).toFixed(1)}题/快照`);
}
console.log(`\n合计: ${totalQ}题 / ${totalSnap}个快照 = 平均 ${(totalQ/totalSnap).toFixed(1)} 题/快照`);
console.log("题数分布(同快照内题数:出现次数):", JSON.stringify(Object.entries(dist).sort((a,b)=>a[0]-b[0])));
const single=(dist[1]||0);
console.log(`\n只有 1 道题的快照数: ${single} / ${totalSnap} = ${Math.round(100*single/totalSnap)}%`);
console.log("=> 绝大多数快照只有1题，「多题合并一次调用」几乎没有合并空间。");
