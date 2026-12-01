import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

function typeOf(r) {
  if (/(姓名|名字|全名|姓)/.test(r)) return "人名";
  if (/年龄|岁/.test(r)) return "年龄";
  if (/\d+月\d+日|公历|农历|星期|礼拜|\d+年|\d+点|昨天|前天|上周|下周|明天|今晚|明晚|生日/.test(r)) return "时间日期";
  if (/阳台|柜|公司|屋|房|街|店|路|楼|门口|放在|位于|旁边|送到|快递/.test(r)) return "地点位置";
  if (/不|别|没|讨厌|忌|禁止|不要|避免/.test(r)) return "否定/禁忌";
  if (/喜欢|爱|偏好|习惯|想吃|爱吃|口味/.test(r)) return "偏好";
  if (/答应|说好|欠|提醒|约定|承诺|约好|保证|负责/.test(r)) return "承诺/约定";
  if (/\d+\s*(个|元|块|斤|根|包|次|天|件|份|杯|瓶|只|条|岁)/.test(r)) return "数量";
  return "其他/事件";
}

const buckets = {}; let N=0, Npop=0;
const exclEmpty = {}; // 排除 d00 空记忆

for (const p of P) {
  const data = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`);
  const blk = rd(`bench/judge-full-hv3-${p.toLowerCase()}.json`);
  const mem = rd(`bench/judge-mem-${p.toLowerCase()}.json`);
  const bm = new Map(blk.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const mm = new Map(mem.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const byId = new Map(data.rows.map((r) => [r.id, r]));

  for (const [id, b] of bm) {
    if (!mm.has(id) || !byId.has(id)) continue;
    const row = byId.get(id);
    N++;
    const miss = b === false && mm.get(id) === false;
    const isEmpty = row.memRecords === 0;
    if (!isEmpty) Npop++;
    for (const req of row.required) {
      const t = typeOf(req);
      (buckets[t] ??= { all: 0, miss: 0 }); buckets[t].all++; if (miss) buckets[t].miss++;
      if (!isEmpty) { (exclEmpty[t] ??= { all: 0, miss: 0 }); exclEmpty[t].all++; if (miss) exclEmpty[t].miss++; }
    }
  }
}
const pct = (a, b) => (b ? (100 * a / b).toFixed(1) : "-");
console.log(`总题 ${N}，非空记忆题 ${Npop}`);
console.log("\n=== 条目级缺失率 按类型（全部 / 排除空记忆d00）===");
console.log("类型".padEnd(10), "全部".padEnd(18), "排除空记忆");
for (const [t, v] of Object.entries(buckets).sort((a, b) => b[1].miss / b[1].all - a[1].miss / a[1].all)) {
  const e = exclEmpty[t] || { all: 0, miss: 0 };
  console.log(`${t.padEnd(10)} ${(v.miss + "/" + v.all + "=" + pct(v.miss, v.all) + "%").padEnd(18)} ${e.miss}/${e.all}=${pct(e.miss, e.all)}%`);
}
