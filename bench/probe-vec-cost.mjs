/**
 * 运行时成本探针：给阶段 0 的闸门补另一半证据（收益 vs 代价）。
 *
 * 只测插件真要付的三项：
 *   1. 冷加载（进程首次 pipeline 初始化）
 *   2. 常驻 RSS
 *   3. 每步增量成本 = 编码 1 条查询 + 对 N 条 record 做余弦检索
 *
 * 用真实 record 文本（从 P01 回放里取），不是编造的短句。
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Embedder, indexText, cosine } from "./vector-rank.mjs";

const REPO = resolve("../_cmb/repo");
const DS = join(REPO, "datasets/natural-timegrid-20261101-v2");
const readJsonl = (p) => readFileSync(p, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));

const mb = (n) => (n / 1024 / 1024).toFixed(1);
const rss = () => process.memoryUsage().rss;

// 造 N 条真实长度的 record 文本（用历史消息拼，模拟记忆节点规模）
const history = readJsonl(join(DS, "histories", "P01.jsonl"));
const texts = [];
for (const r of history) {
  const t = String(r["用户消息"] ?? "").slice(0, 60);
  if (t) texts.push(t);
  if (texts.length >= 5000) break;
}
while (texts.length < 5000) texts.push(texts[texts.length % Math.max(1, texts.length)] || "填充");

const emb = new Embedder();
const rss0 = rss();
const t0 = Date.now();
await emb.load();
const loadMs = Date.now() - t0;
const rssAfterLoad = rss();

// 索引 2000 条（模拟中等规模 LTM）
const N = 2000;
const recs = texts.slice(0, N).map((t, i) => ({ id: `r${i}`, title: t.slice(0, 20), body: t, subject: "" }));
const tIdx = Date.now();
const vecs = await emb.encodeDocs(recs);
const indexMs = Date.now() - tIdx;
const rssAfterIndex = rss();

// 每步成本：编码查询 + 检索 N 条（取 20 次平均）
const queries = ["我爸多大", "我在苏州做什么工作", "我公历生日哪天", "夜班见闻还欠几件", "阳台那盆迷迭香浇水壶放哪"];
const searchTimes = [];
const encodeTimes = [];
for (let rep = 0; rep < 4; rep += 1) {
  for (const q of queries) {
    const t1 = Date.now();
    const qv = await emb.encodeQuery(q);
    const te = Date.now() - t1;
    const t2 = Date.now();
    const scored = [];
    for (const r of recs) {
      const v = vecs.get(r.id);
      if (v) scored.push(cosine(qv, v));
    }
    scored.sort((a, b) => b - a);
    const ts = Date.now() - t2;
    encodeTimes.push(te);
    searchTimes.push(ts);
  }
}
const avg = (a) => (a.reduce((s, x) => s + x, 0) / a.length).toFixed(2);
const p50 = (a) => { const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
const p95 = (a) => { const b = [...a].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(b.length * 0.95))]; };

console.log(JSON.stringify({
  node: process.version,
  coldLoadMs: loadMs,
  rssBaselineMB: Number(mb(rss0)),
  rssAfterLoadMB: Number(mb(rssAfterLoad)),
  rssAfterIndexMB: Number(mb(rssAfterIndex)),
  indexedRecords: N,
  indexMs,
  indexPerItemMs: Number((indexMs / N).toFixed(2)),
  searchN: N,
  encodeQueryMs: { avg: Number(avg(encodeTimes)), p50: p50(encodeTimes), p95: p95(encodeTimes) },
  searchMs: { avg: Number(avg(searchTimes)), p50: p50(searchTimes), p95: p95(searchTimes) },
  perStepBudgetMs: Number((Number(avg(encodeTimes)) + Number(avg(searchTimes))).toFixed(2)),
}, null, 2));
