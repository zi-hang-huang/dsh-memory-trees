#!/usr/bin/env node
/**
 * 汇总：把「取回层（LLM 判官读召回块）」和「答题层（LLM 判官读模型回答）」并到一张表，
 * 并给出逐题交叉表。两层都走同一个判官模型、同一套 required 清单，口径一致。
 *
 * 注意：交叉表必须用「取回层的判官结论」(judge-full-*.json 的 recoverable) 来判定是否命中，
 * 不能用 factlevel 里的词法 factReachable —— 词法会系统性漏判改写过的记忆节点。
 * （第一版这里用错了，导致利用率虚高成 100%，已改。）
 */
import { readFileSync, existsSync } from "node:fs";

const personas = ["P01", "P12", "P14", "P16", "P17", "P20"];
const read = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null);
const pc = (a, b) => (b ? Math.round((100 * a) / b) : 0);

let T = { need: 0, retr: 0, memPass: 0, noMemPass: 0, hasNoMem: 0, hitPass: 0, hitFail: 0, missPass: 0, missFail: 0 };
const lines = [];

for (const p of personas) {
  const retr = read(`bench/judge-full-hv3-${p.toLowerCase()}.json`);
  const ans = read(`bench/e2e-full-hv3-${p}.json`);
  if (!retr || !ans) continue;

  const rmap = new Map(retr.results.filter(Boolean).map((x) => [x.id, x]));
  const c = { hitPass: 0, hitFail: 0, missPass: 0, missFail: 0 };
  for (const row of ans.rows) {
    const j = rmap.get(row.id);
    if (!j) continue;
    const mp = !!(row.arms.memory && row.arms.memory.pass);
    if (j.recoverable && mp) c.hitPass += 1;
    else if (j.recoverable && !mp) c.hitFail += 1;
    else if (!j.recoverable && mp) c.missPass += 1;
    else c.missFail += 1;
  }

  const util = `${c.hitPass}/${c.hitPass + c.hitFail}`;
  lines.push(
    `| ${p} | ${ans.need} | ${retr.recoverable} (${retr.pct}%) | ${ans.memoryPass} (${ans.memoryPct}%) | ${c.hitPass} | ${c.hitFail} | ${c.missPass} | ${c.missFail} | ${util} |`,
  );

  T.need += ans.need;
  T.retr += retr.recoverable;
  T.memPass += ans.memoryPass;
  if (ans.arms && ans.nomemPass != null) { T.noMemPass += ans.nomemPass; T.hasNoMem += 1; }
  T.hitPass += c.hitPass; T.hitFail += c.hitFail; T.missPass += c.missPass; T.missFail += c.missFail;
}

console.log("| persona | 需召回 | ① 取回层(判官) | ② 答题层(有记忆) | 命中答对 | 命中答错 | 未中答对 | 未中答错 | 利用率 |");
console.log("|---|---|---|---|---|---|---|---|---|");
for (const l of lines) console.log(l);
console.log(
  `| **合计** | **${T.need}** | **${T.retr} (${pc(T.retr, T.need)}%)** | **${T.memPass} (${pc(T.memPass, T.need)}%)** | **${T.hitPass}** | **${T.hitFail}** | **${T.missPass}** | **${T.missFail}** | **${T.hitPass}/${T.hitPass + T.hitFail}** |`,
);

console.log("");
console.log(`利用率（命中里答对）      : ${T.hitPass}/${T.hitPass + T.hitFail} = ${pc(T.hitPass, T.hitPass + T.hitFail)}%`);
console.log(`取回失败造成的损失        : ${T.missFail} 题 = ${pc(T.missFail, T.need)}%`);
console.log(`取回成功但作答失败        : ${T.hitFail} 题 = ${pc(T.hitFail, T.need)}%`);
console.log(`未召回却能答对(常识/蒙)   : ${T.missPass} 题 = ${pc(T.missPass, T.need)}%`);
if (T.hasNoMem) console.log(`无记忆对照(仅 ${T.hasNoMem} 个 persona 跑了): ${T.noMemPass} 题答对`);
