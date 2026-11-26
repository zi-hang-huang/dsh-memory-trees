/**
 * `memory_propose_self` tool — the model PROPOSES an edit to the self tree; the
 * user CONFIRMS it.
 *
 * Why two phases instead of one write
 * -----------------------------------
 * The self tree is injected on EVERY turn as a plain message (see `self.js`) and
 * `renderSelf` applies no budget and no eviction. That makes a wrong write both
 * expensive (permanent, every turn, every later session) and sticky (it never
 * ages out the way an LTM record does). So the model must not be able to write
 * here unilaterally — and `renderSelf`'s own closing line states the contract:
 * "若要改动它们，只能由用户显式确认（模型只能提议）". This tool is the
 * mechanism behind that sentence.
 *
 * The DSH tool registry has no elicitation/confirm hook (verified: no
 * `elicitation` / `requestUserInput` surface in `dsh-tools`), so "one-click
 * confirm" is modelled the same way `memory_organize` does it — a two-call
 * protocol:
 *
 *   1. call with `title`/`body` only        → returns a PROPOSAL, writes nothing
 *   2. user says yes, call again with `apply: true` → the write happens
 *
 * Adding instead of replacing the whole array
 * -------------------------------------------
 * The Settings page's `/self.update` takes the WHOLE node array. A model asked
 * to hand that back would have to round-trip every existing node verbatim, and
 * one truncation would silently delete the user's identity text. So this tool
 * takes only the single node it wants and does read → merge → write itself,
 * with `expectedRevision` as an optimistic-concurrency guard (the store throws
 * `self-conflict` and we surface it as a rejected proposal).
 *
 * Add-or-update by title
 * ----------------------
 * A preference expressed twice ("Word 用宋体小四", then "字号也用小四") should
 * not become two nodes. An existing node with the same title is UPDATED in
 * place; otherwise a new node is appended. The cap in {@link MAX_SELF_NODES}
 * exists precisely because nothing else bounds this tree.
 */

import { KINDS, MAX_BODY, MAX_TITLE } from "./tree.js";
import { renderSelf } from "./self.js";

/**
 * Hard cap on self nodes (not a budget — a guard).
 *
 * `renderSelf` renders every live node on every turn with no eviction, so an
 * unbounded "just add one more preference" loop turns the persona into a wall of
 * text that is re-sent forever. 24 leaves room for identity + values + bounds +
 * standing + ~20 preferences, and still fits in a few hundred tokens.
 */
export const MAX_SELF_NODES = 24;

/** Defaults. */
export const SELF_TOOL_DEFAULTS = Object.freeze({
  /** Extra order step between new nodes (matches the 10/20/30/40 defaults). */
  orderStep: 10,
});

/**
 * Build the `memory_propose_self` tool.
 *
 * @param {object} deps - collaborators.
 * @param {() => {nodes: import('./tree.js').MemoryNode[], revision: number, exists: boolean}} deps.readState
 *   reads the persisted override (or the defaults). Required.
 * @param {(nodes: object[], expectedRevision?: number) => {nodes: object[], revision: number, exists: boolean}} deps.writeOverride
 *   persists a full node array; throws `code:"self-conflict"` on a stale
 *   revision. Required.
 * @param {object} [deps.config] - tool config (defaults to {@link SELF_TOOL_DEFAULTS}).
 * @returns {object} tool definition, ready for `defineTool`.
 */
export function createSelfProposeTool(deps = {}) {
  const config = { ...SELF_TOOL_DEFAULTS, ...(deps.config ?? {}) };
  const readState = typeof deps.readState === "function" ? deps.readState : null;
  const writeOverride = typeof deps.writeOverride === "function" ? deps.writeOverride : null;

  return {
    name: "memory_propose_self",
    description:
      "PROPOSE an edit to the agent's 自我认知 (self tree) — the persona text that is injected " +
      "into EVERY turn. Use this when the user states a hard, cross-task constraint that must " +
      "apply every time (document layout/font, output language, naming habits, forbidden " +
      "actions) — NOT for facts, decisions or project context, which belong in `memory_save` " +
      "(LTM). TWO-PHASE: call first WITHOUT apply to get a proposal (nothing is written), show " +
      "the proposal to the user in your reply, and only after the user explicitly agrees call " +
      "again with apply=true. Never write without that explicit yes. Prefer at most one " +
      "proposal at a time. Note: the change takes effect in the NEXT session (the running " +
      "instance keeps the old persona), so tell the user a restart is needed.",
    parameters: {
      title: {
        type: "string",
        required: true,
        description:
          "Short section title, e.g. '排版偏好'. Reusing an existing title UPDATES that node " +
          "in place instead of adding a second one.",
      },
      body: {
        type: "string",
        required: true,
        description:
          "The constraint itself, self-contained. Include the words a future task would use " +
          "so it is unambiguous out of context (e.g. '宋体', '小四', '1.5 倍行距').",
      },
      kind: {
        type: "string",
        description:
          "Optional node kind: identity | preference | constraint | fact | skill. Defaults to " +
          "'preference'.",
      },
      apply: {
        type: "boolean",
        description:
          "true = actually write the proposal (only after the user explicitly agreed). " +
          "false/omitted = return the proposal without writing.",
      },
      expectedRevision: {
        type: "number",
        description:
          "Optional optimistic-concurrency guard: the revision the proposal was made " +
          "against. If the self tree changed meanwhile the write is rejected instead of " +
          "clobbering someone else's edit.",
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean", required: true },
          action: { type: "string", required: true },
          mode: { type: "string", required: true },
          revision: { type: "integer", required: true },
          needsRestart: { type: "boolean", required: true },
          // Nested objects are avoided on purpose (this registry's output schema is
          // stricter than plain JSON Schema); the proposed node travels as JSON text,
          // the same trick `memory_organize` uses for its plan.
          nodeJson: { type: "string" },
          preview: { type: "string" },
          reason: { type: "string", required: true },
        },
      },
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value ?? {}, null, 2) }],
    },

    /**
     * @param {{title?: string, body?: string, kind?: string, apply?: boolean, expectedRevision?: number}} args
     * @returns {Promise<object>} proposal or apply result.
     */
    async execute(args) {
      const a = args ?? {};
      const base = {
        ok: false,
        action: "proposed",
        mode: "add",
        revision: 0,
        needsRestart: false,
        reason: "",
      };

      // --- input validation (before touching any state) ---
      const title = String(a.title ?? "").trim();
      const body = String(a.body ?? "").trim();
      if (title === "") return { ...base, reason: "title is required" };
      if (body === "") return { ...base, reason: "body is required" };
      if (title.length > MAX_TITLE) {
        return { ...base, reason: `title too long (${title.length} > ${MAX_TITLE})` };
      }
      if (body.length > MAX_BODY) {
        return { ...base, reason: `body too long (${body.length} > ${MAX_BODY})` };
      }
      if (!readState || !writeOverride) {
        return { ...base, reason: "self store unavailable" };
      }

      const kind = KINDS.includes(a.kind) ? a.kind : "preference";

      // --- read current state and merge ---
      let state;
      try {
        state = readState();
      } catch (error) {
        return { ...base, reason: `could not read self store: ${error?.message ?? error}` };
      }
      const current = Array.isArray(state?.nodes) ? state.nodes : [];
      const normalizedTitle = title.toLowerCase();
      const existingIndex = current.findIndex(
        (n) => String(n?.title ?? "").trim().toLowerCase() === normalizedTitle,
      );

      /** @type {object[]} */
      let nextNodes;
      let mode;
      let targetNode;
      if (existingIndex >= 0) {
        mode = "update";
        targetNode = { ...current[existingIndex], body, kind };
        nextNodes = current.map((n, i) => (i === existingIndex ? targetNode : n));
      } else {
        mode = "add";
        if (current.length >= MAX_SELF_NODES) {
          return {
            ...base,
            mode,
            revision: Number(state?.revision) || 0,
            reason:
              `self tree is full (${current.length}/${MAX_SELF_NODES}). Nothing else bounds it ` +
              "because it is re-injected every turn — merge two entries or delete one in the " +
              "Settings page first.",
          };
        }
        const maxOrder = current.reduce(
          (max, n) => (Number.isFinite(n?.order) ? Math.max(max, n.order) : max),
          0,
        );
        targetNode = {
          id: "", // let normalizeSelfNodes generate a unique `self-u-N`
          kind,
          order: maxOrder + config.orderStep,
          title,
          body,
        };
        nextNodes = [...current, targetNode];
      }

      // Preview = the rendered line the model would be adding, plus the size delta.
      const preview = existingIndex >= 0 ? `（更新）${title}: ${body}` : `（新增）${title}: ${body}`;

      // --- phase 1: proposal only ---
      if (a.apply !== true) {
        let after = "";
        try {
          // Render with the same validation the real publish path uses, so a proposal
          // that would fail at publish time fails HERE instead.
          after = renderSelf(nextNodes.map((n) => toFullNode(n, current.length)));
        } catch (error) {
          return { ...base, mode, reason: `proposal would be invalid: ${error?.message ?? error}` };
        }
        return {
          ok: true,
          action: "proposed",
          mode,
          revision: Number(state?.revision) || 0,
          needsRestart: false,
          nodeJson: JSON.stringify(
            { title, body, kind, order: targetNode.order, replaces: existingIndex >= 0 },
            null,
            2,
          ),
          preview,
          reason:
            `proposal ready (${mode}). Nothing written. Ask the user to confirm, then call ` +
            `again with apply=true${state?.revision ? ` and expectedRevision=${state.revision}` : ""}.`,
        };
      }

      // --- phase 2: apply ---
      try {
        const res = writeOverride(nextNodes, a.expectedRevision);
        return {
          ok: true,
          action: "applied",
          mode,
          revision: Number(res?.revision) || 0,
          // NOT a restart. `publishSelf` runs on every `agent/pre-step`, calls
          // `loadOverride()` → `readSelfOverride()` (the same store file we just wrote),
          // and re-renders; when the rendered text differs it replaces the `memory:self`
          // surface message in place (`pipeline.js`, op:"replace"). So the very next
          // step of THIS session already carries the new node. Verified live: a node
          // written mid-session appeared in the next step's injected self block.
          needsRestart: false,
          nodeJson: JSON.stringify(
            { title, body, kind, order: targetNode.order, replaces: existingIndex >= 0 },
            null,
            2,
          ),
          preview,
          reason:
            `written (${mode}, revision ${res?.revision}). Already live: the self tree is ` +
            "re-rendered from the store on every step, so this session's next step already " +
            "carries the new entry.",
        };
      } catch (error) {
        return {
          ...base,
          mode,
          revision: Number(state?.revision) || 0,
          reason: `write rejected: ${error?.message ?? error}`,
        };
      }
    },
  };
}

/**
 * Fill in the structural fields a renderer needs for a not-yet-persisted node.
 *
 * `normalizeSelfNodes` (the real write path) is the authority; this only has to
 * be good enough for `renderSelf` to validate and render the proposal.
 * @param {object} node - partial node.
 * @param {number} index - position, used for a fallback order.
 * @returns {object} full node.
 */
function toFullNode(node, index) {
  return {
    id: node.id || `self-proposal-${index}`,
    zone: "frozen",
    kind: node.kind || "preference",
    parentId: null,
    order: Number.isFinite(node.order) ? node.order : (index + 1) * 10,
    title: node.title,
    body: node.body,
    weight: 1,
    pinned: true,
    rev: 1,
    archived: false,
  };
}

export default createSelfProposeTool;
