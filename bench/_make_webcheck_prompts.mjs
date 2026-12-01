import fs from "node:fs";
const pack = JSON.parse(fs.readFileSync("bench/_webcheck_samples.json", "utf8"));

const SYS = `你是严格的评测判官。你会看到一个用户问题、该问题必须被回答到的关键事实清单（required），以及一段从长期记忆中召回的内容块。
请判断：仅凭这段召回块，一个助手能否准确得出这些关键事实（措辞可以不同，但语义必须能被读出）。
只输出一个 JSON：{"recoverable": true|false, "covered": ["能读出的事实", ...], "missing": ["读不出的事实", ...], "reason": "一句话"}
不要臆测召回块以外的知识。`;

let md = `# 网页版抽样校验包（20 题）

**目的**：用免费的 chat.deepseek.com 人工核对「脚本判官」准不准，不花 API 钱。

## 怎么用（3 步）

1. 打开 https://chat.deepseek.com ，**新开一个对话**。建议先关掉联网搜索。
2. 把下面【系统提示词】整段贴进去，发出去。
3. 然后**一次一题**：复制该题的【用户消息】，粘进去发出。把模型回的 JSON 记到最后的表格里。
   - 每题都在**同一个对话**里连续问即可（判官任务彼此独立，不会互相污染）。
   - 模型偶尔会多说几句，认 JSON 里的 \`recoverable\` 字段就行。

## 判分口径

- 模型判 \`recoverable: true\` = 它认为凭这段记忆能答出全部 required。
- 对照最后的【答案对照表】里 \`脚本判官\` 一列，看两者是否一致。
- 重点看两类错误：
  - **脚本说「缺」、网页说「可得出」** → 脚本**漏判**（把能答的当成答不出，会低估能力）
  - **脚本说「可得出」、网页说「缺」** → 脚本**误判**（把答不出的当成能答，会高估能力）

---

## 【系统提示词】（先贴这段）

\`\`\`
${SYS}
\`\`\`

---
`;

for (const x of pack) {
  const userMsg = `用户问题：${x.question}

关键事实清单（required）：
${x.required.map((t, i) => `${i + 1}. ${t}`).join("\n")}

召回块：
"""
${x.memBlob}
"""`;
  md += `\n## 第 ${x.n} 题 · \`${x.id}\`\n\n> ${x.persona} / ${x.interval} / 记忆 ${x.memChars} 字符 / 标签 ${x.content_tags.join("·")}\n\n**复制以下内容发给模型：**\n\n\`\`\`\n${userMsg}\n\`\`\`\n\n`;
  fs.writeFileSync(`bench/_webcheck_q${String(x.n).padStart(2, "0")}.txt`, userMsg, "utf8");
}

md += `\n---\n\n## 【答案对照表】（贴完再看，别提前看）\n\n| # | 题号 | 脚本判官 | 网页判官(你填) | 一致? | 备注 |\n|---|---|---|---|---|---|\n`;
for (const x of pack) {
  md += `| ${x.n} | \`${x.id}\` | ${x.judge_recoverable ? "可得出" : "缺"} |  |  |  |\n`;
}
md += `\n> 脚本判官对这 20 题的原始理由存在 \`bench/_webcheck_samples.json\`（字段 \`judge_missing\`）。\n> 若你想省事，也可以把**每题的 .txt 文件**（\`bench/_webcheck_q01.txt\` … \`_q20.txt\`）当作现成的题干去粘。\n`;

fs.writeFileSync("bench/WEBCHECK-网页版抽样校验.md", md, "utf8");
const totalChars = pack.reduce((a, x) => a + x.memChars, 0);
console.log("已生成 bench/WEBCHECK-网页版抽样校验.md");
console.log("另存 20 个单题文件 bench/_webcheck_q01.txt … _q20.txt（每题可直接全选复制）");
console.log("20 题记忆块总字符 =", totalChars.toLocaleString(), "（平均每题", Math.round(totalChars / pack.length), "字符，网页版可粘）");
