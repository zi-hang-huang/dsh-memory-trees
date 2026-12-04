/**
 * v17: tests for the batched whole-store organize job.
 *
 * The defects this file is meant to catch are lifecycle ones, not arithmetic ones — the same
 * class of bug that a pure-function test misses and an e2e pass only sometimes catches:
 *   - start() must return BEFORE the run (or the POST hangs for minutes),
 *   - a stop must actually stop and keep the batches already analysed,
 *   - a failed batch must not silently read as "nothing to merge",
 *   - and the canonical names from earlier batches must be handed to later batches, or a
 *     batched run is NOT equivalent to the old single-shot pass.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createOrganizeJob, buildMergePlan, chunkWorks } from "../lib/organize-job.js";

/** A manual defer queue, so "start returned before the run" is observable. */
function manualDefer() {
  const queue = [];
  return { queue, defer: (fn) => queue.push(fn), flush: async () => { while (queue.length) await queue.shift()(); } };
}

function works(n) {
  return Array.from({ length: n }, (_, i) => ({ work: `work:g${i}`, samples: [{ title: `t${i}`, body: "b" }], count: i + 1 }));
}

/** Build a job wired to a fake model that names every key in its batch. */
function makeJob(opts = {}) {
  const md = manualDefer();
  const prompts = [];
  const job = createOrganizeJob({
    listWorks: opts.listWorks ?? (() => works(5)),
    batchSize: opts.batchSize ?? 2,
    defer: md.defer,
    ask: async (prompt) => {
      prompts.push(prompt);
      if (opts.ask) return opts.ask(prompt, prompts.length);
      return "[]";
    },
    parse: opts.parse ?? ((raw, keys) => {
      const m = new Map();
      for (const k of keys) m.set(k, `名字${k.replace(/^work:/, "")}`);
      return m;
    }),
    buildPrompt: ({ works: keys, canonicalNames }) =>
      `KEYS:${keys.join(",")}|CANON:${(canonicalNames ?? []).join(",")}`,
    onError: opts.onError,
  });
  return { job, md, prompts };
}

test("chunkWorks 按组大小降序切批，且不丢组", () => {
  const list = works(5); // count 1..5
  const batches = chunkWorks(list, 2);
  assert.equal(batches.length, 3);
  // 最大组（g4, count 5）必须排在第一
  assert.equal(batches[0][0], "work:g4");
  const flat = batches.flat();
  assert.equal(flat.length, 5);
  assert.deepEqual([...flat].sort(), list.map((w) => w.work).sort());
});

test("chunkWorks 边界：batchSize 非法时回落到 40", () => {
  assert.equal(chunkWorks(works(50), 0).length, 2);
  assert.equal(chunkWorks(works(50), NaN).length, 2);
});

test("buildMergePlan：>=2 组合并要列出，单组改名要列出，无变化不列", () => {
  const plan = buildMergePlan(
    new Map([
      ["work:a", "同一个活"],
      ["work:b", "同一个活"],
      ["work:c", "改了个名"],
      ["work:d", "d"], // 单组且名字没变 ⇒ 不该出现
    ]),
  );
  const byTo = new Map(plan.map((p) => [p.to, p.from]));
  assert.deepEqual(byTo.get("同一个活"), ["work:a", "work:b"]);
  assert.deepEqual(byTo.get("改了个名"), ["work:c"]);
  assert.equal(byTo.has("d"), false);
});

test("start() 必须在跑之前就返回（否则 POST 会挂几分钟）", async () => {
  const { job, md } = makeJob({ listWorks: () => works(4), batchSize: 2 });
  const reply = job.start();
  assert.equal(reply.running, true);
  assert.equal(reply.totalBatches, 2);
  assert.equal(reply.batches, 0, "返回时一批都还没跑");
  // 队列里应恰好有 1 个待执行的 run
  assert.equal(md.queue.length, 1);
  await md.flush();
});

test("跑完后 plan 覆盖全部组（跨批累积），且进度是 批/总批", async () => {
  const { job, md } = makeJob({ listWorks: () => works(6), batchSize: 2 });
  job.start();
  await md.flush();
  const s = job.status();
  assert.equal(s.running, false);
  assert.equal(s.phase, "done");
  assert.equal(s.batches, 3, "6 组 / 每批 2 = 3 批");
  assert.equal(s.totalBatches, 3);
  assert.equal(s.analysed, 6, "三批合计分析了 6 组");
  // 6 个组各自不同名 ⇒ 全是单组改名，6 条 plan
  assert.equal(s.plan.length, 6);
  assert.equal(Object.keys(s.mapping).length, 6);
});

test("跨批规范名对齐：后一批必须收到前一批定下的名字", async () => {
  // 第 1 批把两个组都叫「同一件事」；第 2 批的提示里必须出现这个名字。
  const { job, md, prompts } = makeJob({
    listWorks: () => works(4),
    batchSize: 2,
    parse: (raw, keys) => {
      const m = new Map();
      // 第一批：两组同名（制造一个规范名）；第二批：沿用提示里给的名字
      const canon = keys.length && keys[0] === "work:g3" ? "另一件事" : "同一件事";
      for (const k of keys) m.set(k, canon);
      return m;
    },
  });
  job.start();
  await md.flush();
  const s = job.status();
  // 第 1 批（g3,g2）→「另一件事」；第 2 批（g1,g0）→「同一件事」
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /CANON:$/); // 第一批没有历史规范名
  assert.match(prompts[1], /CANON:另一件事/, "第二批必须收到第一批的规范名");
  assert.equal(s.phase, "done");
  assert.equal(s.plan.length, 2, "两组合并 + 两组合并 = 2 条 plan");
});

test("中止：当前批之后不再跑，已分析的批次保留", async () => {
  let callCount = 0;
  const md = manualDefer();
  const job = createOrganizeJob({
    listWorks: () => works(6),
    batchSize: 2,
    defer: md.defer,
    ask: async () => {
      callCount += 1;
      if (callCount === 1) job.stop(); // 第 1 批跑完就喊停
      return "[]";
    },
    parse: (raw, keys) => new Map(keys.map((k) => [k, `n${k}`])),
    buildPrompt: () => "p",
  });
  job.start();
  await md.flush();
  const s = job.status();
  assert.equal(s.phase, "stopped");
  assert.equal(s.batches, 1, "只跑了第 1 批");
  assert.equal(s.analysed, 2, "第 1 批的 2 组必须保留");
});

test("某批失败：计 errors 并留原因，但其余批继续", async () => {
  const errors = [];
  let n = 0;
  const { job, md } = makeJob({
    listWorks: () => works(4),
    batchSize: 2,
    ask: async () => {
      n += 1;
      if (n === 1) throw new Error("模型超时");
      return "[]";
    },
    onError: (e) => errors.push(String(e.message)),
  });
  job.start();
  await md.flush();
  const s = job.status();
  assert.equal(s.phase, "done", "有一批成功就算 done");
  assert.equal(s.errors, 1);
  assert.match(s.lastError, /超时/);
  assert.equal(s.analysed, 2, "失败批不计入 analysed，成功批照常计");
  assert.equal(errors.length, 1);
});

test("全部批都失败 ⇒ phase=error，不能伪装成「没有可合并的」", async () => {
  const { job, md } = makeJob({
    listWorks: () => works(4),
    batchSize: 2,
    ask: async () => { throw new Error("全挂了"); },
    onError: () => {},
  });
  job.start();
  await md.flush();
  const s = job.status();
  assert.equal(s.phase, "error");
  assert.equal(s.errors, 2);
  assert.equal(s.plan.length, 0);
});

test("少于 2 个组 ⇒ 不开跑，直接 done 并说明原因", () => {
  const { job, md } = makeJob({ listWorks: () => works(1) });
  const reply = job.start();
  assert.equal(reply.running, false);
  assert.match(String(reply.reason), /fewer than 2/);
  assert.equal(md.queue.length, 0, "不该排队去跑");
});

test("重复 start：正在跑时返回 alreadyRunning，不重开一个", async () => {
  const { job, md } = makeJob({ listWorks: () => works(4), batchSize: 2 });
  job.start();
  const second = job.start();
  assert.equal(second.alreadyRunning, true);
  assert.equal(md.queue.length, 1, "只排了一个 run");
  await md.flush();
});

test("idle 状态也报出总组数（页面要显示「共 N 个分组」）", () => {
  const { job } = makeJob({ listWorks: () => works(7) });
  const s = job.status();
  assert.equal(s.phase, "idle");
  assert.equal(s.running, false);
  assert.equal(s.totalWorks, 7);
  assert.deepEqual(s.plan, []);
});

test("listWorks 抛错时不把整个 job 带崩", () => {
  const { job } = makeJob({ listWorks: () => { throw new Error("store 挂了"); } });
  const s = job.status();
  assert.equal(s.ok, true);
  assert.equal(s.totalWorks, 0);
});
