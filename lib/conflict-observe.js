/**
 * v10 阶段2 灰度观察：把 shadow 档的判断结论攒成一份可核对的台账。
 *
 * ## 为什么需要它
 *
 * `shadow` 档的意义是"先看误判率再决定要不要开 `on`"，但**误判率不是一个能自动
 * 算出来的数**——自动流程没有正确答案。能自动得到的只有两件事：
 *
 *   1. 每次判断里模型说了什么（`revise` / `add` / `conflict`，要替换哪条）；
 *   2. 如果开了 `on`，**具体哪两条会被合并**。
 *
 * 第 2 件才是人能核对的东西。所以本模块记录的是**待核对的配对**，不是百分比：
 * 每条 `revise` 落成一行「新记录 X 想替换旧记录 Y」，附上两边的标题和相似度，
 * 人扫一眼就能判"这对该不该合并"。误判率由人的判断倒推，不由代码猜。
 *
 * ## 为什么不做持久化存储
 *
 * 台账只进内存（环形缓冲，默认 200 条）。理由：它是**观察期的一次性产物**，
 * 用来做一次"要不要开 on"的决定，不是长期数据。落盘会带来三个真问题——写盘失败
 * 要处理、多进程要抢、过期数据要清理——换来的价值只是"重启后还能看"，而这个台账
 * 的正确用法是**在观察期内看完并做决定**，不是攒着考古。重启后重新积累即可。
 *
 * ## 安全
 *
 * 本模块零 IO、零模型、零随机：同一输入必得同一输出。它只**记录**，不写 LTM、
 * 不改任何记录。唯一会改库的路径是 `on` 档的 `applyConflictVerdicts`，与本文件无关。
 *
 * @module dsh-memory/conflict-observe
 */

/** 默认环形缓冲容量。够看一个观察期，又不至于让页面卡。 */
export const DEFAULT_OBSERVE_CAPACITY = 200;

/** 正文展示上限：核对一对记录只需要 gist，正文再长也要截。 */
const CLIP_BODY = 220;

/** Clip a string to `n` chars, marking truncation so the reader knows text was cut. */
function clip(value, n) {
  const s = String(value ?? "");
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

/**
 * Build one ledger entry from a judgement pass.
 *
 * A pass can judge several new records; each `revise` verdict becomes its own entry
 * because each is a separate merge decision a human has to accept or reject. `add` and
 * `conflict` verdicts produce **no entry** — they change nothing even in `on` mode, so
 * there is nothing to review.
 *
 * @param {object} input - one judgement pass.
 * @param {Map<string, object>} input.verdicts - `parseConflictAnswer` output.
 * @param {{newRec: object, candidates: {record: object, score: number}[]}[]} input.asked
 *   the pairs actually sent to the model (so we can attach the similarity score).
 * @param {object[]} [input.records] - the store, for resolving old-record titles when the
 *   candidate list does not carry them.
 * @param {number} [input.now] - wall clock; caller supplies it so this stays reproducible.
 * @param {string} [input.mode] - `shadow` or `on`; recorded so the page can label the row.
 * @returns {object[]} one entry per `revise` verdict (empty when there is nothing to review).
 */
export function buildObserveEntries(input = {}) {
  const verdicts = input.verdicts instanceof Map ? input.verdicts : new Map();
  const asked = Array.isArray(input.asked) ? input.asked : [];
  const records = Array.isArray(input.records) ? input.records : [];
  const now = Number.isFinite(input.now) ? input.now : 0;
  const mode = input.mode === "on" ? "on" : "shadow";

  if (verdicts.size === 0) return [];

  /** id → record, so a title can be resolved even if the candidate list was pruned. */
  const byId = new Map();
  for (const record of records) {
    if (record?.id) byId.set(record.id, record);
  }
  /** newId → its candidate list (for the similarity score). */
  const askedById = new Map();
  for (const pair of asked) {
    if (!pair?.newRec?.id) continue;
    askedById.set(pair.newRec.id, pair.candidates ?? []);
    // The record actually judged is authoritative for the "new" side: it is what the model
    // saw, and it must still render even if it has since left the store.
    byId.set(pair.newRec.id, pair.newRec);
  }

  const out = [];
  for (const [newId, verdict] of verdicts) {
    // Only `revise` is actionable; `add`/`conflict` never write, even in `on` mode.
    if (verdict?.relation !== "revise") continue;
    const replaces = Array.isArray(verdict.replaces) ? verdict.replaces : [];
    if (replaces.length === 0) continue;

    const candidates = askedById.get(newId) ?? [];
    const scoreById = new Map(candidates.map((c) => [c?.record?.id, c?.score]));
    const newRec = byId.get(newId) ?? { id: newId, title: "", body: "" };

    for (const oldId of replaces) {
      if (typeof oldId !== "string" || oldId === newId) continue;
      const oldRec = byId.get(oldId) ?? { id: oldId, title: "", body: "" };
      out.push({
        at: now,
        mode,
        relation: "revise",
        // The decision a human actually makes: should `newId` replace `oldId`?
        newId,
        oldId,
        newTitle: clip(newRec.title, 120),
        newBody: clip(newRec.body, CLIP_BODY),
        oldTitle: clip(oldRec.title, 120),
        oldBody: clip(oldRec.body, CLIP_BODY),
        // Rounded so the page does not print 17 decimal places; null when unknown.
        score: Number.isFinite(scoreById.get(oldId))
          ? Math.round(scoreById.get(oldId) * 1000) / 1000
          : null,
        confidence: Number.isFinite(verdict.confidence) ? verdict.confidence : null,
        why: clip(verdict.why, 200),
        // Set by `markObserveEntry`; the page uses it to compute the real error rate.
        verdictHuman: null,
      });
    }
  }
  return out;
}

/**
 * Append entries to a bounded ledger, newest first.
 *
 * A ring buffer, not a growing array: the ledger is an observation artifact and an
 * unbounded array would slowly eat memory in a long session. Oldest entries fall off.
 *
 * @param {object[]} existing - current ledger (newest first).
 * @param {object[]} incoming - entries to add.
 * @param {number} [capacity] - max entries kept (default {@link DEFAULT_OBSERVE_CAPACITY}).
 * @returns {object[]} the new ledger, newest first.
 */
export function appendObserveEntries(existing, incoming, capacity = DEFAULT_OBSERVE_CAPACITY) {
  const cap = Number.isFinite(capacity) && capacity > 0 ? Math.floor(capacity) : DEFAULT_OBSERVE_CAPACITY;
  const fresh = Array.isArray(incoming) ? incoming : [];
  const old = Array.isArray(existing) ? existing : [];
  // Nothing new ⇒ hand back the same array (no needless copy), trimmed only if it somehow
  // exceeded capacity. Callers rely on this to skip a re-render.
  if (fresh.length === 0) return old.length <= cap ? old : old.slice(0, cap);
  // Newest first: a reviewer wants the most recent judgements at the top.
  return [...fresh].reverse().concat(old).slice(0, cap);
}

/**
 * Mark one ledger entry as right or wrong, by its position in the ledger.
 *
 * The ledger has no stable identity of its own (two identical judgements produce two
 * identical entries), so the page addresses a row by index. That is deliberate: the
 * ledger is short-lived and re-read on every request, so an index is stable in practice
 * and avoids inventing an id that would only ever be used here.
 *
 * @param {object[]} ledger - current ledger (newest first).
 * @param {number} index - row index.
 * @param {"right"|"wrong"|null} verdict - human judgement; null clears it.
 * @returns {{ledger: object[], changed: boolean}}
 */
export function markObserveEntry(ledger, index, verdict) {
  const list = Array.isArray(ledger) ? ledger : [];
  if (!Number.isInteger(index) || index < 0 || index >= list.length) {
    return { ledger: list, changed: false };
  }
  const next = verdict === "right" || verdict === "wrong" ? verdict : null;
  if (list[index].verdictHuman === next) return { ledger: list, changed: false };
  const out = list.slice();
  out[index] = { ...out[index], verdictHuman: next };
  return { ledger: out, changed: true };
}

/**
 * Summarise the ledger for the page header.
 *
 * Reports what is actually knowable: how many merges were proposed, and — among those a
 * human has reviewed — how many were right. `errorRate` is **null until something has
 * been reviewed**, which is the honest answer: before review there is no error rate,
 * and printing `0%` would read as "no errors found" when nothing has been checked.
 *
 * @param {object[]} ledger - current ledger.
 * @returns {{total: number, reviewed: number, right: number, wrong: number, pending: number, errorRate: number|null}}
 */
export function summarizeObserve(ledger) {
  const list = Array.isArray(ledger) ? ledger : [];
  let right = 0;
  let wrong = 0;
  for (const entry of list) {
    if (entry?.verdictHuman === "right") right += 1;
    else if (entry?.verdictHuman === "wrong") wrong += 1;
  }
  const reviewed = right + wrong;
  return {
    total: list.length,
    reviewed,
    right,
    wrong,
    pending: list.length - reviewed,
    // No review yet ⇒ unknown, not zero.
    errorRate: reviewed === 0 ? null : Math.round((wrong / reviewed) * 1000) / 1000,
  };
}

export default buildObserveEntries;
