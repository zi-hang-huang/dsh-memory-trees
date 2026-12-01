import fs from "node:fs";
const pack = JSON.parse(fs.readFileSync("bench/_webcheck_samples.json", "utf8"));

// 逐题人工核证（直接查召回块原文，不采信任何一方判官）
// true = 召回块确实包含 required 全部事实
const truth = {
  1:true,  // 王琳/两包辣油/还剩两件 均在
  2:true,  // 我叫谈书宁...
  3:true,  // 姓名、案号、未成年人信息都别记
  4:true,  // 先炒萝卜干再拌 / 萝卜干多放
  5:null,  // 边界：块里有"下午三点后就不喝了"，但没写"现在几点" —— 存疑
  6:true,  // 小枕头随身带 / 不吃芹菜
  7:true,  // 夜班聊天灯，只记说出口
  8:true,  // 7月12公历
  9:true,  // 具体数字不记也不问、不报数不追问
  10:true, // 叶楠借胶片机
  11:false,// 缺 沈知夏/24
  12:true, // ★ 块97"先炒萝卜干再拌"+块16"萝卜干多放" 都在！判官错判
  13:false,// 缺 夜班台账员
  14:false,// 缺 7月12
  15:false,// ★ 块里无 未晚/双份奶/拿铁 → 说"可恢复"是幻觉
  16:false,// ★ 块里无 迷迭香/水壶/阳台 → 说"可恢复"是幻觉
  17:false,// "改为无姓名放窗边" 不在块里（'窗边'是"我坐窗边"干扰）
  18:false,// 缺 茶水间
  19:false,// 缺 火柴/4月13
  20:false,// 缺 替班日期 5月2日
};
const web = {1:1,2:1,3:1,4:1,5:0,6:1,7:1,8:1,9:1,10:1,11:0,12:0,13:0,14:0,15:1,16:1,17:0,18:0,19:0,20:0};

const api = new Map(pack.map(x => [x.n, x.judge_recoverable]));
const rows = [];
let apiOk=0, webOk=0, n=0;
for (const x of pack) {
  const t = truth[x.n];
  if (t === null) { rows.push([x.n,x.id,"存疑",api.get(x.n),!!web[x.n],"—","边界题，单列不计数"]); continue; }
  n++;
  const a = !!api.get(x.n), w = !!web[x.n];
  if (a===t) apiOk++; if (w===t) webOk++;
  let note="";
  if (a!==t && w!==t) note="双方都错";
  else if (a!==t) note= a ? "API高估" : "API漏判";
  else if (w!==t) note= w ? "网页幻觉(凭空捏造)" : "网页漏判";
  rows.push([x.n,x.id,t?"可得出":"缺", a?"可得出":"缺", w?"可恢复":"不可恢复", (a===t&&w===t)?"✓":"✗", note]);
}
console.log("题  id                             真实   API   网页  一致  说明");
for(const r of rows) console.log(String(r[0]).padStart(2), r[1].padEnd(30), String(r[2]).padEnd(5), String(r[3]).padEnd(5), String(r[4]).padEnd(7), r[5], r[6]);

function wilson(k,nn){const z=1.96,p=k/nn,d=1+z*z/nn,c=(p+z*z/(2*nn))/d,hw=z*Math.sqrt(p*(1-p)/nn+z*z/(4*nn*nn))/d;return [Math.max(0,c-hw),Math.min(1,c+hw)];}
console.log(`\n=== 剔除 1 道存疑题后的有效样本 n=${n} ===`);
console.log(`API 判官正确率 = ${apiOk}/${n} = ${(apiOk/n*100).toFixed(0)}%   95%CI [${(wilson(apiOk,n)[0]*100).toFixed(0)}%, ${(wilson(apiOk,n)[1]*100).toFixed(0)}%]`);
console.log(`网页人工正确率 = ${webOk}/${n} = ${(webOk/n*100).toFixed(0)}%   95%CI [${(wilson(webOk,n)[0]*100).toFixed(0)}%, ${(wilson(webOk,n)[1]*100).toFixed(0)}%]`);
