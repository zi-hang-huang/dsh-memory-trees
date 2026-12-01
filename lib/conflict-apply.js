/**
 * v10 阶段2：把冲突判断的结论落到记录上（纯函数）。
 *
 * 阶段1（`conflict.js`）只负责「捞出候选」和「解析模型的判断」，两者都不碰存储。
 * 本文件是阶段2 的**落地半步**：拿到 `Map<newId, verdict>` 之后，把 `revise` 结论
 * 变成记录上的两个标记——新记录 `supersedes`、旧记录 `supersededAt`。
 *
 * 为什么不复用 `mergeLtm` 的 supersede pass：
 *
 *   mergeLtm 只认 `subject` 相等，而 `subject` 只有规则能产（配置标识符 / 引号短键）。
 *   散文事实（"评审改到周三"）两条都拿不到 subject——这正是 v10 要解决的盲区。
 *   模型的 `replaces` 是**精确配对**（直接点名哪条旧记录），比 subject 相等更强，
 *   所以这里按 id 直接标，不走 subject 匹配。
 *
 * 保守性（v10 方案 §5 风险表第一行）：
 *
 *   - 只处理 `relation === "revise"`；`add` / `conflict` 一律不动（谁新谁赢被显式禁用）；
 *   - `frozen === true` 的记录不动——人说过"这条是对的"，优先级高于模型；
 *   - 已 `supersededAt` 的记录跳过（幂等：同一批判断重跑不会二次标记）；
 *   - 不删记录，只标记。旧值是新值正确的唯一证据（promote-plan §8 risk 4）。
 *
 * subject 的处理有一个刻意的取舍：**只在旧记录本来就有 subject 时，把它沿给新记录**，
 * 绝不凭空造键。造错键会让后续的 `mergeLtm` 误合并两条无关事实，而沿用一个已验证的
 * 键零风险，还能让后续 promote 的 supersede pass 正常接力。
 *
 * @module dsh-memory/conflict-apply
 */

/** 只对这三态里的 revise 落地；导出给调用方做断言与日志用。 */
export const APPLICABLE_RELATION = "revise";

/**
 * Apply model verdicts to a record set.
 *
 * Pure: takes the whole store, returns a new array in the **same order** with the same
 * length (this function never adds or removes records). The caller diffs and writes.
 *
 * @param {object[]} records - the whole LTM store.
 * @param {Map<string, {relation: string, replaces?: string[], confidence?: number|null, why?: string}>} verdicts
 *   parsed model output (`parseConflictAnswer`).
 * @param {object} [options] - apply options.
 * @param {number} [options.now] - wall clock for `supersededAt`; caller supplies it so the
 *   transform stays reproducible (never `Date.now()` in a pure function).
 * @returns {{records: object[], stats: {revised: number, superseded: number, skippedFrozen: number, skippedMissing: number}}}
 *   `revised` = new records that got at least one old record retired;
 *   `superseded` = old records actually marked this pass.
 */
export function applyConflictVerdicts(records, verdicts, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : 0;
  const list = Array.isArray(records) ? records : [];
  if (!(verdicts instanceof Map) || verdicts.size === 0) {
    return { records: list, stats: { revised: 0, superseded: 0, skippedFrozen: 0, skippedMissing: 0 } };
  }

  /** @type {Map<string, object>} */
  const byId = new Map();
  for (const record of list) {
    if (record?.id) byId.set(record.id, record);
  }

  let revised = 0;
  let superseded = 0;
  let skippedFrozen = 0;
  let skippedMissing = 0;

  for (const [newId, verdict] of verdicts) {
    if (verdict?.relation !== APPLICABLE_RELATION) continue;
    const winner = byId.get(newId);
    if (winner === undefined) {
      skippedMissing += 1;
      continue;
    }
    // A record that is itself retired must not supersede anything: the model judged a
    // version of the fact that the store has already moved past.
    if (winner.supersededAt != null) continue;

    const replaces = Array.isArray(verdict.replaces) ? verdict.replaces : [];
    const targets = [];
    for (const oldId of replaces) {
      if (typeof oldId !== "string" || oldId === newId) continue;
      const old = byId.get(oldId);
      if (old === undefined) {
        skippedMissing += 1;
        continue;
      }
      // "A human said this one is correct" outranks a newer value (same rule mergeLtm
      // applies to its subject-based supersede pass).
      if (old.frozen === true) {
        skippedFrozen += 1;
        continue;
      }
      if (old.supersededAt != null) continue; // already retired — idempotent
      if (targets.includes(oldId)) continue;
      targets.push(oldId);
    }
    if (targets.length === 0) continue;

    // Carry a proven subject forward; never invent one.
    let subject = winner.subject ?? null;
    if (subject == null) {
      for (const oldId of targets) {
        const inherited = byId.get(oldId)?.subject;
        if (typeof inherited === "string" && inherited !== "") {
          subject = inherited;
          break;
        }
      }
    }

    byId.set(newId, {
      ...winner,
      ...(subject == null ? {} : { subject }),
      supersedes: [...new Set([...(winner.supersedes ?? []), ...targets])],
    });
    for (const oldId of targets) {
      byId.set(oldId, { ...byId.get(oldId), supersededAt: now });
    }
    revised += 1;
    superseded += targets.length;
  }

  // Preserve the caller's order: the store is an array and rewriting it out of order
  // would churn every record in diffForWrite.
  const out = list.map((record) => (record?.id ? (byId.get(record.id) ?? record) : record));
  return { records: out, stats: { revised, superseded, skippedFrozen, skippedMissing } };
}

export default applyConflictVerdicts;
