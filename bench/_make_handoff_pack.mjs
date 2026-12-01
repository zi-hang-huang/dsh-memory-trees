#!/usr/bin/env node
/**
 * 生成「交给 freebuff agent 跑判官」的交接包。
 * 输出：
 *   handoff/questions/<persona>.jsonl   每题一行 {qid,question,required,block}
 *   handoff/oracle-samples.jsonl        20 道已人工核对过的样例题（供 agent 自检）
 *   handoff/judge-spec.md               判官系统提示词 + 输出格式（也可单独贴）
 *   handoff/MANIFEST.json               统计清单
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BENCH = HERE; // bench/ 目录
const OUT = resolve(HERE, "handoff");
mkdirSync(resolve(OUT, "questions"), { recursive: true });

const PERSONAS = ["p01", "p12", "p14", "p16", "p17", "p20"];
const manifest = { generated: new Date().toISOString(), personas: {}, total: 0 };

for (const p of PERSONAS) {
  const src = resolve(BENCH, `full-hv3-${p}/factlevel-${p.toUpperCase()}.json`);
  const d = JSON.parse(readFileSync(src, "utf8"));
  const need = d.rows.filter((r) => r.needRecall);

  const lines = need.map((r) =>
    JSON.stringify({
      qid: r.id,
      persona: p.toUpperCase(),
      question: r.question,
      required: r.required,
      block: r.block || "",
    })
  );
  const outFile = resolve(OUT, `questions/${p}.jsonl`);
  writeFileSync(outFile, lines.join("\n") + "\n", "utf8");

  const chars = need.reduce((a, r) => a + (r.block || "").length, 0);
  manifest.personas[p] = { file: `questions/${p}.jsonl`, n: need.length, blockChars: chars };
  manifest.total += need.length;
  console.log(`${p}: ${need.length} 题, block ${chars.toLocaleString()} 字符 -> ${outFile}`);
}

// 20 道已人工核对样例题（来自 _webcheck_conclusion.md，true/false 为人工查原文结论）
const ORACLE = {
  "P01-CASE-001/d03": true, "P17-CASE-003/d03": true, "P17-CASE-005/d03": true,
  "P17-CASE-001/d03": true, "P17-CASE-002/d03": null, "P01-CASE-006/d03": true,
  "P16-night_ledger/d03": true, "P01-CASE-004/d15": true, "P20-CASE-002/d03": true,
  "P01-NEW-001/d15": true, "P01-CASE-003/d03": false, "P17-CASE-001/d00": true,
  "P16-night_ledger/d00": false, "P01-CASE-004/d03": false, "P20-CASE-001/d00": false,
  "P01-NEW-002/d00": false, "P17-CASE-028/d00": false, "P01-NEW-004/d03": false,
  "P17-CASE-008/d00": false, "P16-batch-shift_date/d03": false,
};
const oracleLines = [];
for (const p of PERSONAS) {
  const f = resolve(OUT, `questions/${p}.jsonl`);
  for (const line of readFileSync(f, "utf8").trim().split("\n")) {
    const o = JSON.parse(line);
    if (!(o.qid in ORACLE)) continue;
    oracleLines.push(JSON.stringify({ ...o, oracle: ORACLE[o.qid] }));
  }
}
writeFileSync(resolve(OUT, "oracle-samples.jsonl"), oracleLines.join("\n") + "\n", "utf8");
console.log(`\noracle-samples.jsonl: ${oracleLines.length} 题（含 1 题 null=存疑）`);

// 判官规格（与 judge-cache.mjs 完全一致，唯一差别：只给召回块，不给全记忆）
const SYS = `你是严格的评测判官。你会看到一个用户问题、该问题必须被回答到的关键事实清单（required），以及一段从长期记忆中召回的内容块。
请判断：仅凭这段召回块，一个助手能否准确得出这些关键事实（措辞可以不同，但语义必须能被读出）。
只输出一个 JSON：{"qid":"原样抄回","recoverable":true|false,"missing":["读不出的事实"],"reason":"一句话"}
不要臆测召回块以外的知识。绝不因为 required 里出现了某个词就假装块里有它。`;

writeFileSync(
  resolve(OUT, "judge-spec.md"),
  `# 判官规格（与 bench/judge-cache.mjs 逐字一致）

## 系统提示词（每批开头贴一次，或写在 agent 的任务说明里）

\`\`\`
${SYS}
\`\`\`

## 输入的每题格式

\`\`\`json
{"qid":"P01-CASE-003/d03","persona":"P01","question":"填个表 / 我全名咋写 / 多大来着","required":["姓名沈知夏","24岁"],"block":"<memory zone=\\"recall\\">\\n- ...\\n</memory>"}
\`\`\`

## 输出（每题一行，JSONL）

\`\`\`json
{"qid":"P01-CASE-003/d03","recoverable":false,"missing":["姓名沈知夏","24岁"],"reason":"块里全是睡眠和夜班闲聊，没有姓名或年龄"}
\`\`\`

## 硬性要求

1. **只凭 block 判断**。块里没有的事实一律 \`recoverable:false\`，不许用常识补。
2. \`qid\` 原样抄回，不得改写——这是对齐的锚点。
3. 一行一个 JSON，不要包数组、不要加解释文字。
4. 语义可读出即算 true（措辞不同没关系），但**必须能在块里找到依据**。
5. 拿不准的边界题按"严格"处理（倾向 false），因为历史 API 判官偏保守，口径要一致。
`,
  "utf8"
);
console.log(`judge-spec.md 已写出`);

manifest.oracle = oracleLines.length;
manifest.oracleTotal = Object.keys(ORACLE).length;
writeFileSync(resolve(OUT, "MANIFEST.json"), JSON.stringify(manifest, null, 2), "utf8");
console.log(`\n总题数 = ${manifest.total}`);
