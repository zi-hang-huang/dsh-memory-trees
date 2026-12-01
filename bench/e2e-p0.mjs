#!/usr/bin/env node
/**
 * 端到端（答题层）探针：把「取回层」和「答题层」分开，同时量出来。
 *
 * 做法：
 *   - 读 factlevel-*.json（已有：每题 question / required / 召回块 block / factReachable）
 *   - 对每个 needRecall 题，跑两臂：
 *       A 有记忆：prompt = 召回块 + 问题
 *       B 无记忆：prompt = 问题（对照，检验"不给记忆还能不能答对"）
 *   - 用同一模型作答（temperature=0）
 *   - 判官逐题判：回答是否**准确且完整**给出 required 的每一条（只看回答，不给召回块）
 *   - 产出交叉表：取回命中 × 答对，从而把"没召回"和"召回了没答对"分开
 *
 * 用法：
 *   node bench/e2e-p0.mjs --in bench/p0-fl-base/factlevel-P01.json --out bench/e2e-P01.json
 *   node bench/e2e-p0.mjs --in ... --arm both|memory|nomem --conc 4
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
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
const IN_FILE = resolve(arg("in", "bench/p0-fl-base/factlevel-P01.json"));
const OUT_FILE = resolve(arg("out", "bench/e2e-P01.json"));
const CONC = Number(arg("conc", "4"));
const ARM = arg("arm", "both"); // both | memory | nomem
const PERSONA = arg("persona", "P01");

const data = JSON.parse(readFileSync(IN_FILE, "utf8"));
const need = data.rows.filter((r) => r.needRecall);

const SYS_ANSWER = [
  "你是一个有长期记忆的陪伴型 AI 助手，正在和用户聊天。",
  "下面给你的内容里若有 <memory> 块，那是你过去的记忆摘录。",
  "回答时只用记忆里能确认的事实；不确定的部分明确说不知道，不要编造。",
  "不要提及“记忆系统”“检索”这类内部机制，自然地回答。回答尽量简短、直给。",
].join("\n");

const SYS_JUDGE = `你是严格的评测判官。你会看到一个用户问题、该问题必须被回答到的关键事实清单（required），以及助手给出的回答。
请判断：这份回答是否**准确且完整**地给出了 required 里的每一条事实。
判定规则：
- 只有每一条 required 都正确、无歧义地出现在回答中，才判 recoverable=true；
- 任何遗漏、含糊、或答错，都判 false；
- 不要用你自己的知识替助手补全，只按回答里实际写出的内容判。
输出格式：**第一行**就输出一个 JSON 对象，形如 {"recoverable": true|false, "missing": ["..."], "reason": "一句话"}。若需要解释，写在 JSON 之后。不要用 markdown 代码块。`;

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

async function answer(row, withMemory) {
  const parts = [];
  if (withMemory) parts.push(`<memory>\n${row.block || "(空)"}\n</memory>`);
  parts.push(`用户：${row.question}`);
  return chat([
    { role: "system", content: SYS_ANSWER },
    { role: "user", content: parts.join("\n\n") },
  ]);
}

function parseVerdict(raw) {
  // 从所有 {...} 候选里挑「能解析且含 recoverable 布尔字段」的那个。
  // 关键：不能用贪婪匹配 —— 判官推理里常带花括号，会吞掉整串导致解析失败，
  // 从而把「判官判 true」误记成失败（这个坑先踩过一次）。
  let parsed = null;
  const cands = String(raw).match(/\{[^{}]*\}/g) || [];
  for (const c of cands) {
    try {
      const o = JSON.parse(c);
      if (o && typeof o.recoverable === "boolean") { parsed = o; break; }
    } catch {}
  }
  if (!parsed) {
    const mm = String(raw).match(/"recoverable"\s*:\s*(true|false)/i);
    if (mm) parsed = { recoverable: mm[1].toLowerCase() === "true" };
  }
  return {
    pass: !!(parsed && parsed.recoverable),
    parseOk: !!parsed,
    missing: parsed?.missing ?? null,
    reason: parsed?.reason ?? String(raw).replace(/\s+/g, " ").slice(0, 120),
    raw: String(raw).slice(0, 400),
  };
}

async function judge(row, answerText) {
  const user = `用户问题：${row.question}

关键事实清单（required）：
${row.required.map((x, i) => `${i + 1}. ${x}`).join("\n")}

助手回答：
"""
${answerText || "(空)"}
"""`;
  const messages = [
    { role: "system", content: SYS_JUDGE },
    { role: "user", content: user },
  ];
  let raw = await chat(messages, { maxTokens: 900 });
  let res = parseVerdict(raw);
  if (!res.parseOk) {
    // 再试一次：命令式、只许输出 JSON
    raw = await chat(
      [
        { role: "system", content: "只输出一行 JSON，不要任何解释，不要 markdown。" },
        { role: "user", content: `${user}\n\n只输出：{"recoverable": true 或 false, "missing": [], "reason": "一句话"}` },
      ],
      { maxTokens: 300 },
    );
    res = parseVerdict(raw);
  }
  return { ...res, retried: true };
}

// 词法副指标：required 的 bigram 覆盖率
const bigrams = (s) => {
  const t = String(s ?? "").replace(/\s+/g, "");
  const out = [];
  for (let i = 0; i + 1 < t.length; i += 1) out.push(t.slice(i, i + 2));
  return out;
};
const norm = (s) => String(s ?? "").replace(/\s+/g, "").trim();
const factCover = (text, req) => {
  const rb = [...new Set(bigrams(norm(req)))];
  if (!rb.length) return 1;
  const tb = new Set(bigrams(norm(text)));
  let hit = 0;
  for (const b of rb) if (tb.has(b)) hit += 1;
  return hit / rb.length;
};

const arms = ARM === "both" ? ["memory", "nomem"] : [ARM];
const results = new Array(need.length);
let done = 0;

async function worker() {
  while (true) {
    const i = results.findIndex((x) => x === undefined);
    if (i < 0) break;
    results[i] = null; // 占位，避免被别的 worker 重复取
    const row = need[i];
    const rec = { id: row.id, question: row.question, required: row.required, blockHit: !!row.factReachable, arms: {} };
    for (const arm of arms) {
      const withMemory = arm === "memory";
      try {
        const ans = await answer(row, withMemory);
        const jd = await judge(row, ans);
        const cov = row.required.map((r) => Number(factCover(ans, r).toFixed(2)));
        rec.arms[arm] = { answer: ans, pass: jd.pass, missing: jd.missing, reason: jd.reason, cov };
      } catch (e) {
        rec.arms[arm] = { error: String(e.message || e) };
      }
    }
    results[i] = rec;
    done += 1;
    process.stderr.write(`\r作答+判卷 ${done}/${need.length}`);
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, need.length) }, worker));
process.stderr.write("\n");

const rows = results.filter(Boolean);
const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);
const okArm = (arm) => rows.filter((r) => r.arms[arm]?.pass === true).length;

const summary = {
  persona: PERSONA,
  in: IN_FILE.split(/[\\/]/).pop(),
  need: need.length,
  retrievalHit: need.filter((r) => r.factReachable).length,
  retrievalPct: pct(need.filter((r) => r.factReachable).length, need.length),
};
if (arms.includes("memory")) {
  summary.memoryPass = okArm("memory");
  summary.memoryPct = pct(summary.memoryPass, rows.length);
  summary.memoryJudgeParseFail = rows.filter((r) => r.arms.memory && r.arms.memory.parseOk === false).length;
}
if (arms.includes("nomem")) {
  summary.nomemPass = okArm("nomem");
  summary.nomemPct = pct(summary.nomemPass, rows.length);
  summary.nomemJudgeParseFail = rows.filter((r) => r.arms.nomem && r.arms.nomem.parseOk === false).length;
}

// 交叉表（有记忆臂）
let cross = null;
if (arms.includes("memory")) {
  const cell = (hit, pass) =>
    rows.filter((r) => r.blockHit === hit && r.arms.memory?.pass === pass).length;
  cross = {
    hit_pass: cell(true, true),
    hit_fail: cell(true, false),
    miss_pass: cell(false, true),
    miss_fail: cell(false, false),
  };
  // 利用能力：召回命中里，有多少答对（= 模型对到手信息的利用率）
  const hitRows = rows.filter((r) => r.blockHit);
  summary.utilization = { hit: hitRows.length, pass: hitRows.filter((r) => r.arms.memory?.pass).length };
}

console.log(`\n===== 端到端（答题层）· ${PERSONA} · ${summary.in} =====`);
console.log(`依赖记忆的题：${summary.need}`);
console.log(`① 取回层（事实进召回块）：${summary.retrievalHit}/${summary.need} = ${summary.retrievalPct}%`);
if (arms.includes("memory")) console.log(`② 答题层·有记忆 答对：${summary.memoryPass}/${rows.length} = ${summary.memoryPct}%`);
if (arms.includes("nomem")) console.log(`③ 答题层·无记忆 答对：${summary.nomemPass}/${rows.length} = ${summary.nomemPct}%`);
if (cross) {
  console.log(`\n交叉表（有记忆臂）：`);
  console.log(`  召回命中 且 答对：${cross.hit_pass}   ← 理想格`);
  console.log(`  召回命中 但 答错：${cross.hit_fail}   ← 模型没用好到手的信息`);
  console.log(`  没召回 却 答对：${cross.miss_pass}   ← 靠 recent/常识蒙对`);
  console.log(`  没召回 且 答错：${cross.miss_fail}   ← 记忆没捞到，模型也编不出`);
  console.log(`  利用率（命中里答对）：${summary.utilization.pass}/${summary.utilization.hit}`);
}
console.log(`\n逐题：`);
for (const r of rows) {
  const m = r.arms.memory, n = r.arms.nomem;
  const f = (x) => (x?.pass ? "Y" : x?.error ? "E" : ".");
  console.log(
    `  ${r.blockHit ? "H" : "-"} mem=${m ? f(m) : "?"} nomem=${n ? f(n) : "?"}  ${r.id.padEnd(22)} Q="${r.question.slice(0, 30)}"`,
  );
}

mkdirSync(resolve(OUT_FILE, ".."), { recursive: true });
writeFileSync(OUT_FILE, JSON.stringify({ ...summary, cross, rows }, null, 2), "utf8");
console.log(`\n写出 ${OUT_FILE}`);
