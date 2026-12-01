import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const DS = "../_cmb/repo/datasets/natural-timegrid-20261101-v2";
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const readJsonl = (p) => fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

const exams = readJsonl(`${DS}/exam-inputs.jsonl`);
const examById = new Map(exams.map((e) => [e.id, e]));

// 载入每个 persona 的历史（turns 数组，含 用户消息+助手回复 文本）
const hist = {};
for (const p of P) {
  const turns = readJsonl(`${DS}/histories/${p}.jsonl`);
  hist[p] = turns.map((t) => (t["用户消息"] || "") + " " + (t["助手回复"] || ""));
}
function turnsUpTo(p, cutoffTurn) {
  // 轮次是 1-based；取前 cutoffTurn 轮拼接
  return hist[p].slice(0, cutoffTurn).join(" ");
}
// 关键子串：从 required 里取最长的一段"像实体"的片段，在历史里搜
function probeKeys(req) {
  // 抽取：日期、数字+量词、2字以上中文实体词
  const keys = [];
  const dates = req.match(/\d+月\d+[日号]|公历\d+月\d+日|农历[^\s，。]{1,8}/g); if (dates) keys.push(...dates);
  const nums = req.match(/\d+\s*(?:岁|个|元|块|斤|根|包|次|天|件|份|杯|瓶|只|条)/g); if (nums) keys.push(...nums);
  // 专名/名词短语：按标点切，取长度>=2 的片段
  const parts = req.split(/[，。；、,;（）()\s]/).filter((s) => s.length >= 2);
  keys.push(...parts);
  return [...new Set(keys)].filter((k) => k.length >= 2);
}

const out = { notYet: 0, presentButMissed: 0, presentItems: [] };
let totalMissItems = 0;

for (const p of P) {
  const data = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`);
  const blk = rd(`bench/judge-full-hv3-${p.toLowerCase()}.json`);
  const mem = rd(`bench/judge-mem-${p.toLowerCase()}.json`);
  const bm = new Map(blk.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const mm = new Map(mem.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const byId = new Map(data.rows.map((r) => [r.id, r]));

  for (const [id, b] of bm) {
    if (!mm.has(id) || !byId.has(id)) continue;
    if (!(b === false && mm.get(id) === false)) continue;
    const row = byId.get(id);
    const ex = examById.get(id);
    if (!ex) continue;
    const before = turnsUpTo(p, ex.cutoff_turn);
    // 对每个 required，看关键子串是否在 cutoff 前历史出现
    for (const req of row.required) {
      totalMissItems++;
      const keys = probeKeys(req);
      // 命中：至少一个"长key"(>=3) 或 两个 key 在历史里出现
      let hitKey = null, hitTurn = -1;
      for (const k of keys) {
        if (k.length < 2) continue;
        const pos = before.indexOf(k);
        if (pos >= 0) {
          // 找出它最早出现在第几轮
          for (let i = 0; i < ex.cutoff_turn; i++) {
            if (hist[p][i].includes(k)) { hitTurn = i + 1; break; }
          }
          hitKey = k; break;
        }
      }
      if (hitKey) { out.presentButMissed++; out.presentItems.push({ id, req, hitKey, hitTurn, cutoff: ex.cutoff_turn, dist: ex.cutoff_turn - hitTurn, memLen: row.memBlob.length, recs: row.memRecords }); }
      else out.notYet++;
    }
  }
}

console.log(`缺失条目总数 = ${totalMissItems}`);
console.log(`  其中「cutoff 前确实还没说过」= ${out.notYet} (${(100*out.notYet/totalMissItems).toFixed(1)}%)  ← 基准问得太早/信息在cutoff之后`);
console.log(`  其中「cutoff 前已说过，但没记住」= ${out.presentButMissed} (${(100*out.presentButMissed/totalMissItems).toFixed(1)}%)  ← 真·记忆/召回丢失`);

// 分布：已说过但丢失的，离 cutoff 多远
const distBuckets = {};
for (const it of out.presentItems) {
  const d = it.dist;
  const b = d <= 2 ? "≤2轮" : d <= 5 ? "3-5轮" : d <= 10 ? "6-10轮" : d <= 30 ? "11-30轮" : ">30轮";
  (distBuckets[b] ??= 0); distBuckets[b]++;
}
console.log("\n=== 已说过却丢失的条目，离提问(cutoff)多远 ===");
for (const k of ["≤2轮", "3-5轮", "6-10轮", "11-30轮", ">30轮"]) if (distBuckets[k]) console.log(`${k.padEnd(8)} ${distBuckets[k]}`);

console.log("\n=== 抽样（已说过却没记住）===");
for (const it of out.presentItems.slice(0, 14))
  console.log(`${it.id} | 缺"${it.req.slice(0,30)}" | 关键词"${it.hitKey}"在第${it.hitTurn}轮(cutoff${it.cutoff},距${it.dist}轮) 记忆${it.memLen}字/${it.recs}节点`);
fs.writeFileSync("bench/_miss_vs_history.json", JSON.stringify(out, null, 1));
