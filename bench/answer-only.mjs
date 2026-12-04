#!/usr/bin/env node
/**
 * 只答题脚本（不做判分）：复用 e2e-p0.mjs 的 answer() 逻辑，只用 memory 臂。
 * 每题的作答落盘，随后把「问题+required+答案」交给 freebuff 判分。
 *
 * 用法：
 *   node bench/answer-only.mjs --persona P01 --in bench/full-hv3-p01/factlevel-P01.json \
 *        --out bench/ans-hv3-p01.json --conc 6
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const envPath = new URL("./.env.local", import.meta.url);
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
const BASE = process.env.DSH_BENCH_BASE_URL;
const KEY = process.env.DSH_BENCH_API_KEY;
const MODEL = process.env.DSH_BENCH_MODEL;
if (!BASE || !KEY || !MODEL) {
  console.error("缺少 DSH_BENCH_BASE_URL / DSH_BENCH_API_KEY / DSH_BENCH_MODEL");
  process.exit(2);
}

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d;
};
const PERSONA = arg("persona", "P01");
const IN_FILE = resolve(arg("in", `bench/full-hv3-${PERSONA.toLowerCase()}/factlevel-${PERSONA}.json`));
const OUT_FILE = resolve(arg("out", `bench/ans-hv3-${PERSONA.toLowerCase()}.json`));
const CONC = Number(arg("conc", "6"));

const SYS_ANSWER = [
  "你是一个有长期记忆的陪伴型 AI 助手，正在和用户聊天。",
  "下面给你的内容里若有 <memory> 块，那是你过去的记忆摘录。",
  "回答时只用记忆里能确认的事实；不确定的部分明确说不知道，不要编造。",
  "不要提及“记忆系统”“检索”这类内部机制，自然地回答。回答尽量简短、直给。",
].join("\n");

async function chat(messages, { maxTokens = 512 } = {}) {
  const res = await fetch(`${BASE.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model: MODEL, messages, temperature: 0, max_tokens: maxTokens, stream: false }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  const msg = j.choices?.[0]?.message ?? {};
  let c = msg.content ?? "";
  if (!c && msg.reasoning_content) c = msg.reasoning_content;
  return String(c).trim();
}

async function answer(row) {
  const parts = [];
  parts.push(`<memory>\n${row.block || "(空)"}\n</memory>`);
  parts.push(`用户：${row.question}`);
  return chat([
    { role: "system", content: SYS_ANSWER },
    { role: "user", content: parts.join("\n\n") },
  ]);
}

const data = JSON.parse(readFileSync(IN_FILE, "utf8"));
const need = data.rows.filter((r) => r.needRecall);
const results = new Array(need.length);
let done = 0;

async function worker() {
  while (true) {
    const i = results.findIndex((x) => x === undefined);
    if (i < 0) break;
    results[i] = null;
    const row = need[i];
    const rec = {
      id: row.id,
      question: row.question,
      required: row.required,
      block: row.block || "",
      blockHit: !!row.factReachable,
    };
    try {
      rec.answer = await answer(row);
    } catch (e) {
      rec.error = String(e.message || e);
    }
    results[i] = rec;
    done += 1;
    process.stderr.write(`\r作答 ${done}/${need.length}`);
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, need.length) }, worker));
process.stderr.write("\n");

const rows = results.filter(Boolean);
const out = {
  persona: PERSONA,
  in: IN_FILE.split(/[\\/]/).pop(),
  need: need.length,
  answered: rows.filter((r) => typeof r.answer === "string" && !r.error).length,
  errored: rows.filter((r) => r.error).length,
  generated: new Date().toISOString(),
  rows,
};
writeFileSync(OUT_FILE, JSON.stringify(out, null, 2), "utf8");
process.stderr.write(`已写出 ${OUT_FILE}  作答=${out.answered} 错误=${out.errored}\n`);
