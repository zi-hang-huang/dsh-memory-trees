import fs from "fs";
// 真实方案：按 cutoff 升序，memBlob 前缀递增 → 只有增量部分按全价算
// DeepSeek 定价: 缓存命中输入 ¥0.5/M? 用实测反推：35元/14.86M ≈ 2.35/M (miss)
// 官方: deepseek-chat miss ¥2/M, hit ¥0.5/M (约 1/4)。用 2.0 / 0.5 区间估算
const MISS=2.0, HIT=0.5;
let naiveTok=0, incNewTok=0, incCacheTok=0, qTokTotal=0;
const per=[];
for (const p of ["p01","p12","p14","p16","p17","p20"]) {
  const dir="bench/full-hv3-"+p;
  const file=fs.readdirSync(dir).find(x=>x.startsWith("factlevel-"));
  const j=JSON.parse(fs.readFileSync(dir+"/"+file,"utf8"));
  const need=(j.rows||[]).filter(r=>r.needRecall).slice().sort((a,b)=>a.cutoff-b.cutoff);
  // naive: 每题都发完整 memBlob
  let naive=0;
  for(const r of need) naive+=Math.round((r.memBlob||"").length/1.6);
  // incremental: 排序后，每题只有 len_cur - len_prev_shared 是新token，其余是缓存
  let fresh=0, cached=0, prevLen=0;
  for(const r of need){
    const len=(r.memBlob||"").length;
    if(len>=prevLen){ fresh+=Math.round((len-prevLen)/1.6); cached+=Math.round(prevLen/1.6); }
    else { fresh+=Math.round(len/1.6); /* 缩短则全重算 */ }
    prevLen=len;
  }
  const q=need.reduce((a,r)=>a+Math.round(((r.question||"").length+JSON.stringify(r.required||[]).length)/1.6),0);
  per.push({p,q:need.length,naive,fresh,cached,q});
  naiveTok+=naive; incNewTok+=fresh; incCacheTok+=cached; qTokTotal+=q;
}
console.log("persona | 题 | 逐题全发tokens | 增量新tokens(全价) | 缓存tokens");
for(const r of per) console.log(`${r.p}  ${String(r.q).padStart(4)}  ${String(r.naive).padStart(12)}  ${String(r.fresh).padStart(12)}  ${String(r.cached).padStart(12)}`);
console.log(`\n=== 三种方案对比（题面 ${qTokTotal.toLocaleString()} tokens 三者都算全价）===`);
const naiveCost=(naiveTok+qTokTotal)*MISS/1e6;
const incCost=(incNewTok+qTokTotal)*MISS/1e6 + incCacheTok*HIT/1e6;
console.log(`A. 现状（全发、乱序、无缓存）: ${(naiveTok+qTokTotal).toLocaleString()} tok → ¥${naiveCost.toFixed(1)}`);
console.log(`B. 排序+前缀缓存: 新${(incNewTok+qTokTotal).toLocaleString()}x2 + 缓存${incCacheTok.toLocaleString()}x0.5 → ¥${incCost.toFixed(1)}`);
console.log(`   省 ${(naiveCost/incCost).toFixed(1)}x`);
console.log(`\n注: 用官方 ¥2/M miss, ¥0.5/M hit。若按你实测 ¥2.35/M，A≈¥${((naiveTok+qTokTotal)*2.35/1e6).toFixed(0)}`);
