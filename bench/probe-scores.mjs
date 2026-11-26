// Why does a shared bigram still score 0? Dump actual BM25 scores + bigram overlap.
import { bm25Rank, bigrams, selectRecall } from "../lib/recall.js";

const recs = [
  { id: "n0", title: "用户自我介绍", body: "用户全名沈知夏，知了的知、夏天的夏，今年24岁", subject: "" },
  { id: "n1", title: "待办提醒", body: "明晚提醒用户带香蕉", subject: "" },
  { id: "n2", title: "夜班见闻", body: "欠三件夜班见闻，三天内讲完", subject: "" },
];
const docs = recs.map((r) => ({ id: r.id, text: [r.title, r.body, r.subject].join(" ") }));

const queries = ["我全名咋写 多大来着", "我叫什么名字", "多大", "我叫什么", "全名"];
for (const q of queries) {
  const qb = new Set(bigrams(q));
  console.log(`\n=== Q: "${q}"  query bigrams: [${[...qb].join(",")}] ===`);
  docs.forEach((d) => {
    const db = bigrams(d.text);
    const overlap = [...new Set(db.filter((b) => qb.has(b)))];
    console.log(`  ${d.id}: doc bigrams=${db.length} | 与问题重叠=[${overlap.join(",")}]`);
  });
  // 用 minScore=0 看真实分数
  const ranked = bm25Rank(docs, q, { topK: 10 });
  console.log("  BM25 分数(未过滤):", ranked.map((h) => `${h.id}=${h.score.toFixed(3)}`).join("  ") || "(无)");
  const s = selectRecall(recs, q, { budget: 1200 });
  console.log(`  selectRecall(minScore默认1.0): hits=${s.length}`);
  const s0 = selectRecall(recs, q, { budget: 1200, minScore: 0 });
  console.log(`  selectRecall(minScore=0):     hits=${s0.length}`);
}
