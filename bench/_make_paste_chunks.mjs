#!/usr/bin/env node
/**
 * 自适应分块：每块按字符预算（默认 45000）切，而不是固定 20 题。
 * 输出 handoff/paste/<persona>-NN.md + INDEX.md
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(HERE, "handoff", "paste");
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const SYS = `你是严格的评测判官。你会看到一个用户问题、该问题必须被回答到的关键事实清单（required），以及一段从长期记忆中召回的内容块。
请判断：仅凭这段召回块，一个助手能否准确得出这些关键事实（措辞可以不同，但语义必须能被读出）。
不要臆测召回块以外的知识。绝不因为 required 里出现了某个词就假装块里有它。`;

const PERSONAS = ["p01", "p12", "p14", "p16", "p17", "p20"];
const BUDGET = 45000;
const idx = [];

for (const p of PERSONAS) {
  const rows = readFileSync(resolve(HERE, "handoff", "questions", `${p}.jsonl`), "utf8")
    .trim().split("\n").map((l) => JSON.parse(l));

  // 先把每题渲染成 md 片段，再按预算打包
  const rendered = rows.map((r) => {
    let md = `### ${r.qid}\n\n**用户问题**：${r.question}\n\n**关键事实（required）**：\n`;
    md += r.required.map((t, k) => `${k + 1}. ${t}`).join("\n");
    md += `\n\n**召回块（block）**：\n\n\`\`\`\n${r.block}\n\`\`\`\n\n`;
    return { qid: r.qid, md, size: md.length };
  });

  let batch = [], size = 0, n = 0;
  const flush = () => {
    if (!batch.length) return;
    n++;
    let md = `# ${p.toUpperCase()} 判官任务 · 第 ${n} 块（${batch.length} 题）\n\n`;
    md += `## 系统提示词（贴一次即可）\n\n\`\`\`\n${SYS}\n\`\`\`\n\n`;
    md += `## 要求\n\n每题只输出一行 JSON：\`{"qid":"原样抄回","recoverable":true|false,"missing":[...],"reason":"一句话"}\`\n**只凭 block 判断，块里没有就 false，禁止脑补；qid 一字不改。**\n\n---\n\n`;
    for (const b of batch) md += b.md;
    const f = `handoff/paste/${p}-${String(n).padStart(2, "0")}.md`;
    writeFileSync(resolve(HERE, f), md, "utf8");
    idx.push({ file: f, persona: p.toUpperCase(), block: n, n: batch.length, qids: batch.map((b) => b.qid), chars: md.length });
    batch = []; size = 0;
  };

  for (const r of rendered) {
    // 单题超预算则独占一块
    if (size + r.size > BUDGET && batch.length) flush();
    batch.push(r); size += r.size;
  }
  flush();
}

writeFileSync(resolve(OUT, "INDEX.md"),
  "# 分块粘贴索引（自适应，每块 ≤4.5 万字符）\n\n逐块粘进同一个对话即可。\n\n| 文件 | persona | 块 | 题数 | 字符 |\n|---|---|---|---|---|\n" +
  idx.map((x) => `| ${x.file} | ${x.persona} | ${x.block} | ${x.n} | ${x.chars} |`).join("\n") + "\n", "utf8");

const total = idx.reduce((a, x) => a + x.n, 0);
console.log(`生成 ${idx.length} 块，覆盖 ${total} 题`);
console.log(`最大块字符 = ${Math.max(...idx.map((x) => x.chars))}`);
console.log(`最小块字符 = ${Math.min(...idx.map((x) => x.chars))}`);
