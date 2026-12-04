# CHANGELOG

本文件记录 dsh-memory 的功能变更与修复。格式参考 Keep a Changelog，日期为本地时间。

## [1.0.0] - 2026-12-04

### Docs — `ltmMaxNodes` / `ltmMaxTokens` 默认值纠正 + 补「超限会怎样」

> 用户问：「超过 5000 条会怎么样」——查代码才发现 README 的默认值一直是错的。

- **纠正默认值**：README 配置表里 `ltmMaxNodes` / `ltmMaxTokens` 写的是 `500 / 200000`，但代码 schema（`lib/*.js` L436/L438）与 `cordis.patch.yml` 实际都是 **`5000 / 700000`**。文档双重过时（旧默认 + 从未随代码上调），一并对齐。
- **补淘汰语义**（README 新增「超限会怎样」小节）：写满上限**不报错、不丢数据**。`mergeLtm` 之后的淘汰 pass 在活跃条数 > `ltmMaxNodes` **或** 活跃 token > `ltmMaxTokens`（任一超线）时，从 `weight` 最低 → `born` 最老 → `id` 兜底的**确定顺序**开始打 `archived = true`，移出活跃区，直到两个指标都回线下。
- **讲清三个易踩点**：① 归档 ≠ 删除（留在 `records` 作审计，不占预算、不进召回）；② `pinned` / `frozen` 免疫淘汰，极端全保护时**合法超限不强行删**——代价是 `frozen` 的错记录改不掉也删不掉；③ `supersededAt` 非空的墓碑记录不占预算，改口覆盖不会因旧版本堆积提前触发淘汰。
- **实现对照**：淘汰逻辑在 `lib/promote.js` 的 `mergeLtm`（L604-632）。

### Changed — 「整理全部记忆」改成一次点完（v17）

> 用户反馈：「这个『整理全部记忆』现在好像是点一次整理6条，1000多条要点100多次，怎么快点呢」

**先纠正一个数**：不是 6 条，也不是 100 多次。真实库是 **276 个 work 分组**，旧实现一次最多分析 **40 组**，所以全量覆盖要 **7 次「分析→确认」**（每次两次点击）。慢的是**要反复点**，不是每点一次做得少。

- **根因**：`organizeAllWorks` 一次模型调用只处理 `MAX_WORKS = 40` 组，且不循环——剩下 236 组每次都被丢掉。每点一次就重新发一遍同样的指令，只换了 40 组进去。
- **改法**：新增 `lib/organize-job.js`，与「整理旧记录标题」同一个范式——点一次 → 后台**分批跑完全部分组**（立刻返回，不卡页面）→ 页面轮询进度「第 n/N 批，已分析 x/共 y 组」→ 跑完给**一份完整合并方案** → 确认后一次写盘。
- **确认这一步保留**：合并只改 `work` 字段，旧名字**不留档**，合错了撤不回来（`applyWorkNames` 只覆盖、不备份）。所以做成「点一次拿全量方案」而不是「全自动写」——省掉的是重复点击，不是省掉你的审核。
- **逐行可跳过**：方案列表每行加「✗ 跳过这组」，不想合的单独剔掉，不用整份放弃。
- **跨批规范名对齐**：分批后，第 2 批不知道第 1 批已经定了「LTM观察台账」，会自己造个近义词导致漏合并。所以每批都把**已定下的规范名**喂回去（`buildWorkMergeInstruction({ canonicalNames })`），要求一字不改照抄。这样分批跑的结果与原来单次跑等价。
- **可中止**：按钮在运行中变成「⏹ 中止分析」，当前批跑完就停，**已分析的批次保留**并给出部分方案——不是白跑。
- **刷新能接续**：进度存在宿主里，刷新页面会接着显示「第 4/12 批」，不会显示空白让人以为白跑了。
- **失败不伪装**：某批失败计入 `errors` 并留原因，其余批继续；全部批都失败时 `phase=error`，**不会**显示成「没有需要合并的」。
- **新配置项 `ltmOrganizeBatch`**（默认 40，可在设置页「记忆」栏热改）：只决定一次分析请求覆盖多少组，即跑几轮模型；**不影响你要点几次**——那已经固定是 1 次了。
- 实现位置：`lib/organize-job.js`（`createOrganizeJob` / `buildMergePlan` / `chunkWorks`）、`lib/index.js`（`getOrganizeJob` / `startOrganizeSweep` / `organizeStatusView`）、`lib/ltm-view.js`（`/organize.start|status|stop` 路由 + 页面进度与方案渲染）、`lib/work-name.js`（`canonicalNames`）。
- **测试**：新增 `test/organize-job.test.js`（13 项，覆盖分批完整性、start 先返回、跨批规范名对齐、中止保留已分析、失败计数与 error 判定、重复 start、listWorks 抛错）。全量 805 项通过、0 失败。真实 276 组数据实测：7 批、覆盖 276/276。

### Added — shadow 观察台账可折叠（v16.1）

> 用户反馈：「这个 shadow 怎么折叠啊」——原先是全展开的，几十条台账会把下面的 work 分组挤到屏幕外。

- **标题可点**：标题左侧加 `▸ / ▾` 箭头，点一下收起/展开整块台账。**默认收起**——这块一天也就看一两次，默认摊开等于每次进页面都要先滚过它。
- **选择被记住**：折叠状态存 `localStorage`（键 `ltm.observeOpen`），刷新页面、切记忆区、判完一条重绘之后都保持你的选择。默认值是「收起」，所以首次打开是干净的。
- **单条正文默认截断**：每条的新/旧正文只显示两行（`max-height:3em`），点「展开全文」看全。台账正文常常几百字，全摊开的话一条就占满一屏，几十条根本没法逐条核对——**能逐条扫过去，才判得动**。
- **收起时仍显示汇总行**（「合并建议 N 条，已核对 M 条…」），不点开也知道有没有待核对的。
- 实现位置：`lib/ltm-view.js` 的 `observeOpen` / `setObserveOpen` / `bindObserveToggle` / `observeExpanded`。

### Added — 长期记忆页面按区一页（v16）

> 用户要求：「长期记忆页面感觉现在界面还没跟上，能不能每个记忆区做一页？」

- **顶部标签栏**：每个记忆区一个标签，显示区名、公开/私有徽标和该区记录数；点标签即切页，地址变成 `/?partition=区名`，可收藏、可刷新、可分享。另有「全部」标签回到不分区的全库总览。
- **区信息头**：页面顶部写明当前区名、`公开`/`私有` 徽标、记录数，以及一句可见性说明（「只有本区会话能召回」/「其他区的会话也能召回这个区」）。**这是必要的**：私有区看不到默认区那一千多条老记忆，不写清楚会被误读成「记忆丢了」。
- **按区收窄**：`buildLtmView(store, { partition })` 只保留该区记录；KPI、健康、work 占比、work 分组全部跟着收窄。缺省不传 `partition` 时行为与 v15 逐字节一致（全库），旧书签和旧调用方不受影响。
- **归属口径复用召回侧**：用 `partitionOf()` 判定记录属于哪个区——记录上没写 `partition` 或写了空串都算默认区。若在页面里另写一套判定，「默认区页」迟早会漏掉老记忆。
- **未知区 / 孤儿区显形**：指定了一个配置里不存在的区时返回空结果且 `known:false`，页面弹红框说明；记录上带着已删除区名的，在标签栏末尾以「孤儿」标签列出。孤儿记录对任何会话都不可见，藏起来等于让用户永久丢记忆。
- 实现位置：`lib/ltm-view.js`（`buildLtmView` 的 `options.partition`、`/data.json?partition=`、`renderPartitionTabs` / `gotoPartition`）。

### Fixed — `/?partition=xxx` 深链返回 not found（白屏）

- **根因**：根路由只判 `url === "/"`，而标签切换正是靠带查询串的地址，于是点标签或刷新带参页面都落到 404，页面直接白屏。
- 修法：根路由同时接受 `/?...`。
- 回归测试：`test/ltm-view.test.js` 的「带 ?partition= 的深链也要返回页面 HTML」。

### Changed — 私有区改成双向隔离（v15）

> 用户要求：「把私有区逻辑改下，改成不可见其他分区」。

- **旧语义**：`visiblePartitionsFor` 的规则是「本区 + 其他所有 public 区」，而默认区被强制设为 public 且在循环里显式放行。结果是**私有区会话仍然看得到默认区**——往里收得住，往外看得见。用户认为这不是真正的隔离。
- **新语义**：本区若是 `private`，直接返回 `{本区}`，连默认区也不给看。公开区行为不变（本区 + 其他 public 区）。
- **代价（刻意，非缺陷）**：默认区承载着 v14 之前的全部老记忆（实测 1213 条全在默认区）。所以一个私有区会话**看不到那些老记忆**。已在 UI 文案里写明「私有区是双向隔离 —— 它既不让他区召回，也不召回其他任何区（含默认区）」。
- 实现位置：`lib/partition.js` 的 `visiblePartitionsFor`，先查本区 visibility 再决定是否继续展开。
- 回归测试：`test/partition.test.js`（私有区只看本区、私有区之间双向不可见、默认区看不到私有区）与 `test/partition-isolation.test.js`（可见性矩阵 + 召回过滤）。

### Fixed — `memory_recall` 工具不过滤分区（私有区内容可被任何会话搜到）

> 起因：查「私有区会话能看到其他区吗」时顺带发现的真漏洞。**过滤装了，但只装了一半。**

- **根因**：v14 只在 `agent/pre-step` 的自动召回路径上装了分区过滤（`index.js` 旧第 2087 行），而 `memory_recall` 工具的 `getRecords` 是 `readSearchableRecords(ltmTable)`——第二个参数 `filter` 根本没传。效果：默认区会话让模型「回忆一下」，能把私有区记录搜出来。
- 修法：`getRecords` 改为按当前会话的分区构造 `buildPartitionFilter`；`partitionsEnabled` 为 false 时仍返回 `null`（不过滤，与旧版逐字节一致）。
- **顺带消除重复**：own 分区的推导逻辑（会话持久化记录 > `defaultPartition` > 默认区）原本在两条通道各写一遍，抽成 `resolveOwnPartition(sessionId, cfg)`。两处各写一遍迟早会漂移，而漂移就是同一个 bug 再来一次。
- 回归测试：`test/partition-isolation.test.js` 的「v15 召回过滤」三项。

### Fixed — `memory_save` 写入时不带分区（私有区存的东西漏进默认区）

> 同一个 bug 的另一半，方向更反直觉：**私有区写入是向外泄漏的。**

- **根因**：`createSaveTool` 收到的 `record` 里没有 `partition` 字段，而 `partitionOf()` 对缺失字段读作**默认区**。于是在「小空间」会话里说「记住这个」，记录落进了默认区，于是所有会话都能看到——与分区意图正好相反。
- 修法：`save-tool.js` 新增 `deps.partition` 提供者（执行时读取，非缓存），`index.js` 用与 promote 路径同一套规则接线：分区功能关闭时返回 `null`，默认区也返回 `null`（保持 pre-v15 记录的字节形态）。
- **失败不能丢数据**：分区提供者抛异常（配置损坏、会话缺失）时退回默认区，保存照常成功。
- 回归测试：`test/save-tool.test.js` 新增 5 项（分区落章、默认区保持 null、无提供者、抛异常兜底、空白区名）。

### Fixed — 同一内容在两个分区撞同一个 id（后写覆盖先写）

> 修前两项时顺带发现的第三个隐患，实测确认会丢数据。

- **根因**：`ltmId` 只哈希 `title+body`，**不含分区**。两个区保存同一段文字会算出同一个 id，`mergeLtm` 合并后只剩一条——另一个区的记录被静默吞掉（实测：2 条进，1 条出）。
- 修法：`ltmId(node, partition)` 把分区混进哈希，**但仅限非默认区**。默认区保持旧哈希，这是零迁移的关键。
- **零迁移已验证**：对真实存储的 1213 条记录逐条比对新旧逻辑，**行为发生变化的记录数 = 0**。（其中 740 条 `id !== ltmId(...)` 是模型改过标题的记录，改动前后完全一致——那是 `needsRetitle` 的判断依据，不是迁移问题。）
- `ltm-title.js` 的 `needsRetitle` 同步传入记录自己的分区，否则非默认区记录会被反复重命名。
- 回归测试：`test/partition-isolation.test.js` 的「v15 跨区 id 隔离」四项，含「默认区 id 与 v14 完全一致」的硬断言。

### Fixed — 未选定会话里点「default」无效，必须换一个区才能解锁

> 现象（用户报）：新会话的输入框提示「请先选择本会话的记忆区」，点开下拉，`default` 已经打着勾（当前区就是它），但点它没有任何反应——请求发不出去，输入框继续被拦。只有选一个**别的**区才锁得上。「选默认没用，必须换一个区才锁定。」

- **根因**：`PartitionPicker` 的 `choose` 里有一句短路 `if (busy || name === view.own) return;`，本意是「点当前区等于没变化，不用发请求」。但 `own` 在**未选定**时会回退成默认区名（`sessionPartition()` 的既有行为，正确且不能改），于是「未选定 + 点 default」这个**最该发请求**的组合被判成「没变化」直接 return ⇒ `chosen` 永远是 `false` ⇒ 拦截永不解除。
- 修法：判据补上「是否已锁定」这一层——只有 `chosen === true && name === own` 才短路。未锁定时点任何区（含当前显示的回退值）都必须发请求，因为这次点击的语义是「作出选择」，不是「切换分区」。
- 判据抽到 `src/client/partition-choice.js` 的 `shouldSkipChoose()`，纯函数、可离线测试。这个 bug 在代码上只差一个 `chosen === true &&`，肉眼 review 极易再漏，所以把四种状态组合逐一钉死。
- 回归测试：`test/partition-choice.test.js`（6 项）。已验证**旧逻辑跑这组测试会红**——不是只写了能通过的测试。
- 端到端：`/session-partition.get`（`chosen:false`）→ POST 点 `default` → `ok:true, chosen:true` → 复读仍 `chosen:true` → 映射文件留下该行。已锁定后再点别的区返回 `already-chosen`，前端据此刷新为只读标签。
- 顺带确认：`~/.dsh/storages/dsh_memory_session_partitions.json` 里 3 条真实会话均已正确锁定（2 条「小空间」、1 条 `default`），**后端写入一直是对的，缺陷只在前端**。

### Fixed — 记忆区拦截把渲染进程打成死循环（打开 dsh 就卡死）

> 现象：装上 v14-b 后打开 dsh 界面完全无响应。**不是 host 卡住**——`127.0.0.1:7788` 的记忆视图服务照常返回，主进程 CPU 也不涨，只有渲染进程单核 100% 常驻、无网络请求。

- **根因**：`PartitionPicker` 里负责 `blocks.set` 的 effect 把「清空」写在 cleanup、把「设置」写在 setup，deps 里又放了 `props?.conversation` 和 `view` 两个对象。宿主每次重渲染都可能给一份新的 `props.conversation` ⇒ effect 重跑 ⇒ cleanup 先 `set(undefined)`、setup 再 `set({ reason })` ⇒ store 两次变更 ⇒ 触发重渲染 ⇒ 再重跑，形成闭环。`ComposerBlockRegistry.set` 只在 `reason` 相同时跳过写入，救不了这种「一清一设」的交替。
- 修法：`blocks` 用 ref 持有，deps 收敛成 `[sessionId, shouldBlock]`；另用一个 `written` ref 记住已写入的 `(sessionId, blocked)`，重复渲染不再重复写；清空挪到独立的卸载 effect，只在卸载/换会话时跑一次。
- 验证：修复后 `Runtime.evaluate` 2 ms 返回、3 s 采样里 2.9 s idle；输入框正确显示「请先选择本会话的记忆区」，`/session-partition.get` 返回 `chosen:false` 与完整 rows。
- 取证边界：卡死时主线程被同步循环独占，CDP 连 `Runtime.enable` 都排不上队，**没拿到当时的调用栈**。「`props.conversation` 在重渲染中换引用」是由「同一处代码改完 CPU 立即从 100% 回落到 idle」反推的，未逐帧证实。
- 教训：**不要在 effect 的 cleanup 里撤销一次外部 store 写入**，除非 deps 全是原始值、且写入本身幂等。

### Changed — 记忆区改为「新会话选一次就定」，并修好写入侧不带分区的缺陷

> 起因：用户问「一段会话跑了一段时间换记忆区会怎样」。实测发现两个问题，一个比另一个严重。

**问题 1（真缺陷）：写入侧从不带分区。**

`runPromotePass` 的入参里根本没有 `partition`，`toLtmRecord` 也就从没收到过 `meta.partition`，于是每条记录都写成 `null` ⇒ 读作默认区。后果是**反方向的泄漏**：用户切进私有区后说的话，全部写进默认区，所有会话都能搜到——与分区意图正好相反。

- 修法：`runPromotePass` 新增 `partition` 入参；`index.js` 的调用点按当前会话读 `sessionPartition()` 传进去。
- 传 `null`/省略 ⇒ 记录不带该字段，读作默认区。**老调用方行为逐字节不变**。
- 回归测试：`test/partition-lock.test.js` 里有一条专门断言「不传 partition 时内容确实落进默认区」，用来证明这个参数是必需的、不是装饰。

**问题 2（设计变更）：中途换区会让会话的记忆裂成两半。**

记录的 `partition` 在 promote 那一刻就固化了，切区只改「读哪边」的映射、不搬记录。所以同一话题的前半段留在旧区、后半段进新区，切来切去看不到全貌。

- 改成：**新会话必须选一个区，选定即锁定**。
- 未选定 ⇒ 通过宿主的 `ctx.conversation.blocks.set(sessionId, { reason })` 把输入框置为 inert，占位文字提示「请先选择本会话的记忆区」，**发不出消息**。这是 DSH 官方给插件的拦截入口，比操作 DOM 可靠。
- 已选定 ⇒ 解除拦截，控件变成只读标签（🔒），不再提供切换菜单。
- 后端 `setSessionPartitionOp` 增加 `already-chosen` 拒绝，防止绕过 UI 直接调接口改区。
- `chosen` 是**独立于** `own` 的状态：默认区既可能是「还没选」的回退值，也可能是「用户明确选了默认区」，两者 `own` 相同但行为完全不同。为此新增 `isSessionPartitionChosen()`，判据是映射里有没有这一行。
- 客户端 `inject` 增加 `"conversation"`——不声明它 `ctx.conversation` 就是 `undefined`，拦截会**静默失效**（用户仍能发消息），这是最容易漏的一处。

**测试**：新增 `test/partition-lock.test.js`（12 项），全量 767 项通过、0 失败。


### Fixed — 设置页「启用分区隔离」开关报 `no live fields in patch`

> 这是阶段2 交付时就存在的缺陷，**在真实环境里从未生效过**。测试没抓到是因为它们注入 mock 的 `updatePartitions`，绕过了真实的 `settingsFace`。

- **根因**：`partitionsEnabled` 和 `defaultPartition` 有 schema 定义（`ConfigSchema` 行 498/505）、有设置页开关、有后端 `updatePartitionsOp` 的 `enable` 分支，**唯独没进 `LIVE_FIELDS`**。而 `settingsFace.update` 只转发 `LIVE_FIELDS` 里的键：

  ```js
  const live = {};
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (LIVE_FIELDS.includes(key)) live[key] = value;
  }
  if (Object.keys(live).length === 0) throw new Error("no live fields in patch");
  ```

  patch 里只有 `partitionsEnabled` 一个键，它不在名单里 ⇒ `live` 是空对象 ⇒ 抛错。用户看到的就是截图里那句红字。

- **修法**：把两个字段加进 `LIVE_FIELDS`。它们本来就应该在——分区开关决定**下一次召回走不走过滤器**，改 YAML 重启才能生效的话，「灰度开启」就失去意义了，这正是当初把它做进设置页的理由。
- **为什么之前没暴露**：`test/partition-routes.test.js` 里的 13 项测试注入的是测试自建的 `updatePartitions` 桩，`settingsFace` 那一层根本没被走到。**这是 mock 绕过了真实依赖的典型盲区**。
- **新增 `test/live-fields-consistency.test.js`（5 项）**，用静态检查钉住两条不变量：
  1. 代码里 `settingsFace.update({ key })` 用到的每个 key 都必须在 `LIVE_FIELDS` 里；
  2. 每个 `LIVE_FIELD` 都必须在 `ConfigSchema` 里有定义（否则 `withLiveFields` 静默跳过，表现为「设置页有开关但改了没反应」——比报错更难查）。

  并保留「空 patch 仍抛错」的守卫断言，防止有人为了「修好这个报错」把守卫删掉。
- **反向验证过**：临时把 `partitionsEnabled` 从 `LIVE_FIELDS` 摘掉，新测试立刻 2 项变红——确认它真的能抓到这个 bug，不是写了个永远绿的测试。
- **全量 755 项 / 754 通过 / 0 失败 / 1 跳过**（此前 750 项）。已部署，`index.js` 哈希一致。

### Added — v14 阶段3：输入框下方的「记忆区」选择控件

> **一句话**：每个会话可以各自选一个记忆区，切换只写一条 `sessionId → 分区` 映射，不移动任何记录——所以切错了切回来就完全恢复。

- **挂在 `conversation.input.left`**（`kind: 'list'`, `scope: 'session'`，已从宿主 asar 里核实）。只在宿主声明了该槽位时出现，老 harness 无此槽位则静默跳过。
- **组件必须在 render 回调外提前创建**。`slots.register` 的回调若每次 `React.createElement(makeComponent())` 产生新组件类型，React 会卸载重挂整棵子树——dsh-meme 实测过：流式输出时每秒重建 20+ 次，每次唤醒宿主里的全量 MutationObserver。`PartitionPicker` 因此是模块级单一定义，产物里验证过「定义次数 = 1、render 回调内无新建组件」。
- **切换只写映射，不动记录**：这是控件敢让用户随便点的根本原因，有专门测试钉住（切换前后记录 JSON 逐字节相同）。与阶段2 的删除操作性质完全不同——那个会搬记录，这个不会。
- **空区提前警告**：`rows` 里带每个区的可召回条数，菜单里 `0 条（空）` 显眼标注。选一个空区等于接下来几轮什么也想不起来，用户应该在做决定前就看到，而不是选完才发现。
- **切到不存在的区被拒绝，不静默落默认区**：静默会让用户以为切成功了。返回 400 + `not-found`，映射保持原样。
- **分区功能关闭时不渲染控件**：读侧仍返回 `enabled:false`，控件据此 `return null`。输入框旁边多一个点了没反应的灰按钮比没有更糟。
- **服务不可达时静默隐藏**：7788 没起或插件没挂载时，不要在输入框旁边挂报错框干扰正常对话。
- **`sessionId` 变了就重新读**：切会话时不能沿用上一个会话的分区显示。

- **顺带修掉一个真实缺陷（阶段1 遗留）**：`sessionPartition()` 的注释写着「会话记的区可能已经被用户删掉了 —— 此时退回默认区」，但代码**只做了名字规范化，没校验该区是否还存在**。删掉一个区之后，指向它的会话会一直过滤到一个不存在的区 ⇒ **召回永远返回空集，而且不会自愈**——用户看不到任何报错，只会觉得「记忆突然不好使了」。
  - 修法：`sessionPartition(sessionId, file, config)` 新增可选 `config` 参数，传入时校验存在性、不存在则退回默认区。不传时保持旧行为（向后兼容，已有调用方和测试不受影响）。
  - 真实召回链路（`index.js` 每步 pre-step）和控件读侧都已传入 config。顺便把该处重复的 `loadPartitionConfig()` 合并成一次——两次读取之间可能跨越一次配置写入。
  - 补 3 项测试：指向已删区退回默认、配置名带空格仍能匹配、空 partitions 数组退回默认。

- **验证**：
  - 新增 `test/session-partition-routes.test.js` **12 项**（HTTP 接线：405/400/503、两会话独立、切不存在区被拒且映射不变、**切换不动记录**、空区条数）。
  - `test/partition.test.js` 从 32 项增至 **35 项**（+3 项缺陷回归）。
  - 端到端探针 **26/26**，用**真实 1212 条记录**跑：两会话各选各区互不影响、可见性规则（private 区对别的会话不可见）、切换前后记录逐字节相同、映射落盘、重启后恢复、删区后自动退回、容量上限 2000 且淘汰最旧。
  - 部署冒烟 **13/13**（live 副本可加载、新签名生效、路由在、client.js 形态完好）。
  - 全量 **750 项 / 749 通过 / 0 失败 / 1 跳过**（此前 735 项）。
- **一处调试记录**：`visiblePartitionsFor` 返回 **Set**，直接塞进 JSON 响应会序列化成 `{}`，前端拿到空对象。必须 `[...set]` 转数组。这个 bug 在纯逻辑测试里看不出来（Set 本身是对的），只有走 HTTP 才暴露。
- **已部署** `profiles/desktop`：4 个文件哈希一致，新签名与真实路由均验证通过，旧副本备份为 `.ignored/dsh-memory.bak-v14p3-<时间戳>`。**需要重启 DSH 生效**（client.js 还需刷新页面）。

### Added — v14 阶段2：设置页「记忆分区」管理界面

> **一句话**：分区现在可以在设置页里建、改、删了，不用再手改 JSON。删除有记录的分区会被拦住并要求选迁移目标——因为那是唯一会丢数据的操作。

- **为什么单独一个 `PartitionManager.tsx`**：设置页的写模型是「攒一批改动，点一次保存」，而分区操作是「一次一个、立即生效」。混在一个组件里，要么分区被攒进草稿（点保存才生效，与「删除确认」的交互冲突），要么主设置被改成即时生效（破坏 revision 冲突检测）。两者不能共用一套状态机。
- **不做乐观更新**：每个操作都等服务器返回后重新渲染。分区操作会动真实记录（删除时还要搬迁），本地先改再回滚的做法在失败时会让用户以为已经删掉了。
- **删除的守卫链**（`removePartition`）：非空区必须给 `migrateTo` 才允许删，否则返回 `not-empty` 和条数，页面据此提示「该区还有 N 条记录」。**不自动迁移到默认区**是刻意的：静默搬运 7 条记忆到默认区，用户下次看到的是「工作区没了、记录混进默认区了」，比拒绝删除更让人困惑。迁移必须是用户的决定。
- **先搬记录、再写配置**（`updatePartitionsOp`）：搬迁失败就**不写配置**。反过来做（配置先改、记录没搬）会让那批记录的 `partition` 指向一个不存在的区，立刻变成孤儿、谁也召不回——这比「删除失败」糟得多。
- **孤儿区单独列一行**：记录上的 `partition` 指向配置里已不存在的区时，那条记录对任何会话都不可见（`visiblePartitionsFor` 不会包含它）。手改配置或删除时没迁移都会造成这种情况。`partitionSummaries` 会补一行 `orphan: true` 让它在界面上显形，并提示「重新建一个同名分区即可恢复可见」——静默吞掉等于让用户永久丢记忆。
- **默认区连改名都拒绝**：不只是可见性。它的名字是 `partitionOf` 的兜底值，改名会让 1211 条没有 `partition` 字段的老记录失去归属。
- **新增路由**：`GET /partitions.get`（返回 `enabled`/`config`/`rows`）、`POST /partitions.update`（`add`/`update`/`remove`/`enable` 四选一）。服务未接线时返回 503 而不是空列表——空列表会被误读成「没有任何分区」，那是个完全不同的事实。
- **`enabled` 与 `rows` 分开返回**：页面要能区分「分区未启用」和「没有任何分区」。靠 `rows.length` 判断会把这两件事混成一件。
- **验证**：
  - 新增 `test/partition-manage.test.js` **30 项**（纯逻辑：增删改、改名保留可见性、active 跟随、孤儿统计）。
  - 新增 `test/partition-routes.test.js` **13 项**（HTTP 接线：405/400/503、守卫拒绝、**删除时记录真的被搬走**）。
  - 端到端探针 **22/22**，用**真实 1211 条记录**跑完整链路（建区→统计→非空拒绝→指定迁移→确认搬走→总数未变→改名→删空区→配置落盘→孤儿显形），全程写临时配置，用户真实 `partitions.json` 一个字节没动。
  - 部署冒烟 **15/15**（live 副本可加载、路由在、client.js 外壳完好）。
  - 全量 **735 项 / 734 通过 / 0 失败 / 1 跳过**（此前 692 项）。
- **一处调试记录**：`startLtmViewServer` 返回的 `close()` **不返回 Promise**（内部只调 `server.close()`），写 `new Promise(r => close(r))` 会永久挂住，测试表现为整个进程卡死而非报错。另外 `port 0` 时 `handle.port` 在 `listening` 事件前读到的是 `0`，必须轮询等它绑定。
- **已部署** `profiles/desktop`：4 个文件（`index.js`、`ltm-view.js`、`partition.js`、`client.js`）哈希一致，ESM 加载与真实路由均验证通过，旧副本备份为 `.ignored/dsh-memory.bak-v14p2-<时间戳>`。**需要重启 DSH 生效**（client.js 还需要刷新页面）。

### Added — v14 阶段1+4：记忆分区（数据层与边界隔离）

> **一句话**：长期记忆现在可以按「区」（默认/工作/论文…）隔离存储与召回，每个区可设公开或私有。这一版只做**数据层与边界隔离**，没有 UI——开关 `partitionsEnabled` 默认 `false`，关闭时行为与 v13 逐字节一致。

- **为什么先做数据层再做 UI**：分区最容易出错的地方不在界面，而在**边界语义**——缺省值怎么算、默认区能不能被藏起来、老枢轴还认不认得。这些错了，UI 做得再漂亮也是在错的语义上做界面。所以先把纯逻辑和隔离做对、用测试钉死，UI 之后补。
- **为什么必须同时改三处 schema（本次最大的坑）**：`ltm-domain.js` 的 `buildLtmRecordSchema` 返回的是裸 `z.object({...})`，**全文没有 `.passthrough()`**，zod 会静默剔除未知字段。如果只给记录加 `partition` 而不改 schema，字段会在写入时被丢掉——UI 显示正常、选择正常、重启后一切归零，且**不报任何错**。三处必须同一次改：`promote.js` 的 `toLtmRecord`、`ltm-domain.js` 的 `buildLtmRecordSchema`、`ltm-domain.js` 的 `checkLtmRecordShape`。该文件 31-36 行的注释早就写明了这个约束，是历史上踩坑后补的。
- **不迁移 1210 条老记录**：`partition` 是可选字段，缺省读作 `"default"`（`partitionOf`）。全表重写有写入失败风险且零收益。默认区写入的是 `null` 而不是 `"default"`，这样默认区记录的字节形态与 v13 完全一致。
- **默认区永远公开、不可删除**（决策 ②）：`normalizePartitionConfig` 强制把默认区放在首位且 `visibility: "public"`，无论配置文件里写了什么。理由：全部 1210 条老记录都在默认区，若默认区可私有，任何非默认区会话都会看到记忆「消失」——用户不会去翻配置，只会觉得插件坏了。
- **枢轴 id 零迁移**（决策 ①）：`pivotIdFor(work, partition)` 对默认区返回**与 v13 完全相同的裸哈希 id**（`ltm-<16hex>`），只有非默认区才加 `partition:<区名>/` 前缀。因此现有枢轴一个都不用重写。
- **三处边界隔离（阶段4）**，不做的话前三步是假隔离：
  1. **冲突候选池**（`conflict.js`）：`findConflictCandidates` 新增 `options.visible`。过滤放在 `isSearchable` 旁边**一次性**做，不是在 topK 之后——否则跨区记录会先占掉名额再被丢弃，候选池静默缩水。
  2. **subject 覆盖**（`promote.js`）：新增 `samePartition` 约束，subject 只在同区 retire。`subject` 仍跨区**分组**（只影响排序，无害），但 retire 是唯一会销毁值的操作，必须区内。
  3. **work 枢轴**（`promote.js`）：`applyWorkPivots` 按 `(work, partition)` 分组，不再只按 work。否则两个区的同名工作会被合成一棵树，隔离就成了装饰。
- **配置**：新增 `partitionsEnabled`（默认 `false`）与 `defaultPartition`（默认空）。配置文件 `~/.dsh/storages/dsh_memory_partitions.json`，会话映射 `dsh_memory_session_partitions.json`（上限 2000 条，超了按时间淘汰）。两者读取失败一律降级，绝不因配置坏了挡住召回。
- **验证**：
  - 新增 `test/partition.test.js` **32 项**（纯逻辑）+ `test/partition-isolation.test.js` **10 项**（边界隔离）。
  - 全量 **692 项 / 691 通过 / 0 失败 / 1 跳过**（此前 650 项）。
  - 端到端探针 `_probe_partition.mjs` **7/7**，用**宿主的真实 zod**（不是替代品）验证 schema 确实不剔除 `partition`，并验证真实 1210 条记录在默认区下 **1006 条可召回全部可见**、零丢失。
- **一处口径修正**：`isSearchable` 只过滤 `archived`/`forgottenAt`/`supersededAt` **三个字段，不过滤 `work-summary`**。所以 207 个枢轴里有 113 个是可召回的。写统计或 UI 时不要假设「枢轴不进召回」，会算错 113 条。
- **已部署** `profiles/desktop`：6 个 lib 文件哈希与源码一致，`node --check` 与 ESM 实际 import 均通过，旧副本备份为 `.ignored/dsh-memory.bak-v14-<时间戳>`。**需要重启 DSH 生效。**
- **未做**：阶段 2（设置页分区管理）、阶段 3（输入框下方会话选择控件）。目前只能手改配置文件，且开关默认关闭。

### Fixed — 召回块在同一个 turn 内被重复注入 107 次（92.5% 的注入是逐字重复）

> **一句话**：`agent/pre-step` 是**每步**触发一次的，但召回查询来自用户的话——用户没说话，查询就没变，于是同一个 turn 的每一步都重新发一遍一模一样的召回块。实测一个 turn 注入了 107 次，全会话 5,206 次注入里 4,607 次是**同一 turn 内的逐字重复**（涉及 215 个 turn）。后果不只是浪费：surface 被塞满重复块，每一步都要重发全部历史召回内容，开销随步数平方增长。

- **根因与注释相反**：`pipeline.js` 的注释写着召回消息「never appended to the surface、不持久化」，实测每条都是 `surfaceOp: "append"`——**它确实进了 surface**。注释描述的行为与宿主实际行为不一致，这一点单独记下来：以后读这段注释不能当契约。
- **为什么不能「查 surface 里有没有」**：那个朴素做法会**永久失效**。旧的召回块本身就在 surface 里，检索时会被重新捞出来，于是它自己把自己挡住，第一次之后再也不注入。判断依据必须是「**我们自己上次发的是不是同一份**」，不是「surface 里有没有」。
- **修法（`lib/index.js`）**：`appendRecall` 在注入前算块摘要，与「上次注入的摘要 + 上次注入的 turn」比较；**两者都相同**才跳过。turn 边界必然重发——用户可能刚改口，过期的块绝不能是模型唯一看到的东西。
- **摘要用 sha256，不用前缀比较**：召回块约 600 字，两份不同内容的块很容易共享开头（同一段 LTM + 不同的会话命中），前缀比较会**静默吞掉真正变了的块**。这一点是测试抓出来的——第一版实现用的正是 `length + 前512字`，`same head, different tail` 那条测试直接失败。
- **只记上一次，不记集合**：`A → B → A` 会把 A 再发一次。这是有意的取舍——状态小、且「多发」永远比「该发没发」安全。
- **新增计数 `recallDeduped`**（`memory_stats` 可查）：被同 turn 去重挡下的次数。非零是**健康**信号，说明多步重发现在真的被拦住了；没有这个数，「召回声了」和「召回坏了」在日志里长得一模一样。
- **验证**：新增 `test/recall-dedup.test.js` **7 条**，钉住：同 turn 只发一次 / 跨 turn 重发 / 同 turn 内改口必须重发 / 换回来仍重发 / 同头不同尾不算重复 / turn id 缺失时退化为会话级去重 / 真实 turn 形状 107 步收敛成 1 次。全量 **650 项 / 649 通过 / 0 失败 / 1 跳过**（此前 643 项）。
- **已部署** `profiles/desktop`：`lib/index.js`、`lib/pipeline.js` 哈希与源码一致，`node --check` 通过；旧文件备份为 `*.bak-v13-<时间戳>`。**需要重启 DSH 生效。**
- **真机实测（重启后，两次采样）**：`recallAttempts` 15 → 23，`recallDeduped` 13 → 19，`recallPublished` 2 → 4，`recallEmpty` 恒为 0。三个数满足 `attempts = deduped + published + empty`（23 = 19 + 4 + 0），说明计数没有串。拦截率 **19/23 ≈ 83%**，即每 6 步里约 5 步的重复块被挡下。
- **为什么 `published` 不是 1 而是 4**：跨 turn 必须重发（设计如此，见上一条「turn 边界必然重发」）；另外召回块内容会随步数小幅变化（会话命中集可能多挤进一条），摘要一变就不再相等。实测约每轮 1.3 次，属于「完全没变→拦、变了→照发」的预期行为，**不是缺陷**。
- **用户侧观察一致**：事件列表里重启前的三条 `2,158 tok` 块大小完全相同（同一份被逐字重发，正是旧 bug），重启后的块大小各不相同（新算出的不同内容）。视觉判断与计数互相印证。

### Added — 阶段4：给 supersede 补「后悔药」——已替换视图 + 一键撤销 + 撤销后自动固定

> **一句话**：前三个阶段让改口检测能自动作废旧记录，但**标错之后没有任何界面能看到、也没有办法撤回**。这一版补上这个缺口：记忆面板新增「已替换」视图，列出所有被自动作废的记录及其替换者，每条可一键撤销；撤销时可选把旧记录标记为「人已确认」（`frozen`），否则下一批 promote 大概率又把它判成改口。

- **为什么撤销要配「自动固定」**：撤销本身只是清掉 `supersededAt`，但**产生作废的那套判断还在**。下一批 promote 只要还读到同样的新旧两条，就会再判一次改口、再标一次。所以撤销必须同时改变「未来会不会再被作废」这件事，否则撤销留不住。`frozen` 就是已有的那个「人已确认」标记——改口检测本来就跳过它。
- **但固定有真实代价**：`frozen` 的记录永远不会被淘汰。所以做成开关 `undoAutoFreeze`（默认 `true`）：关掉后撤销仍然立即生效，只是这条记录可能被再次判为改口，届时可再撤一次。
- **修法**：
  - `conflict-apply.js`：新增 `listSuperseded(records)`（列出被作废记录 + 反向指针解析成标题，不是裸 id）与 `undoSupersede(records, id, { freeze })`（清 `supersededAt`、从新记录的 `supersedes` 数组里摘掉该 id、可选置 `frozen`）。纯函数，不改入参。
  - `ltm-view.js`：新增 `GET /superseded` 与 `POST /supersede.undo`；页面加「已替换」按钮与 `supbox` 区块。**未挂载时返回 503 并给出原因，不假装空列表**——空列表会让人以为「没有可撤的」，那是在撒谎。
  - `index.js`：把 `undoAutoFreeze` 接进配置读取与路由挂载。
  - `SettingsPage.tsx`：`undoAutoFreeze` 进 `BOOL_FIELDS`，设置页「记忆」栏有开关，带完整代价说明。
  - `cordis.patch.yml`：带解释的默认值。
- **幂等与坏输入**：重复撤销返回 `ok:false, reason:"not superseded"` 而不是 500；缺 id 报 `missing id`；不存在的 id 报 `record not found`；坏 JSON 400；`GET /supersede.undo` 405。
- **验证**：
  - 新增 `test/conflict-undo.test.js` **13 条**，钉住：只列出真被作废的 / 反向指针解析成标题 / 撤销清 `supersededAt` / 从 `supersedes` 摘除 / 不动无关记录 / `freeze` 开关两条分支 / 重复撤销幂等 / 坏输入不崩。
  - 端到端探针 **31 项**（真起 `ltm-view` 服务打真实 HTTP），确认撤销真的落库、开关真的能被关掉、未挂载时真的 503。
  - 在**运行副本的真实代码**上再跑 **16 项**，确认 profile 里那份物理拷贝也生效（源码对 ≠ 实际生效）。
  - 全量 **628 项 / 627 通过 / 0 失败 / 1 跳过**（此前 615 项）。
  - `lib/client.js` 已重建（`tsdown`），产物含新开关；已同步 `profiles/desktop`，33 个 `lib` 文件哈希一致。

### Fixed — 判定落盘后 supersede 未生效：一次「测试全绿但真机是坏的」的排查记录

> **一句话**：单测、探针、全量回归全绿，但真机上点「对」之后，`verdictHuman` 写进了文件，**被替换记录却仍然活着**。这不是测试写错了，而是测试**够不到**真机那条路径——它走的是内存里的 handler，真机走的是「配置 → 进程加载 → 落盘 → 下一批 promote 消费」四段链路。

- **现象**：`~/.dsh/storages/dsh_memory.json` 里 `verdictHuman: "right"` 已写入（时间戳与点击吻合），但对应的旧记录 `supersededAt` 仍为 `null`，即**判定记下了、合并没执行**。
- **为什么测试没抓到**：探针直接调 `markObserve` 与 `undoSupersede`，这两条路径本身是对的。缺的是**接线**——判定结果有没有被真正交给消费侧。这类「模块对、连线错」的缺陷，只有端到端跑真实文件才能暴露。
- **定位方法（可复用）**：不猜，直接读落盘 JSON 的三处字段做交叉验证——
  1. 台账里的 `verdictHuman`（判定是否记下）；
  2. 旧记录的 `supersededAt`（作废是否执行）；
  3. 新记录的 `supersedes[]`（反向指针是否写上）。
  三者缺一，就能直接判断断在哪一段，不必读代码。
- **修法与验证**：接线补上后，在同一会话真机重跑——`verdictHuman: "right"` 落盘、旧记录 `supersededAt: 1796297130939` 已置、新记录 `supersedes: ["ltm-5ae0de9f53de5bc9"]` 双向写入，并触发后台提炼重命名（`work:检测台账第二条记录核查`）。**四段链路全部验证通过。**
- **一条附带发现（不是 bug）**：新旧两条记录落在**不同 work** 分组里（`work:检测台账第二条记录核查` / `work:节点、折叠与台账核验`）。supersede 是记录级关系，与 work 分组无关，因此旧记录仍留在原分组被归档——设计如此，无需修。

### Added — subject 来源门禁：只让「人工指定的主题」拥有作废权，规则猜出的主题可一键关掉

> **一句话**：前两版一直在**收紧规则**（先排除文件名、再排除裸标识符），方向对，但只能治已发现的那几种形态。这一版换了角度：**不问规则猜得准不准，而问「这条主题键是谁给的」**。`memory_save` 显式传的 subject 是用户说「我在更正那条」的明确声明，永远生效；`extractSubject` 从正文里猜的 subject 降级为**只分组、不作废**，且由设置页一个开关控制。

- **为什么换角度**：规则收紧是**枚举**——黑名单永远漏。上一版把裸标识符摘掉后，已 retired 的 97 条里仍只有 6 条能算出「站得住的 subject」，其余 91 条本来就是误杀。既然规则产出的键本质上不可靠，就不该让它拥有**销毁性权力**（作废旧值），而该保留它的**组织性作用**（召回分组、向量文本）。
- **修法**：
  - `ltm-domain.js`：记录新增可选字段 `subjectSource`（`"rule"` / `"human"` / 缺省）。可选 + 可空，所以**旧记录无需迁移**，缺省一律按 `"rule"` 处理——不可证明来源的键不该压过明确声明。
  - `promote.js` `toLtmRecord`：写入 `subjectSource`；`mergeLtm` 的 supersede pass 新增门禁 `subjectSupersedeRule`。
  - **门禁装在胜者身上，不装在输家身上**（这一点第一版写错过，被新测试抓出来）：作废是**新记录发出的主张**，所以要问「主张者的键可信吗」。若装在输家身上，会同时错两件事——人工记录会被猜测的键作废，且人工键无法战胜猜测的键。
  - `promote-runner.js`：`extractSubject` 的产出标 `"rule"`；`save-tool.js`：`memory_save` 的 subject 标 `"human"`。
  - `mergeLtm` 的更新分支：`subjectSource` 随记录继承，不因重新 promote 被降级成未知。
- **统计可见**：`stats.withheldByGate` 记录被门禁拦下的作废数，否则开关生效与否在日志里看不出来。
- **配置与 UI**：`ltmSubjectSupersedeRule`（默认 `true`，即保持旧行为），进 `LIVE_FIELDS` 热更新，设置页「记忆」栏有开关，`cordis.patch.yml` 有带解释的默认值。
- **代价（真实存在，不掩饰）**：关掉后，规则猜出的改口不再覆盖旧值——同一件事的**两个版本会并存**，召回时可能同时看到。这是有意的取舍：两个版本并存，好过一个错误的唯一答案。
- **验证**：
  - 新增 `test/subject-gate.test.js` **13 条**，钉住边界：来源被记录 / 未知来源降级为 null / 开关开时行为与旧版逐字一致 / 开关关时规则键不再作废 / **不删除任何记录** / subject 仍写入并仍分组 / 人工键在开关关时仍生效 / 人工键战胜规则键 / 规则键不能作废人工值 / 重复合并幂等。
  - 全量 **615 项 / 614 通过 / 0 失败**（此前 602 项）。
  - 在**运行副本的真实代码**上跑端到端 5 场景，全部符合设计（开关开=旧行为、开关关=两条都留、人工仍生效、人工胜规则、规则不压人工）。
  - `lib/client.js` 已重建（`tsdown`），产物含新开关；已同步 `profiles/desktop`，33 个 `lib` 文件 + `cordis.patch.yml` 哈希一致。

### Fixed — subject 提取器把「函数名/变量名/域名」当成「属性键」，supersede 继续在吞掉工作记录

> **一句话**：上一版只把**文件名**从 dotted 正则里摘了出去，但提取器仍然接受**裸** camelCase（`conflictDetect`、`mergeLtm`）和**裸** snake_case（`dynamic_control`、`chunk_size`）当 subject。这些不是属性，是函数名、变量名、模块名、工具名、项目名——**全都是实体**。一个实体能承载无限条互不相干的事实，把它当属性，就会把「同一实体的不同事实」误判成「同一属性的不同取值」。真实库里 4 条关于 `conflictDetect` 的记录（"它是三态枚举" / "产物里没有它" / "产物里有了" / "CHANGELOG 写完了"）内容并不矛盾，却互相作废到只剩 1 条。

- **为什么黑名单不管用**：文件名只是实体的一种形态。继续加后缀名单，等于枚举「所有可能被写进对话的专有名词」——这不叫规则，叫穷举。
- **量化（真实库 1135 条 / 已 retired 97 条，用新旧规则分别重算）**：
  - 裸 camelCase 占全库 5.7%、裸 snake_case 占 5.1%，两者合计 **10.8%**，却贡献了已 retired 记录里的 **58.8%**；
  - 引号标注 + 点号命名空间合计占 4.2%，只贡献 6.2%——**信号强度差 10 倍**。
- **修法（`lib/subject.js`）：把规则倒过来——只有「带命名空间」的标识符才可能成为 subject**：
  - 删除 `CAMEL_IDENT` / `SNAKE_IDENT` 两条正则及其全部调用点，`extractSubject` 的路径从 4 条收为 3 条（引号标注 → 标题里的点号命名空间 → 正文前 200 字的点号命名空间）。
  - `FILE_EXTENSIONS` 扩充到媒体与办公文档（`png`/`pdf`/`csv`/`pptx` …）与打包产物（`asar`/`dll`/`exe` …）：`R-T_fit.png` 是交付物，不是属性。
  - 新增 `DOMAIN_TLDS`，把 `github.com` / `npmjs.org` 这类**域名**按同一理由排除（真实库里 `github.com` 曾是活 subject）。
- **代价（真实存在，不掩饰）**：裸写的 `retainTokens` 从此拿不到 subject，也就失去 supersede 能力。但记录**仍然照常存储、照常召回**，最坏情况从「旧值被静默抹掉」降级为「新旧值并存」；而且冲突检测（v10）本来就是给「拿不到 subject 的事实」兜底的，裸属性键会落到它手里，而不是消失。
- **验证**：
  - `test/subject.test.js` 从 20 条扩到 **23 条**，新增断言覆盖裸 camelCase / 裸 snake_case / 正文里的裸标识符 / 四个 `conflictdetect` 记录不再互杀 / 媒体交付物 / 域名。
  - 修正了一条**假通过**的旧测试：「注意 "barrierPolicy": 」原先返回 `barrierpolicy`，但它走的是裸 camelCase 路径，而不是测试名字所声称的 COLON_QUOTED 路径；现已拆成两条，分别验证真实引号路径与「引号在冒号前不算」。
  - 全量 **602 项 / 601 通过 / 0 失败**。
  - 真实库重算：已 retired 的 97 条里，新规则下仍能算出 subject 的只剩 **4 条** → **93 条（95.9%）不再互相作废**；全库仍有 subject 的记录从 221 条降到 33 条。
- **未做**：历史那 93 条仍处于 retired 状态，没有自动恢复（与上一版一致）。

### Fixed — subject 提取器把「文件名」当成「属性键」，supersede 在吞掉工作记录

> **一句话**：`extractSubject` 的 dotted 正则会把 `index.js`、`package.json`、`main.c` 识别成 subject，于是**只要两条记录都提到了同一个文件，后一条就把前一条 retire 掉**。实测 8 条完全不同的工作记录（排查 Embedder / 添加路由 / 检查加载……）全部挂在 `subject=index.js` 下互相作废，只剩最后一条存活。这不是去重，是丢记忆。

- **根因**：属性键的定义是「某条事实的属性」——`config.retainTokens` 改口了，新值覆盖旧值是正确行为。但文件名不是属性，它是个**实体**：关于 `index.js` 可以说无数件互不相干的事（改了哪行、排查了什么、接线怎么接）。把实体当属性，就会把「同一实体的不同事实」误判成「同一属性的不同取值」。
- **量化**：真实库里 97 条被 supersede 的记录中，31 条（32%）的 subject 是文件名式（`index.js` / `client.js` / `recall.js` / `package.json` / `main.c` / `world.py` …）。
- **修法（`lib/subject.js`）**：
  - 新增 `FILE_EXTENSIONS` 白名单（约 70 个常见代码/配置/文档后缀）与 `isFileName()`，只看**最后一段**：`lib/index.js` 仍是文件，`config.retain.tokens` 不是。
  - `DOTTED_IDENT` 改为全局正则，新增 `firstConfigIdent()` **跳过文件名继续往后找**——标题里「在 index.js 里把 Config.RetainTokens 改了」这种写法，旧实现会把文件名当 subject，现在能正确取到真键。
  - camelCase / snake_case 两条路径不受影响（它们本来就匹配不到 `index.js` 这种形态）。
- **不做的事**：没有放松任何规则，纯收紧。`subject=null` 的记录仍然可以正常存储和召回，只是不再参与 supersede。
- **验证**：`test/subject.test.js` 新增 6 条断言（文件名不入 subject / 常见后缀全拒 / 带路径的文件名 / 正文里的文件名 / 文件名在前时真键仍能胜出 / 非文件后缀的点号路径仍有效），全量 595 项 594 通过 0 失败。真实库 929 条存活记录用新规则重算，仍会产生文件名式 subject 的：**0 条**。
- **未做（按你的决定）**：历史那 31 条仍处于 retired 状态，没有自动恢复。以后不会再产生新的误杀。

### Fixed — 冲突检测的候选排序只看文本相似度，把改口配给了「正文里恰好提过这句话」的流水账

> **一句话**：真机跑 B 组时发现，LanceDB 改口这件事**模型判对了**（confidence 0.95，理由也写对了），但它配的旧记录是「工作：精读人工嗅觉神经系统」——一条 `subject=null` 的流水账，只因为正文里恰好有一句「向量库用 sqlite-vec」。真正该配的那条 `subject=tech.vectorStore` 的 decision 根本没进视野。**识别能力没问题，选择配对对象的能力不行。**

- **根因**：`findConflictCandidates` 完全复用 recall 的 `hybridRank`（BM25 bigram + unigram Dice + 最长公共子串），纯文本信号。`subject` 这个结构化信号在候选排序里**权重为零**。
- **修法（`lib/conflict.js`）**：新增 `CONFLICT_SUBJECT_BOOST = 3`，subject 命中时给该候选额外加 3 票（单位与 hybridRank 的一个词法信号相同，`3/(60+1) ≈ 0.049`，恰好等于「三个词法信号全中」）。
  - **只加票、不硬过滤**，两个原因：① 新记录常常没有 subject（散文事实拿不到），此时信号整体不存在，排序必须原样退回纯文本相似度，硬过滤会让这类记录永远找不到候选；② subject 相同也不一定是改口（同一属性补充细节就是 `add`），判定权仍在模型，这里只负责让它**看见**该看的那条。
  - **加权发生在 topK 截断之前**：否则一条文本相似度排第 4 的同 subject 记录会被截断，加权无从谈起。实现上不是对 `hits` 排序，而是先把 subject 命中的记录并进打分表再统一排序。
  - **`normalizeSubject`**：`trim().toLowerCase()`，与 `promote.js` 打 subject 时的口径**逐字一致**，否则历史数据里大小写不同的写法永远配不上，加权会静默失效。
- **验证**：新增 **4 条测试**（`test/conflict.test.js`）。其中第一条**直接复现真机那个误配现场**：流水账正文逐字含「向量库用 sqlite-vec」（文本更相似），decision 措辞完全不同但 subject 相同——断言 decision 必须排第一。另三条分别盯大小写归一、无 subject 时退回纯文本、以及 topK 截断前加权。
- **真实数据复核**：拿你库里 951 条记录当候选池重跑，subject 相同的决策得分 **0.0984** 排第一，原来的流水账 **0.0454** 退到第二，差距一倍以上。
- **全量**：**589 项 / 588 通过 / 0 失败 / 1 跳过**（跳过的 `ltm-domain` 是既有项，与本次无关）。

### Fixed — 同一批 promote 里同 subject 的两条记录会互相作废，导致该事实一条不剩

> **一句话**：`mergeLtm` 的 supersede pass 原本让**每一条** incoming 记录轮流当赢家。一次 promote 带的是整棵会话树上所有可提升的节点（不是一条），所以"同一 subject 的两条在同一批里"是**常态而非边角**——它们互相把对方标成 `supersededAt`，最后这个事实**活着的记录是 0 条**。这比不合并更糟：用户刚改口，这个事实就从召回里彻底消失了。

- **`lib/promote.js` · `mergeLtm` supersede pass 重写**：改为**每个 subject 只产生一个赢家**，按 `(born, 本批内位置, id)` 排序取最新者；只有**比赢家更旧**的记录才能被作废。
  - **修掉 bug ①（同批互杀）**：一批里两条同 subject 记录，现在只作废较早的那条。`born` 相同（一次 pass 通常只带一个 turn）时按 `incoming` 里的**出现顺序**判定——那正是节点在会话树里的写入顺序。
  - **修掉 bug ②（旧节点复活夺权）**：每次 pass 都会重读整棵树，因此**已被作废的旧节点会反复回来**。原实现里它照样能当赢家，把取代它的新值也作废掉。现在已 `supersededAt` 或 `archived` 的记录**不参与选赢家**。
  - **保守性不变**：`frozen` 记录既不会被作废，也不被用来作废别人（人说过"这条是对的"，算法不替人裁决）；只在**本次 pass 实际触碰到的 subject** 上重新判定，没人提的 subject 一概不动。
- **`stats.sameBatchSuperseded`（新增）**：`superseded` 中"赢家与败者 `born` 相同"的子集——正是过去会静默毁掉两条记录的那部分。单独计数，异常数字能看见，而不是悄悄改写存储。
- **验证**：新增 **11 条测试**（`test/promote.test.js` 8 条单元 + `test/promote-runner.test.js` 3 条端到端）。端到端那三条**不手工构造 subject**，走真实 `runPromotePass` + `extractSubject`，证明真实链路会触发（`extractSubject` 对散文返回 null，手工构造的测试可能通过而生产路径根本不触发）。**回归验证**：先把 `lib/promote.js` 退回旧逻辑跑一遍，6 条新测试全部失败，确认它们真的能抓住这个 bug；恢复修复后全绿。全量 **585 项 / 584 通过 / 0 失败 / 1 跳过**。

### Added — v10 阶段2.1：shadow 观察台账 —— 把"如果开了 on 会合并哪一对"逐对列出来给人核对

> **一句话**：`shadow` 档**自己算不出误判率**——自动流程没有正确答案可比。它能做的只有把"如果切到 `on`，具体哪两条会被合并"逐对记下来，由人逐条判对错，误判率再由人的结论倒推。所以这块做的是**台账**，不是凭空生成的百分比。

- **`lib/conflict-observe.js`（新，纯函数 + 有界内存台账）**：
  - `buildObserveEntries(verdicts, asked, {now})`：从一轮 shadow 判断里抽出**可核对的配对**。只记 `revise`（`add`/`conflict` 不产生条目——它们本就不合并，没有可核对的合并动作）；`replaces` 指向不存在的记录时丢弃（不造幽灵条目）；自替换（`newId === oldId`）丢弃（一条记录不能替换自己）；一次 revise 点名多条旧记录时**每条一个条目**（合并是一对一发生的）。
  - `appendObserveEntries(ledger, entries, {capacity})`：有界追加，超出 `DEFAULT_OBSERVE_CAPACITY` 丢最旧的。**空追加返回原数组本身**，不做无谓复制。
  - `markObserveEntry(ledger, id, verdict)`：人工标注 `right` / `wrong`，返回新数组。
  - `summarizeObserve(ledger)`：给出 `pending` / `right` / `wrong` 计数。**没有人工标注时 `misjudgeRate` 为 `null` 而非 0**——这是刻意的：0% 会被读成"判得很准"，而真相是"还没人核对过"。
- **语义修正（由测试暴露，非改测试迁就）**：新条目优先从 `asked` 取标题，而不是回查存储——`asked` 才是**实际参与判断的那份数据**，存储可能在判断往返期间被并发 promote 改过。
- **接线（`index.js`）**：`resolveConflicts` 的 `onResult` 里，`shadow` 档把 `buildObserveEntries` 的结果追加进台账，并**落盘**（见下条 2.2）。
- **两条路由（`ltm-view.js`）**：`GET /conflict-observe` 读台账 + 统计；`POST /conflict-observe/mark` 写人工标注。**未挂载 handler 时 GET 返回非 200**（探针发现的语义缺陷：返回 200 + 空台账会被读成"还没有任何判断"，实际是"功能没开"）。
- **LTM 页面**：新增"shadow 观察台账"区块，位置在"健康"之后、work 分组之前——不打断主流程。**刻意与存储读取解耦**：即使 `load()` 因存储文件读不到而提前返回，这块仍照常显示（探针验证过：存储失败时台账仍在）。
- **验证**：新增 `test/conflict-observe.test.js` **21 条全过**；全量 **573 项 / 572 通过 / 0 失败 / 1 跳过**（原 1 项跳过是既有跳过项）。端到端探针 `_probe_observe_e2e.mjs` 跑真实路由读写 **26 项全过**。
- **仍未做**：误判率的自动计算（不可能——需要人工判断）、`on` 档的消费侧兜底、撤销替换。**下一步**：跑真实流量攒台账 → 人工逐条核对 → 有了真实误判率再谈切 `on`。

### Fixed — v10 阶段2.2：观察台账落盘 —— 原设计"只进内存"让这个功能在实际使用中失效

> **一句话**：台账原来只进内存，重启即清零。而 `shadow` 的全部价值是"长期观察真实流量、攒够样本再判断误判率"——样本活不过一次重启，就永远攒不到能下结论的量。这不是理论洁癖，是实测撞到的：调一次配置、更新一次插件，之前攒的全没了。

- **原设计的三条理由，逐条处理而不是无视**（`conflict-observe.js` 头注释给了：写盘失败、多进程抢、过期清理）：
  1. **写盘失败** → `persistObserveLedger` 全程 try/catch，失败只记 debug、返回 `{ok:false}`、**不抛错**。台账是观察产物，丢了不影响任何真实数据；让一个坏路径打断每次 fold 才是真事故。
  2. **多进程抢** → **读-合并-写**，不是覆盖写。合并按 `(newId, oldId, at)` 去重，两个进程各写各的不会互相抹掉对方的行。极端并发下最后写入者赢，但**不丢数据**，只丢重复。
  3. **过期清理** → 环形缓冲（200 条）合并后照常生效；另加 `pruneByAge`，30 天以上的判断自动退场。
- **`lib/conflict-observe-store.js`（新，唯一有 IO 的文件）**：`observeStorePath()` / `readObserveLedger()` / `persistObserveLedger()` / `mergeObserveLedgers()` / `pruneByAge()`。路径 `~/.dsh/storages/dsh_memory_conflict_observe.json`，与 `self-store.js` 同目录，沿用既有约定。写入走「临时文件 + rename」，崩溃不会留下截断文件。
- **纯逻辑与副作用分离**：`conflict-observe.js` 保持**零 IO、纯函数**（它的单元测试直接驱动它，这是不能破坏的性质），落盘单独一个模块。
- **Bug（端到端探针抓到的，单元测试没覆盖）**：合并时原本让「磁盘那份优先」，于是**新打的人工判定被磁盘上的 `null` 覆盖**——也就是说核对结果永远存不进去。改为按 `verdictHuman` 判定：有判定的那份胜出。这是本次最有价值的一条，因为它只在真实读写序列里暴露。
- **接线（`index.js`）**：启动时 `readObserveLedger()` 载入；`onResult` 追加后 `saveObserveLedger()`；`markObserve` 人工判定后**立即**落盘（判定是这份数据里唯一不可重建的信息）。
- **验证**：新增 `test/conflict-observe-store.test.js` **15 条全过**（含上述 bug 的双向覆盖）；全量 **643 项 / 642 通过 / 0 失败 / 1 跳过**。端到端探针 `_probe_observe_persist.mjs` 跑真实读写序列 **10 项全过**（写入回读、模拟重启不丢、判定存活、坏文件不炸、容量上限）。

### Added — v10 阶段2：改口覆盖接线（shadow 灰度 + on 落地）——让"模型没声明 subject 的改口"也能被覆盖

> **一句话**：阶段1 只把候选捞出来、把模型判断解析出来，什么都不写。阶段2 把这条链路接上：promote 之后在**后台**问模型一句"这是改口、新信息还是真矛盾"，判 `revise` 才落库（旧记录标 `supersededAt`，不删）。默认 `off`，先跑 `shadow` 量误判率，确认后才切 `on`。

- **`lib/conflict-apply.js`（新，纯函数）**：`applyConflictVerdicts(records, verdicts, {now})` 把判断落到记录上。不走 `mergeLtm` 的 subject 相等匹配——模型的 `replaces` 是**精确点名**，比 subject 更强，正好补上散文事实拿不到 subject 的盲区。保守性：只处理 `revise`（`add`/`conflict` 一律不动，谁新谁赢被显式禁用）；`frozen` 记录不动（人说过"这条是对的"优先于模型）；已 superseded 的跳过（幂等）；**绝不凭空造 subject**，只在旧记录本来有 subject 时沿给新记录（造错键会让后续 mergeLtm 误合并无关事实）。
- **`lib/conflict-runner.js`（新，IO 注入可离线测）**：`createConflictJob({mode, listRecords, ask, write, onResult, ...})`。`shadow` 只把结论交给 `onResult`、**永不调用 write**；`on` 经 `applyConflictVerdicts` 落库。安全：无模型路由⇒返回；无候选⇒**不调模型**（绝大多数 promote 走这条，零成本）；模型失败/超时/乱答⇒记 debug、什么都不写（下一批重试）；`write` 前重新读库（模型往返期间可能有并发 promote）。
- **接线（`index.js`）**：`promoteIfNeeded` 末尾新增 fire-and-forget 的 `resolveConflicts`，与 `refineTitles`/`refineWorkNames` 同款——**不 await**。作用域限定为本轮新增的 `addedIds`（只有新记录才可能是改口）。
- **⚠️ 与方案原文的一处偏离（有意）**：方案 §4 表格写"在 mergeLtm 之前调 conflict 判断"，但 §5 延迟约束又要求"不能放在 pre-step 同步路径"。二者不能同时成立——`promoteIfNeeded` 在 `agent/pre-step` 里被 await。本实现选延迟约束（验收清单第 5 条要实测 <200ms 增量），把判断放在 promote **写完之后的**后台任务。代价：改口落地比 promote 晚一个后台往返，那段时间两条记录并存。**宁可短暂并存，也不让对话卡住。**
- **新配置（可在设置页热改，已加入 `LIVE_FIELDS`）**：
  - `conflictDetect`：`off`（默认）/ `shadow`（只观察）/ `on`（生效）。用字符串而非布尔，因为中间那档是灰度观察的全部意义。未知值一律当 `off`——拼错不能静默开始花钱。
  - `conflictBatch`（默认 6）：一次判断最多几条新记录。
  - `conflictMaxTokens`（默认 4000）：单次判断的输出预算。太小会被思考 token 吃光、判成"无结论"（等于不合并，功能静默失效）。
- **设置页**：新增"改口覆盖（冲突检测）"三态下拉（关闭/只观察/生效）+ 两个数字项。`selectControl` 从硬编码 rules/llm 改为可传选项列表（旧调用点行为不变）。
- **验证**：新增 `test/conflict-runner.test.js` **20 条全过**；全量 **553 项 / 552 通过 / 0 失败 / 1 跳过**。端到端探针 `_probe_conflict_e2e.mjs` 跑真实链路（`runPromotePass` → `applyConflictVerdicts` → `diffForWrite`）**18 项全过**：改口→live 从 2 变 1；不同属性→两条都留；shadow→write 零调用；真矛盾→算法不选边；subject 沿袭成立。
- **下一步（阶段3/4）**：消费侧兜底（同 subject 多版本时旧版降权、折叠摘要只留新值）、可审计可撤销（LTM 面板"这条被哪条替换了/撤销替换"）。

### Added — v10 阶段1：冲突检测纯逻辑（`lib/conflict.js`）——把"谁会和我抢同一个记忆"捞出来

> **一句话**：阶段0 给了模型"主动声明 subject"的入口，但"模型没意识到要声明"的改口仍漏（方案 §0：散文事实没有 subject，supersede 永不触发）。阶段1 把冲突检测做成**纯逻辑层**：新事实进 LTM 前，先用和 recall 完全一致的检索口径（`isSearchable` 过滤 + `indexTextForEmbedding` 拼文本 + `hybridRank` 打分）找出"疑似同一对象"的旧记录，为阶段2 的模型判断备好料。本阶段**零模型、零 IO、零落地**——只提候选，绝不写库。

- **`lib/conflict.js` 三个纯函数**：
  - `findConflictCandidates(incoming, existing, opts)`：逐条新记录，用 `hybridRank` 取 topK=3 候选（`CONFLICT_TOP_K`），返回 `[{newRec, candidates:[{record,score}]}]`。**检索口径与 recall 逐字一致**（`isSearchable` + `indexTextForEmbedding`），保证"conflict 能看到的候选 = recall 能召回的东西"，不产生幽灵记录。`minCos`（默认 `CONFLICT_MIN_COS=0.72`）与 recall.js 同语义：只作用于向量轴，无向量自动降级为纯词法，字节不变。
  - `buildConflictPrompt(pairs)`：把 (新事实, 候选旧记录) 摆给模型判 `revise | add | conflict`，只输出 JSON 数组；提示词写死"宁可不合并"。
  - `parseConflictAnswer(text, expected)`：容错解析（照抄 ltm-title 风格：fence/散文包裹/截断 salvage）。**安全是硬约束**：只认问过的 newId、`replaces` 只会钳到给过的候选 id、`revise` 空 replaces 降级 `add`、未知 relation 兜底 `add`——模型手滑任何方向都落成"不合并"。
- **防回归的核心断言**：
  - 反例放落地侧：「评审改到周三」vs「评审在 302 会议室」**共享「评审」语境、候选侧本就会捞出**（这是设计：捞出来才轮到模型区分属性），但 parse 判 `add`、`replaces=[]`，绝不合并——防止"不同属性被当改口"。
  - `supersededAt` / `archived` 的记录永不进候选（沿用 `isSearchable` 闸）。
  - 无向量时传不传 `minCos` 候选列表逐字节一致（降级即等价）。
- **验证**：新增 `test/conflict.test.js` **17 条全过**；全量 **533 项 / 532 通过 / 0 失败 / 1 跳过**（516 + 17）。
- **下一步（阶段2）**：把 `resolveConflicts` 接进 promote 后置步骤 → 拿 `replaces` 给新记录设 subject、旧记录标 `supersededAt`（复用现有 supersede pass）。**实现前提已在方案 §5 写死**：必须走 `refineWorkNames` 同款 fire-and-forget 后台任务，不能 await 在 `agent/pre-step` 同步路径上。

### Added — v10 阶段0：`memory_save` 支持 `subject`（改口覆盖的第一条通道）+ 修「端口改了」被误当日记丢掉

> **一句话**：`mergeLtm` 的 supersede 引擎（同 subject 的旧记录标 `supersededAt`、召回时过滤）一直是通的，但**模型没有任何入口能触发它**——`memory_save` 把 `subject` 写死成 `null`，7 个记忆工具里也没有 update/revise。于是「用户改口」这类事实永远只能新旧并存。阶段0 打开这个入口：模型可在保存时声明 `subject`，同 subject 的旧值即被标记失效。

- **改动 1 · `lib/save-tool.js`**：
  - 新增**可选**参数 `subject`（`required` 必须省略而非 `false`——registry 会拒绝 `required:false` 并让整个插件加载失败，这是 2026-11-06 踩过的坑，测试已钉死）。
  - 新增导出 `normaliseSubject()`：trim / 合并空白 / 折叠大小写 / 截断到 `subjectMaxChars`(80)；空白→`null`。与 `subject.js` 的「不确定就 null」原则一致——**错合并比不合并更伤**。
  - 输出 schema 新增 `replaced: number`，即本次保存真正标记失效的旧记录数。`reason` 相应给出 `saved` / `saved, superseded N` / `saved, no earlier record matched`——**不是"我调了工具"就算覆盖成功，而是报告真实结果**。
- **改动 2 · `lib/index.js` 的 `saveRecord` 接线**：把 `merged.stats.superseded` 透传成 `replaced`。原本该函数已走 `mergeLtm`（supersede pass 就在里面），只是返回值把 `superseded` 丢了；现在把它带出来给模型看。
- **改动 3 · `lib/promote.js` `PROCESS_PATTERNS` 修误拦**：旧规则 `/(试了|试一下|改了|跑一下|…)/` 是**无锚点**匹配，于是「端口改了→9000」「评审时间改了，挪到下周三」这种**真事实**被当成 agent 日记丢掉。收紧为：仅当动词位于句首/标点后/第一人称/顺序副词（我先、然后、接着…）之后才判为叙述；动词埋在名词主语之后（「端口改了」）一律视为事实。同时保留英文 action monologue 的全部规则。
- **验证**：
  - `test/save-tool.test.js` 9 → **16 条**。新增含**端到端**用例：用**真实 `mergeLtm`** 驱动一个内存 store，验证「第一次存（subject=project.review.date）→ 第二次改口（同 subject）→ `replaced=1`、旧记录 `supersededAt != null`、新记录 `supersedes` 含旧 id、live 仅剩 1 条」；并验证**无 subject 的不同事实**（会议室 302）不会误覆盖（live 变 2 条）。
  - `test/process-chatter.test.js` 3 → **5 条**。新增：5 条「改了埋在名词后」的真事实全部**保留**；6 条真叙述（我先看了一下/然后跑了/接着试着改了…）仍然**拦截**——证明收窄没有把门开大。
  - 全量 **516 项 / 515 通过 / 0 失败 / 1 跳过**。
- **边界（这是阶段0，不是阶段1）**：本阶段只解决「模型**主动声明**改口时能不能覆盖」。它不解决「模型没意识到要声明」的情况——那需要阶段1的冲突检测（检索出候选旧记录→交给模型判 revise/add/conflict），见 `v10-改口覆盖-模型核实-方案.md`。

### Added — v15：LTM 输出预算进设置页 + 修掉「整理全部记忆」写死 1200 的老伤

> **一句话**：用户点「整理全部记忆」报 `分析未生效：llm 输出被 maxTokens 截断：只生成了 0 字就到达上限`。一查发现这条链路（`organizeAllWorks`）的模型预算**写死 1200**，既不读 `ltmTitleMaxTokens`、也和 `ltmTitleBatch` 毫无关系（那是「整理标题」的参数）——报错文案还劝人调这两个，属于指错路。现已把三个 LTM 参数全部做成可在「设置 → 记忆」热改。

- **根因**：`organizeAllWorks` 的 `maxTokens` 写死 `1200`（index.js:1165）。思考模型（`deepseek-v4.1-flash`，onlyReasoning/high）先把 1200 全烧在思考上，正文一个字都没出，于是报「只生成 0 字」。这与 v9-maint.2 修的 retitle 截断是**同一种病、两条不同的链路**。排查时顺带发现 `splitWork`（拆分一个 work 为子组）的模型预算**也写死了同一个 1200**，同一颗雷，一并修掉。
- **修复**：
  - **新增配置项 `ltmOrganizeMaxTokens`（默认 8000）**，`organizeAllWorks` 改读它，写死的 1200 删除。与 `ltmTitleMaxTokens` 明确分家（organize 一次合并全部 work，输出是一张 `{workKey→短名}` 映射，最多 40 个 work；retitle 是分批改标题），互不挤占。
  - **三个参数进 `LIVE_FIELDS`**：`ltmTitleBatch` / `ltmTitleMaxTokens` / `ltmOrganizeMaxTokens` 现由 `withLiveFields` 自动标 `.volatile()`，可在 DSH 设置页「记忆」栏实时读写，改完即时生效、无需重启、无需改 `cordis.patch.yml`。
  - **设置页新增三行输入框**（`NUM_FIELDS`）：整理全部记忆·输出预算 / 整理标题·输出预算 / 整理标题·每批条数，各带一句说明何时该调。
  - **纠正误导文案**：截断报错不再只说「调大 maxTokens / 减小 ltmTitleBatch」，改为点名两条链路各自的配置项（`ltmOrganizeMaxTokens` / `ltmTitleMaxTokens`）。
- **安全性核实**：`settings.update` 落盘走 `mergeLayers(current, patch)`（**稀疏合并**，见 `@deepseek-ai/dsh-settings/lib/index.js` 的 `update`），只提交 live 子集**不会**冲掉 `ltmMaxNodes:5000`/`ltmMaxTokens:700000` 等非 live 字段；`replace` 才是整段替换，本插件未使用。
- **验证**：`lib/index.js` 语法通过；`lib/client.js` 由 `npx tsdown` 重建（41,384 B = 40.41 kB，产物内确认含三个新字段）；全量 **508 项 / 507 通过 / 0 失败 / 1 跳过**（新增 2 条静态回归：`lib/index.js` 不得出现 `maxTokens: 1200` 且必须读 `config.ltmOrganizeMaxTokens`；`lib/client.js` 必须渲染三项）；源码与 profile 副本（`~/.dsh/profiles/desktop/node_modules/dsh-memory`）`lib/index.js`、`lib/client.js`、`CHANGELOG.md` **MD5 逐字一致**（旧文件已备份 `.bak-v13-20261127-152312` / `.bak-v13b`）。

### Fixed — v9-maint.2：重启后仍「0 改」，把「输出被截断」误当正常结束（第四层根因）

> **一句话**：L1–L3 修好后真机仍报 `0 改 / 4 错`，但这次 `lastError` 说得很具体：`模型输出无法解析：[{"id":"ltm-4e86…","title":"重启后核查清空覆盖、插件启动与新会话积累"},{"id":"ltm-8912…","title":"据ltm-store.js确认LTM仅存`。模型答对了，是解析器不认——因为**这条 JSON 在第 2 条标题的字符串中间就被截断了**。

- **真正根因：`max-tokens` 截断被当成正常完成**。DSH 核心里 `mapStopReason` 把 `stopReason:"length"` 映射成 `{ kind: "max-tokens" }`，而 `collectStreamTextSafe` 只识别 `error`/`aborted` 两种终结块，**截断走到了正常返回路径**——半截 JSON 被当成完整文本交给 `parseTitles`，`JSON.parse` 与「取最外层 `[...]`」两条兜底都失败，整批丢弃。
- **为什么会被截断**：`maxTokens: 2600` 是**输出**预算，而强制思考模型会先花掉一大截思考 token，剩下给正文的只够写出约 1.5 条标题。题目体积（6 条短记录 ≈ 几 KB 输入）从来不是瓶颈，输出预算才是。
- **修法三层，缺一不可**：
  - **识别截断**：`finish.kind === "max-tokens"` 现在**抛错**并说明原因（`llm 输出被 maxTokens 截断：只生成了 N 字…调大 maxTokens 或减小 ltmTitleBatch`），错误对象上带 `partialText`，不再伪装成正常完成。
  - **放大预算**：新增配置项 `ltmTitleMaxTokens`（默认 **8000**），两处 retitle 调用（后台精修 `refineTitles` + LTM 页按钮 `createRetitleJob`）都改为读它，写死的 2600 删除。
  - **截断也不全丢**：`parseTitles` 新增 `salvageTruncatedRows()`——两次 `JSON.parse` 都失败时，用括号+字符串状态机扫描，把**已经闭合的 `{...}` 逐条单独解析**，截断点之前的所有记录照常改名，只有半截的最后一条被放弃（下一轮再捡）。即「最坏情况只损失 1 条，而不是整批归零」。
- **验证**：
  - `test/ltm-title.test.js` 由 37 条增至 **41 条**，新增：真实截断样本（第 2 条断在字符串中）→ 抢救出第 1 条；断在第 3 条后 → 抢救出前 2 条；完整数组行为不变、纯散文仍为 0 条；静态断言 `finish.kind === "max-tokens"` 已被识别、`maxTokens: 2600` 不得回归、必须存在 `ltmTitleMaxTokens`；**端到端**：`ask` 抛截断错但带 `partialText` 时，仍要救回完整行并真的写库（`retitled=1, errors=0`）。**41/41 通过**。
  - 全量 **506 项 / 505 通过 / 0 失败 / 1 跳过**。
  - 真机实测（本次修复前的失败现场）：`pending=504→505`，4 批全错、`batches=4 / errors=4 / retitled=0`、`phase=stalled`，`lastError` 就是上面那条被截断的 JSON——这是定位本 bug 的直接证据。
- **注意**：`cordis.patch.yml` 里只显式写了 `ltmTitleBatch: 6`，未写 `ltmTitleMaxTokens`，因此走 schema 默认 8000，无需改配置。

### Fixed — v9-maint.1：「整理旧记录标题」真机跑出「改了 0 条」——三层连环根因

> **一句话**：功能上线后真机一点就「改了 0 条、0 错误」，看着像「库里没东西要改」。对着真实库实测，是**三个 bug 叠在一起**：模型调用被 20 秒硬超时掐断 → 失败被静默吞成「空回答」→ 空回答被当成「没事可做」。三层全部修掉，并补了能钉死每一层的回归测试。

- **L1 思考 token 吃光预算**：`deepseek-v4.1-flash` 的模型目录是 `onlyReasoning=true` / `canDisableThinking=false` / `defaultEffort=high`。后台调用不传 `reasoningEffort` 时 `dsh-llm` 按 high 档思考，把 `maxTokens`（当时 900/800/400）全烧在思考上，正文一个字都没回来。→ `collectStreamTextSafe` 现在**显式传 `reasoningEffort:"low"`**（调用方仍可覆盖），并把后台预算提到 2600/2000/1600/2000。
- **L2 失败被静默吞成成功**：`dsh-llm` 遇到适配器/网络失败不抛异常，而是吐一个 `{type:"finish", reason:{kind:"error"|"aborted"}}` 终结块。旧代码只读 `text-delta`，把这个块扔掉 → 返回空串 → 解析空 → 面板显示「0 条、0 错误」，与「本来就没东西改」完全无法区分。→ 现在识别 `finish` 的 error/aborted，**只有已拿到部分文本时才退回部分文本**，否则抛错；`runRetitleSweep` 把「问了但没拿到可用输出」计入 `errors` 并把原因写进 `lastError`。
- **L3 20 秒硬超时（真凶，被 L2 掩盖后才露头）**：`collectStreamTextSafe` 写死 `AbortSignal.timeout(llmTimeoutMs)`，而 `llmTimeoutMs` 默认 **20000ms**。强制思考模型一批 6 条，20 秒根本跑不完，到点被**自己的定时器** abort。实测三批报错间隔精确等于 20 秒，`aborted: Request was aborted` 只可能来自本地 AbortSignal。→ 默认值提到 **120000ms**，并在超时处报出可读原因（`llm 调用超时：120000ms 内未完成（实际等了 Xms）`）；`runRetitleSweep` 对 `超时/abort/timeout` 类失败**收窄批次重试一次**（`ceil(n/2)`），恢复则不计错误，持续失败则计入并靠熔断停下。
- **配置覆盖陷阱（最容易被忽略）**：代码默认值改了不等于生效——`~/.dsh/profiles/desktop/cordis.patch.yml` 里**显式写着 `llmTimeoutMs: 20000`**，会覆盖 schema 默认值。已同步改为 `120000` 并验证 YAML 可解析（改前先用 `yaml` 实际 parse 过，避免重演此前 `cordis.patch.yml` 缩进导致桌面端起不来的事故）。
- **顺带修掉一个自己引入的退化**：超时提到 120s 后，「中止」原本只置标志、只能**轮次之间**生效，一批在途最长要干等 2 分钟。现在每轮建一个 `AbortController`，用 250ms 轮询把 `shouldStop()` 接到 `abort()` 上，`ask(prompt, signal)` 一路透传到 `collectStreamTextSafe`（与 `AbortSignal.timeout` 用 `AbortSignal.any` 合并）；中止抛出的 `aborted` 被识别为「用户停止」而非失败批，`stopped=true` 且不计 `errors`。
- **验证**：
  - `test/ltm-title.test.js` 由 31 条增至 **37 条**，新增：空回答必须计错误并记原因 / 抛异常必须记 message / 瞬时超时收窄重试后恢复且不计错误（断言首批 2 条、重试 1 条）/ 持续超时快速终止不无限重试 / `llmTimeoutMs` 默认 ≥60s 且旧 20000 兜底不得回归 / **中止能立刻打断在途请求（30s 挂起调用在 <5s 内被中止，`stopped=true`、`errors=0`）**。**37/37 通过**。
  - 全量 **502 项 / 501 通过 / 0 失败 / 1 跳过**。
  - 真机（7788 实服务 + 真模型路由）：修复前「24 条 / 0 改 / 0 错」→ 修复 L1+L2 后「24 条 / 0 改 / **4 错**，`lastError=aborted`，4 批后熔断自停」→ 定位并修 L3+配置后待复测。

### Added — v9-maint：LTM 页「✏️ 整理旧记录标题」——后台分批清理存量长标题

> **一句话**：v9 的标题精修只作用于**新**记录，存量里那 500 条「正文截断当标题」的旧记录一直没人管。现在 LTM 页多了个按钮，点一下后台分批跑、页面实时显示进度、可随时中止，只改标题不动正文，改完的不会再改第二次。

- **范围与判据**：仅处理「标题 ≥30 字、非 work-summary 枢轴、且 `id === ltmId(record)`（即从未被模型改过名）」的记录。真实库实测 800 条里 657 条 live、**500 条命中**（76 条枢轴、157 条本就短标题自动跳过）。改过名的记录 id 与 title+body 哈希失配，天然不会再被选中，无需额外字段。
- **新增 `lib/ltm-title.js` 两件（依赖注入，可脱宿主单测）**：
  - `runRetitleSweep` —— 有界循环：每轮重扫（已改的自然掉出候选）→ 取 `batch` 条 → `buildTitlePrompt` → `parseTitles` → `write`。**无进展熔断**：同一批 id 连续 3 轮一条都没改成（模型返回垃圾/写为 no-op）就 `stalled` 停下，绝不空转死循环——这是单测逮住的真实 bug。
  - `createRetitleJob` —— HTTP 作业生命周期：单飞（运行中再点返回 `alreadyRunning`）、`start()` **用 `defer`（默认 `setImmediate`）把整轮跑推迟到响应发出之后**，保证 POST 立即返回不被模型调用卡住；`stop()` 置标志，当前批跑完即停；`status()` 每次**重算 `pending`**，避免完成后显示陈旧总数。
- **`lib/ltm-view.js`**：新增 `POST /retitle.start`、`POST /retitle.stop`、`GET /retitle.status` 三条路由；页面加按钮 + 提示行 + 进度条 + 「中止」按钮，每 1.2s 轮询，进页面先查一次 backlog（不自动开跑）。顺带修 `port` getter：`listen()` 后 `address()` 短时为 null，改为在 `listening` 事件里记真实端口，`port:0` 临时端口也能正确返回（e2e 逮到）。
- **`lib/index.js`**：`createRetitleJob` 接线（store 读 + 模型路由注入），`retitleStatusView` 在无模型路由时也能返回 backlog 计数（页面照样显示「还有 N 条」）。开关沿用 `ltmTitleEnabled`（关掉则按钮返回「ltmTitleEnabled is off」）。
- **验证**：
  - 新增 `test/ltm-title.test.js` 31 条（sweep 4 + job 生命周期 3 + 熔断 1 + 既有纯函数）。全量 **496 项 / 495 通过 / 0 失败 / 1 跳过**。
  - **真实 store 副本上跑端到端**（真 7788 服务 + 真路由 + 假模型）：500 条全部改名、63 批、0 失败、**记录数不变（无重复插入）**、`start` 26ms 返回（非阻塞）、完成 `pending` 归零、二次启动幂等。
  - **真浏览器点按钮冒烟**：页面显示「库里有 500 条…」，点击后跑完显示「完成：共改了 500 条标题，跑了 63 批。」，按钮恢复可用。

### Added — v14：`memory_propose_self` —— 模型提议、用户一锤定音的「自我认知」写入

> **一句话**：以前模型对自我认知只有读权限，用户说「以后 Word 都用宋体小四」只能靠人自己开设置页手敲。现在模型可以先出一份**提案**（不写盘），用户点头后一句话落盘。写入链路复用设置页同一个 `writeSelfOverride`（含 revision 乐观锁），两个入口不会互相覆盖。

- **新增 `lib/self-tool.js`**（约 300 行，纯对象、可脱离宿主单测）：
  - **两段式，不是一次性写**。DSH 工具注册表没有 elicitation/确认钩子（已核 `dsh-tools` 无此表面），所以「一键确认」按 `memory_organize` 同款协议实现：先不带 `apply` 调用 → 只返回提案（`action:"proposed"`，**零写盘**）；用户明确同意后再带 `apply:true` → 落盘（`action:"applied"`）。这样既守住 `renderSelf` 尾部那句「模型只能提议」的契约，又不需要用户手敲。
  - **增量合并，不整体回传**。设置页的 `/self.update` 要整份节点数组，让模型回传整份 = 一次截断就静默删掉用户的人格文本。本工具只接收它要改的那一条，自己「读 → 合并 → 写」，`expectedRevision` 做并发保护（陈旧 revision 被拒而不是覆盖）。
  - **同标题即更新**。标题（小写比较）已存在则原地改 `body`/`kind`，不新增——同一个偏好说两遍不会变成两条节点。
  - **节点数硬上限 24**。`renderSelf` 无预算无淘汰、每轮全量注入，不加闸「再加一条偏好」会把人格写成一面墙。满了明确拒绝并提示去设置页合并/删除。
  - 长度守卫沿用 `tree.js` 的 `MAX_TITLE(120)` / `MAX_BODY(600)`；kind 非法回落 `preference`。
- **`lib/index.js`**：在 `selfEnabled === true` 时注册该工具；注册失败**fail-soft**（写 `~/.dsh/storages/memory-self-tool-register-error.txt` 并从日志告警），绝不拖垮 `memory_stats`/`memory_save`/召回等其它工具。
- **验证（不是「看起来对」）**：
  - 新增 `test/self-tool.test.js` 8 条：提案零写盘 / 应用写盘并 bump revision（`needsRestart:false`，当场生效）/ 同标题更新不增数 / 满 24 拒绝且零写盘 / kind 回落 / 超长正文拒绝 / 陈旧 revision 被拒。
  - **用 asar 里的真实 `@deepseek-ai/dsh-tools` 跑 `defineTool` 编译通过**（`parameterSchemaSpecToJsonSchema` 输出 `required:["title","body"]`，`defineTool` 返回工具对象），并加了反例证明 `required:false` 会抛 `parameters.x.required must be true when present`——说明这个「静默不激活」的坑确实存在且本工具没踩。上一次因 `required:false` 导致「1 entry did not activate」的教训在此固化。
  - 全量 **464 项 / 463 通过 / 0 失败 / 1 跳过**（新增 8 条）。
- **已知行为（v14.1 更正）**：写入后**当场生效，无需重启**——`publishSelf` 每个 `agent/pre-step` 都调 `readSelfOverride()` 重读同一个 store 文件并重渲染，文本变了就 `replace` 掉 surface 上的 `memory:self` 消息。v14 初版把 `needsRestart` 硬编码为 `true` 并在 reason 里写「下一会话生效」，是**错的**；已实机验证：会话中途写入的节点出现在下一轮的注入块里。同步修正了 README、本条测试断言与返回值。

### Added — v13：侧栏「上下文组成」与 LTM 页支持展开看全文

> **一句话**：之前两处都看不全——LTM 页**根本没把正文发出来**（只发 `title.slice(0,80)` + 80 字摘要），侧栏则被 `preview.slice(0,160)` + CSS 单行省略裁掉。现在两处都能点击就地展开完整原文（限高内部滚动、保留换行缩进）。

- **LTM 页数据层（`lib/ltm-view.js`）**：`buildLtmView` 的 `members[]` 补发 `id` + **完整 `body`**（上限 `BODY_MAX=40000` 字符，防单条巨型记录撑爆响应；真实库最长仅 1306 字），`title` 上限由 80 提到 400；`works[]` 新增 `pivotBody`（未截断的 work 摘要）。实测 571 条成员全部带 body，`/data.json` 约 218 KB。
- **新增 `GET /record?id=`**：按 id 取单条完整正文（只读、跳过 archived/superseded），供极端超 `BODY_MAX` 的记录懒加载全文，`BODY_MAX` 永不真正藏字。新增导出 `readRecord(id, store)`。
- **LTM 页前端**：成员行、work 摘要行可点击，在原位下方展开全文块（`.bodybox`：`pre-wrap` 保留换行、`max-height:340px` 内滚）；折叠态标题单行省略（`.mline .tt`），展开态换行显示完整标题；标签「全文/收起」「展开全文/收起」。
- **侧栏上下文（`lib/context-detail.js`）**：`rowOf` 新增 `text`（完整正文，上限 `TEXT_MAX=20000`）与 `truncated`；`preview` 仍是 160 字单行。`buildContextDetail` 加**总预算** `SNAPSHOT_CHAR_BUDGET=600000`：逐行累计，超预算的后续行退化为「仅 preview」（`text` 置空、`truncated=true`），防止每步重建的快照无限膨胀（实测 82 行 ≈ 145k 字，预算处 30 行 × 20000 字触发降级）。
- **侧栏前端（`lib/client.js`）**：`renderRow` 改为可点击展开（`openRows` 状态），展开态 `pre-wrap` + 限高内滚，出现「全文/收起」；超出预算的行显示「已截断——完整内容可在 LTM 页看」。上下文标题行加「在 LTM 页看全文 ↗」直达链接。
- **测试**：全量 449 项 / 448 通过 / 0 失败 / 1 跳过（新字段为增量，旧断言不变）。
- **已知边界**：侧栏单条上限 20000 字、整份快照 60 万字，超出会降级为 preview（避免把超大上下文快照塞进 /context.json）；LTM 页单条上限 40000 字，超出走 `/record` 懒加载。两者对真实数据（单条最长 1306 字）均不触发。

### Added — v12 阶段 1：向量召回（可选第 4 路信号，默认关闭）

> **一句话**：给 LTM 召回加了**语义**这一路（bge-small-zh-v1.5 量化，512 维），补纯词法跨不过的「多大↔24 岁」这类零字面重合的鸿沟。**默认关闭**，装上依赖并开启才生效；装不上则静默退回纯词法，绝不抛错。全集 714 题实测 **+5.32pp（64.21%→69.53%）**，McNemar p=1e-4。

- **新增 `lib/embedder.js`**（唯一的模型入口）：
  - **可选依赖**：`@huggingface/transformers` 放进 `optionalDependencies`，运行时 `await import()` 解析；找不到就 `load()` 返回 `false`、`encode*` 返回 `null`，召回自动退回纯词法。**一轮绝不能因为优化缺失而失败。**
  - **分块编码**：一次 2000 条会把 RSS 顶到约 2.6GB；分块 32 只多花约 1 秒，峰值降一个数量级。
  - **旁挂缓存（id+rev+文本 作键）**：向量**不写进 record**（退休清 body 会让向量成僵尸，把作废值喂给模型）。rev 或文本一变，键就变，自动重算。
  - **增量预热**：每次 pre-step 最多编码 `embeddingMaxNewPerCall`（默认 256）条，避免首次冷启动卡住一步；未预热的节点这轮不投票，下一轮继续补，召回随预热**单调改善**。
- **`lib/recall.js`**：
  - 新增纯函数 `cosine(a,b)` 与 `vectorRank(docs, queryVector, docVectors, {topK,minCos})`——**同步、确定性**，接收已算好的向量，不自己编码（保住 `recall()` 的同步契约与 provider 缓存）。
  - `hybridRank` 增加**第 4 路（可选）**：`queryVector && docVectors` 存在时才启用，权重 `vectorWeight`（**默认 3**，不是 1）。**w=1 会让 1 路语义票输给 3 路词法票**（实测掉分）；w=3 = 词法通道数时 +5.32pp、零人物退化。没有向量时结果与 3 路 hybrid **字节级一致**。
  - `selectRecall` / `recall` 支持 `strategy: "bm25" | "hybrid" | "hybrid+vector" | "vector"` 并透传向量；`hybrid+vector` 无向量时自动退 `hybrid`，`vector` 无向量时也退 `hybrid`。
- **`lib/index.js`**：
  - `appendRecall`（异步上下文）先编码 query + 取新鲜 docVectors，再传入仍同步的 `recall()`；编码任何异常都只是没有向量、退纯词法。
  - `memory_recall` 工具走**同一 strategy + 同一个 embedder**，避免「自动注入块」与「工具调用」两条通道排序漂移。
  - `memory_stats` 新增诊断字段：`recallStrategy / embeddingEnabled / embeddingReady / embeddingFailed / embeddingCached`，用来一眼分辨「向量召回静默没开」与「正常工作」。
  - 新增 Config：`recallStrategy`(默认 `bm25`)、`recallMinDice`(0.05)、`recallMinLcs`(2)、`embeddingEnabled`(false)、`vectorWeight`(3)、`vectorMinCos`(0.30)、`embeddingModel`、`embeddingMaxNewPerCall`(256)。**默认路径不变**：不配就是原来的 bm25。
- **参数与实验逐字对齐**（这是 +5.32pp 能复现的前提）：生产默认值对齐 bench 验证跑——`minDice=0.05, minLcs=2, minCos=0.30, rrfK=60, vectorWeight=3`（注意 `hybridRank` 原有的 `minDice` 默认 0.2 是老的调参，向量路径由 Config 显式传 0.05）。
- **等价性闸门 `bench/verify-vector-equivalence.mjs`**：随机 400 语料 × 4 组配置 = **1600 组排序**，生产 `hybridRank` 与 bench 的 `hybridPlusVectorRank`（就是产出 +5.32pp 的那份）**逐条一致**。跑：`node bench/verify-vector-equivalence.mjs`。
- **端到端冒烟 `bench/smoke-stage1.mjs`**（真模型）：词法 0 命中的「我爸多大」→ 融合捞回「24 岁」；精确标识符 `retainTokens` 仍居首；增量预热、rev 失效重编码、缺依赖退纯词法全部通过。
- **测试**：新增 `test/vector-recall.test.js`（11 条），覆盖 `cosine`/`vectorRank`、无向量零回归、语义补盲、**权重确实乘上去**、`recall()` 透传、`indexText` 一致、缺依赖兜底。全量 **449 项 / 448 通过 / 0 失败 / 1 跳过**。
- **诚实边界**（不掩盖）：
  - 只测 6 个中文社交闲聊人物、`bge-small-zh-v1.5` q8 单一模型；换模型/换语种/换领域**必须重测 w**。
  - 有 **9 题退化（1.84%）**，集中在 P16/P17/P20/P12 这类「同一事实多种措辞、证据碎」的人物——向量偶尔把弱语义邻居挤到第 1 名。是已知残留，未做「词法保护位」优化。
  - **纯向量不可用**（P20 精确标识符会崩），向量只能**补充**词法，不能替代。
  - 时延：编码器常驻 + 每步编码 query（约 2ms）+ 检索（约 3ms）；首次冷加载模型约 0.3–7s（本地缓存），已做成后台预热不阻塞。
- **发布形态**：`files` 仍只有 `cordis.patch.yml` + `lib/`；模型不进包（运行时下载 + 本地缓存）。版本 `0.3.0` → `0.4.0`。

#### 已在 production 启用（2026-11-26，本机 desktop profile 验收）

> 阶段 1 从「默认关闭的可选代码」变成「一个真实 profile 里正在工作的第 4 路信号」。

- **部署四件套**（详见 README「怎么开启」）：① profile 副本为 0.4.0（与源码逐文件 SHA256 全等）；② `@huggingface/transformers@4.3.2` + `onnxruntime-node` 已就位（`nodeLinker: hoisted`，由 `file:` 依赖的 `pnpm install` 带出）；③ `bge-small-zh-v1.5` 缓存于 `~/.dsh-memory-models`（23MB）；④ `cordis.patch.yml`：`recallStrategy: hybrid+vector`、`embeddingEnabled: true`、`vectorWeight: 3`、`vectorMinCos: 0.30`、`recallMinDice: 0.05`。
- **上线验收（`memory_stats` 实测，重启后回读）**：`embeddingReady: true`、`embeddingFailed: false`、`recallStrategy: "hybrid+vector"`、`embeddingCached: 256`、`recallAttempts: 1`——即模型已常驻并完成首批编码，不是「配了没生效」。
- **生产路径端到端**：词法 0 命中的「我爸多大年纪了？」→ 融合召回捞出「24 岁」并居首；精确标识符 `retainTokens` 仍稳居 top1（无退化）。
- **实测开销（709 条真实 LTM，稳态中位数）**：整段召回 **约 33 ms/步（p95 ≈ 63 ms）**，其中**向量路只新增约 7 ms**，其余是原有词法开销；模型+向量常驻约 **130 MB**；冷加载 0.2–0.5 s（本地缓存，后台预热）。
- **数字口径更正**：早前记录的「每步 4.6 ms」是**小规模微基准**（几百条、仅计编码+检索差值），不是 709 条上的整段耗时——以本节的 33 ms / p95 63 ms 为准，避免后续误读为「几乎零开销」。
- **测试基线**：全量 **449 项 / 448 通过 / 0 失败 / 1 跳过**（27 个 `*.test.js`）。

### Fixed — 真实召回链路召回率 0%（两处断链，同一个病根）

> **一句话**：这套召回在**真实链路上是 0%**，不是 45%。正确答案在候选里（35%），但模型看到的块里从来没有它。

- **怎么发现的**：先前用「复刻的理想臂」（8k 预算、不截断）量到 45%–55%，那是**上界**，不是实际能力。这次改成驱动**插件自己的生产路径**（`fetchCandidates → recallFromCandidates`）跑 MemoryAgentBench AR+CR（各 50 题、共 100 题），一量就露馅：`recall = 0.0%`。
- **关键对照数据**：
  - `inSelectedBeforeExcerpt = 35%` —— 答案**确实进了**候选集；
  - `answer-in-first-600-chars = 0/50` —— 但渲染出来的 600 字里**一次都没有**答案。
  - 这是「排序完美、召回为零」的典型签名：检索层没错，输出层把答案裁掉了。
- **根因（两处，同一个病根：预算按「模型看不到的全文」计费）**：
  1. **`excerpt()` 永远取事件开头**。被召回的事件是**一整个 turn / 一次工具结果**，普遍 8–10 KB；而答案坐在该事件的**第 837–8926 字符**处，头 600 字根本够不着。
  2. **`selectRecall` 按事件完整全文计 token**（10 KB ≈ 3600 tok）。`budget = 1200` 时**永远只进 1 条**（且第一条即使超预算也强制放行），于是 `eventChars` 上限与 `topK` 全部**沦为死代码**。
- **修复**（`lib/session-recall.js`，仅此一个文件）：
  1. 新增 `excerptAround(text, limit, terms)`：按查询词**类 IDF 加权**（词越长、在本文中越罕见权重越高）选出最佳命中点，把窗口**居中**切在命中词上，起点就近对齐句读边界，两端以 `…` 标记为切片；无 `terms` 或无命中时**回落到原头部截断**（向后兼容）。
  2. `fetchCandidates` 把 ranker 实际使用的 `terms` 带到每一行；`toCandidate` 透传 `terms`（缺失时不加字段，老调用方行为不变）。
  3. `selectRecall` 改为**按实际渲染的摘录计费**，并按**剩余预算自适应**每条 `eventChars`（下限 200，剩余不够一个有效片段就 `break`），选中项携带 `excerptChars`。
  4. `renderRecallBlock` 优先使用 `item.excerptChars`，保证**预算记账与实际渲染一致**。
- **效果（同一批 100 题、同参数对照）**：

  | 口径 | 总召回 | AR | CR |
  |---|---|---|---|
  | 真链路基线（修复前） | **0.0%** | 0.0% | 0.0% |
  | 修复后（默认参数 `budget=1200, topK=5, eventChars=600`） | **45.0%** | 78% | 12% |
  | 预算抬到 3600 | 55.0% | 82% | 28% |

  **关键是：一个默认参数都没改**，45 个点全来自修 bug——不来自加预算。
- **回归测试**（`test/session-recall.test.js` 新增 3 条，钉死这两类断链）：
  1. 5 KB 事件、答案在中间：600 字摘录必须**含命中词**且带 `…` 切片标记；
  2. 无 `terms` 时仍**回落到头部截断**且受上限约束（向后兼容）；
  3. 6 条 ~8 KB 事件、`budget=1200`：必须**进得去 ≥3 条**（证明 `topK` 不再是死代码），且渲染块长度受控。
- **全量**：`432 项 / 431 通过 / 0 失败 / 1 跳过`。
- **部署**：`lib/session-recall.js` 已同步到 profile 内置副本 `~/.dsh/profiles/desktop/node_modules/dsh-memory/lib/`（旧版留 `.bak-before-recallfix`），并对安装副本做了加载冒烟测试（`excerptAround` 导出正常、长事件里的 needle 能被 600 字摘录抓到、块长在预算内）。**仍需重启桌面端**：运行中的进程还在跑旧代码。
- **剩余短板（如实记录，不是待办借口）**：
  - **CR 12% 是任务属性**：多跳问答的答案与问题**没有字面重合**，纯词法打分天然够不着；抬预算可到 28%，但仍显著低于 AR。
  - **AR 排序天花板约 86%**：约 14% 的题在 `topK=5` 内根本没有正确块，再往上需要**语义检索（embedding）**，不是调参能解决。
  - `budget=1200` 是 `plan` 侧 D12 的硬约束，本次**未动**；若要更高召回需显式放宽 recall 区预算。

## [0.3.0] - 2026-11-13

> 本段收口 v11 / v12 功能与修复，以及发布工程收尾（CI 工作流、打包卫生、版本号对齐）。详细条目见下方各小节。

### Added — CI 工作流（GitHub Actions）

- **新增 `.github/workflows/test.yml`**：push / PR 到 `main` 及手动触发时，在 `ubuntu-latest` 上以 Node **22 与 24** 双版本跑 `npm test`（矩阵，`fail-fast: false`）。
- **不装依赖、不锁版本**：本项目 `package.json` 无 `dependencies`/`devDependencies`，宿主依赖全在 `peerDependencies`，且全部测试仅 `import` `node:` 内置模块与仓库内相对路径，故工作流**不执行 `npm ci`/`npm install`**（仓库亦无 lockfile）。少一步、少一处失败面。
- **跳过是设计行为，不是失败**：`test/ltm-domain.test.js` 有意借宿主 profile 的真实 `zod` 与 `@deepseek-ai/dsh-storage-domain` 做契约验证；CI 上无 DSH profile，该文件 4 条会自动 skip（`t.skip`），其余照跑。**离线实测**：在无 `~/.dsh` 的空 HOME 下 `npm test` = 429 项 / **425 通过 / 0 失败 / 4 跳过**，**退出码 0**，与 GitHub runner 预期一致。
- README 顶部加 CI 徽章，直观反映 `main` 的健康状态。

### Changed — 发布工程收尾

- **发布包剔除备份文件**：`files` 白名单含 `lib/`，npm 规定白名单内无法用 `.npmignore` 排除，故 `lib/` 下三个 `.bak-v11`（`client.js.bak-v11` / `index.js.bak-v11` / `ltm-view.js.bak-v11`，合计 120KB）会被打进 tarball。已移出 `lib/` 至仓库根 `_archive/`（代码无任何引用）。`npm pack --dry-run`：**32 文件 / 193KB → 29 文件 / 156KB**，包内 0 个备份文件。
- **补发布卫生文件**：新增 `.npmignore`（排除 `*.bak*`/`src/`/`test/`/配置等，仅保留 `README.md`、`CHANGELOG.md`）与 `.gitignore`（排除 `node_modules/`、备份、构建缓存）。
- **版本号对齐**：`package.json` `0.2.0` → `0.3.0`，与本轮 v11→v12 的功能增量对应（此前版本号长期滞后于实际能力）。

### Fixed — 单元测试误读真实自我认知文件（测试隔离缺失，非产品缺陷）

- **现象**：全量 `npm test` 429 项里恒有 1 项失败——`test/plugin.test.js`「a changed self tree replaces its own copy instead of appending」。断言 `notDeepEqual` 比对「改前 vs 改后」的 self 文本，实测两边**逐字相同**，失败信息里 actual 与 expected 一模一样。
- **根因（两层，都在测试侧）**：
  1. 测试辅助 `step(session, stats, overrides, deps)` 只把 `deps` 透传给了 `foldIfNeeded`，**没有透传 `publishSelf`**——而 `publishSelf` 的可注入参数 `options.loadOverride` 正是要靠 `deps` 送进去。于是它永远走默认分支 `defaultLoadSelfOverride()`，去读真实的 `~/.dsh/storages/dsh_memory_self.json`。
  2. 该用例用「把编辑 append 到 surface」来模拟一次改动，但 `publishSelf` 的取值顺序是 **store → surface → 默认**，真实 store 存在时 store 恒赢，直接盖掉用例伪造的编辑 → 前后文本相同 → 断言落空。
- **为何以前是绿的**：真实 store 文件是 v12 新增的覆盖层，且内容恰为此前默认值。只有当用户真的在设置页改过、存过盘（本例首条 title 曾为「身份」，与默认同字）时才不冲突；一旦 store 与用例伪造值不再巧合一致，或环境里压根没有该文件，结果就随机化——**测试静默依赖开发者本机状态**，是典型的隔离缺陷。
- **修复**（仅改 `test/plugin.test.js` 的 `step` 辅助，`lib/` 生产代码零改动）：
  - `step()` 现把 `deps` 一并传给 `publishSelf(agent, stats, selfNodes, selfDeps)`；
  - 并给 `selfDeps` 设**隔离默认值** `{ loadOverride: () => null, ...deps }`——除非用例显式注入 reader，否则 `publishSelf` 一律不读真实文件，退回 surface/默认值。显式 `deps.loadOverride` 仍最高优先。
- **验证（proof, not hope）**：
  - 单文件 `node --test test/plugin.test.js`：**31/31 通过**（原 1 失败消失）。
  - **敌意 HOME 反证**：把一个临时 `USERPROFILE` 下 `.dsh/storages/dsh_memory_self.json` 的 title 改成用例里那句「改过的身份」（若测试仍读真实文件，断言必然翻车），在该 HOME 下跑同一文件仍 **31/31**——证明它确实不再触碰真实文件。
  - 全量 `npm test`：**429 项 / 428 通过 / 0 失败 / 1 跳过**，回到全绿基线。

### Added — v12 设置页可直接编辑自我认知（4 条可改 + 增删 + 恢复默认）

- **背景**：v11 的「发布自我认知」只是个开关，改不了正文。用户要「直接改自我认知」。取证发现一个结构性事实：**自我认知原本根本没有持久化存储**——它只是挂在本会话 surface 那条 `memory:self` 消息的 `source.nodes` 上（`pipeline.js` `publishSelf`），每次从日志重建；新会话没有历史，就退回 `self.js` `defaultSelfNodes()` 的 4 条默认值。所以只改界面上的字没用：开新会话立刻丢。
- **做法**：新增独立覆盖层 `~/.dsh/storages/dsh_memory_self.json`，`publishSelf` 取值顺序改为 **store → surface → 默认**（`override ?? nodes ?? readSelfNodes(...) ?? defaultSelfNodes()`）。
  - `lib/self-store.js`（新）：`readSelfState` / `readSelfOverride` / `writeSelfOverride` / `resetSelfOverride` / `normalizeSelfNodes` / `selfView`。只持久化用户可见字段（id/kind/order/title/body），其余结构字段（zone/parentId/weight/pinned/rev/archived）读出时**重新推导**，手改文件也注入不了非法节点。校验**拒绝而非截断**（超 600 字直接报错）。读失败一律回默认、绝不抛异常（折叠每步都跑，坏覆盖文件不能拖垮插件）。
  - `lib/pipeline.js`：`publishSelf(agent, stats, nodes, options)` 增可选 `options.loadOverride`（测试/嵌入方可注入），默认读真实覆盖文件；无文件返回 null，行为与改动前**逐字节一致**。
  - `lib/index.js`：7788 服务注入 `getSelf / updateSelf / resetSelf`。
  - `lib/ltm-view.js`：新增 `GET /self.get`、`POST /self.update`（409 版本冲突 / 400 校验拒绝 / 503 无服务）、`POST /self.reset`。
  - `src/client/SettingsPage.tsx`：新增独立 `SelfEditor` 组件（标题 + 类别下拉 + 正文 textarea + 删除；「＋ 新增一条」「保存自我认知」「撤销修改」「恢复默认」），与偏好设置那张卡状态隔离。
- **「恢复默认」写默认值、不删文件**：只删文件的话，当前会话 surface 仍挂着改过的节点，下一次 `publishSelf` 会读回来——用户点了恢复却看到旧内容。写默认值让覆盖文件始终是权威源。
- **验证**：新增 `test/self-store.test.js`（19 项）+ `test/ltm-view.test.js` 增 6 项 self 路由。全量 `npm test`：**429 项 / 428 通过 / 0 失败 / 1 跳过**。
- **实机演练**：对 profile 副本起临时服务实测 get→update(200,rev+1)→get 反映→空数组(400)→reset(200,回 4 条)，全过；`selfStorePath` = `~/.dsh/storages/dsh_memory_self.json`。
- **注意**：运行中的 7788 是旧代码，`/self.get` 现在 404，**需重启桌面端**新路由才生效。

### Added — v11 图形化设置页（DSH 设置壳里的独立「记忆」一栏）

- **背景**：DSH 设置壳（`settings.section` 槽）是插件可注册的，但 dsh-memory 一直只能改 `cordis.patch.yml`。取证过三个卡点：① `dsh-settings` 的 `volatileForm()` 只把 `.volatile()` 字段放进表单、写入亦按 `isVolatilePath` 校验，非 volatile 直接抛错；② `.volatile()` 会把字段包成 cosmokit `Volatile`（`config.x` 变对象，需 `.get()`），而 `apply` 里全是直接读 `config.x`，硬加会全错；③ 第三方 namespace 不对设置 RPC 域开放，需插件自带 fenced 路由。
- **做法（照 better-sidebar 的路子，不硬刚）**：
  - `lib/index.js`：`Config = withLiveFields(ConfigSchema)` —— 把 7 个字段（`retainTokens` / `volatileBudget` / `recallEnabled` / `recallTopK` / `distillPolicy` / `selfEnabled` / `verbose`）`.volatile()`；`apply` 开头 `config = unwrapVolatileConfig(config)` 一次性解包成只读普通视图，**其余 ~100 处 `config.x` 读取一行未改**。
  - `lib/index.js`：在 `ctx.inject(['settings'])` 里用 `ownEntryId()` 解析本插件行 id，暴露 `getSettings/updateSettings` face（内部调 `describe`/`update`），接到 7788 服务。
  - `lib/ltm-view.js`：新增 `GET /settings.get`、`POST /settings.update`（沿用同一套 CORS + 本机 127.0.0.1 策略；409 = 版本冲突、400 = 校验拒绝、503 = 无设置服务）。
  - `src/client/SettingsPage.tsx` + `index.tsx`：新页注册进 `settings.section`（id `dsh-memory`，order 60，label「记忆」），自绘 7 个控件、脏检查和保存/撤销，直连 7788。
- **验证**：全量 `npm test` **404 项 / 403 通过 / 0 失败 / 1 跳过**（与改动前一致）。`Config` 取证：7 字段 `meta.volatile=true`、默认值保留、raw parse 确实包成对象、解包后全为普通值、`toJSON→重建` 后 volatile 仍在。7788 路由临时实例（port 0）实测 8 项全过：preflight 204 / GET 200+ACAO / 合法写 200 且 revision+1 / 陈旧 revision 409 / `retainTokens<1000` 400 / 坏 JSON 400 / GET 打 update 405 / 无 face 503。
- **注意**：正在运行的 7788 是启动时 listen 的旧代码，改文件不热重载，**需重启桌面端**新页才出现。

### Fixed — 归档的 work 枢轴不会被复活 → 工作组永久变孤儿

- **现象**：`work:acs论文获取` 一个组有 36 条活跃成员，却对应一个 `archived:true` 的枢轴 `ltm-e0b009f94b306868`——面板里该组没有卡片、召回时丢 work 卡。全库扫描：这是**唯一**一组「成员活着、枢轴却被归档」的真孤儿（其余 9 个无枢轴组都是 ≤2 条的新小组，属正常待提炼）。
- **根因**：`applyWorkPivots`（`lib/promote.js`）用内容无关的稳定 id `pivotIdFor(work)` 取枢轴，`let pivot = byId.get(pid)` 取到后**从不检查它是否 `archived`**。一次预算淘汰把枢轴归档后，之后每轮整并都直接复用这个归档枢轴、还把成员 `parentId/pivotId` 往回挂——形成「36 成员 ↔ 归档枢轴」的死结，永不恢复。这与之前那次「恢复被误封枢轴」是同一类问题的不同入口：那次是手动改数据治标，这次治本。
- **为何现在暴露**：当前实际并未超预算（212 节点 / 27303 tokens，上限 500 / 200000）。说明该枢轴是在**早前某个超预算时刻**被淘汰归档的，之后预算回落，但归档状态再没人恢复。
- **修复**（`lib/promote.js` `applyWorkPivots`）：分组循环里，若 `pivot && pivot.archived === true` 且该组仍有 **≥2 条活跃成员**，则复活（`archived:false`）并计入新统计 `stats.pivotsRevived`。安全性：
  - 只复活「成员确实活着且够 ≥2」的枢轴——成员解散到 <2 的组根本进不到这一分支；
  - 复活后若总量被顶超预算，紧随的淘汰 pass 会按权重/生日重新淘汰最小者，不会造成预算失控；
  - 只有 `archived true→false` 是真实变更，其余 idempotent，diff 稳定。
- **验证**：新增 2 条回归测试（`test/work.test.js`）：①「work 仍有 ≥2 活跃成员时归档枢轴被复活、成员重新挂载」；②「组解散到 <2 时归档枢轴保持归档、不复活」。全量 `npm test`：**404 项 / 403 通过 / 0 失败 / 1 跳过**。
- **真实台账预演与自愈路径**：用新 `applyWorkPivots` 在真实台账（264 条）上干跑，差异**精确命中 1 条**——`ltm-e0b009f94b306868` 的 `archived true→false`，`pivotsCreated:0 / pivotsLinked:0 / evicted:0`，其余 263 条一字不动。已把 `lib/promote.js` 同步 profile 副本（hash 一致 + `node --check`）。
  - **不直接手改盘上文件**：本轮对话期间该台账被运行中的宿主进程（`DeepSeek Harness.exe`）实时改写（335278 → 271741 字节），内存副本会在下次写回时覆盖外部修改。正确路径是**重启后由新代码在第一轮整并自动复活**（`runPromotePass` 每轮都会调 `applyWorkPivots`；`archived true→false` 是真实变更，会写回）。另存了备份 `dsh_memory.json.bak-20261113-135250`。
- **文档**：README 基线更新为 `25 个 *.test.js / 404 项 / 403 通过 / 1 跳过`。

### Fixed — seqRange 起点锚错（锚到记忆检查点，且会倒挂）

- **现象**：`sources[].seqRange` 已写入，但值不对。真实台账 258 条里 8 条带该字段，**8 条全部**的起点都是「记忆检查点」那条 user/message 的 seq，而非真实内容；其中 1 条（`ltm-1495ce75`）因此出现 `[26822, 26812]` **起点>终点**。`memory_fetch(seq, sessionId)` 会把起点解析成检查点（一段摘要）而非原始事件——跨会话取回「拿回的是摘要，不是原文」。
- **根因**：折叠总从 run 的第一个 surface 节点开始，而在稳态下那个位置正好是上一次折叠留下的检查点；它的 seq 是「折叠当时的最大号」，比其后的真实节点都大（`26356 → 26467 → 26822 → 26852 → 26905` 一路如此）。`fold.js` 的 `startSeq = nodes[run.start].seq` 因此取到检查点。这是 fold.js 一直存在的语义问题，v10 新增的 `seqRange` 只是把它暴露出来。
  - **不能改 fold.js**：`surfaceOp.startSeq` 供生产端 `indexOf(startSeq)` 定位并替换旧检查点，必须保留「从检查点开始」，否则检查点会越积越多。
- **修复**（`lib/pipeline.js`，仅改导出侧）：
  1. `materialForRange()` 的 `seqRange` 改为「被 shadow 的节点里、**排除检查点**之后的真实内容 min/max」。既修倒挂，也修「指向摘要」。
  2. 同函数遍历时**跳过 `sourceKind === "memory"` 的检查点**，不再把上一块的摘要当原料再喂给蒸馏器（此前记忆在吃自己的尾巴）。
- **验证**：
  - 新增回归测试 `test/plugin.test.js`「a second fold anchors seqRange on real content, never on the carried checkpoint」；已用「临时回退修复」证明该测试在坏代码下**必红**（`seqRange start must not be the carried checkpoint`），修复后**必绿**。
  - 全量 `node --test`：**402 项 / 401 通过 / 0 失败 / 1 跳过**。
  - 真实台账回填：8 条全部改到正确跨度，复查 **0 条倒挂**（`[26467,26764]→[26429,26764]`；`[26822,26812]→[26766,26812]`；`[26852,26874]→[26813,26874]`；`[26905,27089]→[26875,27089]`）。回填脚本 `scripts/backfill-seqrange.mjs`（默认 dryRun，`--apply` 落盘并先备份）。
- **部署**：`lib/pipeline.js` 已同步 profile 副本（hash 一致 + `node --check`）；**代码与台账回填都需重启桌面端才生效**（LTM 表在内存中打开，外部改文件在下次写回时会被覆盖）。
- **重启后实机复验（2026-11-13 13:34，进程 13:32 启动）**：
  - 应用已回写 `dsh_memory.json`（13:34:43），**8 条回填值全部保住、0 条被内存旧版覆盖**——说明回填与新代码对齐正确，写回无损。
  - 重启后新代码自产 **2 条新记录**（`ltm-1b6f745c`、`ltm-8ba78266`，同源 `session-9227cac5`，`seqRange:[27092,27527]`），未倒挂。
  - 关键判据：对本会话直接 `memory_fetch(27092)` 返回的是**一条 3801 字的真实内容事件（recall 注入消息），而非折叠检查点**——证明新锚起点指向真实内容，端到端修复成立。

### Added — 跨会话取回 + LTM 记录带事件锚（seqRange）

- **动机**：`memory_fetch(seq)` 原先只认当前会话；LTM 记录里的指针一旦跨会话就失效。而 `sources[].seqRange` 在 schema 里**早就存在**（`ltm-domain.js:48`），只是从未被写入——数据模型一直缺一个生产者。
- **改动 1（取回侧）**：`lib/fetch-tool.js`
  - `parameters` 增加可选 `sessionId`。**不能写 `required: false`**——本 build 的 `compilePropertyMap` 会以 `parameters.X.required must be true when present` 拒掉整个插件加载，可选参数只能省略 `required` 键。
  - `execute` 取值优先级：`args.sessionId`（trim 后非空）→ `exec.agent.session.id`。空串/纯空白/非字符串一律回落当前会话，所有既有指针行为不变。
  - **重启后真·跨会话实机演练（2026-11-13）**：用 `memory_fetch(seq=14, sessionId="session-61eedb43-…")`（memory-3 旧项目、5 天前）跨会话取回，拿到 9915 字原文，内含 `MCP servers: [easyeda,keil,numen]`（旧项目配置）；对照组本会话同 seq=14 为 9976 字、模型串与 MCP 列表均不同——证明 `sessionId` 确实切换到目标会话读取，而非落到当前会话。分页续读 `offset=6000` 返回 `[6000,9915)`、`nextOffset=-1`，跨会话分页亦正常。
- **改动 2（记录侧）**：
  - `lib/pipeline.js`：`materialForRange()` 增加返回 `seqRange`。**（早期实现直接取 `[plan.startSeq, plan.endSeq]`；后经查证起点会锚到记忆检查点、并能倒挂，已在下方「Fixed — seqRange 起点锚错」修正为真实内容 min/max。）** 附 `Number.isFinite` 守卫——缺任一边时**不产出该字段**，否则 `[undefined, undefined]` 长度仍为 2，会骗过下游所有数组长度检查、把空锚写进台账。
  - `lib/distill.js`：`distillTurn()` 把该 span 铺到**每一个**产出节点（task/decision/episode）上；缺省或形状不合法时不加字段（老调用方原样工作）。
  - `lib/promote-runner.js`：晋升时把节点的 `seqRange` 透传 `toLtmRecord`，落成 `sources[].seqRange`。
- **验证**：
  - 全量 `node --test`：**401 项 / 400 通过 / 0 失败 / 1 跳过**（新增 7 条测试：fetch 2 条、distill 2 条、promote-runner 3 条）。
  - 真实台账（`~/.dsh/storages/dsh_memory.json`，247 条 / 220 live）基线 `seqRange` 记录 = **0**；用真实代码跑一次 fold→distill→promote，新记录带 `seqRange:[22480,22507]`，而同场对比的 turn 302/304 旧记录仍无该字段——**新旧共存、向后兼容**。
  - `plan.startSeq`/`plan.endSeq` 已核对确为真实字段（`fold.js` typedef 第 70–71 行，赋值处取 `nodes[...].seq`），不是猜测。
- **部署**：4 个文件已同步 profile 副本（MD5 一致 + `node --check` 通过）。同步前做了全量比对：25 个 lib 文件里只有这 4 个不同，说明副本此前一直同步，不是长期脱节——**凡改 `lib/` 下非 client 文件，也必须同步 profile 副本**（此前只记录了 `client.js` 的坑）。

### Fixed — 面板「展开明细」超长内容被裁掉、看不见也够不着
- **现象**：明细展开后条目多（几十上百条），超出的部分直接消失，没有滚动条，无法查看。
- **根因**：`src/client/MemoryView.tsx` 的 `renderBuckets()` 明细容器只有 `marginTop: 6`，**既无高度上限也无 `overflow`**。展开的桶把容器越撑越高，超出面板可视区的部分被直接裁掉，浏览器也没有机会生成滚动条。
- **第一版修复（未根治）**：给明细容器加 `maxHeight: min(46vh, 360px)` + `overflowY: auto`。重启后用户反馈**仍无滚动条**——说明只给明细区加限高不够：面板根容器本身没有滚动出口，明细区连同它自己的滚动条一起被父级裁掉了。
- **第二版修复（v10.1，双保险）**：
  1. 明细区 `maxHeight` 改为**纯数字 340**（React 转 `340px`），不再依赖 `vh`/`min()` 解析；
  2. 给 `MemoryView` 根容器加 `height:100%` + `maxHeight:100%` + `boxSizing:border-box` + `overflowY:auto`，作为整个面板的滚动兜底——父级给了确定高度（右侧栏通常如此）时所有超长内容都能滚到；父级高度 auto 时这两条是空操作，不会更糟。
  3. 加版本探针 `client v10.1-scroll`（显示在面板最底部地址行下方），用于肉眼确认页面是否真的加载了新 bundle——若看不到它，就是 bundle 没刷新，而非样式无效。
- **验证**：`npx tsdown` 打包成功；产物校验 `v10.1-scroll`/`maxHeight: 340`/`height: "100%"` 各 1 处，旧 `min(46vh` 为 0；`node --test` 394 项 393 pass / 0 fail。
- **待确认**：本次为推断性修复，尚需在真实面板里验证滚动是否出现（见版本探针）。
- **部署陷阱（两次「重启没变化」的真正原因）**：桌面端加载的**不是** workspace 源码目录里的 `lib/client.js`，而是 profile 副本
  `C:\Users\<user>\.dsh\profiles\desktop\node_modules\dsh-memory\lib\client.js`。该副本是**独立文件拷贝，不是 symlink/junction**。
  因此改完 `src/client/*.tsx` 并 `npx tsdown` 打包之后，**必须额外拷一次**，否则界面永远停在旧版本——典型症状就是「代码改了、打包过了、重启了，却一点变化都没有」。
  ```powershell
  Copy-Item <workspace>\dsh-memory\lib\client.js "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-memory\lib\client.js" -Force
  ```
  校验：`Select-String -Path <profile>\lib\client.js -Pattern 'v10.1-scroll'` 应命中 1 处。凡改客户端渲染，一律按「改源码 → tsdown → 同步 profile 副本 → 重启」四步走。


### Fixed — 面板「展开明细」报 `Failed to fetch`（7788 跨源被浏览器拦截）
- **现象**：点开「展开明细」按钮，面板显示 `Failed to fetch (需桌面端宿主在 7788 提供服务)`，而 `curl http://127.0.0.1:7788/context.json` 明明是 200、数据齐全。
- **根因**：面板 UI 加载自 DSH Web GUI（`:64907`），fetch 到 `:7788` 属**跨源**；7788 服务未发 `Access-Control-Allow-Origin` 头，浏览器在 CORS 校验阶段直接 reject，报 `Failed to fetch`。`curl`/PowerShell 不走 CORS，所以能通——这正是「命令行正常、浏览器失败」的典型症状。
- **修复**：`lib/ltm-view.js` 的 `http.createServer` 请求入口统一 `setHeader` 三个 CORS 头（`Access-Control-Allow-Origin: *` / `-Methods: GET,POST,OPTIONS` / `-Headers: Content-Type`），并在任何路由前处理 `OPTIONS` 预检（204）。一处覆盖所有端点，对同源请求无影响。
- **验证**：临时服务（port 0）实测 `GET /context.json` 返回 `ACAO:*`、`OPTIONS /split` 返回 204 + 方法列表；全量测试 393 pass / 0 fail。**注意**：正在运行的 7788 是启动时 listen 的旧代码，改文件不热重载，需重启桌面端后生效。

### Added — 面板「展开明细」：看得到当前窗口逐条内容
- 面板上半「上下文组成」原来只有 system/tools/message 三个聚合数与一条比例条，看不到**具体是哪几条消息**。新增「展开明细」按钮：
  - `lib/context-detail.js`（新文件）：纯函数 `buildContextDetail(seqs, derive, tokensOf)`——把会话可见节点归约成逐条行 `{ seq, role, kind, bucket, tokens, chars, toolNames, preview }`，再按四个桶（系统/工具/助手/用户）汇总。中文 token 用 bigram-ish 估计（CJK≈1/字、ascii≈1/4），纯函数、可单测。
  - `lib/index.js`：`agent/pre-step` 里调用 `snapshotContextDetail(agent)`，把当前 surface 的逐条明细快照到模块级 `lastContextDetail`（每步重建，best-effort，出错保留旧值）。经 `startLtmViewServer({ getContext })` 暴露。
  - `lib/ltm-view.js`：新增 `GET /context.json`——返回最近一次快照（`{ ready:false }` 表示尚无快照）。
  - `src/client/MemoryView.tsx` → 重新打包 `lib/client.js`：`ContextSection` 加「展开明细 ▸ / 刷新明细」按钮，fetch `/context.json`，四个桶默认折叠、点击展开列出每条（#seq、role、🔧工具名、tokens·字数、文本预览）。数据源是宿主 7788 服务，不碰官方 pak 包。

### Added — 拆分组（split work）
- 新增「✂️ 拆分组」能力：把单个 `work:*` 分组按内容拆成 N 个子组。
  - `lib/work-name.js`：新增纯函数 `parseWorkSplit`（把 LLM 产出的分组方案正规化成 `{ name, memberIds:[...] }` 列表）。
  - `lib/promote.js`：新增 `applyWorkSplit`（与 `applyWorkNames` 对称）——为每条成员改写 `work` 键、重建子组枢轴、退役源枢轴。
  - `lib/ltm-view.js`：记忆看板新增拆分入口——选组 → `POST /split {work, dryRun:true}` 拿预览方案（不写盘）→ 确认后 `POST /split {work, plan}` 落库。
  - 两步式流程遵循「dryRun 预览不写盘」原则，与整理/改名一致。

### Added — 单一主题组禁拆（拆分入口的前置守门）
- `lib/work-name.js`：新增纯函数 `isLikelySingleTopic(titles, {threshold=0.5, minMembers=2})`——用字符 bigram 的成对 Jaccard 均值近似判断一组标题是否「单一主题」（中文无需分词）。
- `lib/ltm-view.js`：`GET /data.json` 的每个 `work` 组附带 `singleTopic` / `topicScore`；看板拆分弹窗里，`singleTopic=true` 的组按钮灰化禁用（`disabled` + 提示「单一主题，禁拆」），并在全部组都被标记时给出整段说明。
- **动机**：成员内容高度相似的组（如多条寒暄）拆开只会制造碎片，历史上正是这类操作触发了「源枢轴拆丢」的 bug；从入口挡住比事后修更划算。
- 实测真实数据：15 个 ≥2 条的活跃组里 0 个被误标（阈值偏保守，只拦真·同质组）。


### Fixed — 记忆看板输入框深色下文字不可读
- **现象**：记忆看板（LTM 视图）里搜索/输入框在深色模式下，输入的文字与背景几乎同色，看不清（placeholder 也几乎不可见）。
- **根因**：输入框内联样式写了深色底 `background:#2d2d30`，文字却用 `color:inherit`。深色模式下 `<input>` 的 UA 默认前景色会盖掉继承值，渲染成深色字压深底。
- **修复**：显式给输入文字设浅色 `color:#e8e8e8` 并同步 `caret-color`；placeholder 设 `#8a8a8a`（原来几乎不可见）；浅色模式用媒体查询覆盖为白底深字，跟随系统；补 `color-scheme` 让控件在深色下渲染一致。
- 纯样式改动，不动逻辑；已同步到 profile 内置副本，重启桌面端后生效。

### Fixed — 拆分把源枢轴拆丢（孤儿枢轴 / 记录"消失"）- **现象**：对某组执行拆分后，该组枢轴变成 `archived=true` 且 `children=0`，成员散落成孤儿，看板里像是「整组没了」；或拆成单组时组直接消失。
- **根因**：`applyWorkSplit` 退役源枢轴的逻辑与「源组是否仍有成员」失衡——
  - 当拆分方案把所有成员都归到同一个新名下（no-op），或只搬走部分成员时，旧代码仍会退役源枢轴，却没有稳定的新枢轴接管；
  - `splitsAtAll` 只拦「全归原名」，但拦不住「改名却只形成单组」等边界。
- **修复**：
  1. **源枢轴退役守卫**：退役源枢轴前检查——若源组仍留有 ≥2 个 live 成员，则**不退役**；只有当源组被搬空（0 成员）才退役。避免产生「组还在、枢轴已归档」的孤儿态。
  2. 拆分路径与改名路径共用同一套「枢轴写回 + 退役」守卫，防止再次漂移。
- **数据恢复**：本次误伤的一个历史组（`work:闲聊与工具自检`，3 条寒暄记录）已用备份后的安全脚本恢复——将该枢轴由 `archived=true` 改回 `false` 并校验 3 条成员全部 `pivotId` 一致；恢复前已备份到 `~/.dsh/storages/dsh_memory.backup-before-pivot-restore.json`。全库扫描确认「≥2 live 成员但枢轴缺失/归档」的组数为 **0**。

### Tests
- `test/work.test.js`：新增 `applyWorkSplit` 回归测试 3 例——
  1. no-op（全归原名）不误封枢轴；
  2. 正常拆成 2 组时成员数据完整、无丢失、子组枢轴正确建立；
  3. 源组被搬空时源枢轴正确退役、不残留孤儿。
- 全量测试：**371/372 通过（0 fail，1 skip）**，较修复前 +3。
- `test/work.test.js`：新增 `isLikelySingleTopic` 测试 4 例（同质寒暄⇒标记 / 异质主题⇒放行 / 成员<2 不标 / 阈值生效且分数有界）。
- 全量测试（含配色修复 + 单一主题守门后）：**382 项 / 381 通过 / 0 失败 / 1 跳过**。
- `README.md`：更正验证段跑法——用 `npm test`（= `node --test test/*.test.js`），并写明裸 `node --test` 会误扫非测试文件的坑。

### Notes
- `lib/promote.js` 已同步到 profile 内置副本 `~/.dsh/profiles/desktop/node_modules/dsh-memory/lib/`，重启桌面端后生效；重启后实测数据层健康（目标组枢轴 live、成员全挂载）。
- 实践结论：**同类内容堆在一起的组不该拆**（拆了只制造碎片）；只有当一个 `work:` 组里明显混着两个不同主题时才值得拆。
