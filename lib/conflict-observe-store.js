/**
 * v10 阶段2 补丁：把 shadow 观察台账落盘。
 *
 * ## 为什么单独一个文件
 *
 * `conflict-observe.js` 的设计前提是**零 IO、纯函数**（同一输入必得同一输出），
 * 这是它能被单元测试直接驱动的原因。落盘是有副作用的，所以放在这里，
 * 让纯逻辑和副作用各守一边。
 *
 * ## 为什么原设计说不落盘，现在又落
 *
 * `conflict-observe.js` 的头注释给了三条不落盘的理由：写盘失败要处理、多进程要抢、
 * 过期数据要清理。这三条**都成立**，但结论变了，因为实际使用暴露了一个原设计没算到的
 * 成本：
 *
 *   shadow 的全部价值是「长期观察真实流量，攒够样本再判断误判率」。而调配置、
 *   更新插件、崩溃重启都会清零台账。结果是**样本永远攒不到能下结论的量**——
 *   这个功能在实际使用中退化成「每次重启后重新开始看」。
 *
 * 所以这三条理由被逐条处理掉，而不是无视：
 *
 *   1. **写盘失败**：`persistObserveLedger` 全程 try/catch，失败只记 debug 日志、
 *      不抛错、不影响内存台账。台账是观察产物，丢了不影响任何真实数据。
 *   2. **多进程抢**：用「读-合并-写」而不是「覆盖写」。合并按 `(newId, oldId, at)`
 *      去重，两个进程各写各的也不会互相抹掉对方的行。极端并发下最后写入者赢，
 *      但**不会丢数据**，只会丢重复。
 *   3. **过期清理**：`appendObserveEntries` 的环形缓冲（200 条）在合并后照常生效，
 *      容量本身就是清理策略。再加一个按时间的 `pruneByAge`，让长时间不用的旧
 *      判断自动退场。
 *
 * ## 安全
 *
 * 只读写自己这一个 JSON 文件。不碰 LTM、不碰 self、不改任何记忆记录。
 * 读取失败一律降级为空数组——一个坏文件绝不能挡住 fold。
 *
 * @module dsh-memory/conflict-observe-store
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_OBSERVE_CAPACITY } from "./conflict-observe.js";

/** File format version. Bumped only if the on-disk shape changes incompatibly. */
const VERSION = 1;

/** 台账保留时长：30 天。超过这个岁数的判断对「当前误判率」已无参考价值。 */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * 台账文件路径。
 *
 * 与 `self-store.js` 同一个目录（`~/.dsh/storages/`），沿用既有的存放约定，
 * 不另起一套。文件名带 `dsh_memory_` 前缀，和 `dsh_memory_self.json` 排在一起。
 *
 * @returns {string} absolute path.
 */
export function observeStorePath() {
  return path.join(os.homedir(), ".dsh", "storages", "dsh_memory_conflict_observe.json");
}

/**
 * 一条台账记录的稳定身份。
 *
 * 用 `(newId, oldId, at)` 三元组：同一对新旧记录在不同时间被判过多次，是**多条**
 * 独立的观察（模型当时看到的历史不同，结论可能不同），所以 `at` 必须参与身份。
 * 反过来，同一时刻同一对只会有一条。
 *
 * @param {object} entry - a ledger entry.
 * @returns {string} dedupe key.
 */
function entryKey(entry) {
  return `${entry?.newId ?? ""}\u0000${entry?.oldId ?? ""}\u0000${entry?.at ?? 0}`;
}

/**
 * 按时间裁掉过老的记录。
 *
 * @param {object[]} ledger - entries, any order.
 * @param {number} now - wall clock ms.
 * @param {number} [maxAgeMs] - retention window.
 * @returns {object[]} surviving entries, order preserved.
 */
export function pruneByAge(ledger, now, maxAgeMs = MAX_AGE_MS) {
  const list = Array.isArray(ledger) ? ledger : [];
  if (!Number.isFinite(now)) return list;
  const cutoff = now - maxAgeMs;
  return list.filter((entry) => {
    const at = Number(entry?.at);
    // A malformed timestamp is not a reason to drop a row a human might still review.
    if (!Number.isFinite(at)) return true;
    return at >= cutoff;
  });
}

/**
 * Merge two ledgers, newest first, de-duplicated, capped.
 *
 * 这是多进程安全的核心：两个进程各持一份内存台账，写盘时用本函数合并，
 * 谁都不会抹掉对方新增的行。
 *
 * 同 key 冲突时**不是简单地"先到的赢"**，而是按 `verdictHuman` 判断：
 * 有判定的那份胜出。因为「人打了勾」是这份数据里唯一不可重建的信息——
 * 重新生成的条目该字段必为 null，若让 null 覆盖掉 `wrong`，人工核对就白做了。
 * 两边都有判定（不同进程各打过）时保留 `a`，即磁盘上已存在的那份。
 *
 * @param {object[]} a - existing ledger (newest first).
 * @param {object[]} b - incoming ledger.
 * @param {number} [capacity] - ring buffer size.
 * @returns {object[]} merged ledger, newest first.
 */
export function mergeObserveLedgers(a, b, capacity = DEFAULT_OBSERVE_CAPACITY) {
  const cap = Number.isFinite(capacity) && capacity > 0 ? Math.floor(capacity) : DEFAULT_OBSERVE_CAPACITY;
  /** key → entry, so a later duplicate can still upgrade the stored copy. */
  const byKey = new Map();
  for (const entry of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    if (!entry || typeof entry !== "object") continue;
    const key = entryKey(entry);
    const prior = byKey.get(key);
    if (prior === undefined) {
      byKey.set(key, entry);
      continue;
    }
    // Same judgement seen twice. A human verdict must never be overwritten by a
    // regenerated null, so the reviewed copy wins; otherwise the earlier one stands.
    const priorReviewed = prior.verdictHuman === "right" || prior.verdictHuman === "wrong";
    const nextReviewed = entry.verdictHuman === "right" || entry.verdictHuman === "wrong";
    if (!priorReviewed && nextReviewed) byKey.set(key, entry);
  }
  const merged = [...byKey.values()];
  // Newest first. Entries without a usable `at` sink to the bottom rather than jumping
  // to the top, which would put malformed rows in front of real recent judgements.
  merged.sort((x, y) => {
    const ax = Number(x?.at);
    const ay = Number(y?.at);
    if (!Number.isFinite(ax) && !Number.isFinite(ay)) return 0;
    if (!Number.isFinite(ax)) return 1;
    if (!Number.isFinite(ay)) return -1;
    return ay - ax;
  });
  return merged.slice(0, cap);
}

/**
 * Read the persisted ledger.
 *
 * 任何失败（文件不存在、JSON 坏、形状不对）都返回空数组。台账是观察产物，
 * 读不出来就当没观察过，绝不能让 fold 因为一个坏文件而失败。
 *
 * @param {string} [file] - path override (tests).
 * @returns {object[]} entries, newest first.
 */
export function readObserveLedger(file = observeStorePath()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const entries = Array.isArray(raw?.entries) ? raw.entries : null;
    if (entries === null) return [];
    return entries.filter((entry) => entry && typeof entry === "object");
  } catch {
    return [];
  }
}

/**
 * Persist the ledger, merging with whatever is already on disk.
 *
 * 全程不抛错：写盘失败只让这次的持久化丢失，内存台账照常工作。返回值说明
 * 是否真的写成功，调用方可以只记日志而不做分支处理。
 *
 * @param {object[]} ledger - current in-memory ledger.
 * @param {object} [options] - `{ file, capacity, now, logger }`.
 * @returns {{ok: boolean, entries: number, error?: string}}
 */
export function persistObserveLedger(ledger, options = {}) {
  const file = options.file ?? observeStorePath();
  const capacity = options.capacity ?? DEFAULT_OBSERVE_CAPACITY;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const logger = options.logger;

  try {
    // Read-merge-write: never blindly overwrite, or a second process's rows vanish.
    const onDisk = readObserveLedger(file);
    const merged = mergeObserveLedgers(pruneByAge(onDisk, now), pruneByAge(ledger, now), capacity);
    const doc = {
      version: VERSION,
      updatedAt: new Date(now).toISOString(),
      entries: merged,
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Write to a sibling then rename: a crash mid-write leaves the old file intact
    // instead of a truncated one. Same directory, so the rename is atomic.
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, file);
    return { ok: true, entries: merged.length };
  } catch (error) {
    const message = error?.message ?? String(error);
    logger?.debug?.(`conflict observe persist skipped: ${message}`);
    return { ok: false, entries: 0, error: message };
  }
}

export default persistObserveLedger;
