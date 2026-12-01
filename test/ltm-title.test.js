/**
 * v9: model-written short titles for LTM records.
 *
 * The failure modes these guard, in order of how much damage they do:
 *
 *   1. **Identity drift.** `record.id` is `sha256(title+body)`. A retitle that recomputed
 *      the id would orphan the record: the next promote derives the OLD id from the same
 *      node, fails to match the retitled record, and inserts a duplicate. So the single
 *      most important test here is that a retitled record and the original node's record
 *      still merge into one, with the model title intact.
 *   2. **Re-naming forever.** The "already retitled" signal is `id !== ltmId(record)`.
 *      If applyTitleNames left that false, every pass would resend the same records.
 *   3. **A model misfire blanking a title.** Junk / empty / echoed titles must leave the
 *      stored title untouched.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  needsRetitle,
  selectRecordsToRetitle,
  buildTitlePrompt,
  normaliseTitle,
  parseTitles,
  TITLE_TARGET_CHARS,
  TITLE_REJECT_CHARS,
  RETITLE_MIN_CHARS,
} from "../lib/ltm-title.js";
import { applyTitleNames, toLtmRecord, ltmId, mergeLtm } from "../lib/promote.js";

/** A node whose title is a realistic excerpt from a long reply. */
function excerptNode(overrides = {}) {
  return {
    kind: "decision",
    title: "这信息量很大，但结论其实很清楚——而且和你说的两个症状对上了。数据是中文乱码，但不影响结构判断。",
    body: "关键发现：LTM 完全在工作，而且工作得很猛。",
    weight: 0.8,
    born: 3,
    ...overrides,
  };
}

/** toLtmRecord of the excerpt node — its id equals ltmId(node). */
function excerptRecord(overrides = {}) {
  return toLtmRecord(excerptNode(overrides), {
    sessionId: "s1",
    turn: 3,
    promotedAt: 1000,
  });
}

// --- needsRetitle -----------------------------------------------------------

test("needsRetitle: true for a long, never-retitled record", () => {
  assert.equal(needsRetitle(excerptRecord()), true);
});

test("needsRetitle: false once the title no longer hashes to the id", () => {
  const record = excerptRecord();
  const { records } = applyTitleNames([record], new Map([[record.id, "排查 LTM 是否在运行"]]));
  assert.equal(records[0].title, "排查 LTM 是否在运行");
  // The whole point: id kept, hash no longer matches ⇒ not offered again.
  assert.equal(records[0].id, record.id);
  assert.notEqual(record.id, ltmId(records[0]));
  assert.equal(needsRetitle(records[0]), false);
});

test("needsRetitle: false for a short title (already a summary)", () => {
  const record = excerptRecord({ title: "回滚到 v8" });
  assert.ok(record.title.length < RETITLE_MIN_CHARS);
  assert.equal(needsRetitle(record), false);
});

test("needsRetitle: false for archived, superseded, and work-summary records", () => {
  const live = excerptRecord();
  assert.equal(needsRetitle({ ...live, archived: true }), false);
  assert.equal(needsRetitle({ ...live, supersededAt: 5 }), false);
  assert.equal(needsRetitle({ ...live, kind: "work-summary" }), false);
});

test("needsRetitle: false for a shapeless record", () => {
  assert.equal(needsRetitle(null), false);
  assert.equal(needsRetitle({ id: "", title: "x".repeat(50) }), false);
});

// --- selectRecordsToRetitle -------------------------------------------------

test("selectRecordsToRetitle: bounded by max, skips records that do not need it", () => {
  const a = excerptRecord();
  const b = toLtmRecord(excerptNode({ body: "另一条正文" }), { sessionId: "s1", turn: 4 });
  const short = excerptRecord({ title: "短标题" });
  const picked = selectRecordsToRetitle([a, short, b], { max: 1 });
  assert.equal(picked.length, 1);
  assert.equal(picked[0].id, a.id);
});

test("selectRecordsToRetitle: default cap applies", () => {
  const many = Array.from({ length: 20 }, (_, i) =>
    toLtmRecord(excerptNode({ body: `正文${i}` }), { sessionId: "s1", turn: i }),
  );
  assert.equal(selectRecordsToRetitle(many).length, 6);
});

// --- buildTitlePrompt -------------------------------------------------------

test("buildTitlePrompt: carries each id, the old title, and asks for a JSON array", () => {
  const record = excerptRecord();
  const prompt = buildTitlePrompt([record]);
  assert.match(prompt, new RegExp(record.id));
  assert.match(prompt, /现标题/);
  assert.match(prompt, /JSON 数组/);
});

test("buildTitlePrompt: states length as a soft target, never a hard limit", () => {
  const prompt = buildTitlePrompt([excerptRecord()]);
  assert.match(prompt, /尽量控制在/);
  assert.match(prompt, new RegExp(String(TITLE_TARGET_CHARS)));
  assert.doesNotMatch(prompt, /不超过/); // no "must not exceed" hard cap wording
});

test("buildTitlePrompt: clips a long body instead of sending it whole", () => {
  const record = excerptRecord({ body: "长".repeat(5000) });
  const prompt = buildTitlePrompt([record]);
  assert.ok(prompt.length < 2000, `prompt was ${prompt.length} chars`);
});

// --- normaliseTitle ---------------------------------------------------------

test("normaliseTitle: strips wrapping quotes and trailing sentence punctuation", () => {
  assert.equal(normaliseTitle("「排查 LTM 运行状态。」"), "排查 LTM 运行状态");
  assert.equal(normaliseTitle('"回滚到 v8。"'), "回滚到 v8");
});

test("normaliseTitle: does NOT truncate — a long title keeps its full text", () => {
  // Correctness first: no hard clip. 100 chars in, 100 chars out (unchanged).
  const long = "字".repeat(100);
  assert.equal(normaliseTitle(long), long);
  assert.equal(normaliseTitle("   "), "");
  assert.equal(normaliseTitle(null), "");
});

test("parseTitles: rejects a broken over-long answer instead of truncating it", () => {
  const id = "ltm-" + "a".repeat(16);
  const blob = "字".repeat(TITLE_REJECT_CHARS + 1); // model echoed body / rambled
  assert.equal(parseTitles(JSON.stringify([{ id, title: blob }]), [id]).size, 0);

  // A legitimately long-but-under-guard title is kept intact, not sliced.
  const good = "排查" + "很长的描述".repeat(10); // ~50 chars, well under the guard
  const kept = parseTitles(JSON.stringify([{ id, title: good }]), [id]);
  assert.equal(kept.get(id), good);
});

// --- parseTitles ------------------------------------------------------------

test("parseTitles: bare JSON array", () => {
  const ids = ["ltm-aaaaaaaaaaaaaaaa", "ltm-bbbbbbbbbbbbbbbb"];
  const map = parseTitles(
    JSON.stringify([
      { id: ids[0], title: "第一" },
      { id: ids[1], title: "第二。" },
    ]),
    ids,
  );
  assert.equal(map.get(ids[0]), "第一");
  assert.equal(map.get(ids[1]), "第二");
});

test("parseTitles: fenced block and prose-wrapped array both parse", () => {
  const ids = ["ltm-aaaaaaaaaaaaaaaa"];
  const fenced = '```json\n[{"id":"ltm-aaaaaaaaaaaaaaaa","title":"围栏"}]\n```';
  assert.equal(parseTitles(fenced, ids).get(ids[0]), "围栏");
  const prose = '好的，结果如下：[{"id":"ltm-aaaaaaaaaaaaaaaa","title":"夹带"}] 以上。';
  assert.equal(parseTitles(prose, ids).get(ids[0]), "夹带");
});

test("parseTitles: ignores ids we did not ask about, and junk output", () => {
  const ids = ["ltm-aaaaaaaaaaaaaaaa"];
  const map = parseTitles('[{"id":"ltm-ffffffffffffffff","title":"捏造"}]', ids);
  assert.equal(map.size, 0);
  assert.equal(parseTitles("不是 JSON", ids).size, 0);
  assert.equal(parseTitles("", ids).size, 0);
});

test("parseTitles: first answer for an id wins (deterministic)", () => {
  const ids = ["ltm-aaaaaaaaaaaaaaaa"];
  const map = parseTitles(
    '[{"id":"ltm-aaaaaaaaaaaaaaaa","title":"先"},{"id":"ltm-aaaaaaaaaaaaaaaa","title":"后"}]',
    ids,
  );
  assert.equal(map.get(ids[0]), "先");
});

// --- applyTitleNames --------------------------------------------------------

test("applyTitleNames: swaps title, bumps rev, keeps id and body byte-identical", () => {
  const record = excerptRecord();
  const { records, stats } = applyTitleNames([record], new Map([[record.id, "排查 LTM 运行状态"]]));
  assert.equal(stats.retitled, 1);
  assert.equal(records[0].id, record.id);
  assert.equal(records[0].body, record.body);
  assert.equal(records[0].title, "排查 LTM 运行状态");
  assert.equal(records[0].rev, record.rev + 1);
});

test("applyTitleNames: an echoed (unchanged) title is a no-op, not a retitle", () => {
  const record = excerptRecord();
  const { records, stats } = applyTitleNames([record], new Map([[record.id, record.title]]));
  assert.equal(stats.retitled, 0);
  assert.equal(stats.unchanged, 1);
  assert.equal(records[0].rev, record.rev); // not bumped
  // Still eligible on a later pass — the id still hashes to title+body.
  assert.equal(needsRetitle(records[0]), true);
});

test("applyTitleNames: unknown ids are ignored", () => {
  const record = excerptRecord();
  const { records, stats } = applyTitleNames([record], new Map([["ltm-deadbeefdeadbeef", "x"]]));
  assert.equal(stats.retitled, 0);
  assert.equal(records.length, 1);
});

// --- the load-bearing regression: identity survives a later promote ----------

test("retitled record + original node still merge into ONE record (no duplicate)", () => {
  const node = excerptNode();
  const incoming = toLtmRecord(node, { sessionId: "s1", turn: 3, promotedAt: 1000 });

  // Retitle it the way the background pass does.
  const { records: retitled } = applyTitleNames([incoming], new Map([[incoming.id, "排查 LTM 运行状态"]]));
  assert.equal(retitled.length, 1);

  // Same (session, turn) re-promotion — the per-step case.
  const sameTurn = mergeLtm(retitled, [incoming], { now: 2000 });
  assert.equal(sameTurn.records.filter((r) => r.id === incoming.id).length, 1);
  const keptSame = sameTurn.records.find((r) => r.id === incoming.id);
  assert.equal(keptSame.title, "排查 LTM 运行状态", "same-turn merge must not revert the title");

  // Different turn (a later sighting of the same text).
  const laterTurn = toLtmRecord(node, { sessionId: "s1", turn: 9, promotedAt: 3000 });
  const otherTurn = mergeLtm(retitled, [laterTurn], { now: 4000 });
  assert.equal(otherTurn.records.filter((r) => r.id === incoming.id).length, 1);
  const keptOther = otherTurn.records.find((r) => r.id === incoming.id);
  assert.equal(keptOther.title, "排查 LTM 运行状态", "cross-turn merge must not revert the title");
});

test("recomputing the id would duplicate — documents why we must not", () => {
  const node = excerptNode();
  const incoming = toLtmRecord(node, { sessionId: "s1", turn: 3, promotedAt: 1000 });
  const { records: retitled } = applyTitleNames([incoming], new Map([[incoming.id, "排查 LTM 运行状态"]]));

  // Simulate the WRONG implementation: id regenerated from the new title+body.
  const wrong = { ...retitled[0], id: ltmId(retitled[0]) };
  const merged = mergeLtm([wrong], [incoming], { now: 2000 });
  // Two records now — the original id and the rehashed one.
  assert.equal(merged.records.length, 2);
});

// --- end-to-end glue: the whole background pass, with a fake model ----------

test("integration: one pass retitles and diffForWrite emits exactly that record", async () => {
  const { selectRecordsToRetitle, buildTitlePrompt, parseTitles } = await import("../lib/ltm-title.js");
  const { applyTitleNames, diffForWrite } = await import("../lib/promote.js");
  const { diffForWrite: diff2 } = await import("../lib/promote-runner.js");

  const record = excerptRecord();
  const stored = [record];

  // 1. pick + prompt
  const batch = selectRecordsToRetitle(stored, { max: 6 });
  assert.equal(batch.length, 1);
  const prompt = buildTitlePrompt(batch);
  assert.match(prompt, new RegExp(record.id));

  // 2. fake model answers with a fenced block containing a real title
  const raw = "```json\n" + JSON.stringify([{ id: record.id, title: "排查 LTM 是否在运行。" }]) + "\n```";
  const mapping = parseTitles(raw, batch.map((r) => r.id));
  assert.equal(mapping.get(record.id), "排查 LTM 是否在运行");

  // 3. apply + 4. what the store would write
  const applied = applyTitleNames(stored, mapping);
  const diff = diff2(stored, applied.records);
  assert.equal(diff.put.length, 1, "the retitled record must be in the write diff");
  assert.equal(diff.put[0].id, record.id);
  assert.equal(diff.put[0].title, "排查 LTM 是否在运行");
  assert.equal(diff.deletedIds.length, 0);

  // 5. a second identical pass is a no-op (nothing left to retitle, no write)
  const again = selectRecordsToRetitle(applied.records, { max: 6 });
  assert.equal(again.length, 0, "already-retitled record must not be offered again");
});

// --- runRetitleSweep: the LTM-page maintenance button ----------------------

// n distinct, long-titled records whose id === ltmId (so they all "need retitling").
function backlog(n, tag) {
  return Array.from({ length: n }, (_, i) =>
    excerptRecord({ title: (tag + i + "。").repeat(12), body: "正文 " + tag + i + "。" + "内容".repeat(20) }),
  );
}

test("runRetitleSweep: retitles the whole backlog in batches and reports progress", async () => {
  const { runRetitleSweep } = await import("../lib/ltm-title.js");
  const store = backlog(5, "甲");
  assert.equal(selectRecordsToRetitle(store, { max: Infinity }).length, 5, "fixture sanity: 5 need retitle");

  let calls = 0;
  const progress = [];
  const res = await runRetitleSweep(
    {
      listRecords: () => store,
      ask: async (prompt) => {
        calls += 1;
        const ids = [...prompt.matchAll(/\[(ltm-[0-9a-f]+)\]/g)].map((m) => m[1]);
        return JSON.stringify(ids.map((id) => ({ id, title: "短标题" + id.slice(-4) })));
      },
      write: async (mapping) => {
        let retitled = 0;
        for (const [id, title] of mapping) {
          const idx = store.findIndex((r) => r.id === id);
          if (idx >= 0 && store[idx].title !== title) {
            store[idx] = { ...store[idx], title, rev: (store[idx].rev ?? 1) + 1 };
            retitled += 1;
          }
        }
        return { retitled };
      },
    },
    { batch: 2, progress: (p) => progress.push(p) },
  );

  assert.equal(res.retitled, 5, "all five retitled");
  assert.equal(res.errors, 0);
  assert.ok(calls >= 3, "batched 2-at-a-time needs ≥3 calls, got " + calls);
  assert.equal(selectRecordsToRetitle(store, { max: Infinity }).length, 0, "nothing left");
  assert.ok(progress.some((p) => p.phase === "done" && p.retitled === 5), "final done event reports 5");
});

test("runRetitleSweep: one failed batch is counted and does not abort the sweep", async () => {
  const { runRetitleSweep } = await import("../lib/ltm-title.js");
  const store = backlog(4, "乙");
  let n = 0;
  const errors = [];
  const res = await runRetitleSweep(
    {
      listRecords: () => store,
      ask: async (prompt) => {
        n += 1;
        if (n === 1) throw new Error("model 500");
        const ids = [...prompt.matchAll(/\[(ltm-[0-9a-f]+)\]/g)].map((m) => m[1]);
        return JSON.stringify(ids.map((id) => ({ id, title: "改好的标题" + id.slice(-2) })));
      },
      write: async (mapping) => {
        for (const [id, title] of mapping) {
          const idx = store.findIndex((r) => r.id === id);
          if (idx >= 0) store[idx] = { ...store[idx], title };
        }
        return { retitled: mapping.size };
      },
    },
    { batch: 2, onError: (e) => errors.push(String(e.message)) },
  );
  assert.equal(res.errors, 1, "the throw is counted");
  assert.equal(errors[0], "model 500");
  // The failed first batch loses no data: the records it skipped are still pending, so the
  // remaining rounds pick them up — all 4 end retitled despite the throw.
  assert.equal(res.retitled, 4, "the sweep continued past the failure and finished the rest");
});

test("runRetitleSweep: shouldStop halts between batches and reports stopped", async () => {
  const { runRetitleSweep } = await import("../lib/ltm-title.js");
  const store = backlog(4, "丙");
  let batches = 0;
  const res = await runRetitleSweep(
    {
      listRecords: () => store,
      // answers nothing, so records stay pending and the loop would otherwise run forever
      ask: async () => ((batches += 1), "[]"),
      write: async () => ({ retitled: 0 }),
    },
    { batch: 1, shouldStop: () => batches >= 2 },
  );
  assert.equal(res.stopped, true);
  assert.equal(res.batches, 2, "stops on the second check, not before");
});

test("runRetitleSweep: with nothing to do it makes no model call", async () => {
  const { runRetitleSweep } = await import("../lib/ltm-title.js");
  let called = false;
  const res = await runRetitleSweep(
    { listRecords: () => [{ ...excerptRecord(), title: "短标题" }], ask: async () => ((called = true), "[]"), write: async () => ({}) },
    {},
  );
  assert.equal(called, false, "no model call when nothing needs retitling");
  assert.equal(res.retitled, 0);
});

// --- createRetitleJob: the HTTP job lifecycle ------------------------------

test("createRetitleJob: start() returns BEFORE the sweep runs (no request blocking)", async () => {
  const { createRetitleJob } = await import("../lib/ltm-title.js");
  const store = backlog(3, "丁");
  const queue = [];                       // manual scheduler: we decide when the sweep runs
  let sweepsRan = 0;
  const job = createRetitleJob({
    listRecords: () => store,
    ask: async (prompt) => {
      sweepsRan += 1;
      const ids = [...prompt.matchAll(/\[(ltm-[0-9a-f]+)\]/g)].map((m) => m[1]);
      return JSON.stringify(ids.map((id) => ({ id, title: "改" + id.slice(-2) })));
    },
    write: async (mapping) => {
      for (const [id, title] of mapping) {
        const i = store.findIndex((r) => r.id === id);
        if (i >= 0) store[i] = { ...store[i], title };
      }
      return { retitled: mapping.size };
    },
    defer: (fn) => queue.push(fn),        // capture, do not run yet
  });

  const reply = job.start();
  assert.equal(reply.running, true, "start reports running immediately");
  assert.equal(reply.total, 3, "start reports the full backlog total");
  assert.equal(queue.length, 1, "the sweep was scheduled, not executed inline");
  assert.equal(sweepsRan, 0, "no model call has happened when start() returns");

  queue.shift()();                        // now run the sweep
  await new Promise((r) => setTimeout(r, 20));
  const s = job.status();
  assert.equal(s.running, false);
  assert.equal(s.retitled, 3);
  assert.equal(s.pending, 0, "pending recomputed fresh — no stale 3 left behind");
});

test("createRetitleJob: single-flight — a second start() while running does not spawn a twin", async () => {
  const { createRetitleJob } = await import("../lib/ltm-title.js");
  const store = backlog(2, "戊");
  const queue = [];
  const job = createRetitleJob({
    listRecords: () => store,
    ask: async () => { await new Promise((r) => setTimeout(r, 50)); return "[]"; },
    write: async () => ({ retitled: 0 }),
    defer: (fn) => queue.push(fn),
  });
  job.start();
  const second = job.start();
  assert.equal(second.alreadyRunning, true, "second start is rejected as already-running");
  assert.equal(queue.length, 1, "only one sweep was scheduled");
  queue.shift()();
  await new Promise((r) => setTimeout(r, 120));
});

test("createRetitleJob: stop() halts the sweep and the status says stopped", async () => {
  const { createRetitleJob } = await import("../lib/ltm-title.js");
  const store = backlog(4, "己");
  const queue = [];
  const job = createRetitleJob({
    listRecords: () => store,
    // a real model call takes time; give the stop a window to land mid-sweep
    ask: async () => { await new Promise((r) => setTimeout(r, 30)); return "[]"; },
    write: async () => ({ retitled: 0 }),
    defer: (fn) => queue.push(fn),
    batch: 1,
  });
  job.start();
  queue.shift()();
  await new Promise((r) => setTimeout(r, 10));  // let the first batch start
  job.stop();
  for (let i = 0; i < 40 && job.status().running; i++) await new Promise((r) => setTimeout(r, 10));
  const s = job.status();
  assert.equal(s.running, false);
  assert.equal(s.phase, "stopped", "user stop wins over the stall breaker");
});

test("runRetitleSweep: a model that never retitles stalls out instead of looping forever", async () => {
  const { runRetitleSweep } = await import("../lib/ltm-title.js");
  const store = backlog(3, "庚");
  const res = await runRetitleSweep(
    { listRecords: () => store, ask: async () => "[]", write: async () => ({ retitled: 0 }) },
    { batch: 2 },
  );
  assert.equal(res.stalled, true, "recognised the unproductive loop");
  assert.ok(res.batches <= 4, "stopped after a few rounds, not infinitely (batches=" + res.batches + ")");
  assert.equal(res.retitled, 0);
});

// --- v9-maint fix (2026-11-27): the real "0 retitled / 0 errors" bug ---
//
// A real V4.1-Flash run reported "改了 0 条" with errors:0. Root causes, both fixed in
// index.js `collectStreamTextSafe` and here:
//   1. the model forces thinking and `dsh-llm` defaulted reasoningEffort to "high", so the
//      thinking alone consumed maxTokens and no text came back;
//   2. `collectStreamTextSafe` silently dropped the terminal `finish{reason:{kind:"error"}}`
//      chunk, so a failed call looked like an empty success.
// The sweep must therefore treat "asked but got nothing usable" as a failed batch, keep the
// reason for the UI, and still stop (never loop) — that is what these two tests pin.

test("runRetitleSweep: an empty model answer counts as a failed batch and records why", async () => {
  const { runRetitleSweep } = await import("../lib/ltm-title.js");
  const store = backlog(3, "辛");
  const res = await runRetitleSweep(
    { listRecords: () => store, ask: async () => "", write: async () => ({ retitled: 0 }) },
    { batch: 2 },
  );
  assert.ok(res.errors > 0, "an empty completion must not look like a clean no-op");
  assert.match(res.lastError ?? "", /空/, "the reason is kept for the panel: " + res.lastError);
  assert.equal(res.retitled, 0);
  assert.equal(res.stalled, true, "and it still stops instead of looping");
});

test("runRetitleSweep: a throwing model call records the error message", async () => {
  const { runRetitleSweep } = await import("../lib/ltm-title.js");
  const store = backlog(2, "壬");
  const res = await runRetitleSweep(
    { listRecords: () => store, ask: async () => { throw new Error("llm error: not_signed_in"); }, write: async () => ({ retitled: 0 }) },
    { batch: 2 },
  );
  assert.ok(res.errors > 0);
  assert.match(res.lastError ?? "", /not_signed_in/);
  assert.equal(res.retitled, 0);
});

// --- v9-maint fix #2 (timeout): the abort that hid behind the empty-answer bug ---
//
// After fix #1/#2 the panel stopped lying, and the real failure surfaced: the local
// AbortSignal fired at llmTimeoutMs (then 20s) mid-stream on a reasoning model and killed
// every batch with "Request was aborted". Two protections are pinned here: a transient
// abort is retried once at half the batch size, and a *persistent* abort fails fast instead
// of retrying forever.

test("runRetitleSweep: a transient timeout is retried once and recovers (not counted as an error)", async () => {
  const { runRetitleSweep } = await import("../lib/ltm-title.js");
  const store = backlog(4, "癸");
  let calls = 0;
  const batchSizes = [];
  const res = await runRetitleSweep(
    {
      listRecords: () => store,
      ask: async (prompt) => {
        calls += 1;
        const ids = [...prompt.matchAll(/\[(ltm-[0-9a-f]+)\]/g)].map((m) => m[1]);
        batchSizes.push(ids.length);
        if (calls === 1) throw new Error("llm 调用超时：120000ms 内未完成（实际等了 120010ms）");
        return JSON.stringify(ids.map((id) => ({ id, title: "救回来的标题" + id.slice(-2) })));
      },
      write: async (mapping) => {
        for (const [id, title] of mapping) {
          const idx = store.findIndex((r) => r.id === id);
          if (idx >= 0) store[idx] = { ...store[idx], title };
        }
        return { retitled: mapping.size };
      },
    },
    { batch: 2 },
  );
  assert.equal(res.retitled, 4, "the retry recovered and the rest of the backlog went through");
  assert.equal(res.errors, 0, "a recovered abort must NOT be counted as a failed batch");
  assert.ok(calls >= 4, "the first attempt was retried (calls=" + calls + ")");
  assert.equal(batchSizes[0], 2, "first attempt used the full batch");
  assert.equal(batchSizes[1], 1, "the retry narrowed the batch to recover the abort");
  assert.equal(batchSizes[0] === batchSizes[1], false, "the retry must shrink the batch, not resend it whole");
});

test("runRetitleSweep: a persistent timeout fails fast instead of retrying forever", async () => {
  const { runRetitleSweep } = await import("../lib/ltm-title.js");
  const store = backlog(3, "子");
  let calls = 0;
  const res = await runRetitleSweep(
    {
      listRecords: () => store,
      ask: async () => { calls += 1; throw new Error("llm aborted: Request was aborted"); },
      write: async () => ({ retitled: 0 }),
    },
    { batch: 2 },
  );
  assert.ok(res.errors > 0, "every round that still aborts is counted");
  assert.match(res.lastError ?? "", /abort|超时/i);
  assert.equal(res.retitled, 0);
  // 2 attempts per round (orig + one retry), and the sweep must terminate (stall breaker).
  assert.ok(calls <= 2 * 6, "bounded retries, not an infinite loop (calls=" + calls + ")");
});

test("config guard: llmTimeoutMs default leaves a reasoning model real headroom (>= 60s)", async () => {
  const fs = await import("node:fs/promises");
  const url = new URL("../lib/index.js", import.meta.url);
  const source = await fs.readFile(url, "utf8");
  const m = source.match(/llmTimeoutMs:\s*z\.number\(\)\.default\((\d+)\)/);
  assert.ok(m, "llmTimeoutMs default is still declared in ConfigSchema");
  const ms = Number(m[1]);
  assert.ok(ms >= 60000, "20s aborted every reasoning batch; default must be >= 60s (got " + ms + "ms)");
  assert.ok(
    !/llmTimeoutMs\s*\?\s*config\.llmTimeoutMs\s*:\s*20000/.test(source),
    "the stale 20000 fallback inside collectStreamTextSafe must not come back",
  );
});

test("runRetitleSweep: a stop aborts an in-flight batch quickly (does not wait out the timeout)", async () => {
  const { runRetitleSweep } = await import("../lib/ltm-title.js");
  const store = backlog(3, "丑");
  let stopFlag = false;
  const startedAt = Date.now();
  // The "model" hangs until its signal aborts — exactly what a slow reasoning call does.
  const res = await runRetitleSweep(
    {
      listRecords: () => store,
      ask: (prompt, signal) =>
        new Promise((_, reject) => {
          const t = setTimeout(() => reject(new Error("should have been aborted")), 30000);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
          });
          // Ask to stop ~120ms into the call.
          setTimeout(() => { stopFlag = true; }, 120);
        }),
      write: async () => ({ retitled: 0 }),
    },
    { batch: 3, shouldStop: () => stopFlag },
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 5000, "stop interrupted the in-flight ask instead of waiting 30s (elapsed=" + elapsed + "ms)");
  assert.equal(res.stopped, true, "reported as a user stop");
  assert.equal(res.errors, 0, "a user stop is not a failed batch");
  assert.equal(res.retitled, 0);
});

test("parseTitles: salvages the completed rows when the array is cut off mid-stream", () => {
  // Real failure: a 2600-token budget was eaten by thinking tokens, so the model stopped
  // mid-way through the 2nd title's string. Old code threw the WHOLE batch away (0 rows
  // parsed → "模型输出无法解析" on every batch, 504 records never retitled). We must keep
  // every row that closed before the cut.
  const known = ["ltm-4e86570d2b333674", "ltm-89120841b7774e1d", "ltm-cccccccccccccccc"];
  const cutMidSecond =
    '[{"id":"ltm-4e86570d2b333674","title":"重启后核查清空覆盖"},' +
    '{"id":"ltm-89120841b7774e1d","title":"据ltm-store.js确认LTM仅存';
  const m1 = parseTitles(cutMidSecond, known);
  assert.equal(m1.size, 1, "the 1st (complete) row survives the truncation");
  assert.equal(m1.get("ltm-4e86570d2b333674"), "重启后核查清空覆盖");

  // Truncated after the 2nd row closed: 2 rows survive, the half 3rd is dropped.
  const cutMidThird =
    '[{"id":"ltm-4e86570d2b333674","title":"甲"},' +
    '{"id":"ltm-89120841b7774e1d","title":"乙"},' +
    '{"id":"ltm-cccccccccccccccc","tit';
  const m2 = parseTitles(cutMidThird, known);
  assert.equal(m2.size, 2, "both complete rows survive");
});

test("parseTitles: a still-valid array is unaffected, and pure prose still yields nothing", () => {
  const known = ["ltm-4e86570d2b333674", "ltm-89120841b7774e1d"];
  const full = '[{"id":"ltm-4e86570d2b333674","title":"甲"},{"id":"ltm-89120841b7774e1d","title":"乙"}]';
  assert.equal(parseTitles(full, known).size, 2, "happy path unchanged");
  assert.equal(parseTitles("抱歉，我无法完成这个请求。", known).size, 0, "prose yields nothing");
});

test("collectStreamTextSafe: a max-tokens truncation is reported, not silently returned as text", async () => {
  // DSH's mapStopReason maps stopReason "length" -> { kind: "max-tokens" }. Old code only
  // checked error/aborted, so a truncated stream looked like a clean finish and the partial
  // JSON flowed on to parseTitles (which then found 0 rows). The error must name the cause.
  const src = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../lib/index.js", import.meta.url), "utf8"),
  );
  assert.ok(
    /finish\.kind === "max-tokens"/.test(src),
    "collectStreamTextSafe must recognise finish.kind === 'max-tokens' (the truncation case)",
  );
  assert.ok(
    /maxTokens:\s*2600/.test(src) === false,
    "the hard-coded 2600 budget must be gone (it was eaten by thinking tokens)",
  );
  assert.ok(
    /ltmTitleMaxTokens/.test(src),
    "the retitle budget must come from a configurable ltmTitleMaxTokens",
  );
});

test("runRetitleSweep: a truncated answer still retitles the rows that completed", async () => {
  // End-to-end guard for the 4th root cause: ask() throws on max-tokens truncation but the
  // error carries partialText. The sweep must mine the complete rows instead of counting the
  // whole batch as a failure. Reproduces the real 2600-token cut.
  const { runRetitleSweep } = await import("../lib/ltm-title.js");
  const store = backlog(3, "丑");
  const ids = store.map((r) => r.id);
  const truncated =
    '[{"id":"' + ids[0] + '","title":"第一条好标题"},' +
    '{"id":"' + ids[1] + '","title":"第二条好标';
  let wrote = null;
  const res = await runRetitleSweep(
    {
      listRecords: () => store,
      ask: async () => {
        const e = new Error("llm 输出被 maxTokens 截断：只生成了 60 字就到达上限（输出未完成）");
        e.partialText = truncated;
        throw e;
      },
      write: async (mapping) => {
        wrote = mapping;
        return { retitled: mapping.size };
      },
    },
    { batch: 3, maxBatches: 1 },
  );
  assert.ok(wrote, "the write path ran on the salvaged rows");
  assert.equal(wrote.size, 1, "exactly the 1 complete row was salvaged");
  assert.equal(wrote.get(ids[0]), "第一条好标题");
  assert.equal(res.retitled, 1, "counted as a real retitle, not an error");
  assert.equal(res.errors, 0, "a truncation we salvaged from is not a failed batch");
});

test("v13: 「整理全部记忆」的预算可配（ltmOrganizeMaxTokens），不再写死 1200", async () => {
  // organizeAllWorks used to call the model with a hard-coded `maxTokens: 1200`. A reasoning
  // model burned all 1200 on thinking and answered with nothing, so the dry-run surfaced
  // 「只生成 0 字」. The budget must now come from a configurable field, and the three LTM
  // tuning knobs must be live-editable from the Settings page (LIVE_FIELDS) so a user never
  // has to hand-edit cordis.patch.yml. index.js can't be imported here (its @deepseek-ai/*
  // deps live in app.asar), so — like the retitle-budget guard above — assert on the source.
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");

  assert.ok(
    /ltmOrganizeMaxTokens:\s*z\.number\(\)\.default\(8000\)/.test(src),
    "organize budget must be a configurable field defaulting to 8000",
  );
  assert.ok(
    /maxTokens:\s*config\.ltmOrganizeMaxTokens/.test(src),
    "organizeAllWorks must read config.ltmOrganizeMaxTokens",
  );
  // The old hard-coded 1200 must not come back anywhere near the organize path.
  assert.ok(
    /maxTokens:\s*1200\b/.test(src) === false,
    "the hard-coded maxTokens: 1200 must be gone",
  );
  // All three knobs must be in the LIVE_FIELDS whitelist, or the Settings page can't save them.
  const liveBlock = src.match(/const LIVE_FIELDS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(liveBlock, "LIVE_FIELDS list must exist");
  for (const key of ["ltmTitleBatch", "ltmTitleMaxTokens", "ltmOrganizeMaxTokens"]) {
    assert.ok(
      new RegExp(`"${key}"`).test(liveBlock[1]),
      `${key} must be a live-editable field (listed in LIVE_FIELDS)`,
    );
  }
});

test("v13: 设置页「记忆」栏渲染了三个 LTM 输入项", async () => {
  // The SettingsPage NUM_FIELDS list is what actually puts an input on screen; a live field
  // with no form row is invisible and useless. Guard the client bundle (built from TSX).
  const fs = await import("node:fs");
  const client = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  for (const key of ["ltmOrganizeMaxTokens", "ltmTitleMaxTokens", "ltmTitleBatch"]) {
    assert.ok(
      new RegExp(`key:\\s*"${key}"`).test(client) || client.includes(`"${key}"`),
      `SettingsPage must render a row for ${key}`,
    );
  }
});
