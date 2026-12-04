/**
 * v14 记忆分区：把长期记忆按「区」隔离存储与召回。
 *
 * ## 设计要点
 *
 * 1. **`partition` 是记录上的一个可选字段，缺省即 `"default"`。**
 *    现有 1209 条记录全部没有这个字段，一律读成默认区——不迁移、不重写。
 *    写入时必须同时改 `promote.js` 的 `toLtmRecord` 和 `ltm-domain.js` 的
 *    schema + `checkLtmRecordShape` 三处，否则 zod 会把字段静默剔除。
 *
 * 2. **默认区永远公开且不可删除。** 这是硬约束，不是可选项：全部老记录都在默认区，
 *    如果默认区可私有或可删，任何其他区的会话都会看到记忆「消失」。
 *
 * 3. **可见性只有两种取值**：`"public"`（其他区可召回）/ `"private"`（仅本区）。
 *    不用三态，因为「仅本区但可被特定区看见」这种需求目前没有真实用例，
 *    加进来只会让可见性矩阵和 UI 都变复杂。
 *
 * 4. **纯逻辑与落盘分离。** 本文件下半部分的函数（`partitionOf`、
 *    `visiblePartitionsFor`、`normalizePartitionName`、`buildPartitionFilter`）
 *    全是纯函数，零 IO，可以被单测直接驱动；落盘部分集中在 `loadPartitionConfig` /
 *    `savePartitionConfig`，失败一律降级，绝不因为分区配置坏了就挡住召回。
 *
 * @module dsh-memory/partition
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 保留区名：所有无 `partition` 字段的记录都归到这里。 */
export const DEFAULT_PARTITION = "default";

/** 配置文件格式版本。仅在不兼容地改结构时才 bump。 */
const CONFIG_VERSION = 1;

/** 区名长度上限。够长能写「实验数据-退火批次2」，又不至于撑爆 UI。 */
const MAX_NAME_LENGTH = 32;

/**
 * 区名字符白名单：中日韩文字、字母、数字、空格、连字符、下划线。
 *
 * 刻意不允许 `/` 和 `:`：`pivotIdFor` 用它们做分隔符，区名里出现会导致
 * pivot id 解析歧义（`partition:a/b/work` 分不清哪段是区名）。
 *
 * @param {string} name - candidate partition name.
 * @returns {boolean} true when every character is allowed.
 */
function isAllowedName(name) {
  return /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}a-zA-Z0-9 _-]+$/u.test(name);
}

/**
 * 规范化区名：去首尾空格，把连续空白压成一个空格。
 *
 * 不做大小写折叠——中文区名无所谓大小写，英文区名「Work」和「work」是两个区
 * 更符合直觉（用户看得见自己写的是什么）。
 *
 * @param {unknown} raw - raw input.
 * @returns {string|null} normalized name, or null when unusable.
 */
export function normalizePartitionName(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (trimmed === "") return null;
  if (trimmed.length > MAX_NAME_LENGTH) return null;
  if (!isAllowedName(trimmed)) return null;
  return trimmed;
}

/**
 * 这条记录属于哪个区？
 *
 * 缺省、null、空串、纯空白一律读成默认区——这是「不迁移」能成立的全部依据，
 * 也是 1209 条老记录仍然可见的原因。任何读取记录分区的代码都必须走这里，
 * 不要直接读 `record.partition`。
 *
 * @param {object|null} record - LTM record (or any object with a partition field).
 * @returns {string} partition name, never null/empty.
 */
export function partitionOf(record) {
  const raw = record?.partition;
  if (typeof raw !== "string") return DEFAULT_PARTITION;
  const trimmed = raw.trim();
  return trimmed === "" ? DEFAULT_PARTITION : trimmed;
}

/**
 * 一个区的可见性配置。`public` = 其他区会话也能召回。
 *
 * @typedef {{name: string, visibility: "public"|"private", builtin?: boolean}} PartitionEntry
 */

/**
 * 默认配置：只有一个默认区，公开。
 * @returns {{version: number, active: string, partitions: PartitionEntry[]}} config.
 */
export function defaultPartitionConfig() {
  return {
    version: CONFIG_VERSION,
    active: DEFAULT_PARTITION,
    partitions: [{ name: DEFAULT_PARTITION, visibility: "public", builtin: true }],
  };
}

/**
 * 把任意（可能损坏的）配置整形为可用配置。
 *
 * 容错原则：**丢掉坏行，保留好行，默认区永远存在**。一个手改坏了的 JSON 不该让
 * 整个分区功能失效，更不该让召回报错。
 *
 * @param {unknown} raw - parsed JSON or anything else.
 * @returns {{version: number, active: string, partitions: PartitionEntry[]}} clean config.
 */
export function normalizePartitionConfig(raw) {
  const fallback = defaultPartitionConfig();
  if (raw === null || typeof raw !== "object") return fallback;

  const seen = new Set();
  const partitions = [];

  // 默认区永远排第一且永远 public —— 无论文件里写了什么。
  partitions.push({ name: DEFAULT_PARTITION, visibility: "public", builtin: true });
  seen.add(DEFAULT_PARTITION);

  const rows = Array.isArray(raw.partitions) ? raw.partitions : [];
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const name = normalizePartitionName(row.name);
    if (name === null) continue;
    if (name === DEFAULT_PARTITION) continue; // 已在首位，且不可改可见性
    if (seen.has(name)) continue; // 去重：先出现的那条赢
    seen.add(name);
    partitions.push({
      name,
      visibility: row.visibility === "private" ? "private" : "public",
      builtin: false,
    });
  }

  // active 必须指向一个真实存在的区，否则退回默认区。
  const active =
    typeof raw.active === "string" && seen.has(raw.active) ? raw.active : DEFAULT_PARTITION;

  return { version: CONFIG_VERSION, active, partitions };
}

/**
 * 本会话能召回哪些区的记忆？
 *
 * 规则（v15 起，用户明确要求）：
 *
 *   - **私有区会话：只看本区。** 一旦本会话所在区是 `private`，它就看不到任何其他区，
 *     包括默认区。这是"隔离"的字面含义——私有区既不让外面看进来，也不看出去。
 *   - **公开区会话：本区 + 其他所有 public 区。** 默认区恒为 public，所以公开区会话
 *     总能看到默认区。
 *
 * 为什么私有区连默认区也不给看：旧规则下私有区会话仍能看到默认区（因为默认区恒为
 * public 且此处显式放行），用户认为这不是真正的隔离——"不可见其他分区"应当是双向的。
 * 代价必须讲清楚：默认区承载着 v14 之前的全部老记忆，所以一个私有区会话会**看不到
 * 那些老记忆**。这是刻意的取舍，不是缺陷。
 *
 * @param {string} own - the session's own partition.
 * @param {{partitions: PartitionEntry[]}} config - partition config.
 * @returns {Set<string>} visible partition names.
 */
export function visiblePartitionsFor(own, config) {
  const mine = normalizePartitionName(own) ?? DEFAULT_PARTITION;
  const visible = new Set([mine]);
  const rows = Array.isArray(config?.partitions) ? config.partitions : [];

  // 本区是私有的吗？是则到此为止——私有区只看自己。
  // 注意：默认区被 `normalizePartitionConfig` 强制成 public，所以这条分支永远不会
  // 命中默认区，老记忆对默认区会话始终可见。
  const ownRow = rows.find((row) => normalizePartitionName(row?.name) === mine);
  if (ownRow?.visibility === "private") return visible;

  for (const row of rows) {
    const name = normalizePartitionName(row?.name);
    if (name === null) continue;
    // 默认区永远可见（它就是 public），这里显式放行，不依赖行上的 visibility。
    if (name === DEFAULT_PARTITION) {
      visible.add(name);
      continue;
    }
    if (row?.visibility !== "private") visible.add(name);
  }
  return visible;
}

/**
 * 构造一个可直接传给 `readSearchableRecords(table, filter)` 的过滤器。
 *
 * 返回 `null` 表示**不过滤**（分区功能关闭时走这条路，保证与旧行为逐字节一致）。
 *
 * @param {boolean} enabled - `partitionsEnabled` config switch.
 * @param {string} own - the session's own partition.
 * @param {{partitions: PartitionEntry[]}} config - partition config.
 * @returns {((record: object) => boolean)|null} filter or null.
 */
export function buildPartitionFilter(enabled, own, config) {
  if (enabled !== true) return null;
  const visible = visiblePartitionsFor(own, config);
  return (record) => visible.has(partitionOf(record));
}

/**
 * 这个枢轴 id 属于哪个区？
 *
 * 枢轴 id 是 `promote.js` 里的 sha256 哈希（`ltm-<16 hex>`），**不携带区名**。
 * 所以这里不解析 id 字符串，而是靠一个显式的前缀约定：
 *
 * 非默认区的枢轴 id 形如 `partition:<区名>/ltm-<hash>`，默认区保持裸 `ltm-<hash>`。
 * 这样老枢轴（裸 id）天然读成默认区，零迁移（决策 ①）。
 *
 * @param {string} pivotId - pivot id.
 * @returns {string} partition name.
 */
export function partitionOfPivotId(pivotId) {
  if (typeof pivotId !== "string") return DEFAULT_PARTITION;
  const match = /^partition:([^/]+)\//.exec(pivotId);
  if (!match) return DEFAULT_PARTITION;
  return normalizePartitionName(match[1]) ?? DEFAULT_PARTITION;
}

/**
 * 分区配置文件路径。与 `self-store.js` / `conflict-observe-store.js` 同目录，
 * 沿用 `~/.dsh/storages/` 的既有约定，文件名带 `dsh_memory_` 前缀。
 *
 * @returns {string} absolute path.
 */
export function partitionConfigPath() {
  return path.join(os.homedir(), ".dsh", "storages", "dsh_memory_partitions.json");
}

/**
 * 会话 → 分区 映射文件路径。
 *
 * **为什么单独一个文件**：这是「会话级状态」，生命周期和分区配置完全不同——
 * 配置是用户显式维护的（几十条），映射是每次新开会话都可能新增（几百上千条），
 * 而且映射可以安全地丢失（丢了就退回默认区，不会损坏任何记忆）。放在一起会让
 * 每次改可见性都要重写一个越来越大的文件。
 *
 * @returns {string} absolute path.
 */
export function sessionPartitionPath() {
  return path.join(os.homedir(), ".dsh", "storages", "dsh_memory_session_partitions.json");
}

/** 映射文件里最多保留多少个会话。超出后按最后写入时间淘汰最旧的。 */
const SESSION_MAP_CAPACITY = 2000;

/**
 * 整形会话映射：丢掉坏行，限制容量。
 *
 * @param {unknown} raw - parsed JSON.
 * @returns {Record<string, {partition: string, at: number}>} clean map.
 */
function normalizeSessionMap(raw) {
  if (raw === null || typeof raw !== "object") return {};
  const rows = raw.sessions;
  if (rows === null || typeof rows !== "object") return {};
  const out = {};
  for (const [sessionId, row] of Object.entries(rows)) {
    if (typeof sessionId !== "string" || sessionId === "") continue;
    if (row === null || typeof row !== "object") continue;
    const partition = normalizePartitionName(row.partition);
    if (partition === null) continue;
    out[sessionId] = {
      partition,
      at: Number.isFinite(row.at) ? row.at : 0,
    };
  }
  // 容量控制：按 at 降序保留前 N 条。映射丢失是安全的（退回默认区），
  // 所以淘汰最旧的会话不会造成任何数据损坏。
  const ids = Object.keys(out);
  if (ids.length > SESSION_MAP_CAPACITY) {
    ids.sort((a, b) => (out[b].at ?? 0) - (out[a].at ?? 0));
    const kept = {};
    for (const id of ids.slice(0, SESSION_MAP_CAPACITY)) kept[id] = out[id];
    return kept;
  }
  return out;
}

/**
 * 读取会话 → 分区 映射。失败一律降级为空映射（所有会话读成默认区）。
 *
 * @param {string} [file] - override path (tests).
 * @returns {Record<string, {partition: string, at: number}>} map.
 */
export function loadSessionPartitionMap(file = sessionPartitionPath()) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return normalizeSessionMap(JSON.parse(text));
  } catch {
    return {};
  }
}

/**
 * 记住某个会话选了哪个区。
 *
 * 写失败只返回 false，不抛错：这一次召回会退回默认区，但记忆本身没有任何损坏，
 * 用户下次再选一次即可。**绝不能因为记不住会话选择就让召回报错。**
 *
 * @param {string} sessionId - session id.
 * @param {string} partition - chosen partition.
 * @param {string} [file] - override path (tests).
 * @param {number} [now] - injectable clock (tests).
 * @returns {boolean} true when persisted.
 */
export function setSessionPartition(sessionId, partition, file = sessionPartitionPath(), now = Date.now()) {
  if (typeof sessionId !== "string" || sessionId === "") return false;
  const name = normalizePartitionName(partition);
  if (name === null) return false;
  try {
    const map = loadSessionPartitionMap(file);
    map[sessionId] = { partition: name, at: now };
    const clean = normalizeSessionMap({ sessions: map });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ version: CONFIG_VERSION, sessions: clean }, null, 2)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

/**
 * 这个会话在哪个区？没记录过就是默认区。
 *
 * **`config` 参数不是可选的装饰**：会话记录里存的是区名，而那个区随时可能被用户
 * 删掉（阶段2 的删除操作）。不校验存在性的话，删区之后这个会话会一直指向一个
 * 不存在的区，`buildPartitionFilter` 只放行那个空集合 ⇒ 召回永远是空的，
 * 而且**不会自愈**：用户看不出问题，只会觉得「记忆突然不好使了」。
 *
 * 传入 config 时，指向已删除区的会话退回默认区（记忆立刻恢复可见）。
 * 不传时保持旧行为（只做名字规范化）—— 那是给不关心分区表的调用方用的。
 *
 * @param {string} sessionId - session id.
 * @param {string} [file] - override path (tests).
 * @param {{partitions: Array<{name: string}>}} [config] - live partition config, if known.
 * @returns {string} partition name.
 */
export function sessionPartition(sessionId, file = sessionPartitionPath(), config = null) {
  if (typeof sessionId !== "string" || sessionId === "") return DEFAULT_PARTITION;
  const map = loadSessionPartitionMap(file);
  const hit = map[sessionId];
  if (!hit) return DEFAULT_PARTITION;
  const name = normalizePartitionName(hit.partition) ?? DEFAULT_PARTITION;
  // 有配置就校验存在性；没有就按旧行为放行（调用方自己保证配置有效）。
  if (config !== null && Array.isArray(config?.partitions)) {
    const exists = config.partitions.some((p) => normalizePartitionName(p?.name) === name);
    if (!exists) return DEFAULT_PARTITION;
  }
  return name;
}

/**
 * 这个会话是否**已经选过**记忆区？
 *
 * v14-b：分区从「随时可改」改成「新会话选一次就定」。所以「有没有选过」变成了
 * 一个独立状态，不能再用「当前在哪个区」推断——因为默认区既是「没选过时的回退值」，
 * 也是「用户明确选了默认区」的结果，两者在 `sessionPartition()` 里长得一样。
 *
 * 判据是映射里有没有这一行：`setSessionPartition` 一旦写入就永久留下，
 * 没有清除路径（换区被禁止后不再需要清除）。
 *
 * @param {string} sessionId - session id.
 * @param {string} [file] - override path (tests).
 * @returns {boolean} true when the session already made a choice.
 */
export function isSessionPartitionChosen(sessionId, file = sessionPartitionPath()) {
  if (typeof sessionId !== "string" || sessionId === "") return false;
  const map = loadSessionPartitionMap(file);
  return Object.prototype.hasOwnProperty.call(map, sessionId);
}

/**
 * 读取分区配置。**任何失败都降级为默认配置**，绝不抛错。
 *
 * @param {string} [file] - override path (tests).
 * @returns {{version: number, active: string, partitions: PartitionEntry[]}} config.
 */
export function loadPartitionConfig(file = partitionConfigPath()) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return normalizePartitionConfig(JSON.parse(text));
  } catch {
    // ENOENT（首次运行）/ 权限 / 坏 JSON 一律走默认配置。
    return defaultPartitionConfig();
  }
}

/**
 * 写入分区配置。同样不抛错：分区配置写不进去只影响下次启动的默认值，
 * 不该让当前这一轮召回失败。
 *
 * @param {object} config - config to persist (normalized before writing).
 * @param {string} [file] - override path (tests).
 * @returns {boolean} true when the write succeeded.
 */
export function savePartitionConfig(config, file = partitionConfigPath()) {
  try {
    const clean = normalizePartitionConfig(config);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(clean, null, 2)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// v14 阶段 2：分区管理（设置页的后端）
//
// 这一组函数都是**纯函数**：接收当前配置，返回新配置，不碰磁盘。
// 落盘由调用方决定（`savePartitionConfig`），这样测试不需要文件系统，
// 也让「改配置」和「写配置」这两件事能分别失败。
//
// 每个函数都返回 `{ ok, config, reason?, ... }` 而不是抛异常：
// 设置页要把 `reason` 直接翻成提示文案，抛异常会丢掉这个信息。
// ---------------------------------------------------------------------------

/**
 * 新建一个分区。
 *
 * @param {{partitions: object[], active: string}} config - current config.
 * @param {{name: unknown, visibility?: string}} input - new partition.
 * @returns {{ok: boolean, config: object, reason?: string}}
 */
export function addPartition(config, input) {
  const base = normalizePartitionConfig(config);
  const name = normalizePartitionName(input?.name);
  if (name === null) return { ok: false, config: base, reason: "invalid-name" };
  if (base.partitions.some((p) => p.name === name)) {
    return { ok: false, config: base, reason: "duplicate" };
  }
  const visibility = input?.visibility === "private" ? "private" : "public";
  return {
    ok: true,
    config: normalizePartitionConfig({
      ...base,
      partitions: [...base.partitions, { name, visibility, builtin: false }],
    }),
  };
}

/**
 * 修改一个分区的名字或可见性。
 *
 * 默认区只能改名之外的……其实默认区连名字都不能改：它的名字是 `partitionOf`
 * 的兜底值，改名会让 1211 条没有 partition 字段的老记录失去归属。
 * 所以默认区在这里一律拒绝，`reason: "builtin"`。
 *
 * @param {object} config - current config.
 * @param {string} target - existing partition name.
 * @param {{name?: unknown, visibility?: string}} patch - changes.
 * @returns {{ok: boolean, config: object, reason?: string}}
 */
export function updatePartition(config, target, patch) {
  const base = normalizePartitionConfig(config);
  const from = normalizePartitionName(target);
  if (from === null) return { ok: false, config: base, reason: "not-found" };
  const idx = base.partitions.findIndex((p) => p.name === from);
  if (idx === -1) return { ok: false, config: base, reason: "not-found" };
  if (base.partitions[idx].builtin === true) {
    return { ok: false, config: base, reason: "builtin" };
  }

  const next = { ...base.partitions[idx] };

  // 改名：撞到别的区就拒绝，改成自己原来的名字不算撞。
  if (patch?.name !== undefined) {
    const renamed = normalizePartitionName(patch.name);
    if (renamed === null) return { ok: false, config: base, reason: "invalid-name" };
    if (renamed !== from && base.partitions.some((p) => p.name === renamed)) {
      return { ok: false, config: base, reason: "duplicate" };
    }
    next.name = renamed;
  }

  // 可见性：非法值静默保留原值（不是错误，UI 可能传空）。
  if (patch?.visibility === "private" || patch?.visibility === "public") {
    next.visibility = patch.visibility;
  }

  const partitions = [...base.partitions];
  partitions[idx] = next;
  const out = normalizePartitionConfig({ ...base, partitions });

  // 改名时 active 跟着走，否则 active 会指向一个刚消失的名字。
  if (out.active === from && next.name !== from) out.active = next.name;
  return { ok: true, config: out };
}

/**
 * 删除一个分区。
 *
 * **这是唯一会丢数据的管理操作**，所以它比别的函数多一道门：区内还有记录时，
 * 必须显式给 `migrateTo` 才允许删。不给就拒绝，并把条数回给 UI 去提示。
 *
 * 为什么不是「自动迁移到默认区」：静默搬运 7 条记忆到默认区，用户下次看到的是
 * 「工作区没了、记录混进默认区了」，比拒绝删除更让人困惑。迁移必须是用户的决定。
 *
 * @param {object} config - current config.
 * @param {string} target - partition to remove.
 * @param {{recordCount?: number, migrateTo?: string}} [opts] - guard info.
 * @returns {{ok: boolean, config: object, reason?: string, recordCount?: number, migrateTo?: string}}
 */
export function removePartition(config, target, opts = {}) {
  const base = normalizePartitionConfig(config);
  const name = normalizePartitionName(target);
  if (name === null) return { ok: false, config: base, reason: "not-found" };
  const hit = base.partitions.find((p) => p.name === name);
  if (!hit) return { ok: false, config: base, reason: "not-found" };
  if (hit.builtin === true) return { ok: false, config: base, reason: "builtin" };

  const count = Number.isFinite(opts?.recordCount) ? opts.recordCount : 0;
  const migrateTo = normalizePartitionName(opts?.migrateTo);

  if (count > 0) {
    // 有记录：必须给一个合法且不是自己的迁移目标。
    if (migrateTo === null) {
      return { ok: false, config: base, reason: "not-empty", recordCount: count };
    }
    if (migrateTo === name) {
      return { ok: false, config: base, reason: "invalid-migrate-target", recordCount: count };
    }
    if (!base.partitions.some((p) => p.name === migrateTo)) {
      return { ok: false, config: base, reason: "invalid-migrate-target", recordCount: count };
    }
  }

  const partitions = base.partitions.filter((p) => p.name !== name);
  const out = normalizePartitionConfig({ ...base, partitions });
  // active 不能指向已删的区。
  if (out.active === name) out.active = DEFAULT_PARTITION;

  return {
    ok: true,
    config: out,
    ...(count > 0 ? { recordCount: count, migrateTo } : {}),
  };
}

/**
 * 统计每个区有多少条记录。
 *
 * 只数**可召回的**记录（`isSearchable` 的那三条排除规则由调用方负责），
 * 这里不做过滤——它只是数数，不判断哪些该被召回。
 *
 * @param {object[]} records - all records.
 * @returns {Map<string, number>} partition name -> count.
 */
export function countByPartition(records) {
  const counts = new Map();
  if (!Array.isArray(records)) return counts;
  for (const record of records) {
    const name = partitionOf(record);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

/**
 * 给设置页用的分区摘要：每个区一行，含条数与可删性。
 *
 * **孤儿记录必须单独列出来**：记录上的 `partition` 指向一个配置里已不存在的区时，
 * 那条记录对任何会话都不可见（`visiblePartitionsFor` 不会包含它）。这是真实会发生的
 * ——手改配置文件、或删除分区时没迁移。静默吞掉它等于让用户永久丢记忆，
 * 所以这里补一行 `orphan: true`，让它在界面上显形。
 *
 * @param {object} config - partition config.
 * @param {object[]} records - all records.
 * @returns {object[]} one row per partition, default first, orphans last.
 */
export function partitionSummaries(config, records) {
  const clean = normalizePartitionConfig(config);
  const counts = countByPartition(records);
  const known = new Set(clean.partitions.map((p) => p.name));

  const rows = clean.partitions.map((p) => {
    const count = counts.get(p.name) ?? 0;
    return {
      name: p.name,
      visibility: p.visibility,
      builtin: p.builtin === true,
      count,
      empty: count === 0,
      // 有记录的区「可删」但需要迁移确认；空区直接可删。
      deletable: p.builtin !== true,
      orphan: false,
    };
  });

  for (const [name, count] of counts) {
    if (known.has(name)) continue;
    rows.push({
      name,
      visibility: "unknown",
      builtin: false,
      count,
      empty: false,
      deletable: false, // 孤儿不能通过「删分区」清理，得先修记录
      orphan: true,
    });
  }

  return rows;
}

export default partitionOf;
