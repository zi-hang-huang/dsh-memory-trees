#!/usr/bin/env node
/**
 * LLM 判官：判定「问题所需的事实，是否可从给定的召回块中得出」。
 *
 * 为什么需要它：本仓库里三套词法代理指标（viaRecall 精确引文 / 精确子串 / bigram 覆盖率）
 * 在同一批数据上给出 40% / 10% / 20% 三个互相矛盾的数字。根因是记忆节点是**改写文本**
 * （"公历7月12日" -> "7月12 公历"、"在苏州做夜间在线客服" -> "苏州的夜间在线客儿"）。
 * 词法匹配必然系统性少算。判官按语义判「能不能答出来」，才是 benchmark 真实要量的东西。
 *
 * 只把 required 事实清单与召回块交给判官，不泄漏答案之外的信息。
 * 端点从 bench/.env.local 读取（DSH_BENCH_*），绝不硬编码、绝不打印密钥。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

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
const OUT_FILE = resolve(arg("out", "bench/p0-judge.json"));
const CONC = Number(arg("conc", "4"));
const FIELD = arg("field", "block");

const data = JSON.parse(readFileSync(IN_FILE, "utf8"));
const need = data.rows.filter((r) => r.needRecall);

const SYS = `你是严格的评测判官。你会看到一个用户问题、该问题必须被回答到的关键事实清单（required），以及一段从长期记忆中召回的内容块。
请判断：仅凭这段召回块，一个助手能否准确得出这些关键事实（措辞可以不同，但语义必须能被读出）。
只输出一个 JSON：{"recoverable": true|false, "covered": ["能读出的事实", ...], "missing": ["读不出的事实", ...], "reason": "一句话"}
不要臆测召回块以外的知识。`;

async function judgeOne(r) {
  const user = `用户问题：${r.question}

关键事实清单（required）：
${r.required.map((x, i) => `${i + 1}. ${x}`).join("\n")}

召回块：
"""
${r[FIELD] || "(空)"}
"""`;
  const body = {
    model: MODEL,
    messages: [
      { role: "system", content: SYS },
      { role: "user", content: user },
    ],
    temperature: 0,
    stream: false,
  };
  const res = await fetch(`${BASE.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`HTTP ${res.status}: ${t.slice(0, 200)}`);
  }
  const j = await res.json();
  const msg = j.choices?.[0]?.message ?? {};
  let content = msg.content ?? "";
  if (!content && msg.reasoning_content) content = msg.reasoning_content;
  const m = String(content).match(/\{[\s\S]*\}/);
  let parsed = null;
  if (m) { try { parsed = JSON.parse(m[0]); } catch {} }
  return { id: r.id, recoverable: !!(parsed && parsed.recoverable), missing: parsed?.missing ?? null, reason: parsed?.reason ?? String(content).slice(0, 120) };
}

// simple concurrency pool
const results = [];
let idx = 0;
async function worker() {
  while (idx < need.length) {
    const i = idx++;
    const r = need[i];
    try {
      results[i] = await judgeOne(r);
    } catch (e) {
      results[i] = { id: r.id, error: String(e.message || e) };
    }
    process.stderr.write(`\rjudge ${results.filter(Boolean).length}/${need.length}`);
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, need.length) }, worker));
process.stderr.write("\n");

const ok = results.filter((r) => r && r.recoverable).length;
console.log(`\n===== LLM 判官结果（${IN_FILE.split(/[\\/]/).pop()}）=====`);
console.log(`需要召回 ${need.length} 题 | 判官认为可从召回块得出 ${ok} => ${Math.round((100 * ok) / need.length)}%`);
for (let i = 0; i < need.length; i += 1) {
  const r = results[i];
  const f = r?.error ? "E" : r?.recoverable ? "Y" : ".";
  const note = r?.error ? r.error.slice(0, 60) : (r?.recoverable ? "" : `missing=${JSON.stringify(r?.missing)}`);
  console.log(`  ${f} ${need[i].id.padEnd(20)} ${note}`);
}
mkdirSync(resolve(OUT_FILE, ".."), { recursive: true });
writeFileSync(OUT_FILE, JSON.stringify({ in: IN_FILE, need: need.length, recoverable: ok, pct: Math.round((100 * ok) / need.length), results }, null, 2), "utf8");
console.log(`\n写出 ${OUT_FILE}`);
