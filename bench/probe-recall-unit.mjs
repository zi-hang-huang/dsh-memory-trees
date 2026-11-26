// Zero-cost unit check: does the recall layer itself work on Chinese records?
import { recall } from "../lib/recall.js";

// 1) 合成“理想”记忆节点：LLM 蒸馏本该写成这样
const recs = [
  { id: "n0", title: "用户自我介绍", body: "用户全名沈知夏，知了的知、夏天的夏，今年24岁", subject: "" },
  { id: "n1", title: "待办提醒", body: "明晚提醒用户带香蕉", subject: "" },
  { id: "n2", title: "夜班见闻", body: "欠三件夜班见闻，三天内讲完", subject: "" },
];
const queries = ["我全名咋写 多大来着", "我叫什么名字", "多大", "提醒香蕉", "夜班见闻讲了几件"];
console.log("=== 合成摘要节点上的召回 ===");
for (const q of queries) {
  const r = recall(recs, q, { budget: 1200 });
  console.log(`Q: ${q}\n   hits=${r.hits.length} blockLen=${r.block.length}${r.block ? "\n   " + r.block.replace(/\n/g, " ⏎ ").slice(0, 200) : ""}`);
}

// 2) 记录是“用户原话原文”而不是摘要，能否召回
console.log("\n=== 原文记录（不做摘要）===");
const raw = [{ id: "r0", title: "", body: "我叫沈知夏，知了的知，夏天的夏，24", subject: "" }];
for (const q of ["我全名咋写 多大来着", "我叫什么名字", "多大"]) {
  const r = recall(raw, q, { budget: 1200 });
  console.log(`Q: ${q} => hits=${r.hits.length}`);
}

// 3) 反例：英文问题 vs 中文记录（跨语言词法匹配）
console.log("\n=== 跨语言（英文问题 ↔ 中文记录）===");
for (const q of ["what is my full name and age", "how old am i"]) {
  const r = recall(recs, q, { budget: 1200 });
  console.log(`Q: ${q} => hits=${r.hits.length}`);
}
