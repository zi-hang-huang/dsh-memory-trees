/**
 * Tests for lib/ltm-view.js — recall preview pure function + the local view server's
 * /recall and / endpoints. No host imports: buildRecallPreview reads a JSON file off
 * disk, the server listens on an ephemeral port and is hit with fetch.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildRecallPreview, buildLtmView, startLtmViewServer } from "../lib/ltm-view.js";
import { readSelfState, selfView, writeSelfOverride, resetSelfOverride } from "../lib/self-store.js";

/** Write a temp dsh_memory.json in the store shape and return its path. */
function tempStore(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mem-view-"));
  const file = path.join(dir, "dsh_memory.json");
  const table = {};
  for (const r of records) table[r.id] = r;
  fs.writeFileSync(file, JSON.stringify({ unit: "x", global: {}, tables: { records: table } }), "utf8");
  return file;
}

function rec(id, over = {}) {
  return {
    id,
    zone: "recall",
    kind: "decision",
    title: "t",
    body: "b",
    weight: 0.8,
    pinned: false,
    rev: 1,
    born: 1,
    archived: false,
    firstSeenTurn: 1,
    hits: 1,
    ...over,
  };
}

test("buildRecallPreview: empty query returns empty, ok=true", () => {
  const store = tempStore([rec("a", { title: "专利答复", body: "专利预审答复的打法" })]);
  const p = buildRecallPreview("", store);
  assert.equal(p.ok, true);
  assert.equal(p.count, 0);
  assert.deepEqual(p.hits, []);
});

test("buildRecallPreview: matching query returns hits with work/kind", () => {
  const store = tempStore([
    rec("a", { title: "专利预审答复", body: "预审答复的核心打法", work: "work:专利" }),
    rec("b", { title: "无关记录", body: "完全不相干的内容" }),
  ]);
  const p = buildRecallPreview("预审答复", store);
  assert.equal(p.ok, true);
  assert.ok(p.count >= 1, `expected >=1 hit, got ${p.count}`);
  assert.equal(p.hits[0].title, "专利预审答复");
  assert.equal(p.hits[0].work, "work:专利");
  assert.equal(p.hits[0].kind, "decision");
});

test("buildRecallPreview: noise query recalls nothing", () => {
  const store = tempStore([rec("a", { title: "专利预审答复", body: "预审答复的核心打法" })]);
  const p = buildRecallPreview("量子纠缠超导", store);
  assert.equal(p.ok, true);
  assert.equal(p.count, 0);
});

test("buildRecallPreview: missing store file → ok=false with error", () => {
  const p = buildRecallPreview("x", path.join(os.tmpdir(), "definitely-not-here-xyz.json"));
  assert.equal(p.ok, false);
  assert.match(p.error, /读存储失败/);
});

test("buildLtmView: groups members and reports pivot summary", () => {
  const store = tempStore([
    rec("a", { work: "work:x", title: "m1" }),
    rec("b", { work: "work:x", title: "m2" }),
    rec("p", { work: "work:x", kind: "work-summary", title: "x", body: "这是 x 的摘要" }),
  ]);
  const v = buildLtmView(store);
  const x = v.works.find((w) => w.name === "work:x");
  assert.ok(x);
  assert.equal(x.count, 2); // work-summary excluded from members
  assert.equal(x.pivotSummary, "这是 x 的摘要");
  assert.equal(x.members.length, 2);
});

// --- v13: full body carried to the page + /record lazy fetch ---------------

test("buildLtmView: members carry id + FULL body (not sliced to the 80-char summary)", () => {
  const longBody = "长".repeat(1300);
  const store = tempStore([rec("a", { work: "work:x", title: "一条很长的记录", body: longBody })]);
  const v = buildLtmView(store);
  const m = v.works.find((w) => w.name === "work:x").members[0];
  assert.equal(m.id, "a");
  assert.equal(m.body, longBody, "full body is shipped, not the 80-char preview");
});

test("buildLtmView: pivotBody is the unsliced work-summary body", () => {
  const body = "节".repeat(240);
  const store = tempStore([
    rec("a", { work: "work:x", title: "m1" }),
    rec("p", { work: "work:x", kind: "work-summary", title: "x", body }),
  ]);
  const w = buildLtmView(store).works.find((x) => x.name === "work:x");
  assert.equal(w.pivotSummary.length, 80, "preview still capped");
  assert.equal(w.pivotBody, body, "full pivot body available for expansion");
});

test("readRecord: returns the full body by id; null for id of a work-summary or missing", async () => {
  const { readRecord } = await import("../lib/ltm-view.js");
  const body = "正文".repeat(500);
  const store = tempStore([rec("a", { title: "t", body, work: "w" })]);
  const got = readRecord("a", store);
  assert.equal(got.ok, true);
  assert.equal(got.body, body);
  assert.equal(readRecord("nope", store), null);
  assert.equal(readRecord("", store), null);
});

test("server: GET /record?id= returns full body; 404 for unknown", async () => {
  const body = "记".repeat(900);
  const store = tempStore([rec("a", { title: "t", body, work: "w" })]);
  const handle = startLtmViewServer({ port: 0, store });
  let port = handle.port;
  for (let i = 0; i < 50 && !port; i++) {
    await new Promise((r) => setTimeout(r, 20));
    port = handle.port;
  }
  try {
    const ok = await fetch(`http://127.0.0.1:${port}/record?id=a`);
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).body, body);

    const miss = await fetch(`http://127.0.0.1:${port}/record?id=ghost`);
    assert.equal(miss.status, 404);
  } finally {
    handle.close();
  }
});

test("server: GET /recall?q= returns JSON preview; GET / serves HTML", async () => {  const store = tempStore([rec("a", { title: "专利预审答复", body: "预审答复的核心打法与实操要点", work: "work:专利" })]);
  const handle = startLtmViewServer({ port: 0, store });
  assert.ok(handle, "server should start");
  // listen() is async; wait until the ephemeral port is assigned.
  let port = handle.port;
  for (let i = 0; i < 50 && !port; i++) {
    await new Promise((r) => setTimeout(r, 20));
    port = handle.port;
  }
  assert.ok(port && port > 0, `expected a bound port, got ${port}`);
  try {
    const r1 = await fetch(`http://127.0.0.1:${port}/recall?q=${encodeURIComponent("预审答复")}`);
    assert.equal(r1.status, 200);
    const body = await r1.json();
    assert.equal(body.ok, true);
    assert.ok(body.count >= 1);

    const r2 = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(r2.status, 200);
    const html = await r2.text();
    assert.match(html, /召回预览/);
  } finally {
    handle.close();
  }
});

// ---------------------------------------------------------------------------
// v12: self-tree (自我认知) routes.
// ---------------------------------------------------------------------------

/** Start a server wired to a temp self-store file; resolve once the port binds. */
async function startSelfServer(file) {
  const store = tempStore([rec("a")]);
  const handle = startLtmViewServer({
    port: 0,
    store,
    getSelf: () => selfView(readSelfState(file)),
    updateSelf: (nodes, rev) => selfView(writeSelfOverride(nodes, rev, file)),
    resetSelf: () => selfView(resetSelfOverride(file)),
  });
  let port = handle.port;
  for (let i = 0; i < 50 && !port; i++) {
    await new Promise((r) => setTimeout(r, 20));
    port = handle.port;
  }
  assert.ok(port && port > 0, `expected a bound port, got ${port}`);
  return { handle, base: `http://127.0.0.1:${port}` };
}

/** A path in a fresh temp dir (not created yet). */
function tempSelfFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-self-route-"));
  return path.join(dir, "dsh_memory_self.json");
}

test("server: GET /self.get → defaults, exists=false, kinds present", async () => {
  const file = tempSelfFile();
  const { handle, base } = await startSelfServer(file);
  try {
    const r = await fetch(`${base}/self.get`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.exists, false);
    assert.equal(body.revision, 0);
    assert.equal(body.nodes.length, 4);
    assert.ok(body.kinds.includes("identity"));
  } finally {
    handle.close();
  }
});

test("server: POST /self.update persists and GET reflects it", async () => {
  const file = tempSelfFile();
  const { handle, base } = await startSelfServer(file);
  try {
    const upd = await fetch(`${base}/self.update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        nodes: [
          { id: "self-identity", title: "身份", body: "新身份描述" },
          { title: "自定义约定", body: "永远先备份" },
        ],
      }),
    });
    assert.equal(upd.status, 200);
    const ub = await upd.json();
    assert.equal(ub.ok, true);
    assert.equal(ub.revision, 1);
    assert.equal(ub.nodes.length, 2);

    const got = await (await fetch(`${base}/self.get`)).json();
    assert.equal(got.exists, true);
    assert.equal(got.nodes[0].body, "新身份描述");
    assert.equal(got.nodes[1].title, "自定义约定");
  } finally {
    handle.close();
  }
});

test("server: POST /self.update with a stale revision → 409", async () => {
  const file = tempSelfFile();
  const { handle, base } = await startSelfServer(file);
  try {
    await fetch(`${base}/self.update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nodes: [{ title: "身份", body: "v1" }] }),
    }); // revision 1
    const stale = await fetch(`${base}/self.update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nodes: [{ title: "身份", body: "v2" }], expectedRevision: 7 }),
    });
    assert.equal(stale.status, 409);
    const sb = await stale.json();
    assert.equal(sb.ok, false);
  } finally {
    handle.close();
  }
});

test("server: POST /self.update with empty nodes → 400 (not 500)", async () => {
  const file = tempSelfFile();
  const { handle, base } = await startSelfServer(file);
  try {
    const r = await fetch(`${base}/self.update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nodes: [] }),
    });
    assert.equal(r.status, 400);
    const b = await r.json();
    assert.equal(b.ok, false);
    assert.match(b.reason, /至少/);
  } finally {
    handle.close();
  }
});

test("server: POST /self.reset → 4 default nodes", async () => {
  const file = tempSelfFile();
  const { handle, base } = await startSelfServer(file);
  try {
    await fetch(`${base}/self.update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nodes: [{ title: "只剩一条", body: "x" }] }),
    });
    const r = await fetch(`${base}/self.reset`, { method: "POST" });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.ok, true);
    assert.equal(b.nodes.length, 4);
    assert.deepEqual(b.nodes.map((n) => n.title), ["身份", "取舍", "边界", "长期约定"]);
  } finally {
    handle.close();
  }
});

test("server: GET /self.get with no self store wired → 503", async () => {
  const store = tempStore([rec("a")]);
  const handle = startLtmViewServer({ port: 0, store });
  let port = handle.port;
  for (let i = 0; i < 50 && !port; i++) {
    await new Promise((r) => setTimeout(r, 20));
    port = handle.port;
  }
  try {
    const r = await fetch(`http://127.0.0.1:${port}/self.get`);
    assert.equal(r.status, 503);
    const b = await r.json();
    assert.equal(b.ok, false);
  } finally {
    handle.close();
  }
});

// ── v16: 每个记忆区一页 ─────────────────────────────────────────────────────
// 这些用例把「页面按区收窄」的口径钉死，重点是两条容易出错的事实：
//   1) 记录上没写 partition 字段 ⇒ 属于默认区（老记忆不能被默认区页漏掉）；
//   2) 指定了一个配置里不存在的区 ⇒ 空结果 + known:false，页面据此报警而不是静默显示 0 条。

const PCFG = {
  version: 1,
  active: "default",
  partitions: [
    { name: "default", visibility: "public", builtin: true },
    { name: "工作", visibility: "public" },
    { name: "小空间", visibility: "private" },
  ],
};

test("buildLtmView: 不传 partition ⇒ 全库视图，与旧行为一致", () => {
  const store = tempStore([
    rec("a", { title: "默认区记录" }),
    rec("b", { title: "工作区记录", partition: "工作" }),
    rec("c", { title: "私区记录", partition: "小空间" }),
  ]);
  const v = buildLtmView(store, { partitionConfig: PCFG });
  assert.equal(v.counts.total, 3, "全库应包含全部三个区的记录");
  assert.equal(v.partition.scope, null, "未指定区时 scope 为 null");
  assert.equal(v.partition.list.length, 3);
});

test("buildLtmView: 按区收窄 —— 默认区包含所有没写 partition 的老记录", () => {
  const store = tempStore([
    rec("a", { title: "老记录（无 partition 字段）" }),
    rec("b", { title: "空串 partition", partition: "  " }),
    rec("c", { title: "工作区记录", partition: "工作" }),
  ]);
  const v = buildLtmView(store, { partition: "default", partitionConfig: PCFG });
  assert.equal(v.counts.total, 2, "无字段 + 空串都应归入默认区");
  assert.equal(v.partition.scope, "default");
  assert.equal(v.partition.known, true);
  assert.equal(v.partition.entry.visibility, "public");
  assert.ok(
    v.works.every((w) => w.members.every((m) => m.id !== "c")),
    "工作区的记录不能出现在默认区页",
  );
});

test("buildLtmView: 按区收窄 —— 私有区只看得到自己的记录", () => {
  const store = tempStore([
    rec("a", { title: "默认区记录" }),
    rec("c", { title: "私区记录", partition: "小空间" }),
  ]);
  const v = buildLtmView(store, { partition: "小空间", partitionConfig: PCFG });
  assert.equal(v.counts.total, 1);
  assert.equal(v.partition.entry.visibility, "private");
  assert.equal(v.works[0].members[0].id, "c");
});

test("buildLtmView: 标签栏每区的条数按全库统计，不受当前 scope 影响", () => {
  const store = tempStore([
    rec("a", {}),
    rec("b", {}),
    rec("c", { partition: "工作" }),
  ]);
  const v = buildLtmView(store, { partition: "工作", partitionConfig: PCFG });
  assert.equal(v.counts.total, 1, "当前页只有工作区的 1 条");
  assert.equal(v.partition.allTotal, 3, "但标签栏要显示全库总数");
  const def = v.partition.list.find((p) => p.name === "default");
  const work = v.partition.list.find((p) => p.name === "工作");
  assert.equal(def.count, 2, "默认区标签显示 2（全库统计，不是当前页）");
  assert.equal(work.count, 1);
});

test("buildLtmView: 未知区 ⇒ 空结果且 known:false（页面要报警，不能静默 0 条）", () => {
  const store = tempStore([rec("a", {})]);
  const v = buildLtmView(store, { partition: "查无此区", partitionConfig: PCFG });
  assert.equal(v.counts.total, 0);
  assert.equal(v.partition.known, false);
  assert.equal(v.partition.entry, null);
  assert.equal(v.partition.scope, "查无此区");
});

test("buildLtmView: 记录上有配置里不存在的区名 ⇒ 列为孤儿区", () => {
  const store = tempStore([rec("a", { partition: "已删掉的区" })]);
  const v = buildLtmView(store, { partitionConfig: PCFG });
  assert.deepEqual(v.partition.orphans, ["已删掉的区"]);
});

test("server: GET /data.json?partition= 只返回该区的记录", async () => {
  const store = tempStore([
    rec("a", { title: "默认区" }),
    rec("b", { title: "工作区", partition: "工作" }),
  ]);
  const cfgFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mem-pcfg-")), "p.json");
  fs.writeFileSync(cfgFile, JSON.stringify(PCFG), "utf8");
  const handle = startLtmViewServer({ port: 0, store, partitionConfigFile: cfgFile });
  let port = handle.port;
  for (let i = 0; i < 50 && !port; i++) {
    await new Promise((r) => setTimeout(r, 20));
    port = handle.port;
  }
  try {
    const all = await (await fetch(`http://127.0.0.1:${port}/data.json`)).json();
    assert.equal(all.counts.total, 2, "不带参数 ⇒ 全库");
    assert.equal(all.partition.scope, null);

    const work = await (await fetch(`http://127.0.0.1:${port}/data.json?partition=%E5%B7%A5%E4%BD%9C`)).json();
    assert.equal(work.counts.total, 1, "带 partition=工作 ⇒ 只有 1 条");
    assert.equal(work.partition.scope, "工作");
    assert.equal(work.partition.entry.visibility, "public");

    const dflt = await (await fetch(`http://127.0.0.1:${port}/data.json?partition=default`)).json();
    assert.equal(dflt.counts.total, 1, "默认区只有那条没写 partition 的");
  } finally {
    handle.close();
  }
});

test("server: 带 ?partition= 的深链也要返回页面 HTML（不能 404 白屏）", async () => {
  // 回归：根路由曾只判 url === "/"，于是 /?partition=xxx 落进 404，
  // 而标签栏切换正是靠这个地址，导致点标签直接白屏。
  const store = tempStore([rec("a", {})]);
  const handle = startLtmViewServer({ port: 0, store });
  let port = handle.port;
  for (let i = 0; i < 50 && !port; i++) {
    await new Promise((r) => setTimeout(r, 20));
    port = handle.port;
  }
  try {
    const r = await fetch(`http://127.0.0.1:${port}/?partition=default`);
    assert.equal(r.status, 200, "带查询串的首页必须是 200");
    const html = await r.text();
    assert.match(html, /id="ptabs"/, "返回的应是带标签栏的页面，而不是 not found");
    assert.ok(!/^not found$/.test(html.trim()));
  } finally {
    handle.close();
  }
});
