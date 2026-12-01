import fs from "fs";
// 验证：同一 persona 内，按 cutoff 增长的 memBlob 是否为「前缀包含」关系（可做增量缓存）
for (const p of ["p01","p12","p14","p16","p17","p20"]) {
  const dir = "bench/full-hv3-"+p;
  const file = fs.readdirSync(dir).find(x=>x.startsWith("factlevel-"));
  const j = JSON.parse(fs.readFileSync(dir+"/"+file,"utf8"));
  const need = (j.rows||[]).filter(r=>r.needRecall).slice().sort((a,b)=>a.cutoff-b.cutoff);
  let prefixOk=0, prefixBad=0, checked=0;
  for (let i=1;i<need.length;i++){
    const prev=need[i-1].memBlob||"", cur=need[i].memBlob||"";
    if (prev===cur) { continue; } // 同快照，跳过
    checked++;
    if (cur.startsWith(prev.slice(0, Math.min(prev.length, 200)))) prefixOk++;
    else prefixBad++;
  }
  const lens = need.filter((r,i)=>i===0||r.memBlob!==need[i-1].memBlob).map(r=>(r.memBlob||"").length);
  console.log(`${p}: 需召回${need.length} | 去重快照${lens.length} | 相邻快照前缀一致 ${prefixOk}/${checked} | 长度范围 ${Math.min(...lens)}~${Math.max(...lens)}`);
}
