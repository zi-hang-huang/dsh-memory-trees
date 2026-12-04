# 记忆分区（Partition）实施方案

> 状态：**阶段 1 + 2 + 3 + 4 + 5 全部实现并验证**（793 项测试全绿，端到端探针 26/26）

## 阶段 5：长期记忆页面按区一页（v16）✅ 已实现

> 用户原话：「长期记忆页面感觉现在界面还没跟上，能不能每个记忆区做一页？」

**为什么单独一阶段**：阶段 1–4 把隔离做到了召回层，但 LTM 页面仍是「一锅端」的全库视图——用户在界面上完全看不出记录属于哪个区，也就无法核对隔离是否真的生效。**能验证的隔离才是隔离。**

**做了什么**

| 位置 | 改动 |
|---|---|
| `lib/ltm-view.js` `buildLtmView` | 新增 `options.partition`：指定则只保留该区记录；缺省保持全库（与 v15 逐字节一致）。归属判定**复用 `partitionOf()`**，不另写一套 |
| `lib/ltm-view.js` 返回值 | 新增 `partition: { scope, known, entry, list, orphans, allTotal, defaultName }`；`list` 里每区带 `count`（按全库统计，不受当前页收窄影响） |
| `lib/ltm-view.js` `GET /data.json` | 接受 `?partition=区名` |
| `lib/ltm-view.js` 页面 | 顶部标签栏 `#ptabs`（每区一个标签 + 「全部」）、区信息头 `.phead`；切换走 `pushState`，地址可收藏/刷新/后退 |
| 根路由 | 同时接受 `/?...`（原先只判 `url === "/"`，带查询串会 404 白屏） |

**三条刻意的设计取舍**

1. **「全部」标签保留**：分区一旦开启，用户仍需要跨区总览来核对「默认区 1214 条 + 小空间 0 条」这类分布。只有分页、没有总览，反而更难发现记录被写错区。
2. **区信息头必须写可见性说明**：私有区看不到默认区那一千多条老记忆，这是 v15 双向隔离的既定代价。界面上不写明，用户第一反应是「我的记忆丢了」。
3. **未知区/孤儿区必须显形**：指定一个配置里不存在的区 ⇒ 空结果 + `known:false` + 红框；记录上带着已删区名 ⇒ 标签栏末尾「孤儿」标签。孤儿记录对任何会话都不可见，藏起来等于让用户永久丢记忆。

**测试**：`test/ltm-view.test.js` 新增 8 项（全库默认行为、默认区含无字段老记录、私有区只见自己、标签计数不受 scope 影响、未知区 known:false、孤儿区列出、HTTP 路由收窄、深链 200）。
> 目标：长期记忆按「区」隔离存储与召回，每个会话可选自己的记忆区，区之间可设可见性
> 前置调研：DSH 槽位机制、会话作用域、召回链路均已核实（见文末「调研依据」）
> 决策：用户 2026-12 拍板，两个决策点均选方案 A（见 §6）

---

## 0. 实现现状（已完成部分）

| 文件 | 改动 | 状态 |
|---|---|---|
| `lib/partition.js` | **新增** 20 个导出：分区判定/配置读写/会话映射 + 阶段2 的 `addPartition`、`updatePartition`、`removePartition`、`countByPartition`、`partitionSummaries` | ✅ |
| `lib/ltm-domain.js:78` | `buildLtmRecordSchema` 增加 `partition: z.string().nullable().optional()` | ✅ |
| `lib/ltm-domain.js:185` | `checkLtmRecordShape` 增加 partition 类型校验 | ✅ |
| `lib/promote.js:201` | `toLtmRecord` 写入 `partition` 字段 | ✅ |
| `lib/promote.js:637` | `pivotIdFor(work, partition)` 支持分区前缀，默认区 id 不变 | ✅ |
| `lib/promote.js` | `applyWorkPivots` 按 (work, partition) 分组 | ✅ |
| `lib/promote.js` | subject 覆盖增加 `samePartition` 约束 | ✅ |
| `lib/promote.js` | `applyWorkSplit` 按分区收窄 | ✅ |
| `lib/ltm-store.js:42` | `readSearchableRecords(table, filter)` 可选过滤器 | ✅ |
| `lib/conflict.js:104` | `findConflictCandidates` 支持 `options.visible` | ✅ |
| `lib/index.js` | `partitionsEnabled` / `defaultPartition` 两个配置项 | ✅ |
| `lib/index.js:1822` | `appendRecall` 按会话分区构造过滤器 | ✅ |
| `lib/index.js` | **阶段2**：`partitionsView()`、`updatePartitionsOp()`、`migrateRecordsToPartition()` | ✅ |
| `lib/index.js` | **阶段3**：`sessionPartitionView()`、`setSessionPartitionOp()` | ✅ |
| `lib/ltm-view.js` | **阶段2**：`GET /partitions.get`、`POST /partitions.update` | ✅ |
| `lib/ltm-view.js` | **阶段3**：`GET /session-partition.get`、`POST /session-partition.set` | ✅ |
| `src/client/PartitionManager.tsx` | **新增** 设置页「记忆分区」栏 | ✅ |
| `src/client/PartitionPicker.tsx` | **新增** 输入框左侧「记忆区」选择控件 | ✅ |
| `src/client/SettingsPage.tsx` | 挂载 `<PartitionManager />` | ✅ |
| `src/client/index.tsx` | 注册 `conversation.input.left` 槽位 | ✅ |
| `test/partition.test.js` | 35 项纯逻辑测试 | ✅ |
| `test/partition-isolation.test.js` | 10 项边界隔离测试 | ✅ |
| `test/partition-manage.test.js` | 30 项管理逻辑测试 | ✅ |
| `test/partition-routes.test.js` | 13 项管理路由测试 | ✅ |
| `test/session-partition-routes.test.js` | **阶段3** 12 项会话路由测试 | ✅ |
| `test/live-fields-consistency.test.js` | **交付后修复** 5 项 LIVE_FIELDS 一致性静态检查 | ✅ |

**验证数字（实测）**：
- 全量测试 **755 项 / 754 通过 / 0 失败 / 1 跳过**
- 阶段1+4 探针：真实 zod schema **不剔除** `partition`（这是最大隐患，见 D1）
- 阶段1+4 探针：1211 条老记录在默认区下 **1007 条可召回全部可见**，零丢失
- 阶段2 探针：真实 1211 条记录跑完整增删改链路 **22/22**，删除时记录真的被搬走、总数不变
- 阶段3 探针：真实 1212 条记录 **26/26**，两会话独立、切换不动记录、删区自动退回
- 部署冒烟：阶段2 **15/15**、阶段3 **13/13**

**全部阶段已完成。** 分区归属可在设置页管理（阶段2），也可在输入框左侧按会话选择（阶段3）。

---

## 1. 需求确认

来自原始需求，拆成四条可验收的行为：

| # | 需求 | 验收标准 |
|---|---|---|
| R1 | 新开会话时可选择记忆区（默认/工作/论文…） | 输入框下方出现分区选择控件，选中的区在当前会话内保持 |
| R2 | 记忆按区存储 | 同一事实在「工作区」保存后，切到「论文区」的新会话召不回 |
| R3 | 区可见性可配 | 私有区：只有本区会话能召回；公开区：其他区会话也能召回 |
| R4 | 会话可设记忆来源 | 会话能选择「只本区」或「本区 + 其他公开区」 |

**R1 的形态已定**：控件挂在输入框下方 `conversation.input.left`，与模型选择器并排，每会话独立。

---

## 2. 核心设计决策

### D1：分区字段用「可选 + 默认区兜底」，不做数据迁移

**实测**（`~/.dsh/storages/dsh_memory.json`，2026-12 读取）：

| 事实 | 数值 |
|---|---|
| records 表条目总数 | **1210** |
| 有 `partition` 字段的 | **0** |
| **可召回条数**（`isSearchable` 放行） | **1006** |
| 不可召回 | **204**（archived 103 + superseded 101，有重叠） |
| `kind` 分布 | decision 993 / work-summary 207 / task 9 |
| 其中 `work-summary` 可召回的枢轴 | 113 |
| `supersededAt` 非空 | **101** |
| `zone` 字段取值 | 全部为 `recall`（单一值） |

> **注意口径**：`isSearchable`（`promote.js:289`）只过滤 `archived` / `forgottenAt` / `supersededAt` **三个字段，不过滤 `work-summary`**。所以 207 个枢轴里有 113 个是"可召回"的。写统计或做 UI 时不要假设"枢轴不进召回"，那会算错 113 条。

`zone` 是存储层级（`recall` 长期层 / `volatile` 短期层，见 `ltm-domain.js:53` 的 `z.literal("recall")` 校验），**不是业务分区**，与本次新增的 `partition` 是正交的两个维度，不冲突。

现有 1210 条记录全部没有 `partition` 字段。**不迁移**，读取时统一兜底：

```js
const partitionOf = (record) => record?.partition ?? "default";
```

理由：
- 迁移需要全表重写 1210 条，有写入失败风险，且没有任何收益
- 兜底逻辑只有一行，成本可忽略
- 老记录天然归入「默认区」，符合直觉

**注意**：`ltm-domain.js:156` 有严格的 zone 校验（`record.zone !== "recall"` 直接返回错误）。**更关键的是**：`buildLtmRecordSchema` 返回的是普通 `z.object({...})`，全文没有 `.passthrough()`——zod 会**剔除未知字段**。这意味着如果只给记录加 `partition` 而不改 schema，字段会在写入时被静默丢弃，分区功能完全失效且不报错。

因此**阶段 1 的第一个动作必须是**：在 `buildLtmRecordSchema`（`lib/ltm-domain.js:51`）中显式声明

```js
partition: z.string().optional(),
```

这与 v8 的 `work`/`pivotId`、v11 的 `subjectSource` 是同一套做法——注释里已写明「Optional + nullable so pre-v8 records still validate on reopen — no version bump / no migration」。**无需升版本号、无需迁移。**

同时该文件 31-36 行注释给出明确约束：

> 「if you add a field there, add it here or the store will reject the record on reopen (`invalid-record`)」

即 `promote.js` 的 `toLtmRecord` 与 `ltm-domain.js` 的 schema 必须**成对修改**，漏掉任何一边都会导致重启后记录读不出来。

**还有第三处**：同文件 `checkLtmRecordShape`（`lib/ltm-domain.js:153`）是逐字段的手写校验，也要求成对更新。它现有的写法可直接照抄 v11 的 `subjectSource` 分支（163-165 行）：

```js
// v11 的现成写法，partition 照抄即可
if (!(record.partition === undefined || record.partition === null || typeof record.partition === "string")) {
  return "record.partition must be string|null";
}
```

**三处必须一起改**：`toLtmRecord`（`promote.js:201`）、`buildLtmRecordSchema`（`ltm-domain.js:51`）、`checkLtmRecordShape`（`ltm-domain.js:153`）。

### D2：过滤收在 `readSearchableRecords` 一层，而不是散在各调用点

`lib/ltm-store.js:42` 是**所有召回路径的唯一入口**（召回、`getRecords`、冲突候选都从这里来）。在这里加一个可选参数，比在每个调用点重复过滤更安全：

```js
export function readSearchableRecords(table, filter) {
  const records = readAllRecords(table).filter((record) => isSearchable(record));
  return typeof filter === "function" ? records.filter(filter) : records;
}
```

不传 `filter` 时行为与现在**完全一致**——这是向后兼容的关键，现有 553 项测试不受影响。

### D3：可见性用「声明式白名单」，不用「订阅关系」

分区之间不是双向关系。用最简单的模型：

```js
{
  id: "work",
  name: "工作",
  visibility: "private"   // private | public
}
```

召回时的可见集合 = 本区 + 所有 `visibility === "public"` 的区。不引入「A 订阅 B」这类有向边，避免出现循环可见和权限推理。

### D4：会话绑定用独立落盘，不用宿主 projection

调研发现模型选择器读的是宿主 `projections.faceOf('modelSelection')`，那是宿主内置概念，第三方插件拿不到。我们用自己的存储：

```
sessions.json → { "<sessionId>": { "partition": "work", "source": "own+public" } }
```

复用 `conflict-observe-store.js` 已验证的原子写盘模式（tmp 文件 + rename），不重新造轮子。

---

## 3. 改动清单（按阶段，每阶段可独立验证）

### 阶段 1：数据层与过滤（无 UI，纯后端）

**改动文件：**

| 文件 | 改动 | 行数估算 |
|---|---|---|
| `lib/partition.js` | **新增**：分区配置读写、`partitionOf`、`visiblePartitionsFor` | ~120 |
| `lib/ltm-domain.js:51` | `buildLtmRecordSchema` 增加 `partition: z.string().optional()` | +1 |
| `lib/ltm-domain.js:153` | `checkLtmRecordShape` 增加 partition 类型校验 | +3 |
| `lib/promote.js:201` | `toLtmRecord` 增加 `partition` 字段传递 | +2 |
| `lib/ltm-store.js:42` | `readSearchableRecords` 加可选 `filter` 参数 | +3 |
| `lib/index.js:1795` | `appendRecall` 里按当前会话分区构造 filter | ~15 |
| `lib/index.js` | Config 增加 `partitionsEnabled` 开关 | +3 |

> **注意**：前三个文件必须同一次提交，漏改任何一个都会导致记录写入被丢弃或重启后读取失败。

**关键实现点：**

1. `lib/index.js:1795` 处：
```js
const partition = resolveSessionPartition(agent?.session?.id);
const records = readSearchableRecords(ltmTable, (r) => isVisible(r, partition));
```

2. `agent?.session?.id` 已验证可用（同文件 848、855 行已在用）。

3. 分区配置存哪：`partitions.json`，与 `sessions.json` 同目录，走已有的 storage 路径解析。

**验证：**
- 现有 650 项测试全绿（不传 filter 时行为不变）
- 新增单测：`readSearchableRecords(table)` 与 `readSearchableRecords(table, () => true)` 结果相同
- 新增单测：两条记录分属不同区，filter 只放行一个
- **新增单测：带 `partition` 字段的记录能通过 `ltm-domain.js` 的 schema 校验**（该文件 156 行有严格 zone 校验，需确认未知字段不被拒绝）

**回滚：** `partitionsEnabled = false`（默认关闭），完全回到现状。

---

### 阶段 2：分区管理与设置页 ✅ 已实现

**改动文件（实际）：**

| 文件 | 改动 |
|---|---|
| `lib/partition.js` | `addPartition` / `updatePartition` / `removePartition` / `countByPartition` / `partitionSummaries`（纯函数，返回 `{ok, config, reason}`） |
| `lib/index.js` | `partitionsView()`、`updatePartitionsOp()`、`migrateRecordsToPartition()` |
| `lib/ltm-view.js` | `GET /partitions.get`、`POST /partitions.update` |
| `src/client/PartitionManager.tsx` | **新增**，设置页「记忆分区」栏 |
| `src/client/SettingsPage.tsx` | 挂载 `<PartitionManager />` |

**实际 UI 形态（比原设计多了三处）：**

```
记忆分区
┌──────────────────────────────────────────────┐
│ 启用分区隔离                          [已关闭] │
├──────────────────────────────────────────────┤
│ 默认 [默认] [公开]     1211 条记录  [编辑][删除]│
│ 工作        [私有]        3 条记录  [编辑][删除]│
│ 已删除区（已不存在的区）              1 条     │  ← 新增：孤儿行
│   这些记忆对任何会话都不可见…                   │
├──────────────────────────────────────────────┤
│ [新分区名…] □私有              [新建分区]      │
└──────────────────────────────────────────────┘
```

**相对原设计的三处补充（都是实现时发现的真实问题）：**

1. **孤儿行**：原设计只列配置里的区。但记录上的 `partition` 可能指向一个已不存在的区（手改配置、或删除时没迁移），那些记录对任何会话都不可见。不列出来等于让用户永久丢记忆。
2. **删除确认面板**：原设计只说「迁移到默认区，或拒绝删除」。实际做成「拒绝 + 让用户在下拉里选迁移目标」，因为静默搬运会让用户困惑。
3. **先搬记录再写配置**：原设计没写顺序。反了会产生孤儿。

**约束（全部已实现并有测试）：**
- 「默认区」不可删除、不可设为私有、**连改名都拒绝**（名字是 `partitionOf` 的兜底值）
- 分区 id 创建后不可改（改名只改 `name`），`active` 跟随改名
- 删除分区时区内有记录必须给 `migrateTo`，否则拒绝并回传条数

**验证：** 30 项管理逻辑测试 + 13 项路由测试 + 22 项真实数据端到端探针 + 15 项部署冒烟。

**回滚：** 设置页入口随 `partitionsEnabled` 隐藏（开关在组件顶部，关闭时召回行为与 v13 一致）。

**⚠ 交付后发现的缺陷（已修）：开关点了报 `no live fields in patch`**

`partitionsEnabled` 和 `defaultPartition` 有 schema 定义、有设置页开关、有后端 `enable` 分支，**唯独没进 `LIVE_FIELDS`**。而 `settingsFace.update` 只转发名单里的键，patch 里只有 `partitionsEnabled` 一个键且不在名单 ⇒ `live` 是空对象 ⇒ 抛错。**这个开关在真实环境里从未生效过。**

为什么测试没抓到：13 项路由测试注入的是测试自建的 `updatePartitions` 桩，`settingsFace` 那一层根本没被走到。**这是 mock 绕过真实依赖的典型盲区**——桩永远返回成功，被绕过的注册层永远不被检查。

修法：两个字段加进 `LIVE_FIELDS`（它们本来就该在——开关决定下一次召回走不走过滤器，改 YAML 重启才能生效的话「灰度开启」就没意义了）。

新增 `test/live-fields-consistency.test.js`（5 项静态检查）钉住：`settingsFace.update` 用到的键必须在 `LIVE_FIELDS` 里；每个 `LIVE_FIELD` 必须在 `ConfigSchema` 里有定义。已反向验证（摘掉字段后 2 项变红）。

> **教训**：凡是「有 schema、有 UI、有后端调用，但要在某个注册名单里挂个号」的配置项，都该有一条静态一致性测试。逻辑测试覆盖不到这类遗漏，因为它们错的是注册层，不是逻辑层。

---

### 阶段 3：会话级选择控件（R1）✅ 已实现

**改动文件（实际）：**

| 文件 | 改动 |
|---|---|
| `src/client/PartitionPicker.tsx` | **新增**，输入框左侧的「记忆区」控件 |
| `src/client/index.tsx` | `apply` 里注册 `conversation.input.left` |
| `lib/index.js` | `sessionPartitionView()`、`setSessionPartitionOp()` |
| `lib/ltm-view.js` | `GET /session-partition.get`、`POST /session-partition.set` |
| `lib/partition.js` | **修缺陷**：`sessionPartition()` 新增可选 `config` 参数，校验分区存在性 |

**槽位（已从宿主 asar 核实）：**

```js
// conversation.input.left 的契约，从 app.asar 里读到的原文：
'conversation.input.left': { kind: 'list', scope: 'session' }
```

注册写法（照 dsh-meme 的可用实现）：

```js
ctx.slots.inject("conversation.input.left", () =>
  ctx.slots.register(
    { name: "conversation.input.left", id: "dsh-memory-partition", order: 40, label: "记忆区" },
    (props) => React.createElement(PartitionPicker, props),
  ),
);
```

**控件形态（实际）：**

```
输入框左侧：  [📁 工作 ▾]
                 ↓ 点击
        ┌────────────────────────┐
        │ 本会话的记忆区          │
        │ ✓ 默认        1212 条   │
        │   工作            3 条  │ 私有
        │   论文            0 条（空）│
        └────────────────────────┘
```

**实现时发现的两个坑（都已处理）：**

1. **组件必须在 render 回调外提前创建**。回调里 `React.createElement(makeComponent())` 每次产生新组件类型 ⇒ React 卸载重挂整棵子树。dsh-meme 的注释记录了实测数据：流式输出时每秒重建 20+ 次，每次唤醒宿主里的全量 MutationObserver。产物里已验证「定义次数 = 1、回调内无新建组件」。
2. **`visiblePartitionsFor` 返回 Set**，直接塞进 JSON 会变成 `{}`。必须转数组。这个 bug 纯逻辑测试看不见（Set 本身对），只有走 HTTP 才暴露。

**顺带修掉的真实缺陷（阶段1 遗留）：**

`sessionPartition()` 的注释写着「会话记的区可能已经被删掉了 —— 此时退回默认区」，但代码**只做了名字规范化，没校验存在性**。删掉一个区后，指向它的会话会一直过滤到不存在的区 ⇒ 召回永远空集，**不会自愈**，用户只看到「记忆突然不好使了」却没有任何报错。

修法：新增可选 `config` 参数，传入时校验存在性。真实召回链路（`index.js` 每步 pre-step）和控件读侧都已传入。不传时保持旧行为，向后兼容。

**验证：**
- 12 项路由测试（含「切换不动记录」「切不存在区被拒且映射不变」「两会话独立」）
- 3 项缺陷回归测试
- 端到端探针 26/26（真实 1212 条记录：两会话独立、可见性、记录逐字节未变、落盘、重启恢复、删区自动退回、容量 2000 淘汰最旧）
- 部署冒烟 13/13

**回滚：** 不注册槽位即可，控件消失。或关掉 `partitionsEnabled` —— 控件自己 `return null`。

---

### 阶段 4：边界隔离（R2/R3 的真正落地，**风险最高**）

这一步不写新功能，但**不做的话前三个阶段是假隔离**。

**三处必须按分区收窄：**

| 位置 | 现状 | 风险 |
|---|---|---|
| `lib/conflict-runner.js:107` | `listRecords()` 取全表做候选池 | 论文区的新记录会把工作区的旧值标成 superseded |
| `lib/promote.js:613` `pivotIdFor(work)` | 枢轴 id 只由 work 名决定 | 两个区同名工作被合成一个枢轴，记忆串区 |
| `lib/subject.js` 覆盖判定 | subject 全局唯一 | 跨区同名 subject 互相覆盖 |

**修法：**

1. **冲突候选池**：`listRecords()` 结果先按可见分区过滤
```js
const existing = listRecords().filter(
  (r) => !incomingIds.has(r?.id) && isVisible(r, currentPartition),
);
```

2. **枢轴 id**：把分区纳入哈希输入
```js
export function pivotIdFor(work, partition = "default") {
  return hash(`${partition}\u0000${work}`);   // 分区不同 → 枢轴不同
}
```
这是**破坏性变更**：已有枢轴 id 会变。需要决定是否做一次性迁移，或者对老枢轴保持原 id、只对新建枢轴带分区。**这一点需要你拍板**（见第 6 节）。

3. **subject 覆盖**：supersede 判定时要求 `partition` 相同，否则不覆盖。

**验证：**
- 造数据：工作区写「会议在 A203」，论文区写「会议在 B301」，两区互不影响
- 冲突检测开启时，跨区记录不被判为冲突
- 同区改口仍正常 supersede（回归测试，不能破坏 v10 能力）

---

## 4. 数据结构

### partitions.json
```json
{
  "version": 1,
  "partitions": [
    { "id": "default", "name": "默认", "visibility": "public", "locked": true },
    { "id": "work",    "name": "工作", "visibility": "private" },
    { "id": "paper",   "name": "论文", "visibility": "public" }
  ]
}
```

### sessions.json
```json
{
  "version": 1,
  "sessions": {
    "sess-abc123": { "partition": "work", "source": "own+public", "updatedAt": 1690000000000 }
  }
}
```

### LTM 记录（新增一个可选字段）
```json
{
  "id": "...", "title": "...", "body": "...",
  "partition": "work",        // 新增，可选；缺省视为 "default"
  ...其余字段不变
}
```

---

## 5. 测试计划

| 类型 | 内容 | 预计数量 |
|---|---|---|
| 单元 | `partitionOf` 兜底、`visiblePartitionsFor` 组合、`readSearchableRecords` 兼容性 | ~18 |
| 单元 | 分区 CRUD 与校验（删默认区、改 id、删有记录区） | ~12 |
| 集成 | 召回按区隔离、公开区跨区可见、私有区不可见 | ~10 |
| 集成 | 冲突检测不跨区、subject 不跨区覆盖、同区改口仍生效 | ~12 |
| 回归 | 现有全量测试全绿 | **650（实测 649 通过 / 0 失败 / 1 跳过）** |

**基线数字（2026-12 实测，`node --test test/*.test.js`）**：650 项，649 通过，0 失败，1 跳过，耗时 3.7s。改动后的回归标准是这 650 项零失败。

**关键回归项**（必须显式验证，防止「修分区弄坏老功能」）：
- 关闭 `partitionsEnabled` 时，召回结果与当前版本逐字节一致
- 同区改口（v10 能力）不受影响
- 1210 条老记录在默认区下全部可见
- 现有 101 条已 superseded 记录的 `supersededAt` 状态不被分区逻辑改写

---

## 6. 已拍板的两个决策（用户 2026-12 确认：两项均选 A）

### ① 枢轴 id 不做破坏性迁移 → **A：老枢轴保留原 id，新枢轴带分区前缀**

实现方式：

```js
// 老枢轴（无 partition 字段或为 default 区）保持原 id，一个字符都不动
// 新枢轴（非默认区）用 `partition:<区名>/<work>` 前缀
function pivotIdFor(work, partition) {
  const p = partitionOf({ partition });
  return p === "default" ? work : `partition:${p}/${work}`;
}
```

兼容分支只有这一处。读取老枢轴时按原 id 命中，不做任何重写，因此**零迁移风险**。

### ② 默认区永远公开，不可设为私有 → **A：不能**

设置页对默认区禁用「可见性」开关并给出说明文案。理由不变：1210 条老记录全部落在默认区，若默认区可私有，任何非默认区会话都会看到记忆「消失」。

**另加一条硬约束**（实施时落地）：`DEFAULT_PARTITION = "default"` 是保留名，用户不能创建同名分区，也不能删除或重命名默认区。

---

## 7. 工作量与顺序

```
阶段 1 数据层与过滤   ███░░░░░░░  可独立交付，默认关闭，零风险
阶段 2 设置页管理     ████░░░░░░  依赖 1
阶段 3 会话选择控件   █████░░░░░  依赖 1、2，本阶段才有可见效果
阶段 4 边界隔离       ████████░░  依赖全部，风险最高，必须与 1 同期规划
```

**建议节奏**：阶段 1 + 阶段 4 一起做（边界隔离不跟上就是假隔离），然后 2、3 补 UI。

---

## 8. 调研依据（本轮核实的事实）

| 结论 | 证据 |
|---|---|
| 输入框下方控件是可插拔槽位 | `dsh-client-ui-conversation/src/client/contract/slots.ts`：`conversation.input.left` / `.right` 为 `kind: 'list'`, `scope: 'session'` |
| 槽位支持会话作用域 | 同上；`conversation.input.model` 为 `kind: 'single'`, `scope: 'session'` |
| 插件可注入 sessions 服务 | `lib/client.js:1191` 注释：其他插件 `inject = ["slots","sessions","locale","modules"]` |
| sessions 提供所需接口 | `dsh-api-session-controller/src/client/sessions/service.ts:509/558/531`：`scope(id)` / `binding(id)` / `scopeOf(ctx)` |
| 模型选择器的会话隔离机制 | `dsh-client-ui-model-selection/src/client/service.ts:81`：`binding.session.projections.faceOf('modelSelection')`（宿主内置，插件不可用） |
| 召回唯一过滤点 | `lib/ltm-store.js:42` `readSearchableRecords`，被 `lib/index.js:1795`、`:2011` 调用 |
| **schema 会剔除未知字段** | `lib/ltm-domain.js:51` 返回裸 `z.object({...})`，全文无 `.passthrough()`；31-36 行注释要求 schema 与 `toLtmRecord` 成对修改 |
| **真实记录数 1210** | 读 `~/.dsh/storages/dsh_memory.json` 的 `tables.records`，实测 1210 条，0 条有 partition 字段 |
| **测试基线 650** | `node --test test/*.test.js` 实测 650 项 / 649 通过 / 0 失败 / 1 跳过 |
| `zone` 不是业务分区 | `ltm-domain.js:53` `z.literal("recall")`，全部 1210 条均为 `recall`；与 partition 正交 |
| pre-step 可拿到会话 id | `lib/index.js:848/855` 已使用 `agent?.session?.id` |
| 冲突候选池取全表 | `lib/conflict-runner.js:107` `listRecords()` |
| 枢轴 id 仅由 work 名决定 | `lib/promote.js:613` `pivotIdFor(work)` |
