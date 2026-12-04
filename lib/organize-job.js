/**
 * v17: the state machine behind the LTM page's 「🧹 整理全部记忆」 button.
 *
 * ## Why this exists
 *
 * `organizeAllWorks` used to do the whole analysis in ONE model call, capped at
 * `MAX_WORKS = 40` groups. With 276 work groups in a real store that meant the user had to
 * press 「分析 → 确认」 seven times to cover everything, and every press re-sent the same
 * instruction. The complaint was exactly that: 「点一次只弄一点点，得点很多次」.
 *
 * This job fixes the *coverage* problem, not the *safety* problem: it still produces a plan
 * that the user reviews and approves before anything is written. That matters because
 * merging rewrites the `work` field and keeps no copy of the old name — a bad merge cannot be
 * undone (see `applyWorkNames` in promote.js). So: one click to analyse everything, still one
 * explicit confirm to write.
 *
 * ## Cross-batch name alignment
 *
 * Batches are analysed independently, so batch 2 does not know that batch 1 already named a
 * group 「LTM观察台账」. Without help the model would invent a near-synonym and the merge
 * would be missed. So each batch is told the canonical names chosen so far and asked to
 * reuse them verbatim (`buildWorkMergeInstruction({ canonicalNames })`). Accumulating those
 * names is this job's job, not the model's.
 *
 * @module dsh-memory/organize-job
 */

/**
 * Build the review plan from an accumulated `Map<workKey, canonicalName>`.
 *
 * Mirrors the plan shape `organizeAllWorks` returns so the page renders both identically.
 * Only rows that actually do something are surfaced: a merge of >= 2 groups, or a single
 * group being renamed. Pure — exported for the unit tests.
 *
 * @param {Map<string,string>} mapping - workKey → proposed canonical name.
 * @returns {Array<{from:string[], to:string}>}
 */
export function buildMergePlan(mapping) {
  const planByTarget = new Map();
  for (const [srcKey, name] of mapping ?? new Map()) {
    if (typeof name !== "string" || name.trim() === "") continue;
    const list = planByTarget.get(name) ?? [];
    list.push(srcKey);
    planByTarget.set(name, list);
  }
  const plan = [];
  for (const [to, from] of planByTarget) {
    const isMerge = from.length >= 2;
    const isRename =
      from.length === 1 && from[0].replace(/^work:/, "").trim().toLowerCase() !== to.trim().toLowerCase();
    if (isMerge || isRename) plan.push({ from: [...from], to });
  }
  return plan;
}

/**
 * Split work keys into analysis batches, largest groups first.
 *
 * Largest-first is the existing behaviour (`organizeAllWorks` sorted before slicing) and it
 * matters: if the run is stopped early, the groups with the most material behind them have
 * already been considered.
 *
 * @param {Array<{work:string, count?:number}>} works
 * @param {number} batchSize
 * @returns {string[][]}
 */
export function chunkWorks(works, batchSize) {
  const size = Number.isFinite(batchSize) && batchSize > 0 ? Math.floor(batchSize) : 40;
  const ordered = [...(works ?? [])].sort((a, b) => (b?.count ?? 0) - (a?.count ?? 0));
  const batches = [];
  for (let i = 0; i < ordered.length; i += size) {
    batches.push(ordered.slice(i, i + size).map((w) => w.work));
  }
  return batches;
}

/**
 * @param {object} deps
 * @param {() => Array<{work:string, samples:object[], count?:number}>} deps.listWorks
 *   Current work groups. Called fresh on every `start()` so a stale snapshot never drives a run.
 * @param {(prompt:string, signal?:AbortSignal) => Promise<string>} deps.ask
 * @param {(fn:() => void) => void} [deps.defer] - schedule the detached run; default setImmediate.
 *   Tests inject a manual queue to observe "start() returned before the run".
 * @param {(prompt:string, knownKeys:string[]) => Map<string,string>} deps.parse
 *   Parser, injected so this module stays free of the prompt/parse coupling.
 * @param {(input:object) => string} deps.buildPrompt
 *   Instruction builder, injected for the same reason (and so tests can assert the
 *   canonicalNames hand-off without depending on exact prompt wording).
 * @param {number} [deps.batchSize=40]
 * @param {(e:unknown)=>void} [deps.onError]
 * @returns {{start:()=>object, stop:()=>object, status:()=>object}}
 */
export function createOrganizeJob(deps) {
  const defer = typeof deps?.defer === "function" ? deps.defer : setImmediate;
  const batchSize = Number.isFinite(deps?.batchSize) && deps.batchSize > 0 ? deps.batchSize : 40;
  const state = { running: false, stop: false, last: null };

  function idleStatus() {
    const works = safeList();
    return {
      ok: true,
      running: false,
      phase: "idle",
      batches: 0,
      totalBatches: 0,
      analysed: 0,
      totalWorks: works.length,
      plan: [],
    };
  }

  function safeList() {
    try {
      const list = typeof deps?.listWorks === "function" ? deps.listWorks() : [];
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function status() {
    if (state.last === null) return idleStatus();
    return { ...state.last, running: state.running };
  }

  function start() {
    if (state.running) return { ...status(), alreadyRunning: true };
    const works = safeList();
    const batches = chunkWorks(works, batchSize);
    if (works.length < 2) {
      state.last = { ...idleStatus(), totalWorks: works.length, phase: "done", reason: "fewer than 2 works" };
      return { ...state.last };
    }
    state.running = true;
    state.stop = false;
    state.last = {
      ok: true,
      running: true,
      phase: "start",
      batches: 0,
      totalBatches: batches.length,
      analysed: 0,
      totalWorks: works.length,
      plan: [],
      errors: 0,
    };
    const reply = { ...state.last }; // snapshot BEFORE scheduling — this is what start returns

    defer(() => {
      // Return the chain so a test's manual defer queue can await the whole run.
      return runBatches(works, batches)
        .then((r) => {
          state.last = { ...state.last, ...r, running: false };
        })
        .catch((e) => {
          state.last = { ...state.last, running: false, phase: "error", error: String(e?.message ?? e) };
        })
        .finally(() => {
          state.running = false;
        });
    });
    return reply;
  }

  async function runBatches(works, batches) {
    const byKey = new Map(works.map((w) => [w.work, w]));
    /** @type {Map<string,string>} accumulated workKey → canonical name across all batches */
    const mapping = new Map();
    let analysed = 0;
    let errors = 0;
    let lastError = null;
    let stopped = false;

    for (const keys of batches) {
      if (state.stop === true) {
        stopped = true;
        break;
      }
      // Cancellation that actually interrupts the in-flight model call. Without this a stop
      // during a slow batch would sit through the whole llm timeout (up to 2 min).
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      let stopPoll = null;
      if (controller !== null) {
        stopPoll = setInterval(() => {
          try {
            if (state.stop === true) controller.abort();
          } catch {
            /* shouldStop must never take the run down */
          }
        }, 250);
        if (typeof stopPoll?.unref === "function") stopPoll.unref();
      }

      try {
        const canonicalNames = [...new Set([...mapping.values()])];
        const prompt = deps.buildPrompt({
          works: keys,
          groups: keys.map((k) => byKey.get(k)).filter(Boolean),
          canonicalNames,
        });
        const raw = await deps.ask(prompt, controller?.signal);
        const parsed = deps.parse(raw, keys);
        for (const [k, name] of parsed ?? new Map()) {
          if (keys.includes(k) && typeof name === "string" && name.trim() !== "") mapping.set(k, name.trim());
        }
        analysed += keys.length;
      } catch (error) {
        const message = String(error?.message ?? error);
        if (state.stop === true) {
          // A user stop aborted this batch. Not a failure.
          stopped = true;
        } else {
          errors += 1;
          lastError = message.slice(0, 200);
          if (typeof deps.onError === "function") deps.onError(error);
        }
      } finally {
        if (stopPoll !== null) clearInterval(stopPoll);
      }

      state.last = {
        ...state.last,
        batches: state.last.batches + 1,
        analysed,
        errors,
        ...(lastError === null ? {} : { lastError }),
        running: true,
      };
      if (stopped) break;
    }

    const plan = buildMergePlan(mapping);
    // Nothing analysed and something failed ⇒ say so. An empty plan with errors=0 would read
    // as "everything is already tidy", which is a different and misleading fact.
    const phase = stopped ? "stopped" : analysed === 0 && errors > 0 ? "error" : "done";
    return {
      ok: true,
      phase,
      batches: state.last.batches,
      totalBatches: batches.length,
      analysed,
      totalWorks: works.length,
      errors,
      ...(lastError === null ? {} : { lastError }),
      plan,
      // The raw mapping is what the apply step needs; `plan` is only for display.
      mapping: Object.fromEntries(mapping),
    };
  }

  function stop() {
    if (state.running) state.stop = true;
    return status();
  }

  return { start, stop, status };
}
