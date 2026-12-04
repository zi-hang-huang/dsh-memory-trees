/**
 * v14 阶段 2：分区管理 HTTP 路由测试。
 *
 * 纯逻辑层已经在 `partition-manage.test.js` 里钉住了。这里测的是**接线**：
 * 路由存不存在、POST 才允许写、守卫拒绝时返回 400 而不是 500、
 * 以及最关键的——删除有记录的分区时**记录真的被搬走了**。
 *
 * 最后那条是这个文件存在的理由：只删配置不搬记录，那些记录的 partition
 * 就指向一个不存在的区，变成孤儿、谁也召不回。这个 bug 在纯函数层是看不见的，
 * 因为纯函数只管配置、不管记录。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { startLtmViewServer } from "../lib/ltm-view.js";
import {
  DEFAULT_PARTITION,
  addPartition,
  defaultPartitionConfig,
  partitionSummaries,
  removePartition,
} from "../lib/partition.js";

/**
 * 起一个只带分区路由的服务器，返回 { port, close, setRecords }。
 *
 * `records` 用可变数组模拟 store：`updatePartitions` 的删除逻辑会读它、
 * 也要能改它（搬迁），所以这里给一个真的会变的对象。
 */
async function startServer(initial = {}) {
  const state = {
    records: initial.records ?? [],
    config: initial.config ?? defaultPartitionConfig(),
    enabled: initial.enabled ?? false,
  };

  const server = startLtmViewServer({
    port: 0,
    store: "C:/nonexistent/does-not-matter.json",
    getPartitions: () => ({
      enabled: state.enabled,
      config: state.config,
      rows: partitionSummaries(state.config, state.records),
    }),
    updatePartitions: async (payload) => {
      const op = payload?.op;
      if (op === "add") {
        const out = addPartition(state.config, { name: payload.name, visibility: payload.visibility });
        if (out.ok) state.config = out.config;
        return { ...out, rows: partitionSummaries(state.config, state.records) };
      }
      if (op === "remove") {
        const count = state.records.filter(
          (r) => (r.partition ?? DEFAULT_PARTITION) === payload.target,
        ).length;
        const out = removePartition(state.config, payload.target, {
          recordCount: count,
          migrateTo: payload.migrateTo,
        });
        if (!out.ok) return { ...out, rows: partitionSummaries(state.config, state.records) };
        // 只有配置允许删了才搬记录——和 index.js 里的顺序一致。
        if (count > 0) {
          const to = payload.migrateTo ?? DEFAULT_PARTITION;
          for (const r of state.records) {
            if ((r.partition ?? DEFAULT_PARTITION) === payload.target) {
              r.partition = to === DEFAULT_PARTITION ? null : to;
            }
          }
        }
        state.config = out.config;
        return { ...out, rows: partitionSummaries(state.config, state.records) };
      }
      return { ok: false, reason: "unknown-op", rows: partitionSummaries(state.config, state.records) };
    },
  });

  // listen() 是异步的：port 0 时 getter 在 listening 事件前读到的是 0。
  // 必须轮询到真的拿到端口，否则 fetch 会打到 0 端口上直接挂住。
  const port = await waitForPort(server);
  return {
    port,
    state,
    // 注意：handle.close() 不返回 Promise（内部只是调 server.close()），
    // 用 new Promise(r => close(r)) 会永久挂住。这里直接同步调用。
    close: () => server.close(),
  };
}

async function waitForPort(handle) {
  let port = handle.port;
  for (let i = 0; i < 100 && !port; i++) {
    await new Promise((r) => setTimeout(r, 20));
    port = handle.port;
  }
  if (!port) throw new Error("server did not bind a port");
  return port;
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

test("GET /partitions.get 返回 enabled + rows", async () => {
  const s = await startServer({
    records: [{ id: "a" }, { id: "b", partition: "工作" }],
    config: addPartition(defaultPartitionConfig(), { name: "工作" }).config,
  });
  try {
    const r = await get(s.port, "/partitions.get");
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.enabled, false);
    assert.ok(Array.isArray(r.body.rows));
    const def = r.body.rows.find((x) => x.name === DEFAULT_PARTITION);
    const work = r.body.rows.find((x) => x.name === "工作");
    assert.equal(def.count, 1, "缺 partition 的记录算默认区");
    assert.equal(work.count, 1);
  } finally {
    s.close();
  }
});

test("GET /partitions.get 在服务未接线时返回 503 而不是空列表", async () => {
  // 空列表会被误读成「没有任何分区」——那是个完全不同的事实。
  const server = startLtmViewServer({ port: 0, store: "C:/nonexistent/x.json" });
  try {
    const port = await waitForPort(server);
    const r = await get(port, "/partitions.get");
    assert.equal(r.status, 503);
    assert.equal(r.body.ok, false);
  } finally {
    server.close();
  }
});

test("POST /partitions.update 新建分区", async () => {
  const s = await startServer();
  try {
    const r = await post(s.port, "/partitions.update", { op: "add", name: "论文", visibility: "private" });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    const added = r.body.rows.find((x) => x.name === "论文");
    assert.ok(added);
    assert.equal(added.visibility, "private");
  } finally {
    s.close();
  }
});

test("POST /partitions.update 重名返回 400 且带 reason", async () => {
  const s = await startServer({
    config: addPartition(defaultPartitionConfig(), { name: "工作" }).config,
  });
  try {
    const r = await post(s.port, "/partitions.update", { op: "add", name: "工作" });
    assert.equal(r.status, 400, "守卫拒绝是 400 不是 500——没坏，只是不允许");
    assert.equal(r.body.ok, false);
    assert.equal(r.body.reason, "duplicate");
  } finally {
    s.close();
  }
});

test("GET 方法不能用来改分区", async () => {
  const s = await startServer();
  try {
    const r = await get(s.port, "/partitions.update?op=add&name=x");
    assert.equal(r.status, 405);
  } finally {
    s.close();
  }
});

test("删空区成功", async () => {
  const s = await startServer({
    config: addPartition(defaultPartitionConfig(), { name: "空区" }).config,
  });
  try {
    const r = await post(s.port, "/partitions.update", { op: "remove", target: "空区" });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.ok(!r.body.rows.some((x) => x.name === "空区"));
  } finally {
    s.close();
  }
});

test("删有记录的分区被拒绝，并回传条数", async () => {
  const s = await startServer({
    records: [{ id: "a", partition: "工作" }, { id: "b", partition: "工作" }],
    config: addPartition(defaultPartitionConfig(), { name: "工作" }).config,
  });
  try {
    const r = await post(s.port, "/partitions.update", { op: "remove", target: "工作" });
    assert.equal(r.status, 400);
    assert.equal(r.body.reason, "not-empty");
    assert.equal(r.body.recordCount, 2, "UI 要靠这个数说『该区还有 2 条记录』");
    assert.ok(r.body.rows.some((x) => x.name === "工作"), "拒绝后区仍在");
  } finally {
    s.close();
  }
});

test("删有记录的分区 + 指定迁移 => 记录真的被搬走", async () => {
  const s = await startServer({
    records: [{ id: "a", partition: "工作" }, { id: "b", partition: "工作" }],
    config: addPartition(defaultPartitionConfig(), { name: "工作" }).config,
  });
  try {
    const r = await post(s.port, "/partitions.update", {
      op: "remove",
      target: "工作",
      migrateTo: DEFAULT_PARTITION,
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    // 关键断言：记录上不再有 "工作"，而是落到默认区（null）。
    const stillWork = s.state.records.filter((x) => x.partition === "工作");
    assert.equal(stillWork.length, 0, "记录必须真的被搬走，否则变成孤儿");
    assert.equal(s.state.records.every((x) => x.partition === null), true);
    // 默认区条数应该变成 2。
    const def = r.body.rows.find((x) => x.name === DEFAULT_PARTITION);
    assert.equal(def.count, 2);
  } finally {
    s.close();
  }
});

test("删有记录的分区 + 迁移到另一个自建区", async () => {
  let cfg = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  cfg = addPartition(cfg, { name: "归档" }).config;
  const s = await startServer({
    records: [{ id: "a", partition: "工作" }],
    config: cfg,
  });
  try {
    const r = await post(s.port, "/partitions.update", {
      op: "remove",
      target: "工作",
      migrateTo: "归档",
    });
    assert.equal(r.status, 200);
    assert.equal(s.state.records[0].partition, "归档");
    const arch = r.body.rows.find((x) => x.name === "归档");
    assert.equal(arch.count, 1);
  } finally {
    s.close();
  }
});

test("默认区不可删", async () => {
  const s = await startServer();
  try {
    const r = await post(s.port, "/partitions.update", { op: "remove", target: DEFAULT_PARTITION });
    assert.equal(r.status, 400);
    assert.equal(r.body.reason, "builtin");
  } finally {
    s.close();
  }
});

test("未知 op 返回 400", async () => {
  const s = await startServer();
  try {
    const r = await post(s.port, "/partitions.update", { op: "乱来" });
    assert.equal(r.status, 400);
    assert.equal(r.body.reason, "unknown-op");
  } finally {
    s.close();
  }
});

test("坏 JSON body 返回 400", async () => {
  const s = await startServer();
  try {
    const res = await fetch(`http://127.0.0.1:${s.port}/partitions.update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    assert.equal(res.status, 400);
  } finally {
    s.close();
  }
});

test("孤儿记录在 rows 里显形", async () => {
  const s = await startServer({
    records: [{ id: "a", partition: "已删除的区" }],
    config: defaultPartitionConfig(),
  });
  try {
    const r = await get(s.port, "/partitions.get");
    const orphan = r.body.rows.find((x) => x.orphan === true);
    assert.ok(orphan, "指向不存在区的记录必须被列出来，不能静默吞掉");
    assert.equal(orphan.name, "已删除的区");
    assert.equal(orphan.count, 1);
    assert.equal(orphan.deletable, false, "孤儿不能靠删分区清理");
  } finally {
    s.close();
  }
});
