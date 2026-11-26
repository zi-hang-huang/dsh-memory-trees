# 设计稿：向量召回（第 4 路信号）

| 项 | 内容 |
| --- | --- |
| 状态 | **阶段 0 与阶段 1 均已完成**。阶段 0 闸门通过（[REPORT-VECTOR-STAGE0.md](REPORT-VECTOR-STAGE0.md)、全集复核 [REPORT-VECTOR-FULL.md](REPORT-VECTOR-FULL.md)）。**阶段 1 已落地到 `lib/embedder.js` + `lib/recall.js`（第 4 路）+ `lib/index.js`（接线），默认关闭、装不上退纯词法。** |
| 日期 | 2026-11-25（设计）/ 2026-11-26（阶段 1 接入） |
| 前置 | [REPORT-P0-HYBRID.md](REPORT-P0-HYBRID.md)（混合词法召回，40%→50%，天花板 80%） |
| 目标 | 补上词法召回跨不过的「语义鸿沟」，作为 RRF 的第 4 路信号 |
| 本机 | Ryzen AI 9 H365 / 31GB / Windows，Node 22 |

> **阶段 1 接入摘要**（与本文 §5 的接口建议有一处偏差，已按实测修正）：
> - `hybridRank` 不再"手写 4 路"，而是**直接加第 4 路可选信号**（`queryVector && docVectors` 存在才启用），`vectorWeight` 参数化。无向量时与原 3 路 **字节级一致**。
> - 权重 **w=3**（= 词法通道数），不是 §0 说的"等权"。等权 w=1 实测掉分。
> - 生产默认参数对齐验证跑：`minDice=0.05, minLcs=2, minCos=0.30, rrfK=60`（注意 `hybridRank` 老默认 `minDice=0.2`，词法路径不动，向量路径由 Config 显式传 0.05）。
> - 等价性由 `bench/verify-vector-equivalence.mjs` 守护：1600 组随机排序与 bench 实现逐条一致。
> - 端到端由 `bench/smoke-stage1.mjs` 守护（真模型 + 缺依赖兜底 + 增量预热 + rev 失效）。

---

## 0. 一句话结论

**能适配，而且是少数几个「加得进去」的系统**——因为插件集齐了插向量最难的四个前提：`rev`（失效键）、`indexText`（现成文本口径）、`hybridRank`（现成 RRF 插槽）、`isSearchable`（现成过滤闸）。

**唯一真正不契合的地方不在代码，在发布形态**：现在是「一个 yml + 一个 lib 目录」的零依赖纯 JS 插件，向量要拖一个约 23MB 的量化模型 + 运行时进来。这是取舍题，不是技术题。

---

## 1. 为什么需要它：词法已到顶

上一轮 [REPORT-P0-HYBRID.md](REPORT-P0-HYBRID.md) 的实测已经说清了天花板：

| 口径（LLM 判官，P01 30 题） | 召回率 |
| --- | --- |
| 基线 bm25 | 40% |
| hybrid（3 路词法，宽窗） | **50%** |
| 记忆里实际有的事实（天花板） | **80%** |

差的 30pp 不是排序问题，是**语义鸿沟**——查询用词与记忆用词毫无字面交集：

```
查询：「我爸多大」        记忆：「沈知夏，24 岁」        ← 「多大」↔「24」，零字面重叠
查询：「我做啥工作」      记忆：「她的职业是夜间在线客服」  ← 「做啥工作」↔「职业」，仅 1 个「工」
查询：「他身体咋样」      记忆：「她的腰不好，睡觉垫个小枕头」← 「身体」↔「腰」，零重叠
```

词法再花哨也跨不过「多大→24」。**向量补的正是这一路**。

---

## 2. 本机实测（real numbers，非估算）

在 `_spike-embed/` 里用 `Xenova/bge-small-zh-v1.5`（量化 q8，512 维）真跑出来的：

### 2.1 加载与编码

| 指标 | 实测值 | 备注 |
| --- | --- | --- |
| 模型体积 | **22.9 MB** | `model_quantized.onnx`，可离线，无需联网 |
| 冷加载（首次 pipeline 初始化） | **7.1–7.2 s** | 一次性成本，需在启动时预热 |
| 加载后常驻 RSS | **136–139 MB** | |
| 单条编码 | **2.1–2.7 ms** | 2000 条批量摊薄到 2.12 ms/条 |
| 离线可用 | ✅ | `allowRemoteModels=false` 读本地缓存正常（`probe5`） |
| 确定性 | ✅ | 同文本两次编码 SHA256 完全一致（`probe5`） |

### 2.2 检索与小规模索引

| 规模 N | 暴力检索耗时 | f32 索引 | f16 索引 |
| --- | --- | --- | --- |
| 200 | 0.46 ms | 0.4 MB | 0.2 MB |
| 1000 | 1.14 ms | 2.0 MB | 1.0 MB |
| 5000 | 3.02 ms | 9.8 MB | 4.9 MB |

> `p3.log` 里 `SEARCH_2000_MS=41.75` 与 `p4.log` 的 `N=1000→1.14ms / 5000→3.02ms` 明显不一致，判断是 p3 首次调用含 JIT 预热。**以 p4 的稳定测量为准**，此项待正式实现时重测确认。

### 2.3 内存峰值（关键风险点）

| 构建方式 | 耗时 | 峰值 RSS |
| --- | --- | --- |
| 2000 条**一次性** batch 编码 | 4246 ms | **2598 MB** ⚠ |
| 2000 条**分块**编码 | 5202 ms | **240 MB** ✅ |

**结论：必须分块编码**。一次性喂 2000 条会把 RSS 顶到 2.6GB，在 31GB 机器上侥幸不崩，但用户机器不一定。分块只慢 1 秒，峰值降一个数量级。

### 2.4 语义召回定性验证（5 个手造 case，非正式基准）

| 查询 | Top1 命中 | 相似度 | 类型 |
| --- | --- | --- | --- |
| 我爸多大 | 沈知夏，24 岁，女，杭州人 | 0.431 | 同义 |
| 我做啥工作 | 她的职业是夜间在线客服 | 0.421 | 同义 |
| 他身体咋样 | 她的腰不好，睡觉垫个小枕头 | 0.363 | 改写 |
| 前台在哪 | 她在公司前台做访客登记 | 0.634 | 共享词 |
| 晚上睡前喝什么 | 她喜欢在睡前喝一杯热牛奶 | 0.613 | 同义 |

**Top1 命中 5/5**。但这只是手造样例——**没有跑正式的 30 题基准，所以「端到端召回率能到多少」目前没有数字**（见 §9 诚实边界）。

---

## 3. 缝合点：向量怎么接进现有代码

不是重写召回层，是给 `hybridRank` 加第 4 路信号。四个缝合点都是现成的：

| 现有结构（文件:行） | 向量需要什么 | 对不对得上 |
| --- | --- | --- |
| 1 节点 = 1 条 record（title/body/subject） | 1 条文本 → 1 个向量 | ✅ 天然对齐 |
| `indexText()` 已把三段拼成检索文本（`lib/recall.js:154`） | 向量要喂的正是这段 | ✅ 直接复用同一函数 |
| `isSearchable()` 先滤 archived/forgotten/superseded（`lib/promote.js:263`） | 已退休节点不该召回 | ✅ 过滤在排序前，照抄同一道闸 |
| `record.rev` 已在每次改写时 +1（`lib/promote.js:394,771`） | 向量何时失效重算 | ✅ rev 就是现成失效键 |
| `hybridRank` 已是 3 路 RRF（`lib/recall.js:326`） | 向量作第 4 路 | ✅ 加一个 rankMap 即可 |

`hybridRank` 现有三路各补一个盲区：BM25 bigram（精确标识符）、unigram Dice（同字不同词）、最长公共子串（整段重合）。**第 4 路补的正是三者共同的死穴：字面零重叠。**

---

## 4. 三处必须改，不然后面会咬人

### ① 异步传染 —— 别把 `recall()` 改成 async

`recall()` / `selectRecall()` / `hybridRank()` 全是**纯同步函数**（`lib/recall.js:326-520`），测试里同步断言（`test/recall.test.js`）。但编码查询必然 async。

**做法**：不动这三个函数签名。在**已经 async** 的 `appendRecall`（`lib/index.js:1157`）里先把 query 编好，通过 `options.queryVector` 传进去；节点向量通过 `options.docVectors`（`Map<id, Float32Array>`）传入。`hybridRank` 收到的仍是同步数据，测试一行不用动。

### ② 向量会变脏 —— 用 `rev` 做缓存键，别把向量写进 record

节点会被改：退休时 body 被清空（`tombstone`）、`weight`/`supersededAt` 会变。

**做法**：向量必须是**旁挂缓存** `Map<id, {rev, vec}>`，每轮只重算 `rev` 变了的节点，其余命中缓存。

> ⚠ **不能把向量写进 record 本体**。一旦写进去，退休清空 body 时向量就成了僵尸，召回会把**已作废的值**喂给模型——这是 silent 的，最难发现。现有召回是每轮从 KV 表全量读 record（`ltm-store.js`），没有持久索引，好处是永远读到最新；向量只能旁挂。

### ③ 发布形态 —— 287MB 原生依赖进不了包

`package.json` 的 `files` 只有 `cordis.patch.yml` + `lib/`，零依赖纯 JS。`@huggingface/transformers` + `onnxruntime-web` + 模型缓存进包会毁掉这个形态。

**做法**：
- 走 `optionalDependencies` + 运行时 `await import()`，装不上自动退回纯词法（try/catch 兜底）
- 默认 `embedding: off`，用户显式开启才加载
- 模型走运行时下载 + 本地缓存，不打包

---

## 5. 接口形态（建议）

保持 `recall.js` 的纯同步契约：

```js
// 新增：纯函数，接收已算好的向量，不自己编码
export function vectorRank(docs, queryVector, docVectors, options = {}) {
  // 返回 [{id, score}]，按余弦相似度降序；
  // docVectors 缺该 id 的文档直接跳过（= 该路不投票）
}

// hybridRank 内部：第 4 路
if (options.queryVector && options.docVectors) {
  const vecHits = vectorRank(docs, options.queryVector, options.docVectors, {...});
  add(rankFrom(vecHits));   // 复用现有 add() 逻辑，第 4 个 rankMap
}
```

`appendRecall` 侧（async 上下文里）：

```js
const queryVector = await embedOne(query);          // 编码查询
const docVectors = embedCache.getFresh(records);     // 按 rev 增量更新
runRecall(records, query, { ..., queryVector, docVectors });
```

**开关**：`config.recallStrategy = "hybrid" | "vector" | "hybrid+vector"`，默认 `"bm25"`（当前行为不动）。

---

## 6. 分阶段路线（建议顺序）

| 阶段 | 做什么 | 产出 | 是否进包 |
| --- | --- | --- | --- |
| **0 离线验证** | 在 `bench/` 里用现有 30 题跑「3 路 vs 4 路 RRF」，不改插件 | 端到端召回率对比数字（当前缺失） | 否 |
| **1 可选接入** | `optionalDependencies` + 运行时 try-import + 旁挂缓存 | 装上则生效，装不上退纯词法 | 是（可选） |
| **2 默认启用** | 多人物不回归 + token 代价可接受后 | 默认 `hybrid+vector` | 是 |

**阶段 0 是决策闸门**：如果 4 路 RRF 在 30 题上没把 50% 显著推高，整个向量方案就该停在验证层，不做进包。理由：23MB + 7 秒冷启动 + 136MB 常驻，是实打实的代价，必须先证明收益。

---

## 7. 明确不做（边界）

- ❌ **不替换** BM25/词法。向量是第 4 路，不是替代品——精确标识符（`retainTokens`）向量反而弱。
- ❌ **不引入外部向量库**（faiss/lancedb）。5000 条暴力检索 3ms，库是过度设计。
- ❌ **不做重排序（rerank）模型**。先证明召回层有效，再谈精排。
- ❌ **不把向量持久化进 record**。见 §4②。
- ❌ **不联网推理**。模型本地缓存，`allowRemoteModels=false`。

---

## 8. 风险与待验证项

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| **端到端收益未知** | 只测了 5 个手造 case（5/5），**没跑 30 题基准** | 阶段 0 必须先跑 |
| **冷启动 7.2s** | 首次加载有感知延迟 | 启动预热；或懒加载 + 首轮不召回 |
| **内存峰值 2.6GB** | 一次性 batch 编码会炸 | 强制分块（§2.3） |
| **provider 缓存命中率** | `recall.js` 头号设计约束是确定性（命中率 97-99%）；加第 4 路会改变排序→改变块→改变请求前缀 | 向量本身实测确定性（同文本同 hash）；但**跨机器量化差异待验**，需保证同版本同设备可复现 |
| **每步耗时** | pre-step 每次都要编码查询（~2.2ms）+ 检索（~3ms），可接受 | 节点向量缓存后只有查询要编码 |

---

## 9. 诚实边界（这份稿子没证明什么）

1. **没有端到端召回率数字**。5 个手造 case 全中只说明「方向对」，不代表 30 题上能到多少。**这是下一步要补的第一个数**。
2. **只测了单人物 P01 的语义样例**，没做 A/B（3 路 vs 4 路）同参数对照。
3. **模型选型未对比**。`bge-small-zh-v1.5`（22.9MB/512维）是体积友好选择，但 `bge-base`/`bge-m3` 精度更高、体积更大，未权衡。
4. **跨平台未验**。只在 Ryzen/Windows 上跑过，Intel/ARM/Mac 的 onnxruntime 行为未测。
5. **冷启动 7.2s 是首次**，后续进程内调用是 2ms 级；但插件重启后是否每次都要重付这 7.2s，取决于是否常驻，未定。

---

## 10. 复现（实测脚本都在 `_spike-embed/`）

```bash
cd _spike-embed
npm install                       # @huggingface/transformers 4.3.2 + onnxruntime-web 1.31.1

node probe.mjs                    # 加载 + 语义 Top1 命中（5/5）
node probe4.mjs                   # 索引规模与检索耗时（N=200/1000/5000）
node probe5.mjs                   # 离线 + 确定性（同文本同 hash）
```

模型缓存已在 `_spike-embed/.model-cache/Xenova/bge-small-zh-v1.5/`（22.9MB）。

---

## 11. 一句话给未来的自己

> 向量不是「换一套系统」，是给现有 RRF 加第 4 路信号。加得进去，因为 `rev`/`indexText`/`hybridRank`/`isSearchable` 四个前提都齐了。真要做的第一件事不是写代码，是**在 `bench/` 里跑「3 路 vs 4 路」的 30 题对比**——收益没证明之前，别背 23MB 的包袱。
