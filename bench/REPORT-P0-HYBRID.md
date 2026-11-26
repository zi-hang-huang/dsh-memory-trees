# P0：混合词法召回 —— 实测报告

| 项 | 内容 |
| --- | --- |
| 日期 | 2026-11-25 |
| 目标 | 验证 P0「改召回底座」能把召回率从 40% 拉多高 |
| 数据集 | `Ornn8/chat-memory-benchmark` P01，30 题（20 题需召回） |
| 变量 | `recall()` 排序策略：`bm25`（旧）vs `hybrid`（新） |
| 固定 | `retainTokens=800`、`recentTurns=6`、`distillPolicy=rules` |
| 新增文件 | `lib/recall.js`（unigrams / unigramDice / longestSharedRun / hybridRank）、`bench/probe-p0-factlevel.mjs`、`bench/judge-p0.mjs` |
| 关联 | 上一轮 [REPORT-LLM-DISTILL.md](REPORT-LLM-DISTILL.md)、基线 [REPORT.md](REPORT.md) |

---

## 0. 一句话结论

**P0 混合词法召回确实有效，但天花板被两堵更硬的墙卡住：**
判官口径下 **基线 40% → hybrid 50%（+10pp）**，而**记忆里其实有 80% 的事实**——
差的 30pp 不是排序问题，是**语义鸿沟**（"多大"↔"24"、"全名咋写"↔"沈知夏"），纯词法到此为止。

---

## 1. 方法论警告：三套词法指标在同一批数据上给出 40% / 20% / 10%

这是本轮最重要的发现，先说，因为它会影响你怎么读之前所有数字。

同一个基线（bm25、同 20 题），我先后得到三个"召回率"：

| 判据 | 定义 | 结果 |
| --- | --- | --- |
| `viaRecall`（旧，cmb-retrieval） | 锚点轮**原话前 N 字**是否出现在召回块 | **8/20 = 40%** |
| 精确子串（我第一版） | `rubric.required` 整串是否出现在召回块 | **2/20 = 10%** |
| bigram 覆盖率≥0.6（我第二版） | required 的 bigram 有多少比例命中 | **4/20 = 20%** |

**三者都是错的**，而且都偏低。原因只有一个：**记忆节点是改写文本**。

```
记忆块原文：  26号入职夜间客服 现在做苏州的夜间在线客服
要求事实：    在苏州做夜间在线客服或夜间客服
精确子串：    ✗（"苏州的夜间"≠"苏州做夜间"）   ← 漏判
bigram 覆盖： 0.58（被"或/做/的"这类虚词稀释） ← 漏判
人要判断：    ✓ 明显能答出来
```

于是：**任何词法代理指标，对改写记忆都必然系统性少算。** 上一轮报告里 `rules 40% / llm 0%` 的对比，两个数字其实都建立在这个失真的 `viaRecall` 判据上——**`llm=0%` 那个结论很可能严重低估，必须用语义判官复核**（见 §8 遗留）。

### 改用 LLM 判官

`bench/judge-p0.mjs`：把「用户问题 + required 事实清单 + 召回块」交给判官模型，让它判「能否从这块准确得出这些事实」。不泄漏块外知识，temperature=0，端点复用 `bench/.env.local`（不打印密钥）。

判官自检：它把 bigram 判 0.58 的 CASE-007/d45 正确判为**命中**——这正是词法指标漏掉的那类。判官口径下的基线 40%，恰好与旧 `viaRecall` 的 40% 数值相同，但含义不同（语义可得 ≠ 引文出现），**不要混用**。

---

## 2. 改动内容（`lib/recall.js`）

新增三条纯函数 + 一个融合排序，**默认路径零改动**：

| 函数 | 作用 |
| --- | --- |
| `unigrams(text)` | CJK/字母数字单字集合（去重、去标点） |
| `unigramDice(a,b)` | Dice 系数 `2·|A∩B|/(|A|+|B|)`，长度归一，防长节点靠字符多取胜 |
| `longestSharedRun(a,b)` | 最长公共**连续**子串（O(n·m) DP），奖励"夜班见闻"这种整段重合 |
| `hybridRank(docs,q)` | 三信号（BM25 bigram / unigram-Dice / 最长公共子串）**RRF 融合**（k=60） |

为什么用 RRF 而非加权分数：BM25 分和 Dice 系数量纲不同，权重依赖语料无法预知；RRF 只比名次，无需校准，且确定性（同分保持输入顺序）。

`selectRecall(records, query, { strategy })`：默认 `"bm25"`（旧行为，`minScore=1.0` 不变）；`"hybrid"` 时才走融合，此时 `minScore` 不适用，改用 `minDice`(默认0.2) / `minLcs`(默认2) 两个信号下限。

**回归保证**：全量 `440 测试 / 439 通过 / 0 失败 / 1 跳过`；其中新增 8 条 hybrid 单测，并有一条专门的「默认策略与旧 bigram 路径逐字节一致」测试。

---

## 3. 结果（判官口径，同 20 题）

| 配置 | 召回率 | 说明 |
| --- | --- | --- |
| 基线 bm25（topK5 / budget1200） | **8/20 = 40%** | 生产默认 |
| bm25 放宽窗（topK20 / budget4000） | 9/20 = 45% | 只放宽候选，不改排序 |
| hybrid 窄窗（topK5 / budget1200） | 9/20 = 45% | 只改排序，不放宽 |
| **hybrid 放宽窗（topK20 / budget4000 / dice0.05）** | **10/20 = 50%** | 本轮最佳 |
| —— 记忆节点天花板（判官判全部节点） | **16/20 = 80%** | 事实其实都在记忆里 |

读法：
- **排序改进本身值 +5pp**（40→45），**放宽候选再 +5pp**（45→50），两者独立可叠加。
- 换 hybrid 的代价：召回块从 ~200 字膨胀到 ~880 字（约 4 倍 token）。**这不是免费提升**，需按预算取舍。

---

## 4. 天花板分解：50% 离 80% 还差的 30pp 卡在哪

对 `hybrid 放宽窗` 仍未召回的 6 题逐题看，**全部是同一类问题：事实在记忆里、节点没被捞进块**（不是蒸馏丢失）：

| 题 | 要求事实 | 块里缺什么 | 语义鸿沟 |
| --- | --- | --- | --- |
| CASE-003/d15、d45 | 姓名沈知夏、**24岁** | 名字在，**"24岁"整条缺失** | 「多大」↔「24」零字面桥 |
| CASE-006/d15、d45 | 准备久坐垫腰的**小枕头**、吃食不要芹菜 | 芹菜在，**"垫腰小枕头"缺失** | 「准备吃的和路上用的」↔「垫小枕头」 |
| CASE-007/d15 | 在苏州做**夜间在线客服** | 记忆里有，词法排序没排进 | 「做什么工作」↔「夜间客服」 |
| CASE-001/d03 | 欠**三件**、已讲**一件** | 记忆有"欠三件…先来一件"，**算数量关系** | 需要"3件-1件=还剩2件"的推理 |

**结论：这 6 题没有一题是排序能救的。** 要么需要语义/向量召回（前三类），要么需要 LLM 在块上做数量推理（CASE-001）。

另有 4 题是**真蒸馏丢失**（记忆里压根没有）：CASE-003/d03、CASE-004/d03、NEW-002/d00、NEW-002/d03 —— 这些 P0 无论怎么改都没用，属于蒸馏/存储层（见上一轮报告根因 A）。

---

## 5. 结论

1. **P0 有效但封顶**：混合词法召回把 40% 提到 50%，是**真实的、可复现的 +10pp**，但它是靠"多捞节点 + 更宽候选"换来的 token 代价。
2. **真正的瓶颈不是排序，是语义鸿沟**：80% 的天花板里，有 30pp 因为查询用词与记忆用词毫无字面交集而捞不到。词法再花哨也跨不过"多大→24"。
3. **所以原报告 §7 的优先级要改**：把"P1 查询扩展/向量"提到 P0 之上。**向量或同义扩展才是主力**，混合词法只是过渡方案。

---

## 6. 复现

```bash
cd dsh-memory

# 生成候选（事实级探针，含 block 与 memBlob）
node bench/probe-p0-factlevel.mjs --persona P01 --limit 30 --retain-tokens 800 \
  --strategy hybrid --recall-topk 20 --recall-budget 4000 --min-dice 0.05 --out bench/p0-fl-hyb-wide

# 判官评分（读 bench/.env.local，不打印密钥）
node bench/judge-p0.mjs --in bench/p0-fl-hyb-wide/factlevel-P01.json --out bench/judge-hybwide.json

# 天花板：对全部记忆节点判一次
node bench/probe-p0-factlevel.mjs --persona P01 --limit 30 --retain-tokens 800 \
  --strategy bm25 --out bench/p0-fl-base
node bench/judge-p0.mjs --in bench/p0-fl-base/factlevel-P01.json --field memBlob --out bench/judge-mem.json

# 回归
node --test test/*.test.js
```

---

## 7. 诚实边界

1. **判官本身是模型，有主观性**：temperature=0 且只给 required 清单，但"能否读出"仍有边界模糊。逐题人工抽验过 6 例，方向正确。判官是"语义可得的上界估计"，比词法可靠，但不是真理。
2. **只跑 P01 单人物 30 题**，不是全集 714。P01 是六人物中最琐碎的一个。
3. **hybrid 宽窗的 50% 用了更大的 budget（4000 vs 1200）**：这是"多花钱换召回"，不能简单说"白赚 10pp"。生产要权衡 token。
4. **默认策略仍是 bm25**：我没有把 hybrid 设为默认——因为它的收益高度依赖预算，且必须先在更多人物上验证不回归。要启用需显式 `strategy:"hybrid"`。

---

## 8. 遗留项已复核：上一轮「llm 蒸馏 = 0%」确认是词法假象

**已复核完成，结论更正：llm 蒸馏不是 0%，是 20%。**

做法：给 `cmb-llm.mjs` 加了块落盘（`rows[].block` + `question`），重跑 llm 蒸馏（317 调用 / 295 成功 / 0 失败 / 1095s），再用本轮的 LLM 判官对**同一批块**打分：

| 蒸馏策略 | 旧词法 `viaRecall` | **判官口径（真实）** |
| --- | --- | --- |
| rules（抽取式） | 8/20 = 40% | **8/20 = 40%** |
| llm（生成式） | **0/20 = 0%** | **4/20 = 20%** |

- **`llm = 0%` 确系词法假象**：llm 产出的是改写摘要，`viaRecall`（引文精确匹配）必然判 0，实际语义可得 20%。
- **方向不变、幅度要改**：rules 仍优于 llm（40% vs 20%），但差距是 **2 倍，不是"有 vs 无"**。上一轮 [REPORT-LLM-DISTILL.md](REPORT-LLM-DISTILL.md) 的"推翻"结论在方向上仍成立，但"0%"这个数字不得再对外引用。

**方法论教训（本轮最大产出）**：凡是对**改写文本**做评测，任何词法代理指标（引文匹配/子串/bigram）都会系统性低估。要么用语义判官，要么先证明文本未被改写。此前三份报告里所有基于 `viaRecall` 的数字都应按这个尺度打折理解。

---

## 9. 产物清单

| 文件 | 说明 |
| --- | --- |
| [lib/recall.js](../../lib/recall.js) | 新增 hybrid 召回（unigrams/dice/lcs/hybridRank） |
| [bench/probe-p0-factlevel.mjs](probe-p0-factlevel.mjs) | 事实级探针：生成 block + memBlob + 覆盖率 |
| [bench/judge-p0.mjs](judge-p0.mjs) | LLM 判官（语义可得性打分） |
| [bench/probe-p0-diagnose.mjs](probe-p0-diagnose.mjs) | 早期分层诊断（A蒸馏/B召回失配） |
| `bench/judge-base.json` | 基线判官结果（40%） |
| `bench/judge-hybwide.json` | hybrid 宽窗判官结果（50%） |
| `bench/judge-mem.json` | 记忆天花板判官结果（80%） |
