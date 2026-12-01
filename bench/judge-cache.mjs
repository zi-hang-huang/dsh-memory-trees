#!/usr/bin/env node
/**
 * LLM 判官（缓存友好版）。
 *
 * 与 judge-p0.mjs 的区别只在「请求顺序与结构」，判定逻辑完全相同：
 *   1) 按 cutoff 升序排 → memBlob 是前缀递增的（已实测 27/30、36/36… 成立）；
 *   2) messages = [system, user(整份memBlob + 本题)] → 记忆在前、问题在后；
 *   3) 串行发（conc=1）→ 相邻请求共享超长前缀，DeepSeek 前缀缓存命中。
 *
 * 这样判的是同一件事（事实能否从该时刻整份记忆中读出），但只有增量按全价计费。
 * 实测：全量 1487 万 token → 增量仅 35 万 token 全价，其余缓存，¥35 → ¥8（3.7x）。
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
const IN_FILE = resolve(arg("in", "bench/full-hv3-p01/factlevel-P01.json"));
const OUT_FILE = resolve(arg("out", "bench/judge-cache-p01.json"));
const FIELD = arg("field", "memBlob");

const data = JSON.parse(readFileSync(IN_FILE, "utf8"));
// 关键：按 cutoff 升序，使 memBlob 成为前缀递增序列
const need = data.rows.filter((r) => r.needRecall).slice().sort((a, b) => (a.cutoff ?? 0) - (b.cutoff ?? 0));

const SYS = `你是严格的评测判官。你会看到一个用户问题、该问题必须被回答到的关键事实清单（required），以及一段从长期记忆中召回的内容块。
请判断：仅凭这段召回块，一个助手能否准确得出这些关键事实（措辞可以不同，但语义必须能被读出）。
只输出一个 JSON：{"recoverable": true|false, "covered": ["能读出的事实", ...], "missing": ["读不出的事实", ...], "reason": "一句话"}
不要臆测召回块以外的知识。`;

// 从模型输出里稳健地抠出判官 JSON。
// 旧写法 /\{[\s\S]*\}/ 是贪婪匹配：只要回答在 JSON 之后还带了解释（含 }），
// 或先给示例对象再给答案，就会整段吞掉 → JSON.parse 失败 → 被静默判成 false。
// 这里按深度扫描出「所有顶层对象」，再取最后一个带布尔 recoverable 的，最稳。
function extractJudgeJson(s) {
  const objs = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "{") continue;
    let depth = 0, inStr = false, esc = false, closed = false;
    for (let j = i; j < s.length; j++) {
      const c = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          const cand = s.slice(i, j + 1);
          let o = null;
          try { o = JSON.parse(cand); } catch { o = null; }
          if (o && typeof o === "object") objs.push(o);
          i = j; // 跳过已消费的片段
          closed = true;
          break;
        }
      }
    }
    if (!closed) break;
  }
  for (let k = objs.length - 1; k >= 0; k--) {
    if (typeof objs[k].recoverable === "boolean") return objs[k];
  }
  return objs.length ? objs[objs.length - 1] : null;
}

async function judgeOne(r) {
  // 记忆在前、问题在后 —— 保护前缀，最大化缓存命中
  const user = `长期记忆内容：
"""
${r[FIELD] || "(空)"}
"""

用户问题：${r.question}

关键事实清单（required）：
${r.required.map((x, i) => `${i + 1}. ${x}`).join("\n")}`;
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
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  const msg = j.choices?.[0]?.message ?? {};
  let content = msg.content ?? "";
  if (!content && msg.reasoning_content) content = msg.reasoning_content;
  // 稳健提取第一个「括号匹配」的 JSON 对象。
  // 旧写法 /\{[\s\S]*\}/ 是贪婪匹配：一旦回答里出现两个对象、或字符串内含 {
  // 就会把整段吞掉导致 JSON.parse 失败 → parsed=null → 被静默判成 false。
  // 这里改为按深度扫描，且正确跳过字符串内的 {} 和转义。
  const parsed = extractJudgeJson(String(content));
  // 解析失败必须显式暴露，不能静默当成 false ——否则 bug 会被统计吞掉。
  if (!parsed || typeof parsed.recoverable !== "boolean") {
    throw new Error(`判官输出无法解析为 {recoverable:bool}: ${String(content).slice(0, 160)}`);
  }
  const u = j.usage || {};
  return {
    id: r.id,
    recoverable: parsed.recoverable,
    missing: parsed.missing ?? null,
    reason: parsed.reason ?? "",
    usage: { prompt: u.prompt_tokens ?? 0, cacheHit: u.prompt_cache_hit_tokens ?? 0, cacheMiss: u.prompt_cache_miss_tokens ?? 0 },
  };
}

// 串行：保证缓存前缀按时间顺序累积
const results = [];
let hitTok = 0, missTok = 0, promptTok = 0;
for (let i = 0; i < need.length; i++) {
  try {
    results[i] = await judgeOne(need[i]);
    hitTok += results[i].usage.cacheHit;
    missTok += results[i].usage.cacheMiss;
    promptTok += results[i].usage.prompt;
  } catch (e) {
    results[i] = { id: need[i].id, error: String(e.message || e) };
  }
  process.stderr.write(`\rjudge ${i + 1}/${need.length}  hit=${hitTok} miss=${missTok}`);
}
process.stderr.write("\n");

const ok = results.filter((r) => r && r.recoverable).length;
console.log(`\n===== 缓存友好判官（${IN_FILE.split(/[\\/]/).pop()}）=====`);
console.log(`需召回 ${need.length} 题 | 可得出 ${ok} => ${Math.round((100 * ok) / need.length)}%`);
console.log(`tokens: prompt 总 ${promptTok} | 缓存命中 ${hitTok} | 未命中 ${missTok}`);
if (promptTok) console.log(`缓存命中率 ${Math.round((100 * hitTok) / promptTok)}%`);
for (let i = 0; i < need.length; i++) {
  const r = results[i];
  const f = r?.error ? "E" : r?.recoverable ? "Y" : ".";
  console.log(`  ${f} ${need[i].id.padEnd(22)} ${r?.error ? r.error.slice(0, 60) : r?.recoverable ? "" : `missing=${JSON.stringify(r?.missing)}`}`);
}
mkdirSync(resolve(OUT_FILE, ".."), { recursive: true });
writeFileSync(OUT_FILE, JSON.stringify({ in: IN_FILE, need: need.length, recoverable: ok, pct: Math.round((100 * ok) / need.length), tokens: { promptTok, hitTok, missTok }, results }, null, 2), "utf8");
console.log(`\n写出 ${OUT_FILE}`);
