/**
 * v14-b：会话分区「选一次就定」+ 写入侧带分区 —— 纯逻辑层测试。
 *
 * 这一版改了两件事，两件都必须钉住：
 *
 *   1. **选定即锁定**。`isSessionPartitionChosen` 是「有没有选过」的唯一判据。
 *      它必须能区分「没选过（回退到默认区）」和「明确选了默认区」——这两者
 *      `sessionPartition()` 返回值相同，但前者要拦住输入、后者要放行。
 *
 *   2. **写入侧真的带上了分区**。v14 的缺陷是 promote 从不传 partition，
 *      所有记录都落进默认区，导致「切到私有区后说的话被写进公共区」。
 *      这里用真实 `runPromotePass` 验证修好了。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_PARTITION,
  addPartition,
  buildPartitionFilter,
  defaultPartitionConfig,
  isSessionPartitionChosen,
  partitionOf,
  sessionPartition,
  setSessionPartition,
} from "../lib/partition.js";
import { runPromotePass } from "../lib/promote-runner.js";

/** 每个测试用独立临时目录。 */
function tmpFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-v14b-"));
  return path.join(dir, name);
}

/** 造一个能通过 selectPromotable 的节点。 */
function node(title, body, seq) {
  return { kind: "decision", title, body, weight: 0.9, seqRange: [seq, seq] };
}

// ── 1. 「有没有选过」必须独立于「在哪个区」 ──────────────────────

test("没选过的会话：chosen=false，但 sessionPartition 仍回退到默认区", () => {
  const file = tmpFile("sessions.json");
  assert.equal(isSessionPartitionChosen("s1", file), false, "从没选过");
  assert.equal(
    sessionPartition("s1", file),
    DEFAULT_PARTITION,
    "回退到默认区——这是既有行为，不能变",
  );
});

test("明确选了默认区：chosen=true —— 与「没选过」区分开", () => {
  const file = tmpFile("sessions.json");
  assert.equal(setSessionPartition("s1", DEFAULT_PARTITION, file, 1000), true);
  assert.equal(isSessionPartitionChosen("s1", file), true, "选过就算数，哪怕选的是默认区");
  assert.equal(sessionPartition("s1", file), DEFAULT_PARTITION);
});

test("选了私有区：chosen=true，sessionPartition 返回该区", () => {
  const file = tmpFile("sessions.json");
  assert.equal(setSessionPartition("s1", "小空间", file, 1000), true);
  assert.equal(isSessionPartitionChosen("s1", file), true);
  assert.equal(sessionPartition("s1", file), "小空间");
});

test("两个会话的选择互不影响", () => {
  const file = tmpFile("sessions.json");
  setSessionPartition("s1", "小空间", file, 1000);
  assert.equal(isSessionPartitionChosen("s1", file), true);
  assert.equal(isSessionPartitionChosen("s2", file), false, "s2 没选过");
  assert.equal(sessionPartition("s2", file), DEFAULT_PARTITION);
});

test("空 sessionId 一律视为未选，不写盘", () => {
  const file = tmpFile("sessions.json");
  assert.equal(isSessionPartitionChosen("", file), false);
  assert.equal(setSessionPartition("", "小空间", file, 1000), false);
});

test("映射文件不存在时 chosen=false，不抛错", () => {
  const file = tmpFile("never-written.json");
  assert.equal(isSessionPartitionChosen("s1", file), false);
});

test("坏 JSON 降级为空映射：chosen=false", () => {
  const file = tmpFile("sessions.json");
  fs.writeFileSync(file, "{ this is not json", "utf8");
  assert.equal(isSessionPartitionChosen("s1", file), false);
});

// ── 2. 写入侧必须真的带上分区 ──────────────────────────────────

test("runPromotePass 带 partition 时，记录落在该分区", () => {
  const result = runPromotePass({
    nodes: [node("论文 DOI", "这篇 ACS AMI 论文的 DOI 是 10.1021/acsami.2c20176", 10)],
    existing: [],
    sessionId: "s1",
    now: 1000,
    partition: "小空间",
  });
  const live = result.records.filter((r) => r.retired !== true);
  assert.equal(live.length > 0, true, "应当产出一条记录");
  for (const r of live) {
    assert.equal(partitionOf(r), "小空间", "每条记录都必须落在传入的分区");
  }
});

test("runPromotePass 不传 partition 时，记录仍读作默认区（向后兼容）", () => {
  const result = runPromotePass({
    nodes: [node("组会安排", "组会时间是下周三下午三点，地点 B301", 10)],
    existing: [],
    sessionId: "s1",
    now: 1000,
  });
  const live = result.records.filter((r) => r.retired !== true);
  assert.equal(live.length > 0, true);
  for (const r of live) {
    assert.equal(partitionOf(r), DEFAULT_PARTITION);
    // `toLtmRecord` 对默认区写的是 `null`（不是省略字段），`partitionOf` 把
    // null 读成默认区——这是 v14 定下的形态，保持不变。
    assert.equal(r.partition, null, "默认区写 null，读作默认区");
  }
});

test("partition 传空串 / 空白按未传处理", () => {
  for (const value of ["", "   ", null, undefined]) {
    const result = runPromotePass({
      nodes: [node("t", "内容足够长的一条决定，用来通过 promotable 门槛", 10)],
      existing: [],
      sessionId: "s1",
      now: 1000,
      partition: value,
    });
    const live = result.records.filter((r) => r.retired !== true);
    for (const r of live) {
      assert.equal(partitionOf(r), DEFAULT_PARTITION, `partition=${JSON.stringify(value)} 应按默认区处理`);
    }
  }
});

// ── 3. 端到端：写进私有区的内容，默认区会话搜不到 ──────────────

test("写进私有区的记录，默认区会话的过滤器不放行", () => {
  let cfg = defaultPartitionConfig();
  cfg = addPartition(cfg, { name: "小空间" }).config;

  const result = runPromotePass({
    nodes: [node("论文 DOI", "这篇 ACS AMI 论文的 DOI 是 10.1021/acsami.2c20176", 10)],
    existing: [],
    sessionId: "s1",
    now: 1000,
    partition: "小空间",
  });
  const live = result.records.filter((r) => r.retired !== true);

  // 默认区会话：看得见默认区，看不见私有区（除非私有区是 public）
  const privateCfg = {
    ...cfg,
    partitions: cfg.partitions.map((p) =>
      p.name === "小空间" ? { ...p, visibility: "private" } : p,
    ),
  };
  const defFilter = buildPartitionFilter(true, DEFAULT_PARTITION, privateCfg);
  const visibleToDefault = live.filter(defFilter);
  assert.equal(visibleToDefault.length, 0, "私有区内容不该出现在默认区会话里");

  // 小空间会话自己看得见
  const ownFilter = buildPartitionFilter(true, "小空间", privateCfg);
  const visibleToOwn = live.filter(ownFilter);
  assert.equal(visibleToOwn.length, live.length, "私有区会话自己必须看得见");
});

// ── 4. 关键回归：v14 的那个缺陷不能再回来 ──────────────────────

test("回归：不传 partition 会让私有内容泄漏进默认区（这就是被修掉的 bug）", () => {
  let cfg = defaultPartitionConfig();
  cfg = addPartition(cfg, { name: "小空间" }).config;
  const privateCfg = {
    ...cfg,
    partitions: cfg.partitions.map((p) =>
      p.name === "小空间" ? { ...p, visibility: "private" } : p,
    ),
  };

  // 模拟修复前的行为：会话在「小空间」里说话，但写入侧没拿到分区
  const result = runPromotePass({
    nodes: [node("论文 DOI", "这篇 ACS AMI 论文的 DOI 是 10.1021/acsami.2c20176", 10)],
    existing: [],
    sessionId: "s1",
    now: 1000,
    // 故意不传 partition —— 这就是修复前的调用形态
  });
  const live = result.records.filter((r) => r.retired !== true);
  const defFilter = buildPartitionFilter(true, DEFAULT_PARTITION, privateCfg);
  const leaked = live.filter(defFilter);
  assert.equal(
    leaked.length > 0,
    true,
    "不传 partition 时内容确实落进默认区 —— 这条测试证明「传 partition」是必需的，不是装饰",
  );
});
