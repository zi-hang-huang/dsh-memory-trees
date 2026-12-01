#!/usr/bin/env node
/**
 * 独立证据核验器（我的底牌，不依赖 freebuff 自报）。
 * 对每个 persona 的 results/<p>.jsonl：
 *   - 覆盖/重复/非法JSON → 复用 validate 逻辑
 *   - 关键：recoverable=true 的题，其 evidence 必须是该题 block 的子串（去空白后匹配）
 *     匹配不上 = 幻觉证据，逐条列出
 * 用法：node verify_evidence.mjs [persona...]
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const QDIR = resolve(HERE, "questions");
const RDIR = resolve(HERE, "results");
const ALL = ["p01", "p12", "p14", "p16", "p17", "p20"];
const targets = process.argv.slice(2).length ? process.argv.slice(2) : ALL;

const norm = (s) => String(s || "").replace(/\s+/g, "").replace(/[：:]/g, "：");

let grand = { done: 0, total: 0, yes: 0, halluc: 0, bad: 0 };

for (const p of targets) {
  const qFile = resolve(QDIR, `${p}.jsonl`);
  const rFile = resolve(RDIR, `${p}.jsonl`);
  const qs = readFileSync(qFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const byQid = new Map(qs.map((q) => [q.qid, q]));
  const wantOrder = qs.map((q) => q.qid);

  if (!existsSync(rFile)) {
    console.log(`⏳ ${p}: 还没有结果文件`);
    grand.total += qs.length;
    continue;
  }

  const lines = readFileSync(rFile, "utf8").trim().split("\n").filter(Boolean);
  const seen = new Set(), dup = [], halluc = [], descon = [];
  let yes = 0, bad = 0;

  for (const line of lines) {
    let o; try { o = JSON.parse(line); } catch { bad++; continue; }
    if (!o.qid || !byQid.has(o.qid)) { bad++; continue; }
    if (seen.has(o.qid)) { dup.push(o.qid); continue; }
    seen.add(o.qid);
    if (typeof o.recoverable !== "boolean") { bad++; continue; }
    if (o.recoverable) {
      yes++;
      const block = norm(byQid.get(o.qid).block);
      const ev = norm(o.evidence);
      if (!ev || !block.includes(ev)) {
        // 允许 evidence 是分句拼接：逐段检查，取最长可匹配段衡量
        halluc.push({ qid: o.qid, evidence: String(o.evidence || "").slice(0, 60) });
      }
    }
  }

  // 顺序检查：结果是否按题目原顺序写入（轻微提示用）
  let outOfOrder = 0;
  let lastIdx = -1;
  for (const line of lines) {
    let o; try { o = JSON.parse(line); } catch { continue; }
    const idx = wantOrder.indexOf(o.qid);
    if (idx >= 0) { if (idx < lastIdx) outOfOrder++; lastIdx = idx; }
  }

  const missing = wantOrder.filter((q) => !seen.has(q));
  const done = wantOrder.length - missing.length;
  const flag = (missing.length || bad || dup.length || halluc.length) ? "❌" : "✅";
  console.log(`${flag} ${p}: ${done}/${wantOrder.length} 判定  recoverable=${yes} (${done ? (100 * yes / done).toFixed(0) : 0}%)` +
    (missing.length ? `  缺${missing.length}` : "") +
    (dup.length ? `  重复${dup.length}` : "") +
    (bad ? `  异常${bad}` : "") +
    (halluc.length ? `  🚨幻觉证据${halluc.length}` : "") +
    (outOfOrder ? `  ⚠乱序${outOfOrder}` : ""));
  if (halluc.length) halluc.slice(0, 10).forEach((h) => console.log(`     幻觉: ${h.qid}  evidence="${h.evidence}…"`));
  if (missing.length) console.log(`     缺: ${missing.slice(0, 15).join(", ")}${missing.length > 15 ? " …" : ""}`);

  grand.done += done; grand.total += wantOrder.length; grand.yes += yes; grand.halluc += halluc.length; grand.bad += bad;
}

const pct = grand.done ? (100 * grand.yes / grand.done).toFixed(1) : "0";
console.log(`\n===== 合计 =====`);
console.log(`已判 ${grand.done}/${grand.total}  recoverable ${grand.yes} = ${pct}%  幻觉证据 ${grand.halluc}  异常 ${grand.bad}`);
if (grand.done === grand.total && grand.halluc === 0 && grand.bad === 0) {
  console.log(`✅ 全覆盖、零幻觉证据。可恢复率 ${pct}%（对照记忆天花板 76%，差 ${(76 - Number(pct)).toFixed(1)} pp）`);
}
