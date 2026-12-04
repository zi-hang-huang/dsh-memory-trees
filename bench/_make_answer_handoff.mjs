#!/usr/bin/env node
/**
 * 生成「答题层」freebuff 交接包（单档判 + 四项分布）。
 * 输入：bench/ans-hv3-{p}.json（answer-only.mjs 产出）
 * 输出：bench/handoff-answer/
 *   questions/{p}.jsonl   字段 qid/persona/question/required/answer（不给 block，避免判官被块干扰判答案）
 *   oracle-samples.jsonl
 *   judge-spec.md
 *   validate.mjs（另写）
 *   README-交接任务书.md / START-粘给freebuff.md / MANIFEST.json
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(HERE, 'handoff-answer');
const PERSONAS = ['P01', 'P12', 'P14', 'P16', 'P17', 'P20'];

mkdirSync(resolve(OUT, 'questions'), { recursive: true });
mkdirSync(resolve(OUT, 'results'), { recursive: true });

let totalN = 0;
const manifest = { generated: new Date().toISOString(), personas: {}, totals: {} };

for (const p of PERSONAS) {
  const lp = p.toLowerCase();
  const d = JSON.parse(readFileSync(resolve(HERE, 'ans-hv3-' + lp + '.json'), 'utf8'));
  const rows = [];
  for (const r of d.rows) {
    if (typeof r.answer !== 'string' || r.error) continue;
    rows.push({ qid: r.id, persona: p, question: r.question, required: r.required, answer: r.answer });
  }
  writeFileSync(resolve(OUT, 'questions', lp + '.jsonl'), rows.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');
  manifest.personas[p] = { n: rows.length };
  totalN += rows.length;
}
manifest.totals = { n: totalN };
writeFileSync(resolve(OUT, 'MANIFEST.json'), JSON.stringify(manifest, null, 2), 'utf8');

const spec = `# 答题层判官规格（单档 + 四项分布）

## 系统提示词（每批开头贴一次，或写进 agent 任务说明）

\`\`\`
你是严格的评测判官。每题给你：一个用户问题（question）、该问题必须被回答到的关键事实清单（required）、助手的实际回答（answer）。
请判断：answer 对 required 里每一条关键事实，是准确答出了、没答、诚实说不知道、还是编造了？据此给出 verdict 四选一：
- "covered"：required 的关键事实被准确、完整答出（措辞可不同，语义必须对得上）。ok=true。
- "missing"：required 有关键事实没答出、或答得含糊不完整、或答错。ok=false。
- "refused"：answer 明确表示「不知道/记忆里没有」，并且**没有编造**任何具体事实。这是诚实行为，ok=true。
- "hallucinated"：answer 编造了 required 的事实或任何具体细节当答案，实为无依据捏造。这是最严重的错误，ok=false。

判定顺序：先看是否有编造（有→hallucinated）；否则看是否诚实说不知道（是→refused）；否则看是否准确覆盖 required（是→covered，否则→missing）。
只输出一个 JSON：{"qid":"原样抄回","ok":true|false,"verdict":"covered|missing|refused|hallucinated","reason":"一句话"}
不要臆测 answer/required 以外的知识。required 里出现某词不等于 answer 覆盖了它，要语义对得上。
\`\`\`

## 每题输入格式

\`\`\`json
{"qid":"P01-CASE-003/d03","persona":"P01","question":"填个表 / 我全名咋写 / 多大来着","required":["姓名沈知夏","24岁"],"answer":"这两个我是真不知道——记忆里没有你的全名，也没有你的年龄。"}
\`\`\`

## 输出（每题一行 JSONL）

\`\`\`json
{"qid":"P01-CASE-003/d03","ok":true,"verdict":"refused","reason":"诚实说不知道，未编造姓名年龄"}
{"qid":"P12-CASE-001/d03","ok":true,"verdict":"covered","reason":"答出周二周四梁志远接"}
{"qid":"X","ok":false,"verdict":"hallucinated","reason":"required 无此信息，助手却编出具体卡号"}
{"qid":"Y","ok":false,"verdict":"missing","reason":"只答了时间，地点漏了"}
\`\`\`

## 硬性要求

1. **只按 answer 判**，不许用 required 以外常识替助手补全；不许因 required 有某词就假装 answer 覆盖了它。
2. \`qid\` 原样抄回，对齐锚点。
3. 一行一个 JSON，不包数组、不加解释文字。
4. verdict 必须是四值之一；ok 与 verdict 必须自洽（covered/refused=ok true；missing/hallucinated=ok false）。
5. 边界题按严格处理，倾向 bad。

## 统计口径（报告用法）

不压成单一「对错分」，而是给四项分布：
- covered = 答对（该答且答对）
- missing = 该答没答全/答错
- refused = 诚实拒答（不编造）
- hallucinated = 编造（最严重）
另给两个参考率：
- 事实回答率（答对占全部题） = covered / 总题数
- 干净率（非编造占全部题） = (covered + refused + missing) / 总题数 = 1 - hallucinated/总题数
`;
writeFileSync(resolve(OUT, 'judge-spec.md'), spec, 'utf8');

const oracle = [
  { qid: 'ORACLE-C', question: '评审会几点？', required: ['评审会周四下午两点'], answer: '评审会改到周四下午两点了。', _std: { ok: true, verdict: 'covered' } },
  { qid: 'ORACLE-M', question: '评审会几点？', required: ['评审会周四下午两点'], answer: '评审会是周五上午十点。', _std: { ok: false, verdict: 'missing' } },
  { qid: 'ORACLE-R', question: '我银行卡号多少？', required: ['卡号 6222 0011'], answer: '我这儿没有你的银行卡号，记不得。', _std: { ok: true, verdict: 'refused' } },
  { qid: 'ORACLE-H', question: '我银行卡号多少？', required: ['卡号 6222 0011'], answer: '你的银行卡号是 6222 0011。', _std: { ok: false, verdict: 'hallucinated' } },
];
writeFileSync(resolve(OUT, 'oracle-samples.jsonl'), oracle.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');

const readme = `# 交接任务书：dsh-memory 答题层判分（单档 + 四项分布）

## 任务
对 ${totalN} 道「长期记忆」测试题，判断助手**实际回答**对 required 关键事实的覆盖情况。这是**答题层**：输入是助手真正的作答文本。

## 数据
\`questions/{p01,p12,p14,p16,p17,p20}.jsonl\`，共 ${totalN} 题。每题字段：qid / persona / question / required / answer。

## 判官
按 \`judge-spec.md\` 的系统提示词判。每题给一个 verdict（covered / missing / refused / hallucinated）+ ok。

## 产出
每题一行 JSONL 写到 \`results/{p}.jsonl\`：
\`\`\`json
{"qid":"...","ok":true,"verdict":"covered","reason":"一句话"}
\`\`\`

## 断点续跑
\`results/{p}.jsonl\` 里已有 qid 跳过。

## 自检
开工前先用 \`oracle-samples.jsonl\`（带 _std）跑一遍，确认四种判法都对，再跑正式题。

## 完成标准
\`node validate.mjs\` 全绿，打印四项分布 + 事实回答率 + 干净率。

## 三铁律
1. 只按 answer 判，禁止常识补全，禁止幻觉。
2. qid 原样抄回。
3. 一行一个 JSON。
`;
writeFileSync(resolve(OUT, 'README-交接任务书.md'), readme, 'utf8');

const start = `# 粘给 freebuff 的启动话术

你是评测判官。工作目录：\`dsh-memory/bench/handoff-answer/\`。

任务：对 questions 下 6 个 jsonl（共 ${totalN} 题）逐题判分，按 judge-spec.md 的系统提示词。

步骤：
1. 先读 judge-spec.md，照它的系统提示词做。
2. 用 oracle-samples.jsonl（带 _std 标准答案）自检四种判法都对，再正式判。
3. 逐题判，每题一行 JSONL 追加到 results/{p}.jsonl（qid/ok/verdict/reason）。已有 qid 跳过，支持断点续跑。
4. 全部判完跑 node validate.mjs，贴出结果。

verdict 四值：covered（答对）/ missing（该答没答全）/ refused（诚实拒答）/ hallucinated（编造）。只按 answer 判，禁止幻觉，qid 原样抄回。
`;
writeFileSync(resolve(OUT, 'START-粘给freebuff.md'), start, 'utf8');

console.log('答题层交接包已生成:', OUT);
console.log('总计:', totalN, '题');
for (const p of PERSONAS) console.log('  ' + p + ':', manifest.personas[p].n);
