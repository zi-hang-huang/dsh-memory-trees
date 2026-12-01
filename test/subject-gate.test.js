/**
 * v11: subject-provenance gate.
 *
 * The supersede pass retires an older record when a newer one carries the same
 * `subject`. That key is produced two very different ways:
 *
 *   - `extractSubject` GUESSES it from prose. It only recognises bare identifiers and
 *     quoted keys, so two unrelated facts can land on the same guessed key and retire
 *     each other. Measured on the live store: of 97 retired records, only 6 had a
 *     subject the rule could justify.
 *   - `memory_save` receives it from the caller — an explicit "this corrects that".
 *
 * The gate below lets a user keep the second while switching off the first. These tests
 * pin the exact boundary: what the switch does, and — just as important — what it must
 * NOT do (it must never delete, never stop a subject being written, and never touch a
 * human key).
 */

import test from "node:test";
import assert from "node:assert/strict";

import { mergeLtm, toLtmRecord } from "../lib/promote.js";

/**
 * Build a record with an explicit subject and provenance.
 * @param {object} options - record knobs.
 * @returns {object} LTM record.
 */
function rec({ title, body, subject, subjectSource, born = 1, weight = 0.8 }) {
  return toLtmRecord(
    { kind: "decision", title, body, weight, born },
    { sessionId: "s1", turn: born, subject, subjectSource },
  );
}

// -----------------------------------------------------------------------------
// Provenance is recorded
// -----------------------------------------------------------------------------

test("toLtmRecord records subject provenance when given one", () => {
  assert.equal(rec({ title: "a", body: "a", subject: "k", subjectSource: "rule" }).subjectSource, "rule");
  assert.equal(rec({ title: "b", body: "b", subject: "k", subjectSource: "human" }).subjectSource, "human");
});

test("an unknown provenance value degrades to null rather than being stored raw", () => {
  const record = rec({ title: "a", body: "a", subject: "k", subjectSource: "guessed-by-vibes" });
  assert.equal(record.subjectSource, null);
});

test("no subject means no provenance either", () => {
  const record = toLtmRecord(
    { kind: "decision", title: "t", body: "b", weight: 0.8, born: 1 },
    { sessionId: "s1", turn: 1, subjectSource: "rule" },
  );
  assert.equal(record.subject, null);
  assert.equal(record.subjectSource, null);
});

// -----------------------------------------------------------------------------
// Gate ON (default): behaviour is exactly what it was before v11
// -----------------------------------------------------------------------------

test("gate on: a rule-derived subject still retires the older value", () => {
  const older = rec({ title: "retainTokens 是 12000", body: "旧的", subject: "config.retaintokens", subjectSource: "rule", born: 1 });
  const newer = rec({ title: "retainTokens 是 15000", body: "新的", subject: "config.retaintokens", subjectSource: "rule", born: 2 });

  const { records, stats } = mergeLtm([older], [newer], { now: 99, subjectSupersedeRule: true });
  const byId = new Map(records.map((r) => [r.id, r]));

  assert.equal(byId.get(older.id).supersededAt, 99);
  assert.equal(byId.get(newer.id).supersededAt, null);
  assert.equal(stats.superseded, 1);
  assert.equal(stats.withheldByGate, 0);
});

test("gate on: a record with no provenance at all behaves like a rule key (pre-v11 stores)", () => {
  const older = rec({ title: "old", body: "o", subject: "k", born: 1 });
  const newer = rec({ title: "new", body: "n", subject: "k", born: 2 });
  assert.equal(older.subjectSource, null);

  const { records } = mergeLtm([older], [newer], { now: 5, subjectSupersedeRule: true });
  const byId = new Map(records.map((r) => [r.id, r]));
  assert.equal(byId.get(older.id).supersededAt, 5);
});

// -----------------------------------------------------------------------------
// Gate OFF: rule keys lose the power to retire
// -----------------------------------------------------------------------------

test("gate off: a rule-derived subject no longer retires the older value", () => {
  const older = rec({ title: "retainTokens 是 12000", body: "旧的", subject: "config.retaintokens", subjectSource: "rule", born: 1 });
  const newer = rec({ title: "retainTokens 是 15000", body: "新的", subject: "config.retaintokens", subjectSource: "rule", born: 2 });

  const { records, stats } = mergeLtm([older], [newer], { now: 99, subjectSupersedeRule: false });
  const byId = new Map(records.map((r) => [r.id, r]));

  // Both values survive: two versions side by side beats one wrong winner.
  assert.equal(byId.get(older.id).supersededAt, null);
  assert.equal(byId.get(newer.id).supersededAt, null);
  assert.equal(stats.superseded, 0);
  // The gate withholds by refusing to pick a winner at all, so the loser loop never runs
  // for this subject. `withheldByGate` therefore stays 0 here — it counts the narrower
  // case below, where a human winner is present and only the rule-vs-rule claim is denied.
  assert.equal(stats.withheldByGate, 0);
});

test("gate off: a human winner still retires a rule loser, and that is not withheld", () => {
  const ruleLoser = rec({ title: "guess", body: "g", subject: "k", subjectSource: "rule", born: 1 });
  const humanWinner = rec({ title: "stated", body: "s", subject: "k", subjectSource: "human", born: 2 });

  const { records, stats } = mergeLtm([ruleLoser], [humanWinner], { now: 3, subjectSupersedeRule: false });
  const byId = new Map(records.map((r) => [r.id, r]));

  assert.equal(byId.get(ruleLoser.id).supersededAt, 3);
  assert.equal(stats.superseded, 1);
  assert.equal(stats.withheldByGate, 0);
});

test("gate off: nothing is deleted — the record count is unchanged", () => {
  const older = rec({ title: "a", body: "a", subject: "k", subjectSource: "rule", born: 1 });
  const newer = rec({ title: "b", body: "b", subject: "k", subjectSource: "rule", born: 2 });
  const { records } = mergeLtm([older], [newer], { now: 9, subjectSupersedeRule: false });
  assert.equal(records.length, 2);
});

test("gate off: the subject is still written and still groups the records", () => {
  const older = rec({ title: "a", body: "a", subject: "config.retaintokens", subjectSource: "rule", born: 1 });
  const newer = rec({ title: "b", body: "b", subject: "config.retaintokens", subjectSource: "rule", born: 2 });
  const { records } = mergeLtm([older], [newer], { now: 9, subjectSupersedeRule: false });

  // Losing the power to retire must not cost the grouping key: recall and the
  // embedder both read it, and that use is not what caused the false positives.
  assert.equal(records.filter((r) => r.subject === "config.retaintokens").length, 2);
});

// -----------------------------------------------------------------------------
// The human path is never gated — this is the whole point of the design
// -----------------------------------------------------------------------------

test("gate off: a human-supplied subject still supersedes", () => {
  const older = rec({ title: "部署目标", body: "服务器", subject: "deploy.target", subjectSource: "human", born: 1 });
  const newer = rec({ title: "部署目标", body: "本地", subject: "deploy.target", subjectSource: "human", born: 2 });

  const { records, stats } = mergeLtm([older], [newer], { now: 77, subjectSupersedeRule: false });
  const byId = new Map(records.map((r) => [r.id, r]));

  assert.equal(byId.get(older.id).supersededAt, 77);
  assert.equal(byId.get(newer.id).supersededAt, null);
  assert.equal(stats.superseded, 1);
  assert.equal(stats.withheldByGate, 0);
});

test("gate off: a human key beats a rule key with the same subject", () => {
  const ruleOlder = rec({ title: "guess", body: "g", subject: "k", subjectSource: "rule", born: 1 });
  const humanNewer = rec({ title: "stated", body: "s", subject: "k", subjectSource: "human", born: 2 });

  const { records } = mergeLtm([ruleOlder], [humanNewer], { now: 42, subjectSupersedeRule: false });
  const byId = new Map(records.map((r) => [r.id, r]));

  // The human statement wins; the guessed one is retired by it.
  assert.equal(byId.get(ruleOlder.id).supersededAt, 42);
  assert.equal(byId.get(humanNewer.id).supersededAt, null);
});

test("gate off: a rule key cannot retire a human value", () => {
  const humanOlder = rec({ title: "stated", body: "s", subject: "k", subjectSource: "human", born: 1 });
  const ruleNewer = rec({ title: "guess", body: "g", subject: "k", subjectSource: "rule", born: 2 });

  const { records } = mergeLtm([humanOlder], [ruleNewer], { now: 42, subjectSupersedeRule: false });
  const byId = new Map(records.map((r) => [r.id, r]));

  // The human value must not be overridden by a guess, even a newer one.
  assert.equal(byId.get(humanOlder.id).supersededAt, null);
});

// -----------------------------------------------------------------------------
// Idempotency: the switch must not make repeated passes keep changing the store
// -----------------------------------------------------------------------------

test("gate off: re-running the same merge is idempotent", () => {
  const older = rec({ title: "a", body: "a", subject: "k", subjectSource: "rule", born: 1 });
  const newer = rec({ title: "b", body: "b", subject: "k", subjectSource: "rule", born: 2 });

  const first = mergeLtm([older], [newer], { now: 10, subjectSupersedeRule: false });
  const second = mergeLtm(first.records, [newer], { now: 11, subjectSupersedeRule: false });

  assert.equal(second.stats.superseded, 0);
  assert.equal(
    second.records.filter((r) => r.supersededAt != null).length,
    0,
  );
});
