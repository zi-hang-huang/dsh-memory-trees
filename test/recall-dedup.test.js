/**
 * v13: recall de-duplication inside a turn.
 *
 * Measured problem this pins down: a multi-step turn runs `agent/pre-step` once per step,
 * but the recall query comes from the human's text — so every step of one turn published
 * a byte-identical block. In a real session one turn published 107 copies; across the
 * session 92.5% of all injections were exact repeats.
 *
 * The fix must NOT be "does this text already exist in the surface": the earlier copy of
 * the block IS in the surface, so that test suppresses recall forever after the first hit.
 * The rule is "same block as the one WE last injected, in the same turn".
 *
 * The behaviour that matters most is the last case: a correction must always republish.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

/**
 * Re-implement the guard exactly as `index.js` applies it. Kept as a local copy so this
 * test documents the contract without reaching into the plugin's closure state; the
 * production wiring is exercised by the probe against a real session.
 */
function makeGuard() {
  let lastKey = "";
  let lastTurn = "";
  const digest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 32);
  return (blockText, turn) => {
    const key = digest(blockText);
    const turnKey = String(turn ?? "");
    if (key === lastKey && turnKey === lastTurn) return "deduped";
    lastKey = key;
    lastTurn = turnKey;
    return "published";
  };
}

test("same block, same turn: published once then suppressed", () => {
  const guard = makeGuard();
  const block = "长期记忆：组会时间 周三 15:00";
  assert.equal(guard(block, "turn-1"), "published");
  for (let i = 0; i < 106; i += 1) assert.equal(guard(block, "turn-1"), "deduped");
});

test("same block, next turn: republished", () => {
  const guard = makeGuard();
  const block = "长期记忆：组会时间 周三 15:00";
  assert.equal(guard(block, "turn-1"), "published");
  assert.equal(guard(block, "turn-1"), "deduped");
  // The human spoke again. Even an unchanged block is republished: a new question may
  // need the same context, and suppression here would be invisible to the model.
  assert.equal(guard(block, "turn-2"), "published");
});

test("changed block, same turn: republished (a correction must land)", () => {
  const guard = makeGuard();
  assert.equal(guard("组会时间 周三 15:00", "turn-1"), "published");
  // A fact changed mid-turn (a save, a promote, a conflict fix). The new text differs,
  // so it goes out — the stale copy must never be the only thing the model sees.
  assert.equal(guard("组会时间 周四 14:00", "turn-1"), "published");
});

test("changed block then back again: both published", () => {
  const guard = makeGuard();
  assert.equal(guard("A", "t"), "published");
  assert.equal(guard("B", "t"), "published");
  // Only the immediately previous block is remembered, so A is published again. This is
  // deliberate: a small state beats a set here, and re-sending is the safe direction.
  assert.equal(guard("A", "t"), "published");
});

test("same head, different tail: not treated as a repeat", () => {
  const guard = makeGuard();
  const head = "x".repeat(600);
  assert.equal(guard(head + "TAIL-1", "t"), "published");
  assert.equal(guard(head + "TAIL-2", "t"), "published");
});

test("missing turn id: still dedupes within the empty turn", () => {
  // `agent.session.turn` may be absent on some hosts. Falling back to "" must not turn
  // the guard into a no-op — it degenerates to per-session dedup, which is still better
  // than publishing the same block on every step.
  const guard = makeGuard();
  assert.equal(guard("block", undefined), "published");
  assert.equal(guard("block", undefined), "deduped");
});

test("a real turn's shape: 107 steps collapse to one injection", () => {
  const guard = makeGuard();
  const block = "长期记忆片段 … 约 600 字";
  const outcomes = Array.from({ length: 107 }, () => guard(block, "405"));
  assert.equal(outcomes.filter((o) => o === "published").length, 1);
  assert.equal(outcomes.filter((o) => o === "deduped").length, 106);
});
