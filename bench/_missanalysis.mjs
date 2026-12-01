import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

function typeOf(r) {
  if (/(姓名|名字|全名|姓)/.test(r)) return "人名";
  if (/年龄|岁/.test(r)) return "年龄";
  if (/\d+月\d+日|公历|农历|星期|礼拜|昨天|前天|上周|下周|明天|今晚|明晚|\d+点/.test(r)) return "时间日期";
  if (/阳台|柜|公司|屋|房|街|店|路|楼|门口|放在|位于|旁边|在.{1,6}(上|里|内|旁)/.test(r)) return "地点位置";
  if (/不|别|没|讨厌|忌|禁止|不要/.test(r)) return "否定/禁忌";
  if (/喜欢|爱|偏好|习惯|想吃|爱吃/.test(r)) return "偏好";
  if (/答应|说好|欠|提醒|约定|承诺|约好|保证/.test(r)) return "承诺/约定";
  if (/\d+\s*(个|元|块|斤|根|包|次|天|件|份|杯|瓶|只|条)/.test(r)) return "数量";
  return "其他/事件";
}

const buckets = {}, byLen = {}, byRecords = {};
const cases = [];
let N = 0;

for (const p of P) {
  const data = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`);
  const blk = rd(`bench/judge-full-hv3-${p.toLowerCase()}.json`);
  const mem = rd(`bench/judge-mem-${p.toLowerCase()}.json`);
  const bm = new Map(blk.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const mm = new Map(mem.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const byId = new Map(data.rows.map((r) => [r.id, r]));

  for (const [id, b] of bm) {
    if (!mm.has(id) || !byId.has(id)) continue;
    const m = mm.get(id), row = byId.get(id);
    N++;
    const miss = b === false && m === false;

    const L = row.memBlob.length;
    const lb = L < 5000 ? "<5k" : L < 15000 ? "5-15k" : L < 40000 ? "15-40k" : L < 80000 ? "40-80k" : ">80k";
    (byLen[lb] ??= { all: 0, miss: 0 }); byLen[lb].all++; if (miss) byLen[lb].miss++;

    const R = row.memRecords;
    const rb = R < 30 ? "<30" : R < 100 ? "30-100" : R < 300 ? "100-300" : ">=300";
    (byRecords[rb] ??= { all: 0, miss: 0 }); byRecords[rb].all++; if (miss) byRecords[rb].miss++;

    // 条目级：本题缺失的话，required 各条按类型记
    for (const req of row.required) {
      const t = typeOf(req);
      (buckets[t] ??= { all: 0, miss: 0 });
      buckets[t].all++;
      if (miss) buckets[t].miss++;
    }
    if (miss) {
      cases.push({ id, memLen: L, recs: R,
        memCovs: (row.hits || []).map((h) => h.memCov),
        blkCovs: (row.hits || []).map((h) => h.blkCov),
        req: row.required, q: row.question,
        missing: (mem.results.find((r) => r && r.id === id) || {}).missing,
        reason: (mem.results.find((r) => r && r.id === id) || {}).reason });
    }
  }
}
const pct = (a, b) => (b ? (100 * a / b).toFixed(1) : "0");
console.log(`TOTAL=${N}  bothFalse=${cases.length}\n`);

console.log("=== 条目级缺失率 按事实类型 ===");
for (const [t, v] of Object.entries(buckets).sort((a, b) => b[1].miss / b[1].all - a[1].miss / a[1].all))
  console.log(`${t.padEnd(8)} ${String(v.miss).padStart(3)}/${String(v.all).padStart(3)} = ${pct(v.miss, v.all)}%`);

console.log("\n=== 题级缺失率 按 memBlob 长度 ===");
for (const k of ["<5k", "5-15k", "15-40k", "40-80k", ">80k"]) if (byLen[k]) console.log(`${k.padEnd(8)} ${byLen[k].miss}/${byLen[k].all} = ${pct(byLen[k].miss, byLen[k].all)}%`);

console.log("\n=== 题级缺失率 按节点数 ===");
for (const k of ["<30", "30-100", "100-300", ">=300"]) if (byRecords[k]) console.log(`${k.padEnd(8)} ${byRecords[k].miss}/${byRecords[k].all} = ${pct(byRecords[k].miss, byRecords[k].all)}%`);

// 字面覆盖：缺失题里 required 字面在 memBlob 中是否出现（memCov）
let lex0 = 0, lexPos = 0, totItems = 0;
for (const c of cases) for (const v of c.memCovs) { totItems++; if (v === 0) lex0++; else lexPos++; }
console.log(`\n=== 缺失条目（${totItems} 条）在 memBlob 的字面覆盖(memCov) ===`);
console.log(`memCov=0 完全找不到字面: ${lex0} (${pct(lex0, totItems)}%)  ← 真·没存进节点`);
console.log(`memCov>0 字面有但语义判定缺: ${lexPos} (${pct(lexPos, totItems)}%)  ← 存了但被改写/残缺/歧义`);

console.log("\n=== 缺失题在全部题中的分布（按案卷/间隔）===");
const byPersona = {};
for (const c of cases) { const p = c.id.split("-")[0]; (byPersona[p] ??= 0); byPersona[p]++; }
console.log(JSON.stringify(byPersona));

console.log("\n=== 抽样 15 例（看原因）===");
for (const c of cases.slice(0, 15))
  console.log(`${c.id} | 节点${c.recs} ${c.memLen}字 | 缺=${JSON.stringify(c.missing)} | ${c.reason}`);
fs.writeFileSync("bench/_miss_cases.json", JSON.stringify(cases, null, 1));
