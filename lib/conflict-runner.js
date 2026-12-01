/**
 * v10 阶段2：冲突判断的后台 runner（IO 注入，可离线测试）。
 *
 * 本文件把三件事接起来，本身不做任何 IO：
 *
 *   ① `findConflictCandidates`（阶段1）捞出「新记录 vs 疑似同对象旧记录」；
 *   ② 交给模型判三态（`buildConflictPrompt` / `parseConflictAnswer`）；
 *   ③ 按档位落地：
 *        - `shadow`：只统计、只记录，**一个字都不写库**；
 *        - `on`    ：`revise` 结论经 `applyConflictVerdicts` 落到记录上。
 *
 * ## 为什么不在 mergeLtm 之前同步调模型
 *
 * v10 方案 §4 阶段2 的表格写的是「在 mergeLtm 之前调 conflict 判断」，但同一份方案
 * §5 的延迟约束又要求「不能放在 pre-step 同步路径上」——这两条无法同时成立：
 * `promoteIfNeeded` 是在 `agent/pre-step` 里被 await 的，在它内部同步调模型等于每一步
 * 对话都多一次模型往返。
 *
 * 本实现选延迟约束（它是硬指标，验收清单第 5 条要实测 <200ms 增量），因此判断跑在
 * **promote 写完之后的 fire-and-forget 任务**里，和 `refineTitles` / `refineWorkNames`
 * 同款。代价是「改口」的落地比 promote 晚一个后台往返——那段时间里两条记录并存，
 * 召回可能同时看到新旧值。这是有意的取舍：宁可短暂并存，也不让对话卡住。
 *
 * ## 安全性
 *
 * - 没有模型路由 ⇒ 直接返回（不报错）；
 * - 没有候选 ⇒ 不调模型（绝大多数 promote 走这条，零成本）；
 * - 模型失败/超时/乱答 ⇒ 记 debug 日志，什么都不写（下一批重试）；
 * - `shadow` 档下 `write` 永不被调用。
 *
 * @module dsh-memory/conflict-runner
 */

import {
  findConflictCandidates,
  buildConflictPrompt,
  parseConflictAnswer,
  CONFLICT_TOP_K,
  CONFLICT_MIN_COS,
} from "./conflict.js";
import { applyConflictVerdicts } from "./conflict-apply.js";

/** 档位。`off` 不建 job；`shadow` 只观察；`on` 落地。 */
export const CONFLICT_MODES = Object.freeze(["off", "shadow", "on"]);

/** 一次判断最多处理几条新记录（bounds prompt size，同 ltmTitleBatch 的思路）。 */
export const DEFAULT_CONFLICT_BATCH = 6;

/**
 * Build a conflict-resolution job with injected IO.
 *
 * `run()` is the whole pass: read store → propose → ask model → (maybe) write. It is
 * single-flight via the caller's `running` flag, so a slow model call cannot pile up
 * passes behind each other.
 *
 * @param {object} deps - injected IO.
 * @param {"shadow"|"on"} deps.mode - whether a revise verdict lands.
 * @param {() => object[]} deps.listRecords - read the current store (fresh each call).
 * @param {(prompt: string, signal?: AbortSignal) => Promise<string>} deps.ask - one model call.
 * @param {(records: object[], stats: object) => Promise<number>} [deps.write] - persist the
 *   transformed store; returns how many records were written. Required for `on`, unused
 *   for `shadow`.
 * @param {(event: object) => void} [deps.onResult] - observer for every pass that reached
 *   a model answer. This is how shadow mode makes itself useful: the verdicts are handed
 *   to the caller for logging, and nothing is written.
 * @param {number} [deps.batch] - max new records per pass (default `DEFAULT_CONFLICT_BATCH`).
 * @param {number} [deps.topK] - candidates per new record (default `CONFLICT_TOP_K`).
 * @param {number} [deps.minCos] - vector floor (default `CONFLICT_MIN_COS`).
 * @param {() => number} [deps.now] - clock for `supersededAt`.
 * @param {(error: unknown) => void} [deps.onError] - swallow point for a failed pass.
 * @returns {{run: (incoming: object[]) => Promise<object>, status: () => object}}
 */
export function createConflictJob(deps = {}) {
  const mode = deps.mode === "on" ? "on" : "shadow";
  const batch = Number.isFinite(deps.batch) && deps.batch > 0 ? deps.batch : DEFAULT_CONFLICT_BATCH;
  const topK = Number.isFinite(deps.topK) && deps.topK > 0 ? deps.topK : CONFLICT_TOP_K;
  const minCos = Number.isFinite(deps.minCos) ? deps.minCos : CONFLICT_MIN_COS;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const onError = typeof deps.onError === "function" ? deps.onError : () => {};
  const onResult = typeof deps.onResult === "function" ? deps.onResult : () => {};
  const listRecords = typeof deps.listRecords === "function" ? deps.listRecords : () => [];

  let running = false;
  /** Cumulative counters, exposed via `status()` so the LTM page can show a shadow tally. */
  const totals = { passes: 0, proposed: 0, judged: 0, revise: 0, add: 0, conflict: 0, applied: 0, superseded: 0 };

  function status() {
    return { mode, running, ...totals };
  }

  /**
   * One judgement pass.
   *
   * @param {object[]} incoming - records this promote pass wrote (already in the store).
   * @returns {Promise<{skipped?: string, proposed?: number, judged?: number, applied?: number}>}
   */
  async function run(incoming) {
    if (running) return { skipped: "busy" };
    const incomingList = (Array.isArray(incoming) ? incoming : []).filter(
      (record) => record?.id && typeof record.id === "string",
    );
    if (incomingList.length === 0) return { skipped: "no incoming" };

    // The store already contains the new records (promote wrote before we were called),
    // so exclude them from the candidate pool by id rather than by position.
    const incomingIds = new Set(incomingList.map((record) => record.id));
    const existing = listRecords().filter((record) => !incomingIds.has(record?.id));
    if (existing.length === 0) return { skipped: "empty store" };

    const scoped = incomingList.slice(0, batch);
    const pairs = findConflictCandidates(scoped, existing, { topK, minCos });
    // Only ask about records that actually have a candidate: a new record with nothing
    // similar in the store cannot be a revision of anything.
    const asked = pairs.filter((pair) => Array.isArray(pair.candidates) && pair.candidates.length > 0);
    if (asked.length === 0) return { skipped: "no candidates", proposed: 0 };

    const prompt = buildConflictPrompt(asked);
    if (prompt === "") return { skipped: "empty prompt", proposed: asked.length };

    const expected = new Map(asked.map((pair) => [pair.newRec.id, pair.candidates.map((c) => c.record.id)]));

    running = true;
    totals.passes += 1;
    totals.proposed += asked.length;
    try {
      let raw;
      try {
        raw = await deps.ask(prompt);
      } catch (error) {
        // A model failure is not a turn failure: leave the store untouched and retry later.
        onError(error);
        return { skipped: "model failed", proposed: asked.length };
      }

      const verdicts = parseConflictAnswer(raw, expected);
      totals.judged += verdicts.size;
      for (const verdict of verdicts.values()) {
        if (verdict.relation === "revise") totals.revise += 1;
        else if (verdict.relation === "conflict") totals.conflict += 1;
        else totals.add += 1;
      }
      if (verdicts.size === 0) return { skipped: "no verdicts", proposed: asked.length };

      // Shadow stops here: hand the verdicts to the observer and write nothing.
      if (mode === "shadow") {
        onResult({ mode, verdicts, asked, stats: null });
        return { proposed: asked.length, judged: verdicts.size, applied: 0 };
      }

      // `on`: apply against a FRESH read — the model call took time and a concurrent
      // promote may have added or retired records meanwhile.
      const fresh = listRecords();
      const applied = applyConflictVerdicts(fresh, verdicts, { now: now() });
      onResult({ mode, verdicts, asked, stats: applied.stats });
      if (applied.stats.superseded === 0) {
        return { proposed: asked.length, judged: verdicts.size, applied: 0 };
      }
      if (typeof deps.write !== "function") {
        throw new Error("conflict job: mode=on requires a write() function");
      }
      const written = await deps.write(applied.records, applied.stats);
      totals.applied += applied.stats.revised;
      totals.superseded += applied.stats.superseded;
      return { proposed: asked.length, judged: verdicts.size, applied: applied.stats.revised, written };
    } finally {
      running = false;
    }
  }

  return { run, status };
}

export default createConflictJob;
