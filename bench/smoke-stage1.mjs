/**
 * End-to-end smoke for stage 1: drive the REAL plugin code paths (Embedder + recall)
 * with the locally cached model, and prove the degradation paths too.
 *
 * This is not a unit test — it loads the actual 22.9 MB model and encodes for real, so
 * it answers "does stage 1 work on this machine", not "is the logic right" (the unit
 * tests cover logic; verify-vector-equivalence covers parity with the study).
 *
 * Run: node bench/smoke-stage1.mjs
 */
import { Embedder } from "../lib/embedder.js";
import { recall, selectRecall } from "../lib/recall.js";

const SPIKE = new URL("../../_spike-embed", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const logger = { info: (m) => console.log("  [embed]", m), warn: (m) => console.log("  [embed:warn]", m) };

function ok(name, cond, extra = "") {
  console.log(`${cond ? "✔" : "✘"} ${name}${extra ? " — " + extra : ""}`);
  if (!cond) process.exitCode = 1;
}

// A small store mixing exact identifiers (lexical strength) and paraphrase gaps
// (semantic strength), the two cases the fusion has to balance.
const store = [
  { id: "age", title: "沈知夏", body: "24 岁，杭州人", rev: 1 },
  { id: "job", title: "职业", body: "夜间在线客服，上夜班", rev: 1 },
  { id: "back", title: "腰", body: "腰不好，睡觉垫个小枕头", rev: 1 },
  { id: "cat", title: "猫", body: "豆包只吃冻干，不喝羊奶", rev: 1 },
  { id: "cfg", title: "config.retain_tokens", body: "retainTokens 是 18000", rev: 1 },
  { id: "weather", title: "天气", body: "今天闷得很，像要下雨", rev: 1 },
];
const searchable = store; // all are live records; recall filters via isSearchable anyway

console.log("\n=== 1. 真模型：加载 + 编码 + 融合召回 ===");
const embedder = new Embedder({ moduleDir: SPIKE, cacheDir: `${SPIKE}/.model-cache`, offline: true, logger });
const ready = await embedder.load();
ok("embedder 加载成功", ready === true, ready ? `loadMs=${embedder.loadMs}` : "load failed");
if (!ready) {
  console.log("模型没加载起来，后续真模型用例跳过");
} else {
  const q = "我爸多大年纪了？"; // 「多大」↔「24 岁」：零字面重叠，词法必挂
  const qv = await embedder.encodeQuery(q);
  const dv = await embedder.encodeDocs(searchable);
  ok("query 向量维度=512", qv?.length === 512, `len=${qv?.length}`);
  ok("doc 向量覆盖全部节点", dv?.size === searchable.length, `${dv?.size}/${searchable.length}`);

  const lexOnly = selectRecall(searchable, q, { strategy: "hybrid", minDice: 0.05 });
  const withVec = recall(searchable, q, {
    strategy: "hybrid+vector",
    minDice: 0.05,
    queryVector: qv,
    docVectors: dv,
    vectorWeight: 3,
    minCos: 0.3,
    budget: 4000,
    maxExtra: 0,
  });
  console.log(`  词法命中数=${lexOnly.length}  融合命中数=${withVec.hits.length}`);
  ok("语义鸿沟被向量补上（age 进块）", /24 岁/.test(withVec.block), withVec.block.split("\n").slice(0, 3).join(" / "));

  console.log("\n=== 2. 精确标识符不被向量带偏（P20 风险点）===");
  const q2 = "retainTokens 设成多少了";
  const qv2 = await embedder.encodeQuery(q2);
  const r2 = recall(searchable, q2, {
    strategy: "hybrid+vector", minDice: 0.05, queryVector: qv2, docVectors: dv,
    vectorWeight: 3, minCos: 0.3, budget: 4000, maxExtra: 0,
  });
  ok("精确标识符仍在首位", r2.hits[0]?.id === "cfg", `top1=${r2.hits[0]?.id}`);

  console.log("\n=== 3. 增量预热：maxNewPerCall 限制单步编码量 ===");
  const small = new Embedder({ moduleDir: SPIKE, cacheDir: `${SPIKE}/.model-cache`, offline: true, maxNewPerCall: 2, logger });
  await small.load();
  const before = small.cache.size;
  await small.encodeDocs(searchable); // 2 new only
  const afterFirst = small.cache.size;
  ok("单次最多编码 maxNewPerCall 条", afterFirst - before === 2, `新增=${afterFirst - before}`);
  await small.encodeDocs(searchable);
  await small.encodeDocs(searchable);
  const warmed = await small.encodeDocs(searchable);
  ok("多步后全部预热完成", warmed.size === searchable.length, `${warmed.size}/${searchable.length}`);

  console.log("\n=== 4. rev 失效：body 改了必须重编码 ===");
  const e2 = new Embedder({ moduleDir: SPIKE, cacheDir: `${SPIKE}/.model-cache`, offline: true, logger });
  await e2.load();
  const recV1 = { id: "x", title: "状态", body: "旧值 100", rev: 1 };
  await e2.encodeDocs([recV1]);
  const callsV1 = e2.encodeCalls;
  await e2.encodeDocs([recV1]); // same rev → cache hit
  ok("同 rev 命中缓存不重编码", e2.encodeCalls === callsV1, `calls ${callsV1}→${e2.encodeCalls}`);
  const recV2 = { ...recV1, body: "新值 200", rev: 2 };
  await e2.encodeDocs([recV2]); // rev bumped → re-encode
  ok("rev 变更触发重编码", e2.encodeCalls > callsV1);

  console.log("\n=== 5. 纯向量在本样本上的已知弱点（对照，非断言绝对值）===");
  const vecOnly = recall(searchable, q2, {
    strategy: "vector", queryVector: qv2, docVectors: dv, minCos: 0, budget: 4000, maxExtra: 0, topK: 20,
  });
  console.log(`  纯向量 top1=${vecOnly.hits[0]?.id}（精确标识符场景可能不是 cfg，这正是 w=3 只让向量补充而非替代的原因）`);
}

console.log("\n=== 6. 缺依赖：装不上 → 静默退纯词法（绝不能抛）===");
const broken = new Embedder({ moduleDir: process.cwd(), logger });
const okBroken = await broken.load();
ok("缺失依赖 load() 返回 false 而非抛错", okBroken === false);
ok("缺失依赖 encodeQuery 返回 null", (await broken.encodeQuery("x")) === null);
// recall 在没有向量时对 hybrid+vector 会自动退 hybrid，结果与纯 hybrid 一致
const fb1 = selectRecall(searchable, "我爸多大", { strategy: "hybrid+vector", minDice: 0.05 });
const fb2 = selectRecall(searchable, "我爸多大", { strategy: "hybrid", minDice: 0.05 });
ok("无向量时 hybrid+vector ≡ hybrid（零回归）", JSON.stringify(fb1.map(r => r.id)) === JSON.stringify(fb2.map(r => r.id)));

console.log("\n=== 7. 默认策略未变：不传 strategy 仍走 bm25 ===");
const def = selectRecall(searchable, "retainTokens", {});
const bm = selectRecall(searchable, "retainTokens", { strategy: "bm25" });
ok("默认 = bm25（字节级一致）", JSON.stringify(def.map(r => r.id)) === JSON.stringify(bm.map(r => r.id)));

console.log("\n完成。");
