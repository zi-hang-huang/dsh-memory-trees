/**
 * Tests for lib/save-tool.js — the fold-independent `memory_save` tool.
 *
 * Exercises the tool definition with plain objects: argument validation, the no-store
 * path, provenance stamping, weight clamping, and that a save converges with a later
 * automatic promote (same content → same content-hash id → one record).
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { createSaveTool, SAVE_DEFAULTS, normaliseSubject } from "../lib/save-tool.js";
import { ltmId, mergeLtm } from "../lib/promote.js";

test("save-tool: exposes the expected shape", () => {
  const tool = createSaveTool();
  assert.equal(tool.name, "memory_save");
  assert.ok(tool.parameters.title.required);
  assert.ok(tool.parameters.body.required);
  // Optional: `required` must be OMITTED, never `false` — the registry rejects
  // `required: false` with "parameters.weight.required must be true when present".
  assert.equal(tool.parameters.weight.required, undefined);
});

test("save-tool: no parameter may set `required: false` (real registry aborts the whole plugin)", () => {
  // Regression guard for the 2026-11-06 activation failure: the real dsh-tools rejects
  // `parameters.X.required: false` ("must be true when present"), which throws inside
  // defineTool and aborts apply() — every tool vanishes. Optional MUST omit the key.
  const tool = createSaveTool();
  for (const [name, spec] of Object.entries(tool.parameters)) {
    if ("required" in spec) {
      assert.equal(spec.required, true, `parameter ${name} sets required:${spec.required}; optional must omit it`);
    }
  }
});

test("save-tool: rejects empty title or body", async () => {
  const saved = [];
  const tool = createSaveTool({ saveRecord: async (r) => { saved.push(r); return { written: 1, errors: [] }; } });
  const a = await tool.execute({ title: "", body: "x" });
  const b = await tool.execute({ title: "x", body: "  " });
  assert.equal(a.ok, false);
  assert.equal(b.ok, false);
  assert.equal(saved.length, 0, "nothing written for invalid args");
});

test("save-tool: reports ok:false when the store is unavailable", async () => {
  const tool = createSaveTool();
  const res = await tool.execute({ title: "T", body: "B" });
  assert.equal(res.ok, false);
  assert.match(res.reason, /unavailable/);
});

test("save-tool: writes a record with provenance and the default weight", async () => {
  const captured = [];
  const tool = createSaveTool({
    saveRecord: async ({ record }) => { captured.push(record); return { written: 1, errors: [] }; },
    sessionId: () => "s-abc",
    turn: () => 7,
    now: () => 1000,
  });
  const res = await tool.execute({ title: "  Allow root  ", body: "  user allows root  " });
  assert.equal(res.ok, true);
  assert.equal(captured.length, 1);
  const rec = captured[0];
  assert.equal(rec.title, "Allow root", "title trimmed");
  assert.equal(rec.body, "user allows root", "body trimmed");
  assert.equal(rec.weight, SAVE_DEFAULTS.saveWeight);
  assert.equal(rec.sources[0].sessionId, "s-abc");
  assert.equal(rec.sources[0].turn, 7);
  assert.equal(rec.zone, "recall");
});

test("save-tool: clamps a caller weight into 0..1", async () => {
  const captured = [];
  const tool = createSaveTool({ saveRecord: async ({ record }) => { captured.push(record); return { written: 1, errors: [] }; } });
  await tool.execute({ title: "T", body: "B", weight: 5 });
  await tool.execute({ title: "T2", body: "B2", weight: -1 });
  assert.equal(captured[0].weight, 1);
  assert.equal(captured[1].weight, 0);
});

test("save-tool: the id equals what an automatic promote of the same text would produce", async () => {
  const captured = [];
  const tool = createSaveTool({
    saveRecord: async ({ record }) => { captured.push(record); return { written: 1, errors: [] }; },
    turn: () => 3,
  });
  await tool.execute({ title: "Retain is 12k", body: "retainTokens 12000" });
  const expected = ltmId({ kind: "decision", title: "Retain is 12k", body: "retainTokens 12000" });
  assert.equal(captured[0].id, expected, "save and promote converge on one id");
});

test("save-tool: a per-record write error surfaces as ok:false", async () => {
  const tool = createSaveTool({ saveRecord: async () => ({ written: 0, errors: ["disk full"] }) });
  const res = await tool.execute({ title: "T", body: "B" });
  assert.equal(res.ok, false);
  assert.match(res.reason, /disk full/);
});

// --- v10 stage-0: the model may declare a subject so a correction overwrites the old value.

test("save-tool: subject parameter is optional (required omitted, not false)", () => {
  const tool = createSaveTool();
  assert.ok(tool.parameters.subject, "subject parameter exists");
  assert.equal(tool.parameters.subject.required, undefined, "optional must omit required");
  for (const [name, spec] of Object.entries(tool.parameters)) {
    if ("required" in spec) assert.equal(spec.required, true, `parameter ${name} must omit required when optional`);
  }
});

test("normaliseSubject: trims, collapses whitespace, folds case, caps length, blank→null", () => {
  assert.equal(normaliseSubject("  Config.RetainTokens  "), "config.retaintokens");
  assert.equal(normaliseSubject("Review   Meeting Date"), "review meeting date");
  assert.equal(normaliseSubject(""), null);
  assert.equal(normaliseSubject("   "), null);
  assert.equal(normaliseSubject(undefined), null);
  assert.equal(normaliseSubject("x".repeat(200)).length, SAVE_DEFAULTS.subjectMaxChars);
});

test("save-tool: no subject → record.subject is null (unchanged pre-v10 behaviour)", async () => {
  const captured = [];
  const tool = createSaveTool({ saveRecord: async ({ record }) => { captured.push(record); return { written: 1, errors: [] }; } });
  const res = await tool.execute({ title: "T", body: "B" });
  assert.equal(captured[0].subject, null);
  assert.equal(res.replaced, 0);
  assert.equal(res.reason, "saved");
});

test("save-tool: a supplied subject is normalised onto the record and passed to the store", async () => {
  const captured = [];
  const tool = createSaveTool({ saveRecord: async ({ record }) => { captured.push(record); return { written: 1, errors: [], replaced: 1 }; } });
  const res = await tool.execute({ title: "Retain 18k", body: "retainTokens 18000", subject: "  Config.RetainTokens " });
  assert.equal(captured[0].subject, "config.retaintokens");
  assert.equal(res.replaced, 1);
  assert.match(res.reason, /superseded 1/);
});

test("save-tool: subject honesty — when the store reports 0 replaced, reason says no match", async () => {
  const tool = createSaveTool({ saveRecord: async () => ({ written: 1, errors: [], replaced: 0 }) });
  const res = await tool.execute({ title: "T", body: "B", subject: "review.meetingDate" });
  assert.equal(res.ok, true);
  assert.equal(res.replaced, 0);
  assert.match(res.reason, /no earlier record matched/);
});

test("save-tool END-TO-END: a declared subject really supersedes the old value in mergeLtm", async () => {
  // The whole point of stage-0: model declares "this is about review.meetingDate",
  // the OLD record (same subject) must flip to superseded and drop out of recall.
  // Drive the REAL mergeLtm through a minimal in-memory store, not a mock.
  let store = [];
  const tool = createSaveTool({
    saveRecord: async ({ record }) => {
      const merged = mergeLtm(store, [record], { maxNodes: 500, maxTokens: 200000, now: 1000 });
      store = merged.records;
      return { written: 1, errors: [], replaced: merged.stats.superseded };
    },
    turn: () => 1,
  });

  // First save: the original value, with the subject.
  const first = await tool.execute({ title: "评审时间定在周五", body: "项目评审安排在本周五下午", subject: "project.review.date" });
  assert.equal(first.ok, true);
  assert.equal(first.replaced, 0, "nothing to replace the first time");

  // Second save: the user changed their mind; model declares the SAME subject.
  const second = await tool.execute({ title: "评审时间改到下周三", body: "项目评审改到下周三上午", subject: "project.review.date" });
  assert.equal(second.ok, true);
  assert.equal(second.replaced, 1, "the old value was superseded");

  const live = store.filter((r) => r.supersededAt == null);
  assert.equal(live.length, 1, "exactly one live record remains");
  assert.match(live[0].title, /下周三/, "the live one is the NEW value");
  const old = store.find((r) => r.id === first.id);
  assert.ok(old.supersededAt != null, "the old record is kept but marked superseded (audit trail)");
  assert.ok(store.find((r) => r.id === second.id).supersedes.includes(first.id), "new record records what it replaced");

  // A save with NO subject must NOT touch the existing live record.
  const third = await tool.execute({ title: "会议室在 302", body: "评审改到 302 会议室（地点，不是时间）" });
  assert.equal(third.replaced, 0, "a different fact with no declared subject supersedes nothing");
  assert.equal(store.filter((r) => r.supersededAt == null).length, 2, "now two live records: the date + the room");
});

// --- v15: memory_save must stamp the session's partition -------------------
//
// The bug this pins: `saveRecord` received a record with NO `partition` field, and
// `partitionOf()` reads a missing field as the DEFAULT partition. So a fact saved inside
// a private partition landed in the default partition and became visible to every
// session — the exact opposite of what "private" promises.

test("save-tool v15: the session's partition is stamped onto the record", async () => {
  const saved = [];
  const tool = createSaveTool({
    saveRecord: async ({ record }) => {
      saved.push(record);
      return { written: 1, errors: [] };
    },
    partition: () => "小空间",
  });
  const res = await tool.execute({ title: "论文 DOI", body: "10.1021/acsami.2c20176" });
  assert.equal(res.ok, true);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].partition, "小空间", "记录必须带上会话所在分区");
});

test("save-tool v15: default partition stays ABSENT (pre-v15 records byte-identical)", async () => {
  const saved = [];
  const tool = createSaveTool({
    saveRecord: async ({ record }) => {
      saved.push(record);
      return { written: 1, errors: [] };
    },
    // 默认区约定返回 null —— 记录上不应出现 partition 字段，保持与 v14 之前一致。
    partition: () => null,
  });
  await tool.execute({ title: "T", body: "B" });
  assert.equal(saved[0].partition, null, "默认区写 null，不写 \"default\"");
});

test("save-tool v15: no partition provider ⇒ null (unchanged pre-v15 behaviour)", async () => {
  const saved = [];
  const tool = createSaveTool({
    saveRecord: async ({ record }) => {
      saved.push(record);
      return { written: 1, errors: [] };
    },
  });
  await tool.execute({ title: "T", body: "B" });
  assert.equal(saved[0].partition, null);
});

test("save-tool v15: a throwing provider must not lose the save (falls back to default)", async () => {
  const saved = [];
  const tool = createSaveTool({
    saveRecord: async ({ record }) => {
      saved.push(record);
      return { written: 1, errors: [] };
    },
    partition: () => {
      throw new Error("config file is corrupt");
    },
  });
  const res = await tool.execute({ title: "T", body: "B" });
  assert.equal(res.ok, true, "存储失败绝不能因为读分区失败而丢数据");
  assert.equal(saved[0].partition, null, "退回默认区");
});

test("save-tool v15: blank/whitespace partition name is treated as default", async () => {
  const saved = [];
  const tool = createSaveTool({
    saveRecord: async ({ record }) => {
      saved.push(record);
      return { written: 1, errors: [] };
    },
    partition: () => "   ",
  });
  await tool.execute({ title: "T", body: "B" });
  assert.equal(saved[0].partition, null);
});
