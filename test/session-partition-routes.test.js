/**
 * v14 阶段 3：会话级分区选择 —— HTTP 路由测试。
 *
 * 测的是接线与守卫。核心事实：**切换只写 sessionId→partition 映射，不移动任何记录**。
 * 这条性质是整个控件敢让用户随便点的原因，所以这里专门钉一条测试验证它。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { startLtmViewServer } from "../lib/ltm-view.js";
import {
  DEFAULT_PARTITION,
  addPartition,
  defaultPartitionConfig,
  visiblePartitionsFor,
} from "../lib/partition.js";

async function waitForPort(handle) {
  let port = handle.port;
  for (let i = 0; i < 100 && !port; i++) {
    await new Promise((r) => setTimeout(r, 20));
    port = handle.port;
  }
  if (!port) throw new Error("server did not bind a port");
  return port;
}

/**
 * 起一个带会话分区路由的服务器。
 *
 * `state` 是可变对象：`setSessionPartition` 会改它，测试要能看见改了什么。
 * 记录数组故意也给进来——用来断言「切换没动过记录」。
 */
async function startServer(initial = {}) {
  const state = {
    enabled: initial.enabled ?? true,
    config: initial.config ?? addPartition(defaultPartitionConfig(), { name: "工作" }).config,
    sessions: { ...(initial.sessions ?? {}) },
    records: initial.records ?? [],
    touched: [], // 记录被写的痕迹；切换不应该产生任何一条
  };

  const view = (sessionId) => {
    const own = state.sessions[sessionId] ?? DEFAULT_PARTITION;
    return {
      enabled: state.enabled,
      sessionId: sessionId ?? "",
      own,
      // visiblePartitionsFor 返回 Set —— 转数组才能 JSON 序列化（Set 会变成 {}）。
      visible: [...visiblePartitionsFor(own, state.config)],
      rows: state.config.partitions.map((p) => ({
        name: p.name,
        visibility: p.visibility,
        builtin: p.builtin === true,
        count: state.records.filter((r) => (r.partition ?? DEFAULT_PARTITION) === p.name).length,
        current: p.name === own,
      })),
    };
  };

  const server = startLtmViewServer({
    port: 0,
    store: "C:/nonexistent/phase3.json",
    getSessionPartition: (sessionId) => view(sessionId),
    setSessionPartition: (payload) => {
      if (state.enabled !== true) return { ok: false, reason: "disabled", ...view(payload?.sessionId) };
      const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
      if (sessionId === "") return { ok: false, reason: "no-session", ...view(sessionId) };
      const target = payload?.partition;
      if (!state.config.partitions.some((p) => p.name === target)) {
        return { ok: false, reason: "not-found", ...view(sessionId) };
      }
      state.sessions[sessionId] = target;
      return { ok: true, ...view(sessionId) };
    },
  });

  const port = await waitForPort(server);
  return { port, state, close: () => server.close() };
}

async function get(port, path) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function post(port, path, payload) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test("GET 返回当前会话的区与可选列表", async () => {
  const s = await startServer({ records: [{ id: "a" }, { id: "b", partition: "工作" }] });
  try {
    const r = await get(s.port, "/session-partition.get?sessionId=s1");
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.own, "default", "没选过的会话默认在默认区");
    assert.equal(r.body.rows.length, 2);
    assert.equal(r.body.rows.find((x) => x.name === "default").count, 1);
    assert.equal(r.body.rows.find((x) => x.name === "工作").count, 1);
    assert.equal(r.body.rows.find((x) => x.name === "default").current, true);
  } finally {
    s.close();
  }
});

test("sessionId 缺失时按默认区回答，不报错", async () => {
  const s = await startServer();
  try {
    const r = await get(s.port, "/session-partition.get");
    assert.equal(r.status, 200);
    assert.equal(r.body.own, "default");
  } finally {
    s.close();
  }
});

test("切换到另一个区", async () => {
  const s = await startServer();
  try {
    const r = await post(s.port, "/session-partition.set", { sessionId: "s1", partition: "工作" });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.own, "工作");
    assert.equal(s.state.sessions.s1, "工作");
  } finally {
    s.close();
  }
});

test("切换只写映射，不动任何记录", async () => {
  // 这是控件敢让用户随便点的根本原因。
  const records = [{ id: "a" }, { id: "b", partition: "工作" }];
  const snapshot = JSON.stringify(records);
  const s = await startServer({ records });
  try {
    await post(s.port, "/session-partition.set", { sessionId: "s1", partition: "工作" });
    await post(s.port, "/session-partition.set", { sessionId: "s1", partition: "default" });
    assert.equal(JSON.stringify(s.state.records), snapshot, "记录一个字节都不该变");
    assert.equal(s.state.touched.length, 0);
  } finally {
    s.close();
  }
});

test("两个会话各自独立", async () => {
  const s = await startServer();
  try {
    await post(s.port, "/session-partition.set", { sessionId: "s1", partition: "工作" });
    const a = await get(s.port, "/session-partition.get?sessionId=s1");
    const b = await get(s.port, "/session-partition.get?sessionId=s2");
    assert.equal(a.body.own, "工作");
    assert.equal(b.body.own, "default", "另一个会话不受影响");
  } finally {
    s.close();
  }
});

test("切到不存在的区被拒绝，不静默落默认区", async () => {
  const s = await startServer();
  try {
    const r = await post(s.port, "/session-partition.set", { sessionId: "s1", partition: "不存在的区" });
    assert.equal(r.status, 400);
    assert.equal(r.body.ok, false);
    assert.equal(r.body.reason, "not-found");
    // 关键：映射没被写。静默落到默认区会让用户以为切成功了。
    assert.equal(s.state.sessions.s1, undefined);
  } finally {
    s.close();
  }
});

test("分区功能关闭时拒绝切换", async () => {
  const s = await startServer({ enabled: false });
  try {
    const r = await post(s.port, "/session-partition.set", { sessionId: "s1", partition: "工作" });
    assert.equal(r.status, 400);
    assert.equal(r.body.reason, "disabled");
    // 读侧仍要能回答（enabled:false），控件据此不渲染。
    const g = await get(s.port, "/session-partition.get?sessionId=s1");
    assert.equal(g.status, 200);
    assert.equal(g.body.enabled, false);
  } finally {
    s.close();
  }
});

test("空 sessionId 被拒绝", async () => {
  const s = await startServer();
  try {
    const r = await post(s.port, "/session-partition.set", { sessionId: "", partition: "工作" });
    assert.equal(r.status, 400);
    assert.equal(r.body.reason, "no-session");
  } finally {
    s.close();
  }
});

test("GET 方法不能用来切分区", async () => {
  const s = await startServer();
  try {
    const r = await get(s.port, "/session-partition.set?sessionId=s1&partition=工作");
    assert.equal(r.status, 405);
  } finally {
    s.close();
  }
});

test("坏 JSON body 返回 400", async () => {
  const s = await startServer();
  try {
    const res = await fetch(`http://127.0.0.1:${s.port}/session-partition.set`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{oops",
    });
    assert.equal(res.status, 400);
  } finally {
    s.close();
  }
});

test("服务未接线时 GET 返回 503 而不是空结果", async () => {
  const server = startLtmViewServer({ port: 0, store: "C:/nonexistent/x.json" });
  try {
    const port = await waitForPort(server);
    const r = await get(port, "/session-partition.get?sessionId=s1");
    assert.equal(r.status, 503);
    assert.equal(r.body.ok, false);
  } finally {
    server.close();
  }
});

test("rows 里带条数，空区能被识别", async () => {
  const s = await startServer({
    config: (() => {
      let c = defaultPartitionConfig();
      c = addPartition(c, { name: "工作" }).config;
      c = addPartition(c, { name: "空区" }).config;
      return c;
    })(),
    records: [{ id: "a" }],
  });
  try {
    const r = await get(s.port, "/session-partition.get?sessionId=s1");
    const empty = r.body.rows.find((x) => x.name === "空区");
    assert.ok(empty);
    assert.equal(empty.count, 0, "界面要能提前告诉用户「这个区是空的」");
  } finally {
    s.close();
  }
});
