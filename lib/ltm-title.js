/**
 * v9: give a long-term record a model-written short title.
 *
 * The problem this solves: a record's `title` is whatever the rule-based distiller had —
 * for a `decision` it is the first 120 characters of a reply, so it reads like a
 * mid-sentence fragment ("这信息量很大，但**结论其实很清楚**——而且和你说的两个症状对
 * 上了。数据是中文乱码…"). Measured on a real store: 799 records, mean title 61 chars,
 * 275 ≥ 80 chars, 115 pinned at the 120 cap. The titles are the thing the user calls
 * 杂乱, not the bodies.
 *
 * Why this instead of `distillPolicy: "llm"`: LLM distillation replaces the whole node
 * pipeline and may only emit `decision`/`episode` (see distill-llm MODEL_KINDS — `task`
 * is the human's own words and must not be invented). But `PROMOTE_KINDS` needs `task`
 * for standing instructions, so switching distillation to LLM silently kills the only
 * channel that carries "以后都用宋体小四" into LTM. Retitling is orthogonal: it runs
 * AFTER promote has written the record, and touches only `title`.
 *
 * The one hard constraint: `record.id` is `sha256(title + "\n" + body)` (see
 * promote.ltmId). A retitle MUST keep the id the record was written with. Recomputing it
 * would make the next promote pass derive the *old* id again, fail to match this record,
 * and insert a duplicate. So callers replace `title` on the stored record and leave `id`
 * alone — which also gives a free, field-free way to tell "already retitled": the id no
 * longer equals the hash of the current title/body.
 *
 * Pure: no LLM, no I/O, no session. The caller owns the call and its fallback.
 *
 * @module dsh-memory/ltm-title
 */
import { ltmId } from "./promote.js";

/**
 * Target length the model is asked to aim for. This is a SOFT preference stated in the
 * prompt only — we never truncate a title to it. Correctness first: a title cut mid-word
 * loses meaning, so a model that overshoots keeps its full, coherent title rather than a
 * mangled stub.
 */
export const TITLE_TARGET_CHARS = 24;

/**
 * Sanity guard, NOT a display limit: an answer longer than this is treated as a broken
 * response (the model echoed the body or rambled) and the record keeps its original
 * title. It is set far above any plausible title so it never truncates a good one.
 */
export const TITLE_REJECT_CHARS = 200;

/**
 * Shortest title worth a model call. A title below this is plausibly a real short summary
 * ("回滚到 v8" / "禁用 bm25 缓存") and spending a request to rewrite it is waste. This is
 * also the first, cheap filter before the more expensive `ltmId` comparison.
 */
export const RETITLE_MIN_CHARS = 30;

/** Clip a string to `n` chars, marking truncation so the model knows text was cut. */
function clip(value, n) {
  const s = String(value ?? "");
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

/**
 * Should this record get a fresh title?
 *
 * Three gates, cheapest first:
 *   1. it is live (not archived / superseded) and not a work pivot (those get their own
 *      summary pass in `runWorkSummaries`);
 *   2. its title is long enough to be an excerpt rather than a summary;
 *   3. it has never been retitled — `id === ltmId(record)` proves title+body are still the
 *      exact text the id was derived from.
 *
 * @param {object} record - LTM record.
 * @returns {boolean}
 */
export function needsRetitle(record) {
  if (!record || typeof record.id !== "string" || record.id === "") return false;
  if (record.archived === true || record.supersededAt != null) return false;
  if (record.kind === "work-summary") return false;
  const title = String(record.title ?? "");
  if (title.length < RETITLE_MIN_CHARS) return false;
  // Already model-named ⇒ the title no longer hashes to the id. Never re-derive.
  try {
    // v15: the id is partition-scoped, so the comparison must use the record's own
    // partition. Passing only the record would fall back to `record.partition` anyway,
    // but being explicit documents the dependency.
    return record.id === ltmId(record, record.partition ?? undefined);
  } catch {
    return false;
  }
}

/**
 * Pick up to `max` records that need a better title.
 *
 * Bounded on purpose: this runs fire-and-forget after every promote, so an unbounded list
 * would grow the prompt and the request cost with the store. Whatever is left over is
 * picked up by the next pass (the same newest-wins-on-rescan model as work naming).
 *
 * @param {object[]} records - live + retired records from the store.
 * @param {object} [options]
 * @param {number} [options.max] - ceiling for one pass (default 6).
 * @returns {object[]} records to retitle, in store order.
 */
/**
 * Count how many records still need a title. Unlike `selectRecordsToRetitle` this is
 * UNBOUNDED on purpose — the LTM page shows "还有 N 条待整理", so it must count the whole
 * backlog, not one batch. Kept separate because `selectRecordsToRetitle` treats a non-finite
 * `max` as "use the default 6", which would silently under-report the backlog.
 *
 * @param {object[]} records
 * @returns {number}
 */
export function countPendingRetitles(records) {
  let n = 0;
  for (const record of records ?? []) if (needsRetitle(record)) n += 1;
  return n;
}

export function selectRecordsToRetitle(records, options = {}) {
  const max = Number.isFinite(options.max) && options.max > 0 ? options.max : 6;
  const out = [];
  for (const record of records ?? []) {
    if (!needsRetitle(record)) continue;
    out.push(record);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Build the one user message for a retitle request.
 *
 * Each entry carries its id so the answer can be matched back without relying on order
 * (the model may skip, reorder, or drop rows). Body is clipped hard: a title only needs
 * the gist, and the whole point is that the body is already too long.
 *
 * @param {object[]} records - output of {@link selectRecordsToRetitle}.
 * @returns {string}
 */
export function buildTitlePrompt(records) {
  const lines = [];
  (records ?? []).forEach((record, index) => {
    lines.push(`${index + 1}. [${record.id}]`);
    lines.push(`   现标题：${clip(record.title, 140)}`);
    const body = String(record.body ?? "");
    if (body !== "") lines.push(`   正文：${clip(body, 300)}`);
  });
  return [
    "下面是从对话里沉淀到长期记忆的若干条记录。它们的「现标题」只是正文被截断的结果，读起来像句子片段。",
    "请为每一条重新拟一个标题。要求：",
    `- 尽量控制在 ${TITLE_TARGET_CHARS} 个汉字左右，用动宾短语，一眼能看出这条记的是什么；`,
    "- 不要写成完整句子，不要以句号结尾，不要加引号；",
    "- 保留原文里的关键专有名词、数字、文件名、配置项名，不要改写它们；",
    "- 只根据给出的「现标题」和「正文」概括，绝不编造原文没有的信息；",
    "- 某条实在无法概括，就不要为它输出条目（宁缺毋滥）。",
    "",
    "只输出一个 JSON 数组，不要任何解释文字。格式：",
    '[{"id":"ltm-0123456789abcdef","title":"..."}]',
    "",
    "记录：",
    ...lines,
  ].join("\n");
}

/**
 * Normalise one model-proposed title.
 *
 * Strips wrapping quotes/brackets and trailing sentence punctuation (a title is not a
 * sentence) and collapses internal whitespace. It does NOT truncate: a title cut mid-word
 * loses meaning, so length is a prompt-level soft ask and an over-long answer is rejected
 * whole (see {@link parseTitles}), never clipped.
 *
 * @param {unknown} raw
 * @returns {string} cleaned title, or "" when nothing usable is left.
 */
export function normaliseTitle(raw) {
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“”‘’「」『』【】]+/, "")
    .replace(/["'“”‘’「」『』【】]+$/, "")
    .replace(/[。．.；;，,！!？?、]+$/, "")
    .trim();
}

/**
 * Parse a retitle answer into `Map<id, title>`.
 *
 * Tolerant by contract (same style as `parseWorkNames`): accepts a bare JSON array, a
 * fenced block, or an array embedded in prose. Rows for ids we did not ask about are
 * ignored; the first answer for an id wins so a duplicate row cannot flip it.
 *
 * @param {string} text - raw model output.
 * @param {string[]} knownIds - ids we actually asked for.
 * @returns {Map<string, string>}
 */
/**
 * Salvage completed `{ "id": ..., "title": ... }` rows from a JSON array whose tail was cut
 * off. Used only after both `JSON.parse` attempts failed — i.e. the output budget ran out
 * mid-array. We scan for balanced top-level objects and parse each independently, so the
 * rows before the truncation point survive. The half-written last row is simply dropped (its
 * record keeps its original title and is picked up on the next pass).
 *
 * @param {string} arrayText - text starting at (or near) the opening `[`.
 * @returns {object[]} the parseable rows (possibly empty).
 */
function salvageTruncatedRows(arrayText) {
  const src = typeof arrayText === "string" ? arrayText : "";
  const rows = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objStart = -1;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") {
      if (depth === 0) objStart = i;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && objStart >= 0) {
        try {
          const row = JSON.parse(src.slice(objStart, i + 1));
          if (row !== null && typeof row === "object") rows.push(row);
        } catch {
          /* skip a malformed object, keep scanning */
        }
        objStart = -1;
      }
      // A negative depth means we drifted out of the array — stop.
      if (depth < 0) break;
    }
  }
  return rows;
}

export function parseTitles(text, knownIds) {
  const known = new Set(Array.isArray(knownIds) ? knownIds : []);
  const out = new Map();
  if (typeof text !== "string" || text.trim() === "") return out;

  const fenced = text.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  const candidate = (fenced ? fenced[1] : text).trim();
  if (candidate === "") return out;

  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    // Fall back to the outermost [...] so one stray sentence does not sink the answer.
    const start = candidate.indexOf("[");
    const end = candidate.lastIndexOf("]");
    if (start < 0 || end <= start) {
      // No closing bracket at all → the array was cut off mid-stream (output budget hit).
      // Salvage the whole rows that DID complete instead of throwing the batch away.
      parsed = salvageTruncatedRows(candidate.slice(start < 0 ? 0 : start));
    } else {
      try {
        parsed = JSON.parse(candidate.slice(start, end + 1));
      } catch {
        // Bracketed but still invalid (e.g. unescaped quote) → same salvage path.
        parsed = salvageTruncatedRows(candidate.slice(start, end + 1));
      }
    }
  }
  if (!Array.isArray(parsed)) return out;

  for (const row of parsed) {
    if (row === null || typeof row !== "object") continue;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    if (!known.has(id)) continue; // only answer for records we asked about
    const title = normaliseTitle(row.title);
    if (title === "") continue;
    // Broken-answer guard: a title this long is the model echoing body text or rambling,
    // not a title. Drop it (original title stays) instead of slicing it into a stub.
    if ([...title].length > TITLE_REJECT_CHARS) continue;
    if (!out.has(id)) out.set(id, title);
  }
  return out;
}

/**
 * v9-maint: retitle the EXISTING store in bounded batches, for the LTM page's
 * 「整理旧记录标题」button.
 *
 * Why a separate runner instead of reusing `refineTitles`: the promote-time path retitles
 * only the records a pass just wrote (and does at most one batch, fire-and-forget). This
 * one deliberately sweeps the whole backlog — 500 records in a real store — so it must be
 * resumable, cancellable, and observable. Every side effect is injected, so the whole loop
 * is testable without an LLM or a store:
 *
 *   - `listRecords()`      → current records (read fresh each round so a concurrent promote
 *                            or an earlier round's write is seen);
 *   - `ask(prompt)`        → model answer text for one batch (caller owns routing/timeout);
 *   - `write(mapping)`     → apply `Map<id,title>` to the store, return {retitled};
 *   - `progress`/`shouldStop`/`onError` → UI + cancellation, all optional.
 *
 * It stops when nothing is left to retitle (the `needsRetitle` filter is re-evaluated each
 * round, so already-done records drop out) or `shouldStop()` says so. One batch failing
 * does not abort the sweep: it is reported and the loop moves on, because a transient
 * model/network error should not throw away the work already done.
 *
 * @param {object} deps
 * @param {() => object[]} deps.listRecords
 * @param {(prompt: string) => Promise<string>} deps.ask
 * @param {(mapping: Map<string,string>) => Promise<{retitled?: number}>} deps.write
 * @param {object} [options]
 * @param {number} [options.batch=8] - records per model call.
 * @param {number} [options.maxBatches=Infinity] - hard stop for tests / partial runs.
 * @param {(p: object) => void} [options.progress] - called after every round.
 * @param {() => boolean} [options.shouldStop]
 * @param {(e: unknown) => void} [options.onError]
 * @returns {Promise<{retitled:number, attempted:number, batches:number, errors:number, stopped:boolean}>}
 */
export async function runRetitleSweep(deps, options = {}) {
  const listRecords = typeof deps?.listRecords === "function" ? deps.listRecords : () => [];
  const ask = typeof deps?.ask === "function" ? deps.ask : null;
  const write = typeof deps?.write === "function" ? deps.write : null;
  const batchSize = Number.isFinite(options.batch) && options.batch > 0 ? options.batch : 8;
  const maxBatches = Number.isFinite(options.maxBatches) && options.maxBatches > 0 ? options.maxBatches : Infinity;
  const progress = typeof options.progress === "function" ? options.progress : null;
  const shouldStop = typeof options.shouldStop === "function" ? options.shouldStop : () => false;
  const onError = typeof options.onError === "function" ? options.onError : null;

  const result = { retitled: 0, attempted: 0, batches: 0, errors: 0, stopped: false, stalled: false, lastError: null };
  if (ask === null || write === null) {
    result.stopped = true;
    return result;
  }

  // Seed the total from the very first scan so the UI can show "x / total" from round one.
  let total = countPendingRetitles(listRecords());
  if (progress) progress({ ...result, total, phase: "start" });

  // Stall breaker: if a round retitles nothing AND the pending set is unchanged from the
  // previous round, the model is answering junk (or the write is a no-op) for these ids.
  // Without this the loop re-asks the same batch forever. We tolerate a couple of hiccups,
  // then stop and leave the rest pending for a later run — bounded, never a busy loop.
  let lastSignature = null;
  let stallRounds = 0;
  const MAX_STALL_ROUNDS = 3;

  for (;;) {
    if (shouldStop()) {
      result.stopped = true;
      break;
    }
    if (result.batches >= maxBatches) break;

    // Cancellation that actually interrupts the in-flight request. `shouldStop()` alone is
    // only checked between rounds, so without this a stop during a slow batch would wait out
    // the whole llmTimeoutMs (up to 2 minutes). The poller (≈1s) trips it; the abort throws
    // inside `ask`, which the retry loop then recognises as a stop, not a failure.
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let stopPoll = null;
    if (controller !== null && shouldStop() === false) {
      stopPoll = setInterval(() => {
        try {
          if (shouldStop()) controller.abort();
        } catch {
          /* shouldStop must never take the sweep down */
        }
      }, 250);
      if (typeof stopPoll?.unref === "function") stopPoll.unref();
    }

    // Re-scan every round: earlier writes have changed titles, so `needsRetitle` drops them.
    const pending = selectRecordsToRetitle(listRecords(), { max: batchSize });
    if (pending.length === 0) break;
    const signature = pending.map((r) => r.id).join(",");

    result.batches += 1;
    result.attempted += pending.length;
    const retitledBefore = result.retitled;

    // A reasoning model occasionally exceeds even a generous wall clock, and the
    // AbortSignal kills it mid-stream. Re-asking the SAME batch once, at half the size,
    // costs little and recovers most transient aborts (token spikes, upstream hiccups).
    // Cancellation is honoured both between rounds (shouldStop above) and before a retry.
    const runOneBatch = async (records) => {
      const ids = records.map((r) => r.id);
      try {
        const raw = await ask(buildTitlePrompt(records), controller?.signal);
        return { mapping: parseTitles(raw, ids), raw };
      } catch (error) {
        // A max-tokens truncation throws (so it can never masquerade as a clean finish), but
        // the partial text it carries is still worth mining: the rows that closed before the
        // cut are perfectly good titles. Salvage them; only rethrow when nothing survives.
        const partial = error?.partialText;
        if (typeof partial === "string" && partial !== "") {
          const mapping = parseTitles(partial, ids);
          if (mapping.size > 0) return { mapping, raw: partial, truncated: true };
        }
        throw error;
      }
    };

    let outcome = null;
    let lastFailure = null;
    for (let tryIndex = 0; tryIndex < 2; tryIndex += 1) {
      try {
        const records = tryIndex === 0 ? pending : pending.slice(0, Math.max(1, Math.ceil(pending.length / 2)));
        outcome = await runOneBatch(records);
        lastFailure = null;
        break;
      } catch (error) {
        lastFailure = error;
        const message = String(error?.message ?? error);
        const worthRetry = /超时|aborted|abort|timeout|ECONNRESET|ETIMEDOUT|socket hang up/i.test(message);
        if (!worthRetry || shouldStop()) break;
        if (typeof onError === "function") {
          // Surface the first failure as a debug note, not a counted error: it may recover.
          onError(new Error(`第 ${result.batches} 批失败，准备收窄重试：${message}`));
        }
      }
    }

    if (outcome === null) {
      if (shouldStop()) {
        // A user stop aborted the in-flight batch. That is not a failure — record it as a
        // stop and let the round loop exit cleanly.
        result.stopped = true;
      } else {
        result.errors += 1;
        result.lastError = String(lastFailure?.message ?? lastFailure ?? "unknown failure").slice(0, 200);
        if (typeof onError === "function") onError(lastFailure);
      }
    } else if (outcome.mapping.size > 0) {
      try {
        const applied = await write(outcome.mapping);
        result.retitled += Number.isFinite(applied?.retitled) ? applied.retitled : 0;
      } catch (error) {
        // The model answered; the write failed. That is an error worth counting.
        result.errors += 1;
        result.lastError = String(error?.message ?? error).slice(0, 200);
        if (typeof onError === "function") onError(error);
      }
    } else {
      // The model answered but produced nothing usable (empty completion, junk, or an
      // over-long title). Count it and keep the reason: a silent "0 retitled / 0 errors"
      // is indistinguishable from "nothing to do" and hides a broken model call.
      result.errors += 1;
      const raw = outcome.raw;
      if (typeof raw === "string" && raw.trim() === "") {
        result.lastError = "模型返回空内容（多为思考 token 吃满 maxTokens，或调用失败被上游吞掉）";
      } else {
        result.lastError = `模型输出无法解析：${String(raw).slice(0, 120)}`;
      }
      if (typeof onError === "function") onError(new Error(result.lastError));
    }

    // Progress = something actually got retitled this round. If not, and the same ids keep
    // coming back, escalate the stall counter; otherwise reset it.
    const progressed = result.retitled > retitledBefore;
    if (progressed || signature !== lastSignature) {
      stallRounds = 0;
    } else {
      stallRounds += 1;
      if (stallRounds >= MAX_STALL_ROUNDS) {
        result.stalled = true;
      }
    }
    lastSignature = signature;
    if (stopPoll !== null) clearInterval(stopPoll);
    if (result.stopped || result.stalled) break;

    // Keep `total` honest: it can shrink if a concurrent pass finished some records.
    const remaining = countPendingRetitles(listRecords());
    total = result.retitled + remaining;
    if (progress) progress({ ...result, total, remaining, phase: "round" });
  }

  if (progress) progress({ ...result, total, phase: "done" });
  return result;
}

/**
 * v9-maint: the state machine behind the LTM page's 「整理旧记录标题」 button.
 *
 * `runRetitleSweep` is the loop; this wraps it in the job lifecycle the HTTP layer needs —
 * single-flight, live progress, a stop flag, and a **start() that returns before the sweep
 * runs** so the POST /retitle.start response is never held up by the (seconds-long) model
 * calls. Extracted here (not left inline in index.js) so the whole lifecycle is unit-tested
 * with a fake clock: the two defects an e2e pass caught were both lifecycle bugs that a
 * pure-function test would otherwise miss.
 *
 * @param {object} deps
 * @param {() => object[]} deps.listRecords
 * @param {(prompt: string) => Promise<string>} deps.ask
 * @param {(mapping: Map<string,string>) => Promise<{retitled?:number}>} deps.write
 * @param {(fn: () => void) => void} [deps.defer] - schedule the detached run; default
 *   `setImmediate`. Tests inject a manual queue to observe the "returned before running" gap.
 * @param {number} [deps.batch=8]
 * @param {(e: unknown) => void} [deps.onError]
 * @returns {{ start: () => object, stop: () => object, status: () => object }}
 */
export function createRetitleJob(deps) {
  const defer = typeof deps?.defer === "function" ? deps.defer : setImmediate;
  const state = { running: false, stop: false, last: null };

  // pending is derived from the store every time — never cached — so once a sweep finishes
  // the count reflects the new reality (a stale count would keep the button enabled and show
  // a bogus total). `withPending` recomputes it and keeps `last` as the running summary.
  function withPending(pending) {
    if (state.last === null) {
      return { ok: true, running: false, pending, phase: "idle", retitled: 0, total: pending, batches: 0, errors: 0 };
    }
    return { ok: true, running: state.running, ...state.last, pending };
  }
  function status() {
    return withPending(countPendingRetitles(deps.listRecords()));
  }

  function start() {
    if (state.running) return { ...status(), alreadyRunning: true };
    const total = countPendingRetitles(deps.listRecords());
    state.running = true;
    state.stop = false;
    state.last = { ok: true, running: true, pending: total, phase: "start", retitled: 0, total, batches: 0, errors: 0 };
    const reply = { ...state.last }; // snapshot BEFORE scheduling — this is what start returns
    defer(() => {
      void runRetitleSweep(
        { listRecords: deps.listRecords, ask: deps.ask, write: deps.write },
        {
          batch: deps.batch,
          progress: (p) => { state.last = { ...state.last, ...p, running: true }; },
          shouldStop: () => state.stop === true,
          onError: (e) => { if (typeof deps.onError === "function") deps.onError(e); },
        },
      )
        .then((r) => {
          state.last = { ...state.last, ...r, running: false, phase: r.stopped ? "stopped" : r.stalled ? "stalled" : "done" };
        })
        .catch((e) => {
          state.last = { ...state.last, running: false, phase: "error", error: String(e?.message ?? e) };
        })
        .finally(() => { state.running = false; });
    });
    return reply;
  }

  function stop() {
    if (state.running) state.stop = true;
    return status();
  }

  return { start, stop, status };
}
