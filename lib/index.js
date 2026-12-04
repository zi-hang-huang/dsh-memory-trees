/**
 * dsh-memory — v1: fold the surface at step boundaries, replace it with memory.
 *
 * What this plugin does, in one paragraph: at the start of each step it distils the
 * history that is about to fall out of a token window into memory nodes, folds that
 * range out of the model's view, and puts the nodes back as a single `user/message`
 * replacing exactly that range. The model then sees
 * `system prompt + <memory>…</memory> + recent turns` instead of a transcript that
 * grows without bound.
 *
 * Three decisions shape the code and are not obvious from reading it:
 *
 * 1. **The tree lives in the log, not in a store.** Each checkpoint message carries
 *    its own node array in `message.source`. Resuming or forking a session recovers
 *    the memory by reading the surface — no separate persistence, no way for the two
 *    to disagree. Plan D5 (write memory before replacing context) becomes
 *    structurally impossible to violate: the write and the replace are one event. A
 *    storage-backed variant arrives with LTM in v4, where the tree must outlive the
 *    session.
 *
 * 2. **The fold happens in `agent/pre-step`, not in a `turn/end` listener.**
 *    pre-step fires before the request is assembled, which is the last moment a
 *    replace can still affect the request; appending events while the loop is
 *    closing a turn is exactly what the session layer guards against. Compaction
 *    folds at the same point (`dsh-compaction-basic` registers the same hook), so
 *    this is an established seam rather than a workaround.
 *
 * 3. **No new session event types.** The session's known-event set is closed and a
 *    live `append()` cannot set the `ignorable` flag that would let an unknown type
 *    survive a re-open. Everything here is expressed with `user/message` +
 *    `surfaceOp`, which is what compaction itself does.
 *
 * Compatibility: this plugin drives compression through the same surface-replace
 * channel compaction engines use. Running it alongside another memory/compaction
 * plugin (billion-context's gate, for example) can leave both claiming the same
 * lane, in which case one of them silently does not take effect. Nothing is
 * corrupted — the other one just wins — but the effect is invisible unless the logs
 * are read, so treat the two as alternatives rather than layers.
 */

import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join as pathJoin } from "node:path";

import {
  captureSelfNodes,
  createFilters,
  createStats,
  currentUserText,
  foldIfNeeded,
  makeRecallMessage,
  publishSelf,
} from "./pipeline.js";
import { createRecallTool } from "./recall-tool.js";
import { createFetchTool } from "./fetch-tool.js";
import { createSaveTool } from "./save-tool.js";
import { createSelfProposeTool } from "./self-tool.js";
// `recall` is the same pure ranker `memory_recall` uses; the pre-step block now runs it
// over the LTM store directly so a new session can recall across sessions.
import { recall as runRecall } from "./recall.js";
import { Embedder } from "./embedder.js";
import { runPromotePass, diffForWrite } from "./promote-runner.js";
import { mergeLtm, applyWorkNames, applyWorkSummaries, applyWorkSplit, applyTitleNames } from "./promote.js";
import { extractWork } from "./work.js";
// v9: model-written short titles for LTM records. Pure prompt/parse helpers here; the
// model call and write-back live in index.js next to the work-naming pass.
import { selectRecordsToRetitle, countPendingRetitles, buildTitlePrompt, parseTitles } from "./ltm-title.js";
import {
  renderWorkGroup,
  buildWorkNamingInstruction,
  parseWorkNames,
  renderWorkMembers,
  buildWorkSummaryInstruction,
  parseWorkSummary,
  renderWorkForMerge,
  buildWorkMergeInstruction,
  renderWorkForSplit,
  buildWorkSplitInstruction,
  parseWorkSplit,
  normalizeSplitPlan,
} from "./work-name.js";
import { readAllRecords, readSearchableRecords, applyWriteDiff } from "./ltm-store.js";
import {
  DEFAULT_PARTITION,
  addPartition,
  buildPartitionFilter,
  countByPartition,
  isSessionPartitionChosen,
  loadPartitionConfig,
  normalizePartitionName,
  partitionOf,
  partitionSummaries,
  removePartition,
  savePartitionConfig,
  sessionPartition,
  setSessionPartition,
  updatePartition,
  visiblePartitionsFor,
} from "./partition.js";
import { buildLtmDomainSpecPlain } from "./ltm-domain.js";
import { SELF_SOURCE_KIND } from "./self.js";
import { readSelfState, selfView, resetSelfOverride, writeSelfOverride } from "./self-store.js";
import { startLtmViewServer } from "./ltm-view.js";
import { createRetitleJob } from "./ltm-title.js";
import { createOrganizeJob } from "./organize-job.js";
import { createConflictJob, CONFLICT_MODES } from "./conflict-runner.js";
import { buildObserveEntries, appendObserveEntries, markObserveEntry } from "./conflict-observe.js";
import { persistObserveLedger, readObserveLedger } from "./conflict-observe-store.js";
import { undoSupersede as undoSupersedeRecords, listSuperseded } from "./conflict-apply.js";
import { buildContextDetail } from "./context-detail.js";
import { RECALL_DEFAULTS, buildRecallQuery, fetchCandidates, recallFromCandidates, toCandidate } from "./session-recall.js";

export const name = "dsh-memory";

/**
 * v8-b: cwd-based naming is DEPRECATED. A live test (2026-11-07) proved it unusable:
 * the desktop plugin process's cwd is the app's own directory (`...\desktop`), not the
 * user's workspace, so every record collapsed into `work:desktop` and two unrelated
 * sessions were merged. We no longer take a name from cwd; the hot path uses a per-session
 * temporary work key (below) and a background pass renames it from content (refineWork).
 *
 * Kept as a stub returning "" so the call site reads as "no rule-based name" rather than
 * silently picking the wrong thing. Do NOT restore cwd naming.
 *
 * @returns {string} always "" (deprecated).
 */
function projectNameFromCwd() {
  return "";
}

/**
 * v8: short stable id from a session id, used as the work-key fallback when no project
 * name is available. Prefer the trailing segment (session ids are often `<prefix>-<rand>`).
 * @param {string|undefined} sessionId - session id.
 * @returns {string|undefined} short token, or undefined.
 */
function shortSessionId(sessionId) {
  if (typeof sessionId !== "string" || sessionId === "") return undefined;
  const tail = sessionId.split(/[-_]/).filter((p) => p !== "");
  return tail[tail.length - 1] ?? sessionId;
}

/**
 * Services this plugin reads. All are loaded before `agent` in dsh-base.
 *
 * `sessions` (plural) is the session registry service — `ctx.sessions.fork()`,
 * `ctx.sessions.registerMessageProjection()`. Writing `session` here makes Cordis
 * park the whole entry with `pending (waiting for service: session)` and the
 * plugin silently never activates.
 *
 * `llm` is REQUIRED even though v2 ships disabled. Cordis resolves a service by
 * checking `prop in fiber.inject`, so touching `ctx.llm` without declaring it throws
 * `cannot get property "llm" without inject` — inside `agent/pre-step`, where the
 * plugin's own catch swallowed it. The result was a plugin whose tools registered
 * fine while every fold silently aborted: `folds: 0 / selfPublished: 0` with an
 * empty `skipped`, which looked exactly like "the session was too short". Declaring
 * it is the fix; v2 being off is a config decision, not a reason to leave the
 * dependency undeclared.
 */
export const inject = ["tools", "sessions", "llm"];

export { MEMORY_SOURCE_KIND } from "./pipeline.js";
/** Reasons a fold is declined; mirrored from `fold.js` for logging. */
export { FOLD_SKIP } from "./fold.js";
export { SELF_SOURCE_KIND } from "./self.js";

/**
 * Plugin configuration.
 *
 * Every field is required on purpose: schemastery treats a missing required field
 * as a load failure, which is louder than defaulting an omitted budget to
 * something wrong. The defaults live in `cordis.patch.yml` so a user can see and
 * change them without knowing schemastery.
 *
 * v11: `Config` is {@link ConfigSchema} with {@link LIVE_FIELDS} re-marked
 * `.volatile()`, so the DSH Settings page can edit them live. See
 * {@link unwrapVolatileConfig} for why the plugin body must not see the raw
 * resolved object once that happens.
 */

/** Fields a user may tune from the Settings page without a plugin reload. */
const LIVE_FIELDS = [
  "retainTokens",
  "volatileBudget",
  "recallEnabled",
  "recallTopK",
  "distillPolicy",
  "selfEnabled",
  "verbose",
  // v13: LTM 标题精修 / 整理全部记忆 的输出预算与批大小，可在设置页「记忆」栏热改。
  // ltmTitleBatch 太小会让短标题批次碎片化，ltmTitleMaxTokens / ltmOrganizeMaxTokens
  // 太小会被思考 token 吃光导致 JSON 截断——三者都该由用户按所用模型自主调。
  "ltmTitleBatch",
  "ltmTitleMaxTokens",
  "ltmOrganizeMaxTokens",
  // v17: 一次「整理全部记忆」分析请求覆盖多少个 work 分组。必须在 LIVE_FIELDS 里，
  // 否则设置页改它会报 "no live fields in patch"（与 ltmTitleBatch 同一个坑）。
  "ltmOrganizeBatch",
  // v10: 改口覆盖的开关与预算。conflictDetect 必须能在设置页切换，否则灰度观察
  // （先 shadow 看误判率、再 on 落地）只能改 YAML 重启，那就失去了灰度的意义。
  "conflictDetect",
  "conflictBatch",
  "conflictMaxTokens",
  // v10 阶段4: 撤销一次 supersede 后，要不要把那条旧记录冻结（frozen）。
  // 默认 on：不冻结的话撤销是**不持久**的——下一批 promote 会把它再标回去。
  // 但 frozen 同时让它免疫淘汰，错冻会永久钉死一个过时值，所以必须能关。
  "undoAutoFreeze",
  // v11: 规则猜出的 subject 能否让旧记录作废。放在设置页是因为误杀率只能由用户观察
  // 决定——关掉后 subject 仍然照常写、照常参与召回分组，只是失去「作废旧值」的权力。
  "ltmSubjectSupersedeRule",
  // v14: 记忆分区。**必须在这里注册，否则设置页的「启用分区隔离」开关会直接报错**。
  // `settingsFace.update` 只转发 LIVE_FIELDS 里的键，一个都不匹配时抛
  // "no live fields in patch"——用户看到的就是这句报错。
  // 分区开关尤其必须是 live 的：它决定下一次召回走不走过滤器，改 YAML 重启就失去意义了。
  "partitionsEnabled",
  "defaultPartition",
];

/**
 * Read one config field as a plain value, unwrapping a Loader `Volatile` ref.
 *
 * A cosmokit `Volatile` is a bare object whose only enumerable own key is
 * `get` (its write handle is a Symbol we never touch), so this structural test
 * is exact and needs no extra import: a plain config value for these fields is
 * always a number/boolean/string, never an object with a lone `get` function.
 * @param {any} value raw `config[key]` (a plain value or a `Volatile` wrapper).
 * @returns {any} the underlying value.
 */
function readLive(value) {
  if (value !== null && typeof value === "object" && typeof value.get === "function") {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "get") return value.get();
  }
  return value;
}

/**
 * Project the resolved config onto a plain object whose live fields read through
 * {@link readLive} and whose other fields are copied as-is.
 *
 * The Loader WRAPS a volatile field's parsed value in a cosmokit `Volatile`
 * reference (`{ get() }`), so without this `config.retainTokens` would be an
 * object and every comparison/arithmetic below would silently misbehave. The
 * getters keep `config` a read-only plain view for the rest of `apply` — the
 * ~100 existing `config.x` reads stay untouched.
 * @param {any} config resolved {@link Config} (possibly holding volatile refs).
 * @returns {any} a read-only view safe for the plugin body.
 */
function unwrapVolatileConfig(config) {
  const view = {};
  for (const key of Object.keys(config ?? {})) {
    if (LIVE_FIELDS.includes(key)) {
      Object.defineProperty(view, key, { get: () => readLive(config[key]), enumerable: true });
    } else {
      view[key] = config[key];
    }
  }
  return view;
}

/** Re-mark {@link LIVE_FIELDS} on a schema so the settings service exposes them. */
function withLiveFields(schema) {
  const dict = schema.dict ?? {};
  const live = {};
  for (const key of LIVE_FIELDS) if (dict[key] !== undefined) live[key] = dict[key].volatile();
  return z.object({ ...dict, ...live });
}

/**
 * This plugin's own Loader row id (the settings form's namespace).
 *
 * DSH 0.1.7 addresses every settings form by the profile entry id, so the page
 * transport must write to that id rather than a package name. Mirrors
 * dsh-better-sidebar's resolver: prefer the row mounted from THIS fiber, and
 * fall back to a unique enabled row of the same package name.
 * @param {any} ctx host plugin context.
 * @returns {string | undefined} the row id, or undefined when none is found.
 */
function ownEntryId(ctx) {
  let fallback;
  try {
    for (const entry of ctx.loader.entries()) {
      const id = entry.options.id;
      if (entry.options.name !== "dsh-memory" || typeof id !== "string" || id === "") continue;
      if (entry.fiber === ctx.fiber) return id;
      if (entry.disabled !== true && fallback === undefined) fallback = id;
    }
  } catch {
    return;
  }
  return fallback;
}

/** Project one settings value onto {@link LIVE_FIELDS} (undefined when absent). */
function pickLive(value) {
  const out = {};
  const src = value !== null && typeof value === "object" ? value : {};
  for (const key of LIVE_FIELDS) out[key] = src[key];
  return out;
}

const ConfigSchema = z.object({
  /** Token budget for the verbatim tail. The single user-facing trade-off. */
  retainTokens: z.number().required(),
  /** Token budget for the volatile (short-term) zone. */
  volatileBudget: z.number().required(),
  /** Refuse to fold fewer nodes than this; avoids churning a big checkpoint. */
  minNodesToFold: z.number().required(),
  /** `source.kind`s admitted into memory. Anything else is dropped. */
  admitKinds: z.array(z.string()).required(),
  /** `source.kind`s that must never be folded. */
  barrierKinds: z.array(z.string()).required(),
  /**
   * How much of a barrier kind to protect.
   *
   * `"newest"` (default) protects only the newest visible copy of each kind, because
   * the surface-aware plugins dedup against exactly that copy; older copies are stale
   * duplicates and stay foldable. `"all"` is the pre-2026-11-02 behaviour and exists
   * as a one-line rollback.
   */
  barrierPolicy: z.union([z.const("newest"), z.const("all")]).default("newest"),
  /**
   * Where memory nodes come from.
   *
   * `"rules"` (default) is v1: deterministic excerpting, no model call.
   * `"llm"` asks the routed model to distil a fold range, but only when the range is
   * at least `llmMinSpan` tokens — folding fires once per step, so asking on every
   * fold would roughly double the request count.
   */
  distillPolicy: z.union([z.const("rules"), z.const("llm")]).default("rules"),
  /** Minimum shadowed tokens before a model is asked. */
  llmMinSpan: z.number().default(4000),
  /** Node ceiling for one model distillation. */
  llmMaxNodes: z.number().default(8),
  /** Input ceiling: a fold bigger than this is summarised head+tail. */
  llmMaxInputTokens: z.number().default(12000),
  /**
   * Wall-clock ceiling for one background model call, in ms.
   *
   * 20s was too tight for a reasoning model: `deepseek-v4.1-flash` has
   * onlyReasoning=true / canDisableThinking=false, so even at effort "low" a 6-record
   * batch routinely needs >20s. The local AbortSignal fired mid-stream and killed every
   * call with "Request was aborted" — the real cause behind 「整理旧记录标题」 改了 0 条.
   * 120s gives a slow reasoning batch headroom while still bounding a hung request.
   */
  llmTimeoutMs: z.number().default(120000),
  /**
   * Minimum turns that must pass between two folds.
   *
   * Folding fires once per step, so a single long turn that appends many tool results
   * crosses `retainTokens` on every step: measured live, one turn folded 19 times, each
   * time re-distilling almost the same range (4.4k–5.6k chars, never shrinking). A
   * cooldown of 1 lets a turn fold at most once. `0` restores the per-step behaviour.
   */
  foldMinTurnGap: z.number().default(1),
  /** Publish the self tree as a `memory:self` message. */
  selfEnabled: z.boolean().required(),
  /**
   * v4 recall. `false` disables both the pre-step recall block and the
   * `memory_recall` tool — one switch, so they cannot disagree.
   */
  recallEnabled: z.boolean().required(),
  /** Token ceiling for the rendered recall block. plan D12: recall zone <= 1200. */
  recallBudget: z.number().required(),
  /** Candidates ranked before the budget trim. */
  recallTopK: z.number().required(),
  /** Family-expansion cap; 0 disables expansion. One hop only. */
  recallMaxExtra: z.number().required(),
  /**
   * Page size (chars) for `memory_fetch` (§7.7 ⑤c). Independent of `retainTokens` and
   * `volatileBudget`: a fetch is transient request text, not a surface node, so it does
   * not consume the short-term-memory budget. It DOES consume the request window, so the
   * cap must stay well under a fold's retain budget (a single huge fetch would otherwise
   * become a giant, foldable tool/result node — the §7.7 death loop). Default 6000.
   */
  fetchMaxChars: z.number().default(6000),
  /**
   * Allow the pre-step recall block to search THIS session's event log via
   * `ctx.sessionQuery`. Off by default: the search service only exists when
   * `dsh-session-query-sqlite` is mounted, and this build of cordis has no optional
   * inject, so the capability is discovered at runtime with `ctx.get(..., false)`.
   * When the service is absent the block is silently skipped — recall is an
   * optimisation, never a requirement.
   */
  sessionRecallEnabled: z.boolean().default(true),
  /**
   * v12: how the LTM recall path ranks candidates.
   *
   *   "bm25"          — pre-v11 exact bigram BM25. Byte-for-byte the old behaviour.
   *   "hybrid"        — v11 3-signal lexical RRF (bigram + unigram-Dice + longest run).
   *   "hybrid+vector" — v12: adds a 4th, embedding axis weighted `vectorWeight`. Requires
   *                     `embeddingEnabled`; if the embedder is unavailable it degrades to
   *                     "hybrid" (never fails the turn).
   *   "vector"        — embeddings alone. Measured to collapse on identifier-dense stores
   *                     (P20 lost 9 questions), kept only for experiments.
   *
   * Default "bm25": stage 1 is opt-in. The stage-0 study measured +5.32pp for
   * "hybrid+vector" over "hybrid" on the full 714-question set; enabling it here is the
   * operator's call because it drags in a 23 MB model.
   */
  recallStrategy: z
    .union([z.const("bm25"), z.const("hybrid"), z.const("hybrid+vector"), z.const("vector")])
    .default("hybrid+vector"),
  /** v12: unigram-Dice floor for hybrid ranking. 0.05 is the stage-0 validated value. */
  recallMinDice: z.number().default(0.05),
  /** v12: longest-shared-run floor (chars) for hybrid ranking. */
  recallMinLcs: z.number().default(2),
  /** v12: load the optional embedding backend. Off by default — it downloads a model. */
  embeddingEnabled: z.boolean().default(true),
  /**
   * v12: votes the embedding axis casts in RRF. 3 — NOT 1. The stage-0 study showed one
   * semantic vote loses to three lexical votes (noise outvotes the right answer); equal
   * weighting to the 3 lexical paths ("10+8.7pp, zero regression) is the fixed value.
   */
  vectorWeight: z.number().default(3),
  /** v12: cosine floor for the embedding axis. 0.30 measured on bge-small-zh-v1.5. */
  vectorMinCos: z.number().default(0.3),
  /** v12: HF model id for the embedder. */
  embeddingModel: z.string().default("Xenova/bge-small-zh-v1.5"),
  /** v12: new nodes encoded per pre-step (incremental warm-up; keeps each step <1s). */
  embeddingMaxNewPerCall: z.number().default(256),
  /** Log fold decisions to the plugin logger. */
  verbose: z.boolean().required(),

  // --- v3: long-term memory (LTM). Wired on by default but tolerant: if the host's
  // `storageDomain` service is absent (a profile without the storage stack), LTM is
  // silently disabled and recall falls back to the empty store — exactly the pre-v3
  // behaviour. These are all `.default()` so an existing `cordis.patch.yml` that does
  // not mention them still loads (adding a required key would fail the load).
  /** Enable promote-to-LTM and recall-from-LTM. */
  ltmEnabled: z.boolean().default(true),
  /** Node ceiling for the LTM store (promote-plan §G3). */
  ltmMaxNodes: z.number().default(5000),
  /** Token ceiling for the LTM store. */
  ltmMaxTokens: z.number().default(700000),
  /** Minimum decision weight to promote (promote-plan §G2). */
  ltmMinWeight: z.number().default(0.5),
  /**
   * v11: may a subject GUESSED by `extractSubject` retire an older record?
   *
   * The rule only recognises bare identifiers and quoted keys, so two unrelated facts can
   * share a guessed key and silently retire each other (measured on the live store: of 97
   * retired records only 6 had a subject the rule could justify). Off keeps the subject —
   * it still groups recall and still feeds the embedding — but strips its power to retire.
   *
   * A subject supplied explicitly (memory_save's `subject` argument) is a human claim
   * ("this corrects that") and always supersedes, regardless of this switch.
   */
  ltmSubjectSupersedeRule: z.boolean().default(false),
  /**
   * v9: rewrite long, excerpt-like LTM titles with a model-written short title.
   *
   * Off by default. Gates TWO paths, both of which only ever touch `title`:
   *   1. promote-time — after each promote pass, a fire-and-forget step retitles the
   *      records that pass just added;
   *   2. the LTM page's 「整理旧记录标题」 button — a bounded, resumable background sweep
   *      over the EXISTING backlog (POST /retitle.start on the 7788 view server).
   * Neither touches `id` or `body`, so it is a pure presentation improvement with a
   * one-line rollback (`false` restores the rule-based titles exactly, no migration).
   */
  ltmTitleEnabled: z.boolean().default(true),
  /** Max records to retitle in one model request (bounds prompt size + request cost). */
  ltmTitleBatch: z.number().default(6),
  /**
   * Output-token ceiling for one retitle request. NOT the input size: the prompt is a few KB
   * (6 short records), while the ANSWER is a JSON array that also competes with the model's
   * thinking tokens. 2600 was too small — thinking ate most of it and the JSON was cut off
   * mid-title, so `parseTitles` threw every batch away as "无法解析". 8000 leaves room for
   * thinking + a complete array.
   */
  ltmTitleMaxTokens: z.number().default(8000),
  /**
   * v13: output-token ceiling for ONE 「整理全部记忆」(organize) request.
   *
   * This used to be a hard-coded 1200-token budget inside `organizeAllWorks` (and the
   * same 1200 was reused by `splitWork`). On a reasoning model the thinking alone ate the
   * whole budget, so the answer came back empty ("只生成了 0 字就到达上限") and the dry-run
   * preview reported "分析未生效". The response is a JSON map of {workKey → short name}
   * covering up to MAX_WORKS (40) works, which also competes with thinking tokens — 1200
   * was far too small. 8000 leaves room for thinking + a complete map.
   *
   * NOTE: this is a SEPARATE budget from {@link ltmTitleMaxTokens}. The two paths are
   * unrelated: retitle rewrites titles batch-by-batch (ltmTitleBatch), organize merges
   * whole works in one shot (this field). Keeping them separate means tuning one never
   * silently starves the other.
   */
  ltmOrganizeMaxTokens: z.number().default(8000),
  /**
   * v17: how many work groups one 「整理全部记忆」 analysis request covers.
   *
   * Before this the batch was hard-coded to 40, which meant a 276-group store needed seven
   * press-analyse-confirm cycles to be fully covered — the user's complaint. The batch now
   * loops in the background (see `createOrganizeJob`), so this value only controls how many
   * requests a full run takes, not how many times the user must click.
   *
   * Raising it cuts the number of model calls, but each answer must list every key it was
   * given, so a very large batch competes with thinking tokens for `ltmOrganizeMaxTokens`.
   * The two are tuned together: if you raise this a lot, raise the token budget too.
   */
  ltmOrganizeBatch: z.number().default(40),
  /**
   * v14: 记忆分区（partitions）总开关。
   *
   * **默认关闭**，这是有意的：关闭时 `buildPartitionFilter` 返回 `null`，
   * `readSearchableRecords` 完全不过滤，召回结果与 v13 逐字节一致。
   * 打开后才按「本区 + 其他公开区」收窄召回。
   *
   * 为什么默认关：分区是一个会改变「能召回什么」的开关，一旦配错（比如把默认区
   * 设成私有、或者把 1209 条老记录所在区漏配），用户看到的是记忆凭空变少，
   * 而记忆变少是**不可逆的观感损伤**——他不会去翻配置，只会觉得插件坏了。
   * 所以先让用户主动打开，并且在打开前能先在设置页看清每个区有多少条记录。
   */
  partitionsEnabled: z.boolean().default(true),
  /**
   * v14: 新会话默认进入哪个记忆区。空 ⇒ `"default"`。
   *
   * 只影响「没显式选过区的新会话」，已经记录过选择的会话以 `dsh_memory_session_partitions.json`
   * 里的映射为准（见 `sessionPartition()`）。
   */
  defaultPartition: z.string().default(""),
  /**
   * v8: enable work grouping. When on, promoted records get a `work` key (derived from
   * the project / cwd) and a work with ≥2 live records gets a lazy pivot node, so
   * "同一个工作中的几条信息" recall together. `false` restores exact pre-v8 behaviour
   * (no work key, no pivots) — a one-line rollback that needs no store migration.
   */
  workEnabled: z.boolean().default(true),
  /**
   * v8-b: enable the BACKGROUND work-name refinement pass. When on, temporary per-session
   * work keys are renamed from content by a fire-and-forget model call after promote, and
   * keys judged to be the same work are merged. Off ⇒ work keys stay per-session temporary
   * (never merged, but never mis-named either). Independent switch so refinement can be
   * disabled without turning off work grouping altogether.
   */
  workRefineEnabled: z.boolean().default(true),
  /**
   * v10: detect "the user changed their mind" and supersede the old value.
   *
   * Three states, deliberately a string rather than a boolean because the middle one
   * (observe without acting) is the whole point of the rollout:
   *
   *   - `"off"`    — no detection at all (pre-v10 behaviour);
   *   - `"shadow"` — find candidates, ask the model, **record the verdicts and write
   *                  nothing**. Run this on real traffic first: it measures the
   *                  false-positive rate without risking a bad merge;
   *   - `"on"`     — a `revise` verdict lands: the old record gets `supersededAt`, the
   *                  new one gets `supersedes` pointing back at it.
   *
   * `add` and `conflict` never write in either mode — a real contradiction is left for
   * the user to settle, because an algorithm that cannot judge it must not pick a side.
   */
  conflictDetect: z.string().default("on"),
  /**
   * v10: max new records whose candidates are sent to the model in ONE judgement pass.
   * Bounds the prompt the same way `ltmTitleBatch` does for retitling.
   */
  conflictBatch: z.number().default(6),
  /**
   * v10: output-token ceiling for ONE conflict-judgement request.
   *
   * Same trap `ltmTitleMaxTokens` documents: the prompt is a few KB, but the answer is a
   * JSON array that competes with the model's thinking tokens. Too small a budget means
   * the thinking eats everything and the array arrives empty or truncated — which the
   * parser correctly reads as "no verdicts" (no merge), but the feature silently does
   * nothing. 4000 leaves room for thinking + a complete array of ≤6 verdicts.
   */
  conflictMaxTokens: z.number().default(4000),
  /**
   * v10 阶段4: 在 LTM 面板里撤销一次 supersede 之后，是否把被恢复的旧记录置 `frozen`。
   *
   * 默认 `true`，因为不冻结的撤销**留不住**：`applyConflictVerdicts` 每批 promote 都会
   * 重新判断同样的两条内容，模型大概率再次判 revise，把旧记录又标回去——用户看到的是
   * "撤销按钮没生效"。冻结正是那条 `if (old.frozen === true) continue` 认的标记。
   *
   * 代价是 `frozen` 同时让记录免疫淘汰（`mergeLtm` 的 eviction pass 会跳过它）。一条错
   * 冻结会把一个可能过时的值永久钉在库里，所以这个行为必须可关：关掉后撤销仍然生效，
   * 只是下一次改口检测可能再把它标回去——那时它就是一次普通的、可以被再次撤销的标记。
   */
  undoAutoFreeze: z.boolean().default(true),
  /**
   * Expose the `memory_save` tool: a direct, fold-independent way for the model to record
   * a durable fact into LTM. Default on; gated additionally by `ltmEnabled` (no store, no
   * save). Set `false` to keep LTM write-only via folding.
   */
  saveEnabled: z.boolean().default(true),
  /** Weight stamped on a `memory_save`d record when the caller passes none. */
  saveWeight: z.number().default(0.8),
});

/** Plugin config schema as the Loader sees it: {@link ConfigSchema} + live fields. */
export const Config = withLiveFields(ConfigSchema);

/**
 * Plugin entry.
 * @param {object} ctx - Cordis context.
 * @param {object} config - resolved {@link Config}.
 * @returns {void}
 */
export function apply(ctx, config) {
  // v11: the Loader hands over `Volatile` wrappers for the seven live fields
  // (see {@link unwrapVolatileConfig}); unwrap ONCE here so every `config.x`
  // read below keeps returning a plain value.
  config = unwrapVolatileConfig(config);
  // A window smaller than one self commit (~250 tokens) makes every step fold the
  // whole history and then republish the tree, which looks like churn and quietly
  // pays a full re-encode per step. Refusing to load is louder and cheaper to
  // diagnose than a log line nobody reads.
  if (config.retainTokens < 1_000) {
    throw new Error(
      `dsh-memory: retainTokens must be at least 1000 (got ${config.retainTokens}); ` +
        "a window smaller than a self commit folds the entire history every step",
    );
  }
  // `memory:self` must NOT be a barrier. A fold puts its checkpoint where the folded
  // range began, so a barrier sitting after that point makes every later range
  // un-replaceable (replace must be contiguous) and the planner falls back to
  // `too-few-nodes` forever — memory freezes on turn 1 while the transcript grows.
  // The plugin republishes its own message instead (see pipeline.publishSelf), so
  // listing it here is always a mistake; catching it at load beats a silent stall.
  if (Array.isArray(config.barrierKinds) && config.barrierKinds.includes(SELF_SOURCE_KIND)) {
    throw new Error(
      `dsh-memory: barrierKinds must not contain "${SELF_SOURCE_KIND}"; it is the plugin's own ` +
        "republished message, and treating it as a barrier makes folding stall permanently",
    );
  }
  // An empty barrier list is not a user preference, it is the protection switched off.
  if (Array.isArray(config.barrierKinds) && config.barrierKinds.length === 0) {
    throw new Error(
      "dsh-memory: barrierKinds must not be empty; that silently disables the " +
        "surface-aware injection protection",
    );
  }
  const filters = createFilters(config);
  const logger = ctx.logger?.("dsh-memory");
  const stats = createStats();

  // v12: optional embedding backend for the 4th recall signal. Built lazily — the model
  // is only loaded on the first pre-step that actually needs a vector, never at apply
  // time (a 7 s cold load must not block plugin activation). `null` when the strategy
  // does not want vectors or `embeddingEnabled` is off, which makes every call site
  // below skip the vector path entirely and stay on pure lexical ranking.
  const wantsVectors =
    config.embeddingEnabled === true &&
    (config.recallStrategy === "hybrid+vector" || config.recallStrategy === "vector");
  const embedder = wantsVectors
    ? new Embedder({
        model: config.embeddingModel,
        maxNewPerCall: config.embeddingMaxNewPerCall,
        logger,
      })
    : null;
  // One-time warm-up kickoff: load() is coalesced and swallows its own errors, so the
  // model loads in the background while the first few steps run on lexical-only ranking.
  if (embedder) embedder.load().catch(() => {});

  // --- v3: open the LTM domain (long-term memory store).
  //
  // The store is a `@deepseek-ai/dsh-storage-domain` KV domain over the host's JSON
  // backend → `~/.dsh/storages/dsh_memory.json`. We open it inside a `ctx.effect` so the
  // handle is closed with the plugin. `storageDomain` is probed at runtime with
  // `ctx.get(name, false)` and NOT declared in `inject`: this cordis build treats every
  // inject key as required, so a profile without the storage stack would leave the whole
  // plugin pending — LTM is an enhancement, folding/recall must still work without it.
  //
  // Opening is async; the effect body runs synchronously at apply time, so we kick off the
  // open and expose the table through a mutable holder. Until it resolves, `getRecords`
  // and promote see an empty/absent table (safe: recall returns nothing, promote is a
  // no-op). A failed open logs once and leaves `ltmTable` null — silently degraded.
  let ltmTable = null;
  let ltmClosed = false;
  // The most recent agent seen by the pre-step listener. `memory_save` records provenance
  // (sessionId / turn) and, unlike the recall/fetch tools, has no per-call agent context
  // in `execute`, so it reads this holder. `currentAgent()` is what `save-tool.js` gets;
  // a null holder just yields "unknown"/undefined provenance, never an error.
  let lastAgent = null;
  const currentAgent = () => lastAgent;

  // v13: recall de-duplication state. A multi-step turn runs `agent/pre-step` once per
  // step, but the recall query is derived from the human's text — it only changes when
  // the human speaks. Without this, one turn republished the same block once per step
  // (measured: 107 times in a single turn; 92.5% of all injections across a session were
  // byte-identical repeats). `lastRecallKey` holds a digest of the block last injected
  // and `lastRecallTurn` the turn that saw it, so a repeat is only suppressed inside the
  // SAME turn. Crossing a turn boundary always republishes: the human may have just
  // corrected a fact, and a stale block must never be the only thing the model sees.
  let lastRecallKey = "";
  let lastRecallTurn = "";
  /**
   * Identity for a recall block, used only to recognise "the same block again" inside one
   * turn. A real digest, not a prefix compare: a recall block is ~600 characters and two
   * different blocks can easily share a head (same LTM section, different session hits),
   * so a prefix test silently suppresses a block that genuinely changed.
   * @param {string} text
   * @returns {string}
   */
  const recallDigest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 32);

  // v10: latest per-message context detail, snapshotted in `agent/pre-step` and served
  // to the memory panel over `GET /context.json`. Rebuilt every step so it always
  // reflects the current window. Null until the first step runs.
  let lastContextDetail = null;
  /**
   * v10 phase 2: the shadow observation ledger — reviewable merge pairs, newest first.
   *
   * Persisted to `~/.dsh/storages/dsh_memory_conflict_observe.json` and re-loaded at
   * startup. The original design kept this in memory only, on the argument that it is a
   * one-off artifact for a single "turn `on` or not" decision. In practice that made the
   * feature unusable: every config change, plugin update or crash reset the sample, so a
   * false-positive rate could never accumulate enough rows to mean anything. The three
   * costs the original rationale cited are handled in `conflict-observe-store.js`
   * (failures swallowed, read-merge-write, ring buffer + age pruning).
   */
  let observeLedger = readObserveLedger();

  /** Persist the ledger, swallowing failures — a bad path must never break folding. */
  const saveObserveLedger = () => {
    persistObserveLedger(observeLedger, { logger });
  };

  /**
   * Reduce the session's visible surface into a per-message breakdown for the panel.
   * Best-effort: any error leaves the previous snapshot in place rather than clearing it.
   * @param {object} agent - the agent owning this step.
   */
  function snapshotContextDetail(agent) {
    try {
      const session = agent?.session;
      const surface = session?.surface?.nodes ?? [];
      if (!Array.isArray(surface) || surface.length === 0) return;
      lastContextDetail = buildContextDetail(
        surface,
        (seq) => {
          const event = session.eventAt?.(seq);
          if (!event) return null;
          return session.deriveEventMessage?.(event) ?? null;
        },
      );
      lastContextDetail.ready = true;
    } catch (error) {
      logger?.warn?.(`context detail snapshot failed: ${error?.message ?? error}`);
    }
  }

  // v8-b concurrency gate for the background work-name refinement. `refineWorkNames` is
  // fire-and-forget and fires after every promote; without a gate a fast sequence of
  // turns would stack concurrent model requests (and each would re-query the same store).
  // `refining` is true while one pass is in flight; a promote that arrives meanwhile is
  // DROPPED, not queued — the in-flight pass will read the latest store when it queries,
  // and the next promote re-triggers anyway. One in flight, newest-wins-on-rescan.
  let refining = false;
  // v9: separate gate for the title pass. It shares the model with work refinement but
  // must not be starved by it — a busy work-naming pass would otherwise postpone every
  // retitle indefinitely. Independent flag, same one-in-flight rule.
  let retitling = false;
  ctx.effect(() => {
    if (config.ltmEnabled !== true) return () => {};
    const storageDomain = ctx.get?.("storageDomain", false);
    if (!storageDomain || typeof storageDomain.open !== "function") {
      logger?.debug?.("LTM disabled: storageDomain service not present in this profile");
      return () => {};
    }
    // zod is resolved from the host's copy at runtime (it is present in the profile's
    // node_modules and on the module-resolution path, unlike @deepseek-ai/* which needs
    // the host's interception). We deliberately do NOT import `@deepseek-ai/dsh-storage-domain`
    // here: `defineDomain`/`domainTable` are validation + object-literal sugar, so we build
    // the spec by hand in `buildLtmDomainSpecPlain` and avoid the riskiest runtime import.
    (async () => {
      try {
        const { z } = await import("zod");
        const spec = buildLtmDomainSpecPlain(z);
        const domain = await storageDomain.open(spec);
        if (ltmClosed) {
          // Raced with unload; close immediately so we do not leak the handle.
          await domain.close?.();
          return;
        }
        ltmTable = domain.table("records");
        logger?.info?.("LTM store opened");
      } catch (error) {
        logger?.warn?.(`LTM store unavailable, recall stays empty: ${error?.message ?? error}`);
      }
    })();
    return () => {
      ltmClosed = true;
      // The open handle is closed by the domain's own disposal when the facility unmounts;
      // we only stop using it. (Closing here would double-close a handle we may not own.)
    };
  }, "dsh-memory LTM domain");

  ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
    if (!agent?.session) return next();
    // Remember the agent so `memory_save` (which has no per-call context) can stamp
    // provenance. Best-effort: only the most recent step's agent is retained.
    lastAgent = agent;
    // v10: refresh the panel's per-message context detail before the fold shifts the
    // surface — capture it up front so `GET /context.json` reflects this step's window.
    snapshotContextDetail(agent);
    // `next()` runs the rest of the waterfall and returns the step decision. Doing the
    // fold first, then reading the decision, keeps this a single entry point instead of
    // two `pre-step` listeners racing over the same surface.
    let decision;
    try {
      // Capture, fold, then publish — and the order is load-bearing.
      //
      // The fold puts its checkpoint where the folded range began, near the system
      // prompt, so anything published before it gets pushed behind the checkpoint,
      // inside every later fold range. `memory:self` is therefore not a barrier (see
      // `publishSelf`); instead its nodes are captured here, before the fold is
      // allowed to remove the message, and republished afterwards. Reading them
      // after the fold would lose anything the human had confirmed.
      const selfNodes = config.selfEnabled ? captureSelfNodes(agent) : null;
      // `llm` is declared in `inject`. Reading it here without that declaration
      // throws `cannot get property "llm" without inject`, which used to abort every
      // fold silently — see the note on the `inject` export.
      await foldIfNeeded(agent, signal, { ...filters, config, logger, stats, llm: ctx.llm });
      if (config.selfEnabled) publishSelf(agent, stats, selfNodes);
      // v3: after the fold, the session tree is freshly merged — the best moment to
      // promote newly-stable decisions into long-term memory. Awaited so a slow store
      // does not race the next step, but non-fatal: promote swallows its own errors.
      await promoteIfNeeded(agent);
    } catch (error) {
      // A failed fold must never fail the turn: the model can always continue on an
      // unfolded transcript, just more expensively. Compaction makes the same choice
      // for the same reason.
      logger?.warn?.(`fold failed, continuing turn: ${error?.message ?? error}`);
    }
    decision = await next();
    return appendRecall(decision, { ctx, agent, config, logger, stats });
  });

  /**
   * Collect the memory-tree nodes currently visible in this session — the input to a
   * promote pass.
   *
   * The tree lives in the log: every `memory` checkpoint message carries the nodes that
   * survived that fold in `source.nodes` (pipeline §11, `makeMessage` L494). So the union
   * of every checkpoint's `nodes` is the session's current memory. Reading from the surface
   * (not from a store) keeps promote consistent with folding — same source of truth.
   *
   * Deduplication is by node id, newest wins, so a node revised across folds is promoted
   * in its latest form. Nodes without an id or a promotable shape are left to
   * `selectPromotable` to filter; this only gathers.
   *
   * @param {object} agent - the agent owning this step.
   * @returns {object[]} memory nodes, de-duplicated by id (insertion order preserved).
   */
  function collectSessionNodes(agent) {
    const session = agent?.session;
    const surface = session?.surface?.nodes ?? [];
    const byId = new Map();
    for (const seq of surface) {
      const event = session.eventAt?.(seq);
      if (!event) continue;
      let message;
      try {
        message = session.deriveEventMessage?.(event) ?? null;
      } catch {
        continue;
      }
      const source = message?.source;
      if (!source || source.kind !== "memory" || !Array.isArray(source.nodes)) continue;
      for (const node of source.nodes) {
        if (node && typeof node.id === "string") byId.set(node.id, node);
      }
    }
    return [...byId.values()];
  }

  /**
   * Run one promote pass: gather session memory nodes, fold them into LTM, write the diff.
   *
   * Runs after the fold in `agent/pre-step`, so the tree it reads is the freshly-updated
   * one. Best-effort and non-blocking to the turn: every failure is logged and swallowed —
   * a failed promote must never fail a turn (the same rule folding follows). LTM is an
   * enhancement; the transcript is unaffected if it is down.
   *
   * `now` is the wall clock in ms; turned into the record's `promotedAt`. Passing a real
   * clock here is fine (unlike pure functions) because this is a real side effect, not a
   * reproducible computation.
   *
   * @param {object} agent - the agent owning this step.
   * @returns {Promise<void>}
   */
  async function promoteIfNeeded(agent) {
    if (config.ltmEnabled !== true || ltmTable === null) return;
    try {
      // v10: normalise the mode once per pass. An unknown value is treated as "off" rather
      // than silently falling back to shadow — a typo must not start spending model calls.
      const conflictMode = CONFLICT_MODES.includes(config.conflictDetect) ? config.conflictDetect : "off";
      const nodes = collectSessionNodes(agent);
      if (nodes.length === 0) return;
      const existing = readAllRecords(ltmTable);
      const now = Date.now();

      // v8-b: the hot path uses a PER-SESSION temporary work key (sessionId short hash).
      // It deliberately does NOT try to name the work here — cwd naming was proven wrong
      // (see projectNameFromCwd) and a model call must not sit on the write hot path.
      // The temporary key keeps unrelated sessions separate (never merged); a background
      // pass (refineWorkNames) later renames each key from its content and merges keys
      // that turn out to be the same work.
      let work = null;
      if (config.workEnabled !== false) {
        work = extractWork({
          name: "", // no rule-based name
          fallback: shortSessionId(agent?.session?.id),
        });
      }

      // v14-b: stamp the session's own partition onto the records this pass writes.
      // Read fresh (not cached) so a choice made moments ago is honoured. When the
      // partition feature is off, pass null: records then carry no partition field,
      // exactly as before v14.
      let partition = null;
      if (config.partitionsEnabled === true) {
        const own = sessionPartition(agent?.session?.id, undefined, loadPartitionConfig());
        if (own !== DEFAULT_PARTITION) partition = own;
      }

      const { records } = runPromotePass({
        nodes,
        existing,
        sessionId: agent?.session?.id ?? "unknown",
        now,
        work,
        partition,
        limits: {
          minWeight: config.ltmMinWeight,
          maxNodes: config.ltmMaxNodes,
          maxTokens: config.ltmMaxTokens,
          // v11: read live so toggling it in the settings page takes effect on the next
          // promote pass without a restart.
          subjectSupersedeRule: readLive(config.ltmSubjectSupersedeRule) !== false,
        },
      });
      const diff = diffForWrite(existing, records);
      if (diff.put.length === 0 && diff.deletedIds.length === 0) return;
      // v9: ids this pass is writing that the store did not have before — i.e. records
      // that just entered LTM. The retitle pass is scoped to these (see refineTitles):
      // a title rewrite is meant to greet NEW memories, not to churn the existing store.
      const newIds = new Set(existing.map((r) => r.id));
      const addedIds = diff.put.map((r) => r.id).filter((id) => !newIds.has(id));
      const res = await applyWriteDiff(ltmTable, diff);
      if (res.errors.length > 0) {
        logger?.warn?.(`LTM promote wrote ${res.written}, ${res.errors.length} errors: ${res.errors[0]}`);
      } else if (res.written > 0) {
        logger?.debug?.(`LTM promote wrote ${res.written} record(s)`);
      }
      // v8-b: kick off background work-name refinement. Fire-and-forget: NOT awaited, so
      // a slow/failed model call never delays or fails this turn. It self-gates (only runs
      // when there are temporary work keys) and swallows its own errors.
      if (config.workEnabled !== false && config.workRefineEnabled !== false) {
        refineWorkNames(agent).catch((error) =>
          logger?.debug?.(`work refine skipped: ${error?.message ?? error}`),
        );
      }
      // v9: give records that JUST entered LTM a model-written short title. Fire-and-forget
      // and gated on `addedIds` (non-empty) plus `ltmTitleEnabled`; records already in the
      // store are left alone by design. Never awaited: promote must land before any model call.
      if (config.ltmTitleEnabled === true && addedIds.length > 0) {
        refineTitles(agent, addedIds).catch((error) =>
          logger?.debug?.(`title refine skipped: ${error?.message ?? error}`),
        );
      }
      // v10: did any of these new records *replace* an existing one? Same fire-and-forget
      // shape as the two passes above — the model call must never sit on the turn path.
      // Scoped to `addedIds` for the same reason retitling is: a revision is a new record
      // arriving, so there is nothing to check for a record that was merely re-promoted.
      if (conflictMode !== null && addedIds.length > 0) {
        resolveConflicts(agent, diff.put.filter((r) => addedIds.includes(r.id))).catch((error) =>
          logger?.debug?.(`conflict detect skipped: ${error?.message ?? error}`),
        );
      }
    } catch (error) {
      logger?.warn?.(`LTM promote skipped: ${error?.message ?? error}`);
    }
  }

  /** Is this work key still a temporary (per-session) key that needs refining? */
  function isTemporaryWorkKey(work) {
    if (typeof work !== "string") return false;
    // Temporary keys are `work:<sessionShortHash>`. A refined key is a human name. We
    // cannot perfectly tell them apart, but a temporary key never contains CJK and looks
    // like a short alnum/hash tail. Treat any work key whose body is short and ASCII
    // alnum-hash as temporary; a refined (usually CJK, descriptive) name is not.
    if (!work.startsWith("work:")) return false;
    const body = work.slice(5);
    return /^[a-z0-9]{4,24}$/.test(body);
  }

  /**
   * v9 background pass: give LTM records a model-written short title.
   *
   * Not on the hot path: called fire-and-forget after promote, gated by `retitling` so
   * only one pass is in flight. Picks a bounded batch of records whose title is still the
   * raw body excerpt (`needsRetitle`: id still hashes to title+body), asks the model for
   * a ≤40-char title for each, and writes them back via `applyTitleNames`.
   *
   * Safety: no model service ⇒ return; nothing to do ⇒ return; model failure, timeout, or
   * junk ⇒ log at debug and leave titles alone (the next pass retries). It never touches
   * `id` or `body`, so the record keeps its identity and a record the model declined is
   * simply retried later.
   *
   * @param {object} agent - owning agent (for provider/model routing).
   * @param {string[]} scopeIds - ids that JUST entered LTM this pass. Only these are
   *   considered, and only if they still need a title; an empty scope is a no-op. Scoping
   *   by "newly added" (not "already long") is deliberate: retitling is for new memories,
   *   and it keeps the model off the historical store entirely.
   * @returns {Promise<void>}
   */
  // v9-maint: the LTM page's 「整理旧记录标题」 button. A long sweep (500 records in a real
  // store) must NOT block an HTTP request for minutes, so the request only *starts* it and
  // returns; the page then polls `retitleStatus`. One sweep at a time (a second start while
  // running returns the live status instead of spawning a twin). Held in fiber scope so the
  // whole thing dies with the plugin.
  // v9-maint: the LTM page's 「整理旧记录标题」 button. The job lifecycle (single-flight,
  // live progress, stop flag, and a start() that returns before the sweep runs) lives in
  // `createRetitleJob` so it is unit-tested; here we only wire the store + model route.
  // Held in fiber scope so the whole thing dies with the plugin.
  let retitleJobRef = null;
  function getRetitleJob(agent) {
    if (retitleJobRef !== null) return retitleJobRef;
    const llm = ctx.get?.("llm", false);
    if (typeof llm?.stream !== "function") return null;
    const session = agent?.session;
    const routed = session?.requestHeader?.()?.config ?? null;
    const provider = routed?.provider ?? agent?.options?.provider;
    const model = routed?.model ?? agent?.options?.model;
    if (typeof provider !== "string" || typeof model !== "string") return null;
    retitleJobRef = createRetitleJob({
      listRecords: () => readAllRecords(ltmTable),
      ask: (prompt, signal) =>
        collectStreamTextSafe(llm, {
          provider,
          model,
          messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
          toolHistory: [],
          maxTokens: config.ltmTitleMaxTokens,
          ...(signal === undefined ? {} : { signal }),
          ...(session?.id === undefined ? {} : { sessionId: session.id }),
        }),
      write: async (mapping) => {
        // Read fresh right before writing: a concurrent promote may have moved records.
        const all = readAllRecords(ltmTable);
        const applied = applyTitleNames(all, mapping);
        if (applied.stats.retitled === 0) return { retitled: 0 };
        const diff = diffForWrite(all, applied.records);
        if (diff.put.length === 0) return { retitled: 0 };
        await applyWriteDiff(ltmTable, diff);
        return { retitled: applied.stats.retitled };
      },
      batch: Math.max(1, config.ltmTitleBatch),
      onError: (e) => logger?.debug?.(`title sweep batch failed: ${e?.message ?? e}`),
    });
    return retitleJobRef;
  }
  // The status route must answer even when no model route exists (page still shows the
  // backlog count), so it derives the count directly instead of requiring a built job.
  function retitleStatusView() {
    const pending = ltmTable === null ? 0 : countPendingRetitles(readAllRecords(ltmTable));
    const job = retitleJobRef;
    if (job === null) return { ok: true, running: false, pending, phase: "idle", retitled: 0, total: pending, batches: 0, errors: 0 };
    return job.status();
  }
  async function startRetitleSweep(agent) {
    if (ltmTable === null) return { ok: false, reason: "LTM store unavailable" };
    if (config.ltmTitleEnabled !== true) return { ok: false, reason: "ltmTitleEnabled is off" };
    const job = getRetitleJob(agent);
    if (job === null) return { ok: false, reason: "no model route" };
    return job.start();
  }
  function stopRetitleSweep() {
    const job = retitleJobRef;
    if (job === null) return retitleStatusView();
    return job.stop();
  }


  /**
   * v10 阶段4: read side of the 「已替换」 panel.
   *
   * Returns `[]` (not null) when the store is unavailable, because the page distinguishes
   * "mounted but empty" from "not mounted" by whether the route answers 503 — the host
   * always wires the route, so an empty array here honestly means "nothing was replaced".
   */
  /**
   * v14 阶段2: 设置页「记忆分区」栏的读侧。
   *
   * 返回 { enabled, config, rows }。`rows` 来自 `partitionSummaries`，每个配置里的区一行
   * （默认区在最前，0 条的也列出来），外加每个「孤儿区」一行——记录上写着某个已不存在的
   * 区名时，那条记录对任何会话都不可见，藏起来等于让用户永久丢记忆。
   *
   * `enabled` 一并返回：页面要据此决定是显示「分区未启用」的说明，还是显示管理界面。
   * 这是两件事，不能靠 rows 是否为空来区分。
   */
  function partitionsView() {
    const cfg = config;
    const enabled = cfg?.partitionsEnabled === true;
    const partitionConfig = loadPartitionConfig();
    let records = [];
    try {
      if (ltmTable !== null) records = readAllRecords(ltmTable);
    } catch {
      // 读不到记录不该让整个设置页 500 —— 列表仍然有用（能看到有哪些区）。
      records = [];
    }
    return {
      enabled,
      defaultPartition: cfg?.defaultPartition ?? "",
      active: partitionConfig.active,
      config: partitionConfig,
      rows: partitionSummaries(partitionConfig, records),
    };
  }

  /**
   * v14 阶段2: 设置页「记忆分区」栏的写侧。**一次只做一件事**。
   *
   * 为什么要限制成单操作而不是「提交整份配置」：整份提交会让一个过期的页面
   * 覆盖掉另一个窗口刚建的分区，而且**不会触发任何守卫**——比如「这个区还有 7 条记录」
   * 那道门。单操作提交的是「用户刚做了什么」，守卫才能针对那件事回答。
   *
   * 删除有记录的分区时，除了改配置还要**真的把那些记录搬走**：只删配置不搬记录，
   * 那些记录的 partition 就指向一个不存在的区，变成孤儿、谁也召不回。所以这里
   * 先算条数，再让纯函数判断能不能删，最后才落盘 + 搬记录。
   */
  async function updatePartitionsOp(payload) {
    const op = typeof payload?.op === "string" ? payload.op : "";
    const cfg = config;
    const current = loadPartitionConfig();

    // `enable` 走设置服务，不是分区配置——它是个普通配置项，改完要能立刻生效。
    if (op === "enable") {
      if (settingsFace === undefined) throw new Error("settings service not mounted in this host");
      const view = await settingsFace.update({ partitionsEnabled: payload?.enabled === true });
      return { ok: true, ...partitionsView(), revision: view?.revision };
    }

    let next;
    if (op === "add") {
      next = addPartition(current, { name: payload?.name, visibility: payload?.visibility });
    } else if (op === "update") {
      next = updatePartition(current, payload?.target, {
        name: payload?.name,
        visibility: payload?.visibility,
      });
    } else if (op === "remove") {
      const target = normalizePartitionName(payload?.target);
      // 先数这个区到底有多少条可召回记录，作为守卫的输入。
      let recordCount = 0;
      if (target !== null && ltmTable !== null) {
        try {
          recordCount = countByPartition(readAllRecords(ltmTable)).get(target) ?? 0;
        } catch {
          recordCount = 0;
        }
      }
      next = removePartition(current, payload?.target, {
        recordCount,
        migrateTo: payload?.migrateTo,
      });

      if (next.ok && recordCount > 0 && target !== null) {
        // 真的把记录搬走。搬迁失败就**不写配置**，否则配置先改、记录没动，
        // 那批记录立刻变成孤儿——这比「删除失败」糟得多。
        const migrateTo = normalizePartitionName(payload?.migrateTo) ?? DEFAULT_PARTITION;
        const moved = migrateRecordsToPartition(target, migrateTo);
        if (!moved.ok) {
          return { ok: false, reason: "migrate-failed", detail: moved.reason, ...partitionsView() };
        }
      }
    } else {
      return { ok: false, reason: "unknown-op", ...partitionsView() };
    }

    if (next.ok !== true) {
      // 守卫拒绝：把纯函数给的原因和条数原样回给页面去提示。
      return { ...next, ...partitionsView(), config: next.config };
    }

    const saved = savePartitionConfig(next.config);
    if (!saved) {
      return { ok: false, reason: "save-failed", ...partitionsView() };
    }
    return { ok: true, ...partitionsView() };
  }

  /**
   * 把某个区的记录整体迁到另一个区。只改 `partition` 字段，不动别的。
   *
   * 返回 { ok, moved } —— 失败时**调用方必须放弃写配置**，否则配置先改成功、
   * 记录没搬，那批记录就成了孤儿。
   */
  function migrateRecordsToPartition(from, to) {
    if (ltmTable === null) return { ok: false, reason: "LTM store unavailable" };
    if (typeof ltmTable.update !== "function") return { ok: false, reason: "table is read-only" };
    try {
      const all = readAllRecords(ltmTable);
      const targets = all.filter((r) => partitionOf(r) === from);
      for (const record of targets) {
        // 迁到默认区时写 null 而不是 "default"：默认区的字节形态与 v13 保持一致。
        const value = to === DEFAULT_PARTITION ? null : to;
        ltmTable.update(record.id, { ...record, partition: value });
      }
      return { ok: true, moved: targets.length };
    } catch (e) {
      return { ok: false, reason: String(e?.message ?? e) };
    }
  }

  /**
   * v14 阶段3: 会话级分区选择控件的读侧。
   *
   * 返回当前会话属于哪个区、可选的区列表、以及**每个区里有多少条可召回记录**。
   * 条数是给用户做决定用的：选一个空区等于接下来几轮什么也想不起来，
   * 界面上应该能提前看到这一点，而不是选了之后才发现没记忆。
   *
   * `sessionId` 为空时（比如还没开会话）按默认区回答，不报错。
   */
  function sessionPartitionView(sessionId) {
    const cfg = config;
    const enabled = cfg?.partitionsEnabled === true;
    const partitionConfig = loadPartitionConfig();
    // 传 config：会话记的区可能已被删除，此时要退回默认区，而不是召回空集。
    const own = sessionPartition(sessionId, undefined, partitionConfig);
    let records = [];
    try {
      if (ltmTable !== null) records = readAllRecords(ltmTable);
    } catch {
      records = [];
    }
    const counts = countByPartition(records);
    return {
      enabled,
      sessionId: typeof sessionId === "string" ? sessionId : "",
      own,
      // v14-b: 分区选定后不可更改。`chosen` 是**独立**于 `own` 的状态——默认区
      // 既可能是「还没选」的回退值，也可能是「用户明确选了默认区」，两者 `own`
      // 相同但行为完全不同（前者要拦住输入逼用户选，后者应正常放行）。
      chosen: isSessionPartitionChosen(sessionId),
      // 控件要能显示「切到某区会看到什么」——所以列出本区 + 所有公开区。
      // 注意 `visiblePartitionsFor` 返回 Set，JSON 序列化会变成 {}，这里必须转数组。
      visible: [...visiblePartitionsFor(own, partitionConfig)],
      rows: partitionConfig.partitions.map((p) => ({
        name: p.name,
        visibility: p.visibility,
        builtin: p.builtin === true,
        count: counts.get(p.name) ?? 0,
        current: p.name === own,
      })),
    };
  }

  /**
   * v14 阶段3: 切换当前会话的记忆区。
   *
   * 只写 `sessionId → partition` 的映射，**不碰任何记录**。所以这个操作天然安全：
   * 切错了再切回来就行，没有数据被移动或删除。
   *
   * 三处校验缺一不可：
   *   1. 分区必须存在——写一个不存在的区名会让这个会话此后召回全空；
   *   2. 分区功能必须开着——关着的时候切换没有意义，静默生效反而让人困惑；
   *   3. sessionId 不能为空——空 id 会写进一个谁也读不到的位置。
   */
  function setSessionPartitionOp(payload) {
    const cfg = config;
    if (cfg?.partitionsEnabled !== true) {
      return { ok: false, reason: "disabled", ...sessionPartitionView(payload?.sessionId) };
    }
    const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
    if (sessionId === "") {
      return { ok: false, reason: "no-session", ...sessionPartitionView(sessionId) };
    }
    const target = normalizePartitionName(payload?.partition);
    if (target === null) {
      return { ok: false, reason: "invalid-name", ...sessionPartitionView(sessionId) };
    }
    const partitionConfig = loadPartitionConfig();
    if (!partitionConfig.partitions.some((p) => p.name === target)) {
      // 不存在的区：拒绝，而不是静默落到默认区。静默会让用户以为切成功了。
      return { ok: false, reason: "not-found", ...sessionPartitionView(sessionId) };
    }
    // v14-b: 选一次就定。已经选过的会话不允许再改——这是刻意的硬约束，不是
    // 遗漏：中途换区会让同一条会话的记忆裂成两半（前半段在旧区、后半段在新区），
    // 而且写入侧的分区在 promote 那一刻就固化了，切回来也拼不回完整历史。
    // 想换区就新开会话。
    if (isSessionPartitionChosen(sessionId)) {
      return { ok: false, reason: "already-chosen", ...sessionPartitionView(sessionId) };
    }
    const saved = setSessionPartition(sessionId, target);
    if (!saved) {
      return { ok: false, reason: "save-failed", ...sessionPartitionView(sessionId) };
    }
    return { ok: true, ...sessionPartitionView(sessionId) };
  }

  function supersededRows() {
    if (ltmTable === null) return [];
    const all = readAllRecords(ltmTable);
    return listSuperseded(all).map((row) => ({
      id: row.id,
      title: row.old.title ?? "",
      body: row.old.body ?? "",
      work: row.old.work ?? "",
      subject: row.old.subject ?? null,
      at: row.at,
      frozen: row.frozen,
      // Names, not ids: the page shows "被谁替换", and an id alone means nothing to a reader.
      replacedBy: row.replacedBy.map((rid) => {
        const newer = all.find((r) => r?.id === rid);
        return { id: rid, title: newer?.title ?? "", body: newer?.body ?? "" };
      }),
    }));
  }

  /**
   * v10 阶段4: revive one retired record.
   *
   * Reads fresh right before writing (a concurrent promote may have moved records), applies
   * the pure undo, then writes only the diff. `undoAutoFreeze` decides whether the revived
   * record also gets `frozen = true`; see the config JSDoc for why that is a switch and not
   * a constant.
   */
  async function undoSupersedeById(id) {
    if (ltmTable === null) return { ok: false, reason: "LTM store unavailable" };
    if (typeof id !== "string" || id === "") return { ok: false, reason: "missing id" };

    const all = readAllRecords(ltmTable);
    const freeze = config.undoAutoFreeze !== false;
    const applied = undoSupersedeRecords(all, id, { freeze });
    if (!applied.stats.revived) {
      return { ok: false, reason: applied.stats.reason || "not superseded" };
    }

    const diff = diffForWrite(all, applied.records);
    if (diff.put.length === 0) return { ok: false, reason: "nothing to write" };
    await applyWriteDiff(ltmTable, diff);
    logger?.debug?.(
      `supersede undo: ${id} revived, ${applied.stats.detached} pointer(s) detached, frozen=${applied.stats.frozen}`,
    );
    return { ok: true, stats: applied.stats, autoFreeze: freeze };
  }

  async function refineTitles(agent, scopeIds) {
    if (ltmTable === null) return;
    if (retitling) return;
    const scope = new Set(Array.isArray(scopeIds) ? scopeIds : []);
    if (scope.size === 0) return;
    const llm = ctx.get?.("llm", false);
    if (typeof llm?.stream !== "function") return;

    const candidates = readAllRecords(ltmTable).filter((record) => scope.has(record.id));
    const batch = selectRecordsToRetitle(candidates, { max: config.ltmTitleBatch });
    if (batch.length === 0) return;

    const session = agent?.session;
    const routed = session?.requestHeader?.()?.config ?? null;
    const provider = routed?.provider ?? agent?.options?.provider;
    const model = routed?.model ?? agent?.options?.model;
    if (typeof provider !== "string" || typeof model !== "string") return;

    retitling = true;
    try {
      const raw = await collectStreamTextSafe(llm, {
        provider,
        model,
        messages: [{ role: "user", content: [{ type: "text", text: buildTitlePrompt(batch) }] }],
        toolHistory: [],
        maxTokens: config.ltmTitleMaxTokens,
        ...(session?.id === undefined ? {} : { sessionId: session.id }),
      });
      const mapping = parseTitles(raw, batch.map((record) => record.id));
      if (mapping.size === 0) return;

      // Read fresh: a promote may have moved records while the model was running.
      const all = readAllRecords(ltmTable);
      const applied = applyTitleNames(all, mapping);
      if (applied.stats.retitled === 0) return;

      const diff = diffForWrite(all, applied.records);
      if (diff.put.length === 0) return;
      const res = await applyWriteDiff(ltmTable, diff);
      logger?.debug?.(
        `title refine: ${applied.stats.retitled} retitled, ${res.written} written`,
      );
    } finally {
      retitling = false;
    }
  }

  /**
   * v10 background pass: did the records this promote pass just added *replace* an
   * existing one?
   *
   * NOT on the hot path — called fire-and-forget after promote, exactly like
   * `refineTitles`/`refineWorkNames`. Putting a model call inside `promoteIfNeeded`
   * itself would add a round-trip to every turn (`agent/pre-step` awaits it), which is
   * the one thing v10 §5 forbids.
   *
   * Scope is `incoming`: only records that just entered LTM can be a revision of
   * something older. A record that was merely re-promoted is not new information and
   * must not trigger a judgement.
   *
   * Safety: no model service ⇒ return; no candidates ⇒ the runner never calls the model
   * (the common case costs nothing); model failure/timeout/junk ⇒ the runner swallows it
   * and leaves the store untouched, so the next pass retries. In `shadow` mode the
   * verdicts are only logged — see {@link createConflictJob}.
   *
   * @param {object} agent - owning agent (for provider/model routing).
   * @param {object[]} incoming - records written by this pass (already in the store).
   * @returns {Promise<void>}
   */
  async function resolveConflicts(agent, incoming) {
    if (ltmTable === null) return;
    const mode = CONFLICT_MODES.includes(config.conflictDetect) ? config.conflictDetect : "off";
    if (mode === "off") return;
    if (!Array.isArray(incoming) || incoming.length === 0) return;

    const llm = ctx.get?.("llm", false);
    if (typeof llm?.stream !== "function") return;

    const session = agent?.session;
    const routed = session?.requestHeader?.()?.config ?? null;
    const provider = routed?.provider ?? agent?.options?.provider;
    const model = routed?.model ?? agent?.options?.model;
    if (typeof provider !== "string" || typeof model !== "string") return;

    const job = createConflictJob({
      mode,
      batch: Math.max(1, config.conflictBatch),
      listRecords: () => readAllRecords(ltmTable),
      ask: (prompt) =>
        collectStreamTextSafe(llm, {
          provider,
          model,
          messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
          toolHistory: [],
          maxTokens: config.conflictMaxTokens,
          ...(session?.id === undefined ? {} : { sessionId: session.id }),
        }),
      // Only reached in mode "on"; shadow returns before this.
      write: async (records) => {
        // Read fresh: the model call took time and a concurrent promote may have moved
        // records. Diffing against what the job computed keeps unrelated records out of
        // the write set.
        const stored = readAllRecords(ltmTable);
        const diff = diffForWrite(stored, records);
        if (diff.put.length === 0) return 0;
        const res = await applyWriteDiff(ltmTable, diff);
        return res.written;
      },
      onResult: (event) => {
        const summary = [...event.verdicts.values()]
          .map((v) => `${v.relation}${v.replaces.length > 0 ? `(${v.replaces.length})` : ""}`)
          .join(",");
        // Record the reviewable pairs BEFORE the mode branch: an `on` run needs the same
        // evidence, and keeping the append outside the branch means the ledger shape can
        // never drift between the two modes.
        const entries = buildObserveEntries({
          verdicts: event.verdicts,
          asked: event.asked,
          records: readAllRecords(ltmTable),
          now: Date.now(),
          mode,
        });
        if (entries.length > 0) {
          observeLedger = appendObserveEntries(observeLedger, entries);
          // Persist outside the judgement path's critical section: the ledger is an
          // observation artifact, so a failed write must not affect the fold result.
          saveObserveLedger();
        }
        if (mode === "shadow") {
          // The whole point of shadow: a readable line per judgement so the false-positive
          // rate can be measured on real traffic before anything is allowed to write.
          logger?.debug?.(`conflict shadow: ${event.verdicts.size} verdict(s) [${summary}] not applied`);
        } else {
          logger?.debug?.(
            `conflict apply: ${event.stats?.superseded ?? 0} superseded [${summary}]`,
          );
        }
      },
      onError: (error) => logger?.debug?.(`conflict detect batch failed: ${error?.message ?? error}`),
    });

    const result = await job.run(incoming);
    if (result.applied > 0) {
      logger?.debug?.(`conflict detect: ${result.applied} record(s) superseded`);
    }
  }


  /**
   * v8-b background pass: refine temporary per-session work keys into human work names,
   * merging keys that are the same work.
   *
   * NOT on the hot path: called fire-and-forget after promote. Picks the live records
   * whose `work` is still a temporary key, groups them, asks the model for one name per
   * key (same name ⇒ same work), and writes the mapping back via `applyWorkNames`.
   *
   * Safety: no model service ⇒ return; no temporary groups ⇒ return; model failure,
   * timeout, or junk ⇒ log at debug and leave the temporary keys in place (next pass
   * retries). It never changes `title`/`body`, only `work`/`parentId`/pivot linkage.
   *
   * @param {object} agent - owning agent (for provider/model routing).
   * @returns {Promise<void>}
   */
  async function refineWorkNames(agent) {
    if (ltmTable === null) return;
    // Concurrency gate: a pass is already running → drop this trigger. The in-flight pass
    // reads the store fresh (below), so it sees whatever this promote just wrote; the next
    // promote re-triggers if more work is left. This bounds model requests to one at a time.
    if (refining) return;
    const llm = ctx.get?.("llm", false);
    if (typeof llm?.stream !== "function") return;
    refining = true;
    try {
      // Naming pass (only does work when temporary keys exist). Safe to short-circuit.
      await runWorkRefine(agent, llm);
      // v8-c-1: summary pass runs regardless of whether naming had anything to do —
      // real LTM data is mostly already-named work, so runWorkRefine returns early and
      // the pivots still need real bodies. Own try so a summary failure never blocks
      // the (already-completed) naming write-back.
      try {
        await runWorkSummaries(agent, llm);
      } catch (error) {
        logger?.debug?.(`work summaries skipped: ${error?.message ?? error}`);
      }
    } finally {
      // Always release, even on throw/timeout, or refinement would wedge off permanently.
      refining = false;
    }
  }

  /**
   * The body of one refinement pass. Split out so `refineWorkNames` can own the
   * `refining` gate with a try/finally and this stays linear.
   * @param {object} agent - owning agent.
   * @param {object} llm - resolved llm service (guaranteed to have .stream).
   * @returns {Promise<void>}
   */
  async function runWorkRefine(agent, llm) {
    const all = readAllRecords(ltmTable);
    // Group live member records by their temporary work key.
    /** @type {Map<string, object[]>} */
    const groups = new Map();
    for (const record of all) {
      if (record.archived === true || record.supersededAt != null) continue;
      if (record.kind === "work-summary") continue;
      if (!isTemporaryWorkKey(record.work)) continue;
      const list = groups.get(record.work) ?? [];
      list.push(record);
      groups.set(record.work, list);
    }
    if (groups.size === 0) return;

    const keys = [...groups.keys()];
    const rendered = keys
      .map((key) => renderWorkGroup({ key, samples: groups.get(key) }))
      .join("\n\n");
    const instruction = buildWorkNamingInstruction({ keys, mode: "conservative" });
    const prompt = `${rendered}\n\n---\n\n${instruction}`;

    const session = agent?.session;
    const routed = session?.requestHeader?.()?.config ?? null;
    const provider = routed?.provider ?? agent?.options?.provider;
    const model = routed?.model ?? agent?.options?.model;
    if (typeof provider !== "string" || typeof model !== "string") return;

    const raw = await collectStreamTextSafe(llm, {
      provider,
      model,
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      toolHistory: [],
      maxTokens: 2000,
      ...(session?.id === undefined ? {} : { sessionId: session.id }),
    });
    const mapping = parseWorkNames(raw, keys);
    if (mapping.size === 0) return;

    const now = Date.now();
    const applied = applyWorkNames(all, mapping, {
      maxNodes: config.ltmMaxNodes,
      maxTokens: config.ltmMaxTokens,
      now,
    });
    if (applied.stats.renamed === 0 && applied.stats.pivotsRetired === 0) return;

    const diff = diffForWrite(all, applied.records);
    if (diff.put.length === 0 && diff.deletedIds.length === 0) return;
    const res = await applyWriteDiff(ltmTable, diff);
    logger?.debug?.(
      `work refine: ${applied.stats.renamed} renamed, ${applied.stats.pivotsCreated} pivots, ${res.written} written`,
    );
  }

  /**
   * v8-c-1: replace each work pivot's mechanical body (a join of member titles built by
   * applyWorkPivots) with a model-written 1-2 sentence summary of the work.
   *
   * Bounded + safe: processes at most MAX_SUMMARIES_PER_PASS pivots, one model call each,
   * sequentially, all under the same `refining` gate as naming. Any failure (timeout,
   * empty parse) simply leaves that pivot's mechanical body in place. Never throws out.
   *
   * @param {object} agent - owning agent (for provider/model routing).
   * @param {object} llm - resolved llm service (has .stream).
   * @returns {Promise<void>}
   */
  async function runWorkSummaries(agent, llm) {
    const MAX_SUMMARIES_PER_PASS = 4;
    const all = readAllRecords(ltmTable);
    // Live member records per work key (exclude pivots + archived/superseded).
    const membersByWork = new Map();
    for (const r of all) {
      if (r.archived === true || r.supersededAt != null) continue;
      if (r.kind === "work-summary") continue;
      if (typeof r.work !== "string" || r.work === "") continue;
      const list = membersByWork.get(r.work);
      if (list) list.push(r);
      else membersByWork.set(r.work, [r]);
    }
    // Candidate pivots: live work-summary with >=2 members. Process a bounded batch.
    const targets = [];
    for (const r of all) {
      if (r.kind !== "work-summary" || r.archived === true) continue;
      if (typeof r.work !== "string") continue;
      const members = membersByWork.get(r.work);
      if (!members || members.length < 2) continue;
      targets.push({ pivot: r, members });
      if (targets.length >= MAX_SUMMARIES_PER_PASS) break;
    }
    if (targets.length === 0) return;

    const session = agent?.session;
    const routed = session?.requestHeader?.()?.config ?? null;
    const provider = routed?.provider ?? agent?.options?.provider;
    const model = routed?.model ?? agent?.options?.model;
    if (typeof provider !== "string" || typeof model !== "string") return;

    const summaries = new Map();
    for (const { pivot, members } of targets) {
      const rendered = renderWorkMembers(members);
      const instruction = buildWorkSummaryInstruction({ work: pivot.work });
      const prompt = `${rendered}\n\n---\n\n${instruction}`;
      const raw = await collectStreamTextSafe(llm, {
        provider,
        model,
        messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
        toolHistory: [],
        maxTokens: 1600,
        ...(session?.id === undefined ? {} : { sessionId: session.id }),
      });
      const summary = parseWorkSummary(raw);
      if (summary !== "") summaries.set(pivot.work, summary);
    }
    if (summaries.size === 0) return;

    // Re-read (a concurrent write may have landed) then apply summaries by work key.
    const fresh = readAllRecords(ltmTable);
    const applied = applyWorkSummaries(fresh, summaries);
    if (applied.stats.updated === 0) return;
    const sdiff = diffForWrite(fresh, applied.records);
    if (sdiff.put.length === 0 && sdiff.deletedIds.length === 0) return;
    const sres = await applyWriteDiff(ltmTable, sdiff);
    logger?.debug?.(`work summaries: ${applied.stats.updated} updated, ${sres.written} written`);
  }

  /**
   * v8-c-2: whole-store work reorganisation. Looks at ALL live work names at once and
   * asks the model which are the same job, then merges via applyWorkNames.
   *
   * This is the "manual / on-demand" counterpart to the automatic naming pass: it can
   * also merge work the automatic pass has ALREADY named (the automatic pass only sees
   * temporary keys). Called by the `memory_organize` tool and the LTM-page button.
   *
   * Safe: no work / no llm / unparseable answer → returns a no-op result. Never throws
   * out to the caller (tool/HTTP endpoint wraps too). Bounded: caps works sent and the
   * per-work sample budget so a large store does not blow the prompt.
   *
   * @param {object} agent - owning agent (provider/model routing).
   * @param {object} llm - resolved llm service.
   * @param {{maxWorks?: number, mode?: 'conservative'|'balanced', dryRun?: boolean,
   *          mapping?: Map<string,string>|Record<string,string>}} [opts]
   *   - mode: merge tightness (default conservative).
   *   - dryRun: when true, compute the proposed merge plan but DO NOT write (档3 preview).
   *   - mapping: when provided (e.g. an approved plan), skip the model call and apply it.
   * @returns {Promise<{ok:boolean, works:number, merged:number, renamed:number, pivotsCreated:number,
   *   reason?:string, dryRun?:boolean, plan?: Array<{from:string[], to:string}>}>}
   */
  async function organizeAllWorks(agent, llm, opts = {}) {
    const MAX_WORKS = Number.isFinite(opts.maxWorks) && opts.maxWorks > 0 ? opts.maxWorks : 40;
    const mode = opts.mode === "balanced" ? "balanced" : "conservative";
    const dryRun = opts.dryRun === true;
    const empty = { ok: false, works: 0, merged: 0, renamed: 0, pivotsCreated: 0 };
    if (ltmTable === null) return { ...empty, reason: "LTM store unavailable" };

    const all = readAllRecords(ltmTable);
    // Group live members by work; keep only works with >=1 member (a lone record still
    // matters — merging two lone works into one is exactly a case we want to catch).
    const byWork = new Map();
    for (const r of all) {
      if (r.archived === true || r.supersededAt != null) continue;
      if (r.kind === "work-summary") continue;
      if (typeof r.work !== "string" || r.work === "") continue;
      const list = byWork.get(r.work);
      if (list) list.push(r);
      else byWork.set(r.work, [r]);
    }
    const works = [...byWork.keys()];
    if (works.length < 2) return { ...empty, works: works.length, reason: "fewer than 2 works" };

    let mapping;
    if (opts.mapping !== undefined && opts.mapping !== null) {
      // Apply an already-approved plan (档3 apply step). Only accept keys that still exist.
      const given = opts.mapping instanceof Map ? [...opts.mapping.entries()] : Object.entries(opts.mapping);
      mapping = new Map();
      const known = new Set(works);
      for (const [k, v] of given) {
        if (known.has(k) && typeof v === "string" && v.trim() !== "") {
          // normalise a user/model-supplied work name: trim, collapse space, clip.
          mapping.set(k, String(v).replace(/\s+/g, " ").trim().slice(0, 48));
        }
      }
      if (mapping.size === 0) return { ...empty, works: works.length, reason: "no valid mapping to apply" };
    } else {
      if (typeof llm?.stream !== "function") return { ...empty, reason: "no llm service" };
      const session = agent?.session;
      const routed = session?.requestHeader?.()?.config ?? null;
      const provider = routed?.provider ?? agent?.options?.provider;
      const model = routed?.model ?? agent?.options?.model;
      if (typeof provider !== "string" || typeof model !== "string") {
        return { ...empty, reason: "no model route" };
      }
      // Cap the batch (largest-first so the most material groups are considered).
      const capped = works
        .sort((a, b) => byWork.get(b).length - byWork.get(a).length)
        .slice(0, MAX_WORKS);
      const rendered = capped
        .map((key) => renderWorkForMerge({ work: key, samples: byWork.get(key) }))
        .join("\n\n");
      const instruction = buildWorkMergeInstruction({ works: capped, mode });
      const prompt = `${rendered}\n\n---\n\n${instruction}`;
      const raw = await collectStreamTextSafe(llm, {
        provider,
        model,
        messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
        toolHistory: [],
        maxTokens: config.ltmOrganizeMaxTokens,
        ...(session?.id === undefined ? {} : { sessionId: session.id }),
      });
      mapping = parseWorkNames(raw, capped);
      if (mapping.size === 0) return { ...empty, works: works.length, reason: "model returned no usable mapping" };
    }

    // Build the merge plan: group source work keys by their proposed target name.
    const planByTarget = new Map();
    let merged = 0;
    for (const [srcKey, name] of mapping) {
      const curBody = srcKey.replace(/^work:/, "");
      const changed = name.trim().toLowerCase() !== curBody.trim().toLowerCase();
      if (changed) merged += 1;
      const list = planByTarget.get(name) ?? [];
      list.push(srcKey);
      planByTarget.set(name, list);
    }
    // Only surface plan rows that actually merge >=2 works or rename one (skip no-ops).
    const plan = [];
    for (const [to, from] of planByTarget) {
      const isMerge = from.length >= 2;
      const isRename = from.length === 1 && from[0].replace(/^work:/, "").trim().toLowerCase() !== to.trim().toLowerCase();
      if (isMerge || isRename) plan.push({ from: [...from], to });
    }

    if (dryRun) {
      // 档3 preview: report the proposed plan without touching the store.
      return { ok: true, dryRun: true, works: works.length, merged, renamed: 0, pivotsCreated: 0, plan };
    }

    if (merged === 0) {
      return { ok: true, works: works.length, merged: 0, renamed: 0, pivotsCreated: 0, plan };
    }

    const now = Date.now();
    const applied = applyWorkNames(all, mapping, {
      maxNodes: config.ltmMaxNodes,
      maxTokens: config.ltmMaxTokens,
      now,
    });
    if (applied.stats.renamed === 0 && applied.stats.pivotsRetired === 0) {
      return { ok: true, works: works.length, merged: 0, renamed: 0, pivotsCreated: 0, plan };
    }
    const diff = diffForWrite(all, applied.records);
    if (diff.put.length === 0 && diff.deletedIds.length === 0) {
      return { ok: true, works: works.length, merged: 0, renamed: 0, pivotsCreated: 0, plan };
    }
    const res = await applyWriteDiff(ltmTable, diff);
    logger?.debug?.(
      `organize: ${applied.stats.renamed} renamed (${merged} toward a merge target), ${res.written} written`,
    );
    return {
      ok: true,
      works: works.length,
      merged,
      renamed: applied.stats.renamed,
      pivotsCreated: applied.stats.pivotsCreated,
      plan,
    };
  }


  // --- v17: batched whole-store organize job ------------------------------------------
  //
  // 「整理全部记忆」 used to be one model call capped at 40 groups, so a 276-group store took
  // seven analyse/confirm cycles. `createOrganizeJob` loops the batches in the background and
  // the page polls it; the user still reviews ONE combined plan and confirms once. The write
  // path is unchanged (`organizeAllWorks` with an approved `mapping`), so nothing about how a
  // merge is applied moved — only how the plan is produced.
  let organizeJobRef = null;

  /** Live work groups (>=1 member), largest first, for the batched analysis. */
  function listOrganizeWorks() {
    if (ltmTable === null) return [];
    const all = readAllRecords(ltmTable);
    const byWork = new Map();
    for (const r of all) {
      if (r.archived === true || r.supersededAt != null) continue;
      if (r.kind === "work-summary") continue;
      if (typeof r.work !== "string" || r.work === "") continue;
      const list = byWork.get(r.work);
      if (list) list.push(r);
      else byWork.set(r.work, [r]);
    }
    return [...byWork.entries()].map(([work, samples]) => ({ work, samples, count: samples.length }));
  }

  function getOrganizeJob(agent) {
    if (organizeJobRef !== null) return organizeJobRef;
    const llm = ctx.get?.("llm", false);
    if (typeof llm?.stream !== "function") return null;
    const session = agent?.session;
    const routed = session?.requestHeader?.()?.config ?? null;
    const provider = routed?.provider ?? agent?.options?.provider;
    const model = routed?.model ?? agent?.options?.model;
    if (typeof provider !== "string" || typeof model !== "string") return null;
    organizeJobRef = createOrganizeJob({
      listWorks: () => listOrganizeWorks(),
      batchSize: Math.max(1, Number(config.ltmOrganizeBatch) || 40),
      ask: (prompt, signal) =>
        collectStreamTextSafe(llm, {
          provider,
          model,
          messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
          toolHistory: [],
          maxTokens: config.ltmOrganizeMaxTokens,
          ...(signal === undefined ? {} : { signal }),
          ...(session?.id === undefined ? {} : { sessionId: session.id }),
        }),
      parse: (raw, keys) => parseWorkNames(raw, keys),
      buildPrompt: ({ works, groups, canonicalNames }) => {
        const rendered = groups
          .map((g) => renderWorkForMerge({ work: g.work, samples: g.samples }))
          .join("\n\n");
        const instruction = buildWorkMergeInstruction({ works, mode: "conservative", canonicalNames });
        return `${rendered}\n\n---\n\n${instruction}`;
      },
      onError: (e) => logger?.debug?.(`organize sweep batch failed: ${e?.message ?? e}`),
    });
    return organizeJobRef;
  }

  function startOrganizeSweep(agent) {
    if (ltmTable === null) return { ok: false, reason: "LTM store unavailable" };
    const job = getOrganizeJob(agent);
    if (job === null) return { ok: false, reason: "no model route" };
    return job.start();
  }
  function stopOrganizeSweep() {
    const job = organizeJobRef;
    if (job === null) return organizeStatusView();
    return job.stop();
  }
  // Answers even when no model route exists (the page still wants the group count), so it
  // derives the total directly rather than requiring a built job.
  function organizeStatusView() {
    const total = ltmTable === null ? 0 : listOrganizeWorks().length;
    const job = organizeJobRef;
    if (job === null) return { ok: true, running: false, phase: "idle", batches: 0, totalBatches: 0, analysed: 0, totalWorks: total, plan: [] };
    const s = job.status();
    return { ...s, totalWorks: total };
  }


  /**
   * v10: split ONE over-merged work into sub-groups (the inverse of organizeAllWorks).
   *
   * Merge's blind spot is that it only ever *joins*: once automatic naming (or a whole-store
   * merge) folds two different jobs into one `work` key, nothing can pull them apart. This
   * is the manual counterpart. Two-step like organize (档3): call with dryRun=true to get the
   * proposed partition (nothing written), show it, then call again with `plan` to apply.
   *
   * Safety mirrors organize: no store / unknown work / <2 live members / no llm / unparseable
   * answer → no-op result with a `reason`. Never throws. The member ordering used to build
   * the prompt (m0..mN) is the SAME order handed to applyWorkSplit, so indices line up.
   *
   * @param {object} agent - owning agent (provider/model routing).
   * @param {object} llm - resolved llm service.
   * @param {string} work - the work key to split (e.g. `work:acs`).
   * @param {{mode?: 'conservative'|'balanced', dryRun?: boolean,
   *          plan?: Array<{name:string, members:number[]}>}} [opts]
   *   - dryRun: true = preview only.
   *   - plan: an approved partition (sub-group name + member indices) to APPLY.
   * @returns {Promise<{ok:boolean, work:string, members:number, groups:number, moved:number,
   *   pivotsCreated:number, reason?:string, dryRun?:boolean,
   *   plan?: Array<{name:string, members:number[]}>}>}
   */
  async function splitWork(agent, llm, work, opts = {}) {
    const mode = opts.mode === "balanced" ? "balanced" : "conservative";
    const dryRun = opts.dryRun === true;
    const sourceWork = typeof work === "string" ? work.trim() : "";
    const empty = { ok: false, work: sourceWork, members: 0, groups: 0, moved: 0, pivotsCreated: 0 };
    if (ltmTable === null) return { ...empty, reason: "LTM store unavailable" };
    if (sourceWork === "") return { ...empty, reason: "no work key given" };

    // Live, non-pivot members of the source work, in store order. This exact array's order
    // is what the prompt enumerates as m0..mN and what applyWorkSplit indexes into.
    const all = readAllRecords(ltmTable);
    const members = all.filter(
      (r) =>
        r &&
        r.kind !== "work-summary" &&
        r.archived !== true &&
        r.supersededAt == null &&
        r.work === sourceWork,
    );
    if (members.length < 2) {
      return { ...empty, members: members.length, reason: "fewer than 2 live members" };
    }

    let plan;
    if (Array.isArray(opts.plan) && opts.plan.length > 0) {
      // Apply an approved partition (档3 apply step). normalizeSplitPlan accepts both
      // `memberIds` (what dryRun/parseWorkSplit emit) and `members`, so a plan round-tripped
      // verbatim from the preview is not silently emptied here (the old bug).
      plan = normalizeSplitPlan(opts.plan, members.length);
      if (plan.length === 0) return { ...empty, members: members.length, reason: "no valid partition to apply" };
    } else {
      if (typeof llm?.stream !== "function") return { ...empty, members: members.length, reason: "no llm service" };
      const session = agent?.session;
      const routed = session?.requestHeader?.()?.config ?? null;
      const provider = routed?.provider ?? agent?.options?.provider;
      const model = routed?.model ?? agent?.options?.model;
      if (typeof provider !== "string" || typeof model !== "string") {
        return { ...empty, members: members.length, reason: "no model route" };
      }
      const rendered = renderWorkForSplit({ work: sourceWork, members });
      const instruction = buildWorkSplitInstruction({ work: sourceWork, memberCount: members.length, mode });
      const prompt = `${rendered}\n\n---\n\n${instruction}`;
      const raw = await collectStreamTextSafe(llm, {
        provider,
        model,
        messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
        toolHistory: [],
        maxTokens: config.ltmOrganizeMaxTokens,
        ...(session?.id === undefined ? {} : { sessionId: session.id }),
      });
      plan = parseWorkSplit(raw, members.length);
      if (plan.length === 0) {
        return { ...empty, members: members.length, reason: "model returned no usable partition" };
      }
    }

    // A partition that keeps everything under the source name is a no-op (no split needed).
    const srcBody = sourceWork.replace(/^work:/, "").trim().toLowerCase();
    const splitsAtAll = plan.some((g) => g.name.trim().toLowerCase() !== srcBody);

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        work: sourceWork,
        members: members.length,
        groups: plan.length,
        moved: 0,
        pivotsCreated: 0,
        plan,
      };
    }

    if (!splitsAtAll) {
      return { ok: true, work: sourceWork, members: members.length, groups: plan.length, moved: 0, pivotsCreated: 0, plan };
    }

    const now = Date.now();
    const applied = applyWorkSplit(all, sourceWork, plan, {
      maxNodes: config.ltmMaxNodes,
      maxTokens: config.ltmMaxTokens,
      now,
    });
    const diff = diffForWrite(all, applied.records);
    if (diff.put.length > 0 || diff.deletedIds.length > 0) {
      await applyWriteDiff(ltmTable, diff);
    }
    logger?.debug?.(
      `split: ${applied.stats.moved} member(s) moved out of ${sourceWork}, ${applied.stats.pivotsCreated} pivot(s)`,
    );
    return {
      ok: true,
      work: sourceWork,
      members: members.length,
      groups: plan.length,
      moved: applied.stats.moved,
      pivotsCreated: applied.stats.pivotsCreated,
      plan,
    };
  }


  /**
   * Collect assistant text from `llm.stream`, bounded by a wall-clock timeout. A thin
   * wrapper so the background refine never hangs a step.
   *
   * Two hard-won details (a real V4.1-Flash run returned "0 retitled, 0 errors" because of
   * both):
   *
   *  1. **Pin the cheapest reasoning effort by default.** The routed model can force thinking
   *     (`reasoning.onlyReasoning`, `canDisableThinking: false`, `defaultEffort: "high"`).
   *     These calls are mechanical extraction (titles / work names / summaries), not open
   *     reasoning; at high effort the thinking alone eats the whole `maxTokens` budget and the
   *     model returns NO text. `dsh-llm` then fills in `defaultEffort` when we omit it, so we
   *     must pass `reasoningEffort: "low"` explicitly. Callers may override.
   *
   *  2. **Surface a failed stream.** `dsh-llm` does NOT throw for adapter/transport failure —
   *     it yields a terminal `{ type: "finish", reason: { kind: "error" | "aborted", failure } }`
   *     chunk. The old code only read text deltas and silently dropped that chunk, so every
   *     failed background call looked like an empty success (which parses to "nothing to do"
   *     and gets reported as `0` with `errors: 0`). We now turn it into a throw, and only fall
   *     back to partial text when the failure arrives after some text was already collected.
   *
   * @param {object} llm - llm service.
   * @param {object} options - stream options.
   * @returns {Promise<string>} assistant text ("" only on a genuinely empty completion).
   */
  async function collectStreamTextSafe(llm, options) {
    const timeoutMs = Number.isFinite(config.llmTimeoutMs) ? config.llmTimeoutMs : 120000;
    // Two independent ceilings: the wall clock (so a hung request cannot wedge the plugin)
    // and an optional caller signal (so 「中止」 can abort an in-flight batch immediately
    // instead of waiting out the timeout — it only takes effect between rounds otherwise).
    const timeoutSignal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined;
    const callerSignal = options.signal ?? undefined;
    let signal = timeoutSignal;
    if (callerSignal !== undefined) {
      if (typeof AbortSignal?.any === "function" && timeoutSignal !== undefined) {
        signal = AbortSignal.any([timeoutSignal, callerSignal]);
      } else {
        // Older runtime: prefer the caller's signal; the timeout is the lesser loss here
        // because a user-requested stop must win over a background nicety.
        signal = callerSignal;
      }
    }
    const base = options.reasoningEffort === undefined ? { ...options, reasoningEffort: "low" } : options;
    const startedAt = Date.now();
    let text = "";
    let finish = null;
    try {
      const stream = llm.stream(signal === undefined ? base : { ...base, signal });
      for await (const chunk of stream) {
        if (chunk?.type === "text-delta" && typeof chunk.text === "string") text += chunk.text;
        else if (chunk?.type === "block-end" && chunk.block?.type === "text" && typeof chunk.block.text === "string") {
          text += chunk.block.text;
        } else if (chunk?.type === "finish") {
          finish = chunk.reason ?? null;
        }
      }
    } catch (error) {
      if (text !== "") {
        logger?.debug?.(`llm call aborted after ${Date.now() - startedAt}ms with partial text; keeping it`);
        return text; // thrown/aborted mid-stream: keep whatever text we got
      }
      // Name the local timeout explicitly. A bare "Request was aborted" hides the fact that
      // WE aborted it at llmTimeoutMs (the bug that made 「整理旧记录标题」 look broken).
      const elapsed = Date.now() - startedAt;
      const aborted = error?.name === "AbortError" || error?.name === "TimeoutError" || /abort/i.test(String(error?.message ?? ""));
      if (aborted) {
        const byCaller = callerSignal !== undefined && callerSignal.aborted === true;
        throw new Error(
          byCaller
            ? `用户中止（已跑 ${elapsed}ms）`
            : `llm 调用超时：${timeoutMs}ms 内未完成（实际等了 ${elapsed}ms）。调大 llmTimeoutMs 或减小 ltmTitleBatch。`,
        );
      }
      throw error;
    }
    if (finish && (finish.kind === "error" || finish.kind === "aborted") && text === "") {
      const detail = finish.failure?.message ?? finish.failure?.code ?? finish.kind;
      throw new Error(`llm ${finish.kind}: ${detail}（耗时 ${Date.now() - startedAt}ms）`);
    }
    // Truncation (`finish.kind === "max-tokens"`) is NOT a clean finish: the model ran out of
    // its output budget mid-sentence, so any JSON it was building is cut off and unparseable.
    // Silently returning that partial text made every retitle batch look like "模型输出无法解析"
    // with no hint why (the real cause was a 2600-token budget eaten by thinking tokens). Say so
    // explicitly, and keep the partial text on the error so a caller can salvage whole rows.
    if (finish && finish.kind === "max-tokens") {
      const err = new Error(
        `llm 输出被 maxTokens 截断：只生成了 ${text.length} 字就到达上限（输出未完成）。` +
          `请在「设置 → 记忆」调大对应预算（整理全部记忆：ltmOrganizeMaxTokens；整理标题：ltmTitleMaxTokens），或减小批次 ltmTitleBatch。`,
      );
      err.partialText = text;
      throw err;
    }
    logger?.debug?.(`llm call ok in ${Date.now() - startedAt}ms, ${text.length} chars`);
    return text;
  }

  /**
   * Append a recall block to this step's request only.
   *
   * Two independent sources feed one block:
   *   1. **Long-term memory (LTM)** — `runRecall(readSearchableRecords(ltmTable))`. This
   *      is what makes a *new* session remember across sessions: the LTM store is global,
   *      so a fact promoted in an earlier session is recallable here even though this
   *      session's own event log is empty. Gated by `recallEnabled && ltmEnabled && table`.
   *   2. **This session's event log** — `ctx.sessionQuery` over `filterEvents`. Gated by
   *      `sessionRecallEnabled` (a separate, narrower switch — the backend only exists when
   *      `dsh-session-query-sqlite` is mounted).
   *
   * The rendered text goes in as a `user/message` in `decision.messages`. This comment used
   * to claim it is "never appended to the surface" — measured against a real session, that
   * is FALSE: every injected block came back tagged `surfaceOp: "append"`. Treat it as a
   * normal surface event that happens to be re-derived per step, not as something the
   * host keeps out of the transcript. Two consequences follow, both handled below:
   *   - Because it is re-derived per step while `query` only changes when the human speaks,
   *     a multi-step turn republished a byte-identical block once per step (measured: 107
   *     times in one turn). `recallDigest`/`lastRecallKey` suppress that.
   *   - Because earlier copies DO stay in the surface, "is this text already present" is
   *     the wrong de-dup test: the old block matches itself and recall would go silent
   *     forever. The test must be against what WE last injected.
   * Silent on every failure path: an error, no hits, no query all return the decision
   * unchanged. Recall is an optimisation, and a turn must never fail because a search did.
   *
   * @param {object} decision - the `agent/pre-step` decision from `next()`.
   * @param {object} deps - collaborators.
   * @returns {Promise<object>} the (possibly augmented) decision.
   */
  /**
   * 本会话实际落在哪个分区？
   *
   * v15：抽出来是因为**两条召回通道**都要用它——`agent/pre-step` 的自动注入和
   * `memory_recall` 工具。v14 时只有前者装了分区过滤，后者读整张表，于是私有区内容
   * 能通过一次工具调用被任何会话搜到。两处各写一遍推导逻辑迟早会漂移（改一处忘另一处
   * 就是同一个 bug 再来一次），所以只留这一份。
   *
   * 优先级：会话持久化记录 > 配置里的 `defaultPartition` > 默认区。
   * `sessionPartition` 永不为 null（未知会话退回默认区），所以必须显式比较默认值，
   * 否则 `defaultPartition` 永远轮不到。
   *
   * 传入 `partitionConfig` 是有意的：会话记录可能指向一个已被删除的分区，那样过滤会
   * 一直返回空集、召回永远为空且没有任何可见原因。
   *
   * @param {string|undefined} sessionId - current session id.
   * @param {object} cfg - live plugin config.
   * @returns {string} partition name.
   */
  function resolveOwnPartition(sessionId, cfg) {
    const partitionConfig = loadPartitionConfig();
    const remembered = sessionPartition(sessionId, undefined, partitionConfig);
    const configured =
      typeof cfg?.defaultPartition === "string" ? cfg.defaultPartition.trim() : "";
    return remembered !== DEFAULT_PARTITION || configured === "" ? remembered : configured;
  }

  async function appendRecall(decision, { ctx: c, agent, config: cfg, logger: log, stats: st }) {
    if (cfg.recallEnabled !== true) return decision;
    if (!decision || decision.kind === "reject" || !Array.isArray(decision.messages)) return decision;
    try {
      const query = buildRecallQuery(currentUserText(agent, new Set(cfg.admitKinds)));
      if (query === "") return decision;

      const blocks = [];
      let hitCount = 0;

      // --- (1) Long-term memory. Independent of `sessionQuery`: LTM is a local KV table,
      // so this works in a brand-new session with an empty event log. This is the fix for
      // "a new session cannot read LTM" — the old code only ever searched the session log.
      if (cfg.ltmEnabled === true && ltmTable !== null) {
        // v14: narrow recall to the partitions this session may see. `buildPartitionFilter`
        // returns null when `partitionsEnabled` is off, and `readSearchableRecords` then
        // applies no extra filter — the pre-v14 code path, byte for byte.
        //
        // v15: the own-partition lookup lives in `resolveOwnPartition` so this path and
        // `memory_recall` cannot drift apart (that drift was the v15 bug).
        let partitionFilter = null;
        if (cfg.partitionsEnabled === true) {
          const partitionConfig = loadPartitionConfig();
          const own = resolveOwnPartition(agent?.session?.id, cfg);
          partitionFilter = buildPartitionFilter(true, own, partitionConfig);
        }
        const records = readSearchableRecords(ltmTable, partitionFilter);
        if (records.length > 0) {
          // v12: pre-compute the 4th-signal vectors in this already-async context, then
          // hand them to the still-synchronous `recall()`. Any failure (model absent,
          // encode error) leaves queryVector/docVectors undefined, and `selectRecall`
          // falls back to the pure lexical path — a recall turn never fails on vectors.
          let queryVector;
          let docVectors;
          if (embedder) {
            try {
              const [qv, dv] = await Promise.all([
                embedder.encodeQuery(query),
                embedder.encodeDocs(records),
              ]);
              if (qv && dv) {
                queryVector = qv;
                docVectors = dv;
              }
            } catch (error) {
              log?.debug?.(`recall: embedding skipped (${error?.message ?? error})`);
            }
          }
          const ltmResult = runRecall(records, query, {
            enabled: true,
            strategy: cfg.recallStrategy ?? "bm25",
            minDice: cfg.recallMinDice,
            minLcs: cfg.recallMinLcs,
            queryVector,
            docVectors,
            vectorWeight: cfg.vectorWeight,
            minCos: cfg.vectorMinCos,
            budget: Math.min(cfg.recallBudget ?? RECALL_DEFAULTS.budget, RECALL_DEFAULTS.budget),
            topK: cfg.recallTopK ?? RECALL_DEFAULTS.topK,
            maxExtra: cfg.recallMaxExtra ?? RECALL_DEFAULTS.maxExtra,
          });
          if (ltmResult.block !== "") {
            blocks.push(ltmResult.block);
            hitCount += Array.isArray(ltmResult.hits) ? ltmResult.hits.length : 0;
          }
        }
      }

      // --- (2) This session's event log (narrower switch; service may be absent).
      if (cfg.sessionRecallEnabled === true) {
        const source = c.get?.("sessionQuery", false);
        // `filterEvents` (base engine) is the chosen path: it scans THIS session directly,
        // no FTS index. `searchEvents` exists only as a fallback — see session-recall.js.
        if (source && (typeof source.filterEvents === "function" || typeof source.searchEvents === "function")) {
          st.recallAttempts += 1;
          const hits = await fetchCandidates(
            source,
            {
              sessionId: agent.session?.id ?? "",
              query,
              limit: cfg.recallTopK ?? RECALL_DEFAULTS.searchLimit,
            },
            agent.session?.signal ?? undefined,
          );
          const candidates = hits.map(toCandidate).filter(Boolean);
          const { block, selected } = recallFromCandidates(candidates, {
            enabled: true,
            budget: Math.min(cfg.recallBudget ?? RECALL_DEFAULTS.budget, RECALL_DEFAULTS.budget),
            eventChars: RECALL_DEFAULTS.eventChars,
          });
          if (block !== "") {
            blocks.push(block);
            hitCount += selected.length;
          }
        }
      }

      if (blocks.length === 0) {
        st.recallEmpty += 1;
        log?.debug?.(`recall: no match for query ${JSON.stringify(query.slice(0, 60))}`);
        return decision;
      }
      const blockText = blocks.join("\n\n");
      // v13: suppress a repeat WITHIN the same turn. A multi-step turn runs this hook once
      // per step, but `query` comes from the human's text, so every step of one turn
      // produces the same block — measured at 107 identical injections in a single turn.
      // The comparison is against the last block WE injected, never against the surface:
      // matching the surface would find the earlier copy of this very block and suppress
      // recall forever after the first hit. Crossing a turn boundary always republishes,
      // so a correction the human just made is never masked by a stale block.
      const turnKey = String(agent?.session?.turn ?? "");
      const blockKey = recallDigest(blockText);
      if (blockKey === lastRecallKey && turnKey === lastRecallTurn) {
        st.recallDeduped += 1;
        return decision;
      }
      lastRecallKey = blockKey;
      lastRecallTurn = turnKey;
      st.recallPublished += 1;
      st.recallEvents += hitCount;
      return { ...decision, messages: [...decision.messages, makeRecallMessage(blockText)] };
    } catch (error) {
      log?.warn?.(`recall skipped: ${error?.message ?? error}`);
      return decision;
    }
  }

  ctx.effect(() => {
    const dispose = ctx.tools.register(
      defineTool({
        name: "memory_stats",
        description:
          "Report what the memory plugin has folded in this session: fold count, skipped reasons, shadowed tokens, kept/dropped nodes, and the current budgets.",
        parameters: {},
        // `output.schema` is the tool registry's own value-schema dialect — a raw
        // JSON Schema object with a per-property `required: true` flag, NOT a
        // schemastery type. Passing `z.any()` here fails the whole plugin load with
        // `JsonSchemaError: unsupported JSON schema: schema must be a value schema
        // object`, which surfaces only as "1 entry did not activate".
        output: {
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              folds: { type: "integer", required: true },
              selfPublished: { type: "integer", required: true },
              selfReplaced: { type: "integer", required: true },
              shadowedTokens: { type: "integer", required: true },
              droppedNodes: { type: "integer", required: true },
              oversized: { type: "integer", required: true },
              retainTokens: { type: "integer", required: true },
              volatileBudget: { type: "integer", required: true },
              // v2: the fallback rate is the number that matters. A silent fallback on
              // every fold is indistinguishable from "v2 never ran" without it.
              llmRequested: { type: "integer", required: true },
              llmUsed: { type: "integer", required: true },
              llmFailed: { type: "integer", required: true },
              llmRejected: { type: "integer", required: true },
              recallPublished: { type: "integer", required: true },
              recallEvents: { type: "integer", required: true },
              recallAttempts: { type: "integer", required: true },
              recallEmpty: { type: "integer", required: true },
              // v13: repeats suppressed inside one turn. Non-zero is healthy — it means the
              // multi-step republish is being caught, not that recall is failing.
              recallDeduped: { type: "integer", required: true },
              // v12: embedding backend status so an operator can tell "vector recall is
              // silently off" (the failure mode that matters) from "it is working".
              recallStrategy: { type: "string", required: true },
              embeddingEnabled: { type: "boolean", required: true },
              embeddingReady: { type: "boolean", required: true },
              embeddingFailed: { type: "boolean", required: true },
              embeddingCached: { type: "integer", required: true },
              skipped: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    reason: { type: "string", required: true },
                    count: { type: "integer", required: true },
                  },
                },
              },
            },
          },
          render: (_args, value) => [{ type: "text", text: JSON.stringify(value ?? {}, null, 2) }],
        },
        async execute() {
          return {
            folds: stats.folds,
            selfPublished: stats.selfPublished,
            selfReplaced: stats.selfReplaced,
            // `node.tokens` is a float (the harness estimates, it does not count), and
            // `sumTokens` adds them raw, so this counter is fractional. The output
            // schema says integer and the registry validates it — returning the float
            // fails the whole tool call with "must be an integer" instead of a number
            // a human can read. Round at the boundary, not in the accumulator: the
            // fold planner compares budgets against the real value.
            shadowedTokens: Math.round(stats.shadowedTokens),
            droppedNodes: stats.droppedNodes,
            oversized: stats.oversized,
            retainTokens: config.retainTokens,
            volatileBudget: config.volatileBudget,
            llmRequested: stats.llmRequested,
            llmUsed: stats.llmUsed,
            llmFailed: stats.llmFailed,
            llmRejected: stats.llmRejected,
            recallPublished: stats.recallPublished,
            recallEvents: stats.recallEvents,
            recallAttempts: stats.recallAttempts,
            recallEmpty: stats.recallEmpty,
            recallDeduped: stats.recallDeduped,
            recallStrategy: config.recallStrategy,
            embeddingEnabled: wantsVectors,
            embeddingReady: embedder ? embedder.ready : false,
            embeddingFailed: embedder ? embedder.failed : false,
            embeddingCached: embedder ? embedder.cache.size : 0,
            // The registry wants a plain array; `stats.skipped` is a reason→count map
            // because that is the shape a log line wants.
            skipped: Object.entries(stats.skipped ?? {}).map(([reason, count]) => ({ reason, count })),
          };
        },
      }),
    );
    return () => dispose?.();
  }, "dsh-memory tool");

  // --- v4: `memory_recall`.
  //
  // The definition lives in `recall-tool.js` so it can be tested without the host
  // packages (see that file's header: nothing in this file is importable by a test).
  // `getRecords` is a placeholder until v3 is wired: LTM will come from
  // `storage-domain` at session end (promote-plan §10 step 6), and until then this
  // returns an empty store, so the tool answers "nothing recalled" instead of throwing.
  ctx.effect(() => {
    const dispose = ctx.tools.register(
      defineTool(
        createRecallTool({
          // Read the live LTM records from the domain table. When LTM is disabled or the
          // open failed, `ltmTable` is null → empty array → the tool answers "nothing
          // recalled" (the exact pre-v3 behaviour) rather than throwing.
          // v15: the tool must see exactly what the automatic pre-step block sees.
          // Before this, `getRecords` read the WHOLE table, so a private partition's
          // records were reachable from any session through a tool call — the filter was
          // applied on the pre-step path only. Both channels now share one rule:
          // `buildPartitionFilter` returns null when the feature is off (no filtering,
          // byte-identical to pre-v14), and otherwise narrows to the visible partitions.
          getRecords: () => {
            if (ltmTable === null) return [];
            let filter = null;
            if (config.partitionsEnabled === true) {
              const partitionConfig = loadPartitionConfig();
              const own = resolveOwnPartition(currentAgent?.()?.session?.id, config);
              filter = buildPartitionFilter(true, own, partitionConfig);
            }
            return readSearchableRecords(ltmTable, filter);
          },
          // v12: same strategy + embedder as the pre-step path so the tool and the
          // automatic block cannot rank differently.
          embedder,
          logger,
          config: {
            recallEnabled: config.recallEnabled,
            recallBudget: config.recallBudget,
            recallTopK: config.recallTopK,
            recallMaxExtra: config.recallMaxExtra,
            recallStrategy: config.recallStrategy,
            recallMinDice: config.recallMinDice,
            recallMinLcs: config.recallMinLcs,
            vectorWeight: config.vectorWeight,
            vectorMinCos: config.vectorMinCos,
          },
        }),
      ),
    );
    return () => dispose?.();
  }, "dsh-memory recall tool");

  // --- v5: `memory_fetch` (§7.7 ⑤c).
  //
  // Reads a session event's full text by seq — the pointer a folded oversized tool result
  // carries ("完整原文 seq=617"). Without it that pointer is a dead end. Wiring mirrors
  // `memory_recall`: the definition is in its own module (host packages are not importable
  // by tests). `readEvent` is looked up at call time with `ctx.get(..., false)`, never
  // declared in `inject` — this build treats every inject key as required, and a profile
  // without the session-query backend must still load the plugin.
  ctx.effect(() => {
    const dispose = ctx.tools.register(
      defineTool(
        createFetchTool({
          readEvent: async (sessionId, seq) => {
            const source = ctx.get?.("sessionQuery", false);
            if (!source || typeof source.readEvent !== "function") return null;
            // `readEvent({sessionId, seq})` returns `{target, events, …}`; the caller wants
            // the target event only. A missing event throws SESSION_QUERY_EVENT_NOT_FOUND —
            // caught by the tool, which reports "no such seq" rather than failing the turn.
            const result = await source.readEvent({ sessionId, seq });
            return result?.target ?? null;
          },
          config: { maxChars: config.fetchMaxChars },
        }),
      ),
    );
    return () => dispose?.();
  }, "dsh-memory fetch tool");

  // --- v6: `memory_save` — a direct, fold-independent write into LTM.
  //
  // The promote path only writes after a fold; a model that learns a durable fact mid-turn
  // had no way to record it. This tool closes that gap. The write goes through `mergeLtm`
  // (so supersede + budget still apply) and then `diffForWrite`/`applyWriteDiff`, exactly
  // like a promote pass — one shared write path, not a second bespoke one. `id` is the
  // content hash, so a manual save and a later automatic promote of the same text converge
  // on one record instead of duplicating.
  if (config.ltmEnabled === true && config.saveEnabled === true) {
    ctx.effect(() => {
      const dispose = ctx.tools.register(
        defineTool(
          createSaveTool({
            saveRecord: async ({ record }) => {
              if (ltmTable === null) {
                return { written: 0, errors: ["LTM store unavailable"] };
              }
              const existing = readAllRecords(ltmTable);
              const merged = mergeLtm(existing, [record], {
                maxNodes: config.ltmMaxNodes,
                maxTokens: config.ltmMaxTokens,
                now: Date.now(),
              });
              const diff = diffForWrite(existing, merged.records);
              if (diff.put.length === 0 && diff.deletedIds.length === 0) {
                // Nothing changed: the record was already present, and its subject did
                // not flip any live record to superseded. `superseded` is 0 here too.
                return { written: 0, errors: [], replaced: merged.stats?.superseded ?? 0 };
              }
              const res = await applyWriteDiff(ltmTable, diff);
              // `replaced` (v10 stage-0) tells the model how many earlier records its
              // declared subject just superseded — the observable proof the overwrite
              // actually fired, not just that a row was written.
              return { written: res.written, errors: res.errors, replaced: merged.stats?.superseded ?? 0 };
            },
            config: { saveEnabled: config.saveEnabled, saveWeight: config.saveWeight },
            sessionId: () => currentAgent?.()?.session?.id ?? "unknown",
            turn: () => currentAgent?.()?.session?.turn,
            // v15: stamp the session's own partition onto the record — the same rule the
            // promote path uses (`agent/pre-step`, above). Without this the record carried
            // no `partition` field, which `partitionOf` reads as the DEFAULT partition, so
            // a fact saved inside a private partition leaked into the default partition and
            // became visible to every session. Read fresh per call (not cached) so a choice
            // made moments ago is honoured; when the feature is off, return null and the
            // record stays byte-identical to pre-v15.
            partition: () => {
              if (config.partitionsEnabled !== true) return null;
              const own = sessionPartition(currentAgent?.()?.session?.id, undefined, loadPartitionConfig());
              return own === DEFAULT_PARTITION ? null : own;
            },
          }),
        ),
      );
      return () => dispose?.();
    }, "dsh-memory save tool");
  }

  // --- v8-c-2: `memory_organize` — merge-same-job works across the whole LTM store.
  //
  // Two-step by design (档3): call with dryRun=true first to GET a proposed merge plan
  // (nothing written), show it to the user, then call again with `plan` = the approved
  // mapping to APPLY it. A one-shot (dryRun=false, no plan) also works for "just do it".
  // The automatic naming pass only sees temporary keys; this pass can merge already-named
  // work too. `mode` tunes tightness (conservative default).
  ctx.effect(() => {
    // Fail-soft: if the tool registry rejects this tool's schema on some host version,
    // we must not take the whole plugin down (that would disable memory_stats etc. too).
    let dispose = null;
    try {
      dispose = ctx.tools.register(
        defineTool({
          name: "memory_organize",
          description:
          "Reorganise long-term memory by merging works that are actually the same job. " +
          "TWO-STEP: call with dryRun=true to get a proposed merge plan (nothing changes), " +
          "show it to the user; if the user approves, call again with plan=<the approved " +
          "[{from:[...],to:\"...\"}] JSON> to apply. A single dryRun=false call merges at once. " +
          "Use when the user asks to 整理记忆 / 合并重复的工作 / clean up memory organisation.",
        // NOTE: this registry's `parameters` dialect lists each parameter DIRECTLY
        // (name → {type, required?, description?}). Wrapping in {type:"object",
        // properties:{...}} throws "parameters.type must be a value schema object" from
        // defineTool and aborts the WHOLE plugin apply. `required:false` must be omitted.
        parameters: {
          dryRun: {
            type: "boolean",
            description: "true = only return the proposed merge plan, do not modify memory.",
          },
          mode: {
            type: "string",
            description: "Merge tightness: 'conservative' (default) or 'balanced'.",
          },
          planJson: {
            type: "string",
            description:
              "An approved merge plan as a JSON string, e.g. '[{\"from\":[\"work:a\",\"work:b\"],\"to\":\"合并名\"}]'. " +
              "Pass this to APPLY a plan previously returned by a dryRun.",
          },
        },
        output: {
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              ok: { type: "boolean", required: true },
              dryRun: { type: "boolean" },
              works: { type: "integer", required: true },
              merged: { type: "integer", required: true },
              renamed: { type: "integer", required: true },
              pivotsCreated: { type: "integer", required: true },
              reason: { type: "string" },
              planJson: { type: "string" },
            },
          },
          render: (_args, value) => [{ type: "text", text: JSON.stringify(value ?? {}, null, 2) }],
        },
        async execute(args) {
          const a = args ?? {};
          try {
            // Build a mapping from an approved plan (JSON string) if one was supplied.
            let mapping;
            if (typeof a.planJson === "string" && a.planJson.trim() !== "") {
              let rows = [];
              try {
                rows = JSON.parse(a.planJson);
              } catch {
                return { ok: false, works: 0, merged: 0, renamed: 0, pivotsCreated: 0, reason: "planJson is not valid JSON" };
              }
              if (Array.isArray(rows) && rows.length > 0) {
                mapping = {};
                for (const row of rows) {
                  const to = typeof row?.to === "string" ? row.to : "";
                  if (to === "") continue;
                  for (const k of Array.isArray(row?.from) ? row.from : []) {
                    if (typeof k === "string" && k !== "") mapping[k] = to;
                  }
                }
              }
            }
            const res = await organizeAllWorks(currentAgent?.(), ctx.get?.("llm", false), {
              dryRun: a.dryRun === true,
              mode: a.mode === "balanced" ? "balanced" : "conservative",
              ...(mapping && Object.keys(mapping).length > 0 ? { mapping } : {}),
            });
            // The tool's output schema is closed (additionalProperties:false) and cannot
            // carry the array-of-object `plan`. Return ONLY the declared fields, with the
            // plan serialised to a JSON string the model can hand back via planJson.
            const planJson =
              Array.isArray(res?.plan) && res.plan.length > 0 ? JSON.stringify(res.plan) : undefined;
            return {
              ok: res?.ok === true,
              dryRun: res?.dryRun === true,
              works: Number(res?.works) || 0,
              merged: Number(res?.merged) || 0,
              renamed: Number(res?.renamed) || 0,
              pivotsCreated: Number(res?.pivotsCreated) || 0,
              ...(typeof res?.reason === "string" ? { reason: res.reason } : {}),
              ...(planJson ? { planJson } : {}),
            };
          } catch (error) {
            return {
              ok: false, works: 0, merged: 0, renamed: 0, pivotsCreated: 0,
              reason: String(error?.message ?? error),
            };
          }
        },
      }),
      );
    } catch (error) {
      // Schema rejected: keep the rest of the plugin alive. memory_organize just won't exist.
      // Write the real error to a diagnosable file (host process has fs; logs may not persist).
      try {
        const p = pathJoin(homedir(), ".dsh", "storages", "memory-organize-register-error.txt");
        writeFileSync(p, `${new Date().toISOString()}\n${error?.stack ?? error?.message ?? error}\n`);
      } catch {
        /* ignore */
      }
      logger?.warn?.(`memory_organize tool registration skipped: ${error?.message ?? error}`);
      return () => {};
    }
    return () => dispose?.();
  }, "dsh-memory organize tool");

  // --- v10: `memory_split` — split ONE over-merged work into sub-groups (inverse of merge).
  //
  // Merge can only join; this pulls an over-merged work apart. Two-step (档3): dryRun first
  // to preview the proposed partition, then re-call with planJson to apply. `work` names the
  // group to split (use memory_organize dryRun / the LTM page to see existing work keys).
  ctx.effect(() => {
    let dispose = null;
    try {
      dispose = ctx.tools.register(
        defineTool({
          name: "memory_split",
          description:
            "Split ONE over-merged long-term-memory work into sub-groups (the inverse of " +
            "merging). Use when a work in LTM has clearly been over-merged and mixes several " +
            "different jobs. TWO-STEP: call with work=<key> and dryRun=true to get the proposed " +
            "partition (nothing changes), show it to the user; if approved, call again with the " +
            "same work and planJson=<the returned plan JSON> to apply. A single dryRun=false call " +
            "splits at once. Find work keys via memory_organize dryRun or the LTM page.",
          parameters: {
            work: {
              type: "string",
              required: true,
              description: "The work key to split, e.g. 'work:acs'.",
            },
            dryRun: {
              type: "boolean",
              description: "true = only return the proposed partition, do not modify memory.",
            },
            mode: {
              type: "string",
              description: "Split tightness: 'conservative' (default) or 'balanced'.",
            },
            planJson: {
              type: "string",
              description:
                "An approved partition as a JSON string, e.g. " +
                "'[{\"name\":\"子组A\",\"members\":[0,2]},{\"name\":\"子组B\",\"members\":[1,3]}]'. " +
                "Members are the m<index> numbers from the dryRun preview. Pass to APPLY.",
            },
          },
          output: {
            schema: {
              type: "object",
              additionalProperties: false,
              properties: {
                ok: { type: "boolean", required: true },
                dryRun: { type: "boolean" },
                work: { type: "string", required: true },
                members: { type: "integer", required: true },
                groups: { type: "integer", required: true },
                moved: { type: "integer", required: true },
                pivotsCreated: { type: "integer", required: true },
                reason: { type: "string" },
                planJson: { type: "string" },
              },
            },
            render: (_args, value) => [{ type: "text", text: JSON.stringify(value ?? {}, null, 2) }],
          },
          async execute(args) {
            const a = args ?? {};
            try {
              let plan;
              if (typeof a.planJson === "string" && a.planJson.trim() !== "") {
                let rows = [];
                try {
                  rows = JSON.parse(a.planJson);
                } catch {
                  return { ok: false, work: String(a.work ?? ""), members: 0, groups: 0, moved: 0, pivotsCreated: 0, reason: "planJson is not valid JSON" };
                }
                if (Array.isArray(rows) && rows.length > 0) {
                  plan = rows;
                }
              }
              const res = await splitWork(currentAgent?.(), ctx.get?.("llm", false), a.work, {
                dryRun: a.dryRun === true,
                mode: a.mode === "balanced" ? "balanced" : "conservative",
                ...(plan ? { plan } : {}),
              });
              const planJson =
                Array.isArray(res?.plan) && res.plan.length > 0 ? JSON.stringify(res.plan) : undefined;
              return {
                ok: res?.ok === true,
                dryRun: res?.dryRun === true,
                work: String(res?.work ?? a.work ?? ""),
                members: Number(res?.members) || 0,
                groups: Number(res?.groups) || 0,
                moved: Number(res?.moved) || 0,
                pivotsCreated: Number(res?.pivotsCreated) || 0,
                ...(typeof res?.reason === "string" ? { reason: res.reason } : {}),
                ...(planJson ? { planJson } : {}),
              };
            } catch (error) {
              return {
                ok: false, work: String(a.work ?? ""), members: 0, groups: 0, moved: 0, pivotsCreated: 0,
                reason: String(error?.message ?? error),
              };
            }
          },
        }),
      );
    } catch (error) {
      try {
        const p = pathJoin(homedir(), ".dsh", "storages", "memory-split-register-error.txt");
        writeFileSync(p, `${new Date().toISOString()}\n${error?.stack ?? error?.message ?? error}\n`);
      } catch {
        /* ignore */
      }
      logger?.warn?.(`memory_split tool registration skipped: ${error?.message ?? error}`);
      return () => {};
    }
    return () => dispose?.();
  }, "dsh-memory split tool");

  // --- v13: `memory_propose_self` — the model PROPOSES a self-tree edit; the user confirms.
  //
  // The self tree is injected every turn and `renderSelf` has no budget/eviction, so a
  // unilateral wrong write is permanent and expensive. The tool registry offers no
  // elicitation hook, so "one-click confirm" is a two-call protocol (like
  // `memory_organize`): propose (writes nothing) → user agrees → apply. The write goes
  // through the SAME `writeSelfOverride` the Settings page uses, with the same revision
  // guard, so the two surfaces cannot clobber each other. Fail-soft registration: a
  // schema rejection must not take down memory_stats/save/recall with it.
  if (config.selfEnabled === true) {
    ctx.effect(() => {
      let dispose = null;
      try {
        dispose = ctx.tools.register(
          defineTool(
            createSelfProposeTool({
              readState: () => readSelfState(),
              writeOverride: (nodes, expectedRevision) => writeSelfOverride(nodes, expectedRevision),
              config: {},
            }),
          ),
        );
      } catch (error) {
        try {
          const p = pathJoin(homedir(), ".dsh", "storages", "memory-self-tool-register-error.txt");
          writeFileSync(p, `${new Date().toISOString()}\n${error?.stack ?? error?.message ?? error}\n`);
        } catch {
          /* ignore */
        }
        logger?.warn?.(`memory_propose_self tool registration skipped: ${error?.message ?? error}`);
        return () => {};
      }
      return () => dispose?.();
    }, "dsh-memory self tool");
  }

  // --- v11: Settings-page transport (live, no-reload edits).
  //
  // The DSH settings service only exposes `.volatile()` fields (see `Config`),
  // and third-party namespaces are NOT served to the settings RPC domain — so,
  // exactly like dsh-better-sidebar, this plugin serves its own fenced read/write
  // face over the 7788 view server. The face resolves the plugin ROW id and calls
  // `describe`/`update`, so a value written here is the SAME live config the
  // settings service would write, folded straight into this fiber's volatile refs.
  let settingsFace;
  ctx.inject(["settings"], (sctx) => {
    const ns = ownEntryId(ctx);
    if (ns === undefined) {
      logger?.warn?.("dsh-memory: no loader row found; the Settings page will report 'unavailable'");
      return;
    }
    const viewOf = () => {
      const row = sctx.settings.describe({ redactSecrets: true }).find((c) => c.ns === ns);
      return row === undefined
        ? { value: undefined, revision: undefined, writable: false }
        : { value: pickLive(row.value), revision: row.revision, writable: true };
    };
    settingsFace = {
      get: () => viewOf(),
      update: async (patch, expectedRevision) => {
        const live = {};
        for (const [key, value] of Object.entries(patch ?? {})) {
          if (LIVE_FIELDS.includes(key)) live[key] = value;
        }
        if (Object.keys(live).length === 0) throw new Error("no live fields in patch");
        await sctx.settings.update(ns, live, expectedRevision);
        return viewOf();
      },
    };
  });

  // --- v9: LTM 记忆视图本地服务（侧栏「记忆」tab 的「打开 LTM 页面」按钮指向它）。
  //
  // 为什么在宿主半起服务而不是客户端：浏览器（客户端半）没有起进程的权限，而宿主 Node
  // 半有。插件加载时在 127.0.0.1:7788 起一个只读 http 服务，退出桌面端/卸载插件即停。
  // 纯只读、不轮询、不写盘；端口被占则静默放弃（返回 null），绝不拖垮折叠/召回等核心功能。
  // 用 ctx.effect 包裹，卸载时自动 close。
  ctx.effect(() => {
    let handle = null;
    try {
      // onOrganize: the LTM page's "整理全部记忆" button POSTs /organize with an optional
      // body { dryRun?:true, plan?:[{from,to}] }. Step 1 (dryRun) returns the proposed
      // plan without writing; step 2 (plan) applies the approved mapping. Two-step keeps
      // the whole-store merge human-confirmed (档3).
      handle = startLtmViewServer({
        port: 7788,
        getContext: () => lastContextDetail,
        // v10 phase 2: shadow observation ledger. The page reads the pairs and posts a
        // human right/wrong verdict per row; the error rate is derived from those calls,
        // never guessed by the code.
        getObserveLedger: () => observeLedger,
        markObserve: (index, verdict) => {
          const out = markObserveEntry(observeLedger, index, verdict);
          if (out.changed) {
            observeLedger = out.ledger;
            // A human verdict is the scarcest thing in this ledger — persist immediately
            // so a restart does not throw away review work.
            saveObserveLedger();
          }
          return out;
        },
        getSettings: () => settingsFace,
        // v10 phase 4: 「已替换」视图 + 撤销。 The read side lists every retired record
        // with its replacement's title; the write side revives one. `undoAutoFreeze`
        // (settings page) decides whether the revived record is also frozen.
        getSuperseded: () => supersededRows(),
        undoSupersede: (id) => undoSupersedeById(id),
        updateSettings: async (patch, expectedRevision) => {
          if (settingsFace === undefined) throw new Error("settings service not mounted in this host");
          return settingsFace.update(patch, expectedRevision);
        },
        // v12: self-tree (自我认知) read/write. The store file is the durable source
        // of truth `publishSelf` prefers, so an edit here persists across sessions.
        getSelf: () => selfView(readSelfState()),
        // v14 phase 2: partition management for the settings page.
        getPartitions: () => partitionsView(),
        updatePartitions: (payload) => updatePartitionsOp(payload),
        // v14 phase 3: per-session partition selection (composer control).
        getSessionPartition: (sessionId) => sessionPartitionView(sessionId),
        setSessionPartition: (payload) => setSessionPartitionOp(payload),
        updateSelf: (nodes, expectedRevision) => selfView(writeSelfOverride(nodes, expectedRevision)),
        resetSelf: () => selfView(resetSelfOverride()),
        onOrganize: (payload) => {
          const p = payload ?? {};
          let mapping;
          if (Array.isArray(p.plan) && p.plan.length > 0) {
            mapping = {};
            for (const row of p.plan) {
              const to = typeof row?.to === "string" ? row.to : "";
              if (to === "") continue;
              for (const k of Array.isArray(row?.from) ? row.from : []) {
                if (typeof k === "string" && k !== "") mapping[k] = to;
              }
            }
          }
          return organizeAllWorks(currentAgent?.(), ctx.get?.("llm", false), {
            dryRun: p.dryRun === true,
            mode: p.mode === "balanced" ? "balanced" : "conservative",
            ...(mapping && Object.keys(mapping).length > 0 ? { mapping } : {}),
          });
        },
        // onSplit: the LTM page's "✂️ 拆分组" button POSTs /split with
        // { work: "work:xxx", dryRun?:true, plan?:[{name,members:[...]}] }. Same two-step
        // shape as organize: dryRun previews the partition, plan applies it (档3).
        onSplit: (payload) => {
          const p = payload ?? {};
          const work = typeof p.work === "string" ? p.work : "";
          const plan = Array.isArray(p.plan) && p.plan.length > 0 ? p.plan : undefined;
          return splitWork(currentAgent?.(), ctx.get?.("llm", false), work, {
            dryRun: p.dryRun === true,
            mode: p.mode === "balanced" ? "balanced" : "conservative",
            ...(plan ? { plan } : {}),
          });
        },
        // v9-maint: 「整理旧记录标题」 — starts a detached background sweep; the page polls
        // /retitle.status for x / total progress. Runs against the live config + model route.
        onRetitleStart: () => startRetitleSweep(currentAgent?.()),
        onRetitleStop: () => stopRetitleSweep(),
        getRetitleStatus: () => retitleStatusView(),
        // v17: 「整理全部记忆」 — same detached-sweep shape as retitle. POST /organize.start
        // kicks off the batched analysis and returns at once; the page polls
        // /organize.status for batch progress and gets the FULL combined plan when it finishes.
        // Writing still goes through `onOrganize` above with the user-approved plan.
        onOrganizeStart: () => startOrganizeSweep(currentAgent?.()),
        onOrganizeStop: () => stopOrganizeSweep(),
        getOrganizeStatus: () => organizeStatusView(),
      });
      if (handle && !handle.failed) {
        logger?.info?.(`LTM 记忆视图服务已启动: http://127.0.0.1:${handle.port}`);
      }
    } catch (e) {
      logger?.warn?.(`LTM 记忆视图服务启动失败（忽略）: ${e?.message ?? e}`);
    }
    return () => {
      try {
        handle?.close?.();
      } catch {
        /* ignore */
      }
    };
  }, "dsh-memory ltm view server");
}
