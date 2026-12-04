/**
 * `memory_save` tool definition — plain object, no host imports.
 *
 * Why this exists: promote-to-LTM is *fold-driven* (`agent/pre-step` → after a fold →
 * `promoteIfNeeded`). A model that learns a durable fact mid-turn — a user preference, a
 * decided constraint, a verified number — has no way to record it until a fold happens to
 * fire and happen to keep that node. `memory_save` gives the model a direct, immediate
 * entry point: it writes one record straight into the LTM store with a caller-supplied
 * weight, no fold required. That is the "模型可以随时记下" path the promote-only design
 * lacked.
 *
 * Like `recall-tool.js`, the definition lives here so it is testable with plain objects;
 * `index.js` keeps the `defineTool` wrapper and the storage wiring. The output schema is a
 * raw JSON Schema with per-property `required: true` — the registry's own dialect, not
 * schemastery (a schemastery type here fails the whole plugin load as "1 entry did not
 * activate").
 */

import { ltmId } from "./promote.js";

/** Default weight for a model-initiated save: above the promote threshold (0.4) so it
 *  always qualifies for recall, but not pinned — a human can still let it age out. */
export const SAVE_DEFAULTS = Object.freeze({
  saveEnabled: true,
  /** Weight stamped on a saved record when the caller gives none. */
  saveWeight: 0.8,
  /** Max title chars kept (a long title wastes recall budget on every hit). */
  titleMaxChars: 200,
  /** Max body chars kept. */
  bodyMaxChars: 2000,
  /** Max subject chars kept (it is a matching key, not prose). */
  subjectMaxChars: 80,
});

/**
 * Normalise a caller-supplied subject into the same shape `extractSubject` produces:
 * trimmed, internal whitespace collapsed, case folded, length-capped. An empty/blank
 * value becomes `null` — "no confident key" is the safe default (subject.js §"return
 * null when unsure": a wrong subject merges two *different* facts, worse than none).
 *
 * We do NOT re-derive or second-guess the caller's key here: the model is *stating*
 * "this supersedes the record about X", and the whole point of v10 stage-0 is to let it
 * declare that explicitly. We only normalise, so the same key spelled with different
 * case/spacing still matches an existing record's subject.
 *
 * @param {unknown} raw - the `subject` tool argument.
 * @param {number} maxChars - cap.
 * @returns {string|null} normalised subject or null.
 */
export function normaliseSubject(raw, maxChars = SAVE_DEFAULTS.subjectMaxChars) {
  const s = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (s === "") return null;
  return s.slice(0, maxChars);
}

/**
 * Build the `memory_save` tool.
 *
 * @param {object} deps - collaborators.
 * @param {(record: object) => Promise<{written: number, errors: string[], replaced?: number}>} deps.saveRecord
 *   - writes one already-built LTM record; returns counts (never throws on a per-record
 *   error — the caller reports it as `ok:false`). `replaced` is how many earlier live
 *   records the record's `subject` just superseded. Absent ⇒ the tool answers `ok:false`
 *   with `"LTM store unavailable"` instead of throwing.
 * @param {object} [deps.config] - save config (defaults to {@link SAVE_DEFAULTS}).
 * @param {() => string} [deps.sessionId] - current session id for provenance.
 * @param {() => number} [deps.turn] - current turn for provenance.
 * @param {() => (string|null)} [deps.partition] - v15: the session's own memory partition.
 *   Called per execution (not cached) so a partition chosen moments ago is honoured.
 *   Returning `null` means "default partition" and leaves the record byte-identical to
 *   pre-v15. Without this dep every save landed in the default partition, which made a
 *   fact saved inside a private partition visible to every session.
 * @param {() => number} [deps.now] - wall clock in ms (default `Date.now`).
 * @returns {object} tool definition, ready for `defineTool`.
 */
export function createSaveTool(deps = {}) {
  const config = { ...SAVE_DEFAULTS, ...(deps.config ?? {}) };
  const saveRecord = typeof deps.saveRecord === "function" ? deps.saveRecord : null;
  const sessionId = typeof deps.sessionId === "function" ? deps.sessionId : () => "unknown";
  const turn = typeof deps.turn === "function" ? deps.turn : () => undefined;
  // v15: absent ⇒ always null ⇒ default partition (pre-v15 behaviour).
  const partitionOf = typeof deps.partition === "function" ? deps.partition : () => null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();

  return {
    name: "memory_save",
    description:
      "Save a durable fact to long-term memory immediately, without waiting for a fold. Use it when the user states a lasting preference, a decision, or a verified fact that should be recalled in later turns and later sessions. Provide a short title and the fact itself.",
    parameters: {
      title: {
        type: "string",
        required: true,
        description: "Short label for the fact (a few words).",
      },
      body: {
        type: "string",
        required: true,
        description: "The fact itself, self-contained so it makes sense without the current conversation.",
      },
      // Optional parameter: `required` MUST be omitted, never `required: false`. This
      // registry dialect rejects `required: false` with `parameters.weight.required must
      // be true when present`, which throws inside `defineTool` and aborts the WHOLE
      // plugin apply — every tool disappears (surfacing only as "1 entry did not
      // activate"). Verified against the real `dsh-tools` 2026-11-06.
      weight: {
        type: "number",
        description: "Importance 0..1; higher survives eviction longer. Defaults to the save weight.",
      },
      subject: {
        type: "string",
        description:
          "Set ONLY when this fact CORRECTS an earlier one about the same thing (the user changed a value, a date, a choice, an owner). Use a short stable key naming what the fact is about, e.g. `config.retainTokens`, `review.meetingDate`, `project.dbChoice`. Any earlier record with the same subject is marked superseded (kept for audit, no longer recalled). Omit for a brand-new fact.",
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean", required: true },
          id: { type: "string", required: true },
          reason: { type: "string", required: true },
          replaced: { type: "number", required: true },
        },
      },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value ?? {}, null, 2) }],
    },

    /**
     * @param {{title: string, body: string, weight?: number}} args - tool arguments.
     * @returns {Promise<{ok: boolean, id: string, reason: string}>} result.
     */
    async execute(args) {
      const title = String(args?.title ?? "").trim();
      const body = String(args?.body ?? "").trim();
      if (title === "" || body === "") {
        return { ok: false, id: "", reason: "title and body are both required", replaced: 0 };
      }
      if (!saveRecord) {
        return { ok: false, id: "", reason: "LTM store unavailable", replaced: 0 };
      }

      const weight = Number.isFinite(args?.weight)
        ? Math.min(1, Math.max(0, args.weight))
        : config.saveWeight;
      // v10 stage-0: the model may declare "this corrects an earlier fact about X".
      // A non-null subject is what lets the supersede pass in `mergeLtm` fire at all;
      // without it (the pre-v10 behaviour) two versions of one fact both stay live.
      const subject = normaliseSubject(args?.subject, config.subjectMaxChars);
      const currentTurn = turn();
      const ts = now();
      // v15: read the partition at execution time. A throw from the provider (bad config
      // file, missing session) must never lose the save: fall back to the default
      // partition, which is exactly the pre-v15 behaviour.
      let partition = null;
      try {
        const raw = partitionOf();
        partition = typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
      } catch {
        partition = null;
      }

      // Build a node-shaped object so we can reuse `ltmId` for the stable content id (the
      // same id a fold-driven promote of identical text would produce — so a manual save
      // and a later automatic promote converge on ONE record, not two).
      const node = {
        kind: "decision",
        title: title.slice(0, config.titleMaxChars),
        body: body.slice(0, config.bodyMaxChars),
        weight,
        born: Number.isFinite(currentTurn) ? currentTurn : 0,
      };

      let id;
      try {
        // v15: scope the id to the partition so the same text saved in two partitions
        // yields two records instead of one overwriting the other.
        id = ltmId(node, partition ?? undefined);
      } catch (error) {
        return { ok: false, id: "", reason: `could not build record id: ${error?.message ?? error}`, replaced: 0 };
      }

      const record = {
        id,
        zone: "recall",
        kind: "decision",
        parentId: null,
        order: 0,
        // v15: the session's own partition. `null` (default partition) keeps the field
        // absent, matching `toLtmRecord` so pre-v15 records stay byte-identical.
        partition,
        title: node.title,
        body: node.body,
        weight,
        pinned: false,
        rev: 1,
        born: node.born,
        archived: false,
        firstSeenTurn: node.born,
        hits: 1,
        sources: [
          {
            sessionId: sessionId(),
            turn: Number.isFinite(currentTurn) ? currentTurn : 0,
            promotedAt: ts,
          },
        ],
        subject,
        // v11: a subject that arrived through this tool was stated by the caller, not
        // guessed from prose — the supersede gate treats it as trusted even when
        // rule-derived keys are switched off.
        subjectSource: subject === null ? null : "human",
        supersedes: [],
        supersededAt: null,
        frozen: false,
      };

      try {
        const res = await saveRecord({ record, node, ts });
        if (res && Array.isArray(res.errors) && res.errors.length > 0) {
          return { ok: false, id, reason: res.errors[0], replaced: 0 };
        }
        const replaced = Number.isFinite(res?.replaced) ? res.replaced : 0;
        const reason = subject === null ? "saved" : replaced > 0 ? `saved, superseded ${replaced}` : "saved, no earlier record matched";
        return { ok: true, id, reason, replaced };
      } catch (error) {
        return { ok: false, id, reason: `save failed: ${error?.message ?? error}`, replaced: 0 };
      }
    },
  };
}

export default createSaveTool;
