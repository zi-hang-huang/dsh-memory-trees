import fs from "node:fs";
const pack = JSON.parse(fs.readFileSync("bench/_webcheck_samples.json", "utf8"));

// 用户按题目顺序给出的网页判官结论（true=可恢复）
const web = {
  1:true,2:true,3:true,4:true,5:false,6:true,7:true,8:true,9:true,10:true,
  11:false,12:false,13:false,14:false,15:true,16:true,17:false,18:false,19:false,20:false
};

let tp=0, tn=0, fp=0, fn=0;
const rows=[];
for (const x of pack) {
  const api = !!x.judge_recoverable;
  const w = web[x.n];
  let cell;
  if (api && w) { tp++; cell="都YES"; }
  else if (!api && !w) { tn++; cell="都NO"; }
  else if (api && !w) { fp++; cell="API说YES/网页NO(API高估)"; }
  else { fn++; cell="API说NO/网页YES(API漏判)"; }
  rows.push({ n:x.n, id:x.id, api, web:w, cell });
}
const N = pack.length;
console.log("=== 逐题对账 ===");
for (const r of rows) {
  const flag = (r.api!==r.web) ? "  <<< 分歧" : "";
  console.log(`#${String(r.n).padStart(2)} ${r.id.padEnd(30)} API=${r.api?"可得出":"缺"} 网页=${r.web?"可恢复":"不可恢复"} ${r.cell}${flag}`);
}
console.log("\n=== 汇总 ===");
console.log(`一致 = ${tp+tn}/${N} = ${((tp+tn)/N*100).toFixed(1)}%`);
console.log(`分歧 = ${fp+fn}/${N} = ${((fp+fn)/N*100).toFixed(1)}%`);
console.log(`  其中 API 高估(说可得出/其实缺) = ${fp}`);
console.log(`  其中 API 漏判(说缺/其实可得出) = ${fn}`);
console.log(`\n按 API 的视角：`);
console.log(`  API 判"可得出" 的 10 题里，网页认同 ${tp} 题 → 精确率 ${(tp/(tp+fp)*100).toFixed(0)}%`);
console.log(`  API 判"缺"   的 10 题里，网页认同 ${tn} 题 → 特异度 ${(tn/(tn+fn)*100).toFixed(0)}%`);

// 真实分布 & 偏差修正
const P=["P01","P12","P14","P16","P17","P20"];
let allNeed=0, apiYes=0;
for(const p of P){
  const jf=JSON.parse(fs.readFileSync(`bench/judge-mem-${p.toLowerCase()}.json`,"utf8"));
  for(const r of jf.results){ allNeed++; if(r.recoverable) apiYes++; }
}
const apiRate = apiYes/allNeed;
// 用样本的错误率修正：precision=apiYes中真yes比例；在apiNo中真yes比例=fn/(tn+fn)
const prec = tp/(tp+fp);        // API说YES时真YES的概率
const fpr  = fn/(tn+fn);        // API说NO时其实YES的概率
const correctedRate = apiRate*prec + (1-apiRate)*fpr;
console.log(`\n=== 对全集结论的影响 ===`);
console.log(`全集 needRecall=${allNeed}，API 判可得出 ${apiYes} = ${(apiRate*100).toFixed(1)}%`);
console.log(`按样本错误率修正后估计真实可得出 ≈ ${(correctedRate*100).toFixed(1)}%  （偏差 ${((correctedRate-apiRate)*100).toFixed(1)} 个百分点）`);
// Wilson CI for agreement 17/20
const n=N, k=tp+tn, z=1.96, phat=k/n;
const den=1+z*z/n, c=(phat+z*z/(2*n))/den, hw=z*Math.sqrt(phat*(1-phat)/n+z*z/(4*n*n))/den;
console.log(`\n一致率 95% 置信区间（Wilson, n=20）：[${((c-hw)*100).toFixed(0)}%, ${((c+hw)*100).toFixed(0)}%]`);
