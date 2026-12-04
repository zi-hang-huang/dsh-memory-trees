/**
 * v14 阶段 2：分区管理的纯逻辑测试。
 *
 * 这一层是设置页的后端。设置页本身只是把按钮接到这些函数上，所以**边界全在这里**：
 * 默认区能不能被删、有记录的分区能不能被删、改名会不会丢记录、可见性怎么改。
 *
 * 这些约束不是「顺手加的校验」，每一条都对应一个真实的数据丢失场景：
 *   - 删掉有记录的分区 => 那些记录的 partition 指向一个不存在的区 => 谁也召不回
 *   - 默认区被设成私有 => 1211 条老记录对非默认区会话全部消失
 *   - 改名当成新建 => 区内记录失去归属
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_PARTITION,
  defaultPartitionConfig,
  normalizePartitionConfig,
  addPartition,
  updatePartition,
  removePartition,
  countByPartition,
  partitionSummaries,
  normalizePartitionName,
} from "../lib/partition.js";

// ---------------------------------------------------------------------------
// addPartition
// ---------------------------------------------------------------------------

test("addPartition: 新建一个公开区", () => {
  const cfg = defaultPartitionConfig();
  const out = addPartition(cfg, { name: "工作" });
  assert.equal(out.ok, true);
  assert.equal(out.config.partitions.length, 2);
  const added = out.config.partitions.find((p) => p.name === "工作");
  assert.ok(added);
  assert.equal(added.visibility, "public", "默认新建为公开");
  assert.equal(added.builtin, false);
});

test("addPartition: 可以指定私有", () => {
  const out = addPartition(defaultPartitionConfig(), { name: "论文", visibility: "private" });
  assert.equal(out.ok, true);
  assert.equal(out.config.partitions.find((p) => p.name === "论文").visibility, "private");
});

test("addPartition: 重名被拒绝", () => {
  const cfg = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  const out = addPartition(cfg, { name: "工作" });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "duplicate");
});

test("addPartition: 不能新建叫 default 的区", () => {
  const out = addPartition(defaultPartitionConfig(), { name: "default" });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "duplicate");
});

test("addPartition: 空名字 / 纯空白 / 非字符串被拒绝", () => {
  for (const bad of ["", "   ", null, undefined, 42, {}]) {
    const out = addPartition(defaultPartitionConfig(), { name: bad });
    assert.equal(out.ok, false, `name=${JSON.stringify(bad)} 应该被拒`);
    assert.equal(out.reason, "invalid-name");
  }
});

test("addPartition: 名字两端空白被裁剪", () => {
  const out = addPartition(defaultPartitionConfig(), { name: "  工作  " });
  assert.equal(out.ok, true);
  assert.ok(out.config.partitions.some((p) => p.name === "工作"));
});

test("addPartition: 不改动入参", () => {
  const cfg = defaultPartitionConfig();
  const before = JSON.stringify(cfg);
  addPartition(cfg, { name: "工作" });
  assert.equal(JSON.stringify(cfg), before, "纯函数，不得改入参");
});

// ---------------------------------------------------------------------------
// updatePartition
// ---------------------------------------------------------------------------

test("updatePartition: 改可见性", () => {
  const cfg = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  const out = updatePartition(cfg, "工作", { visibility: "private" });
  assert.equal(out.ok, true);
  assert.equal(out.config.partitions.find((p) => p.name === "工作").visibility, "private");
});

test("updatePartition: 默认区可见性改不动", () => {
  const cfg = defaultPartitionConfig();
  const out = updatePartition(cfg, DEFAULT_PARTITION, { visibility: "private" });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "builtin");
  // 即便返回失败，配置里的默认区也仍然是 public。
  assert.equal(out.config.partitions[0].visibility, "public");
});

test("updatePartition: 改名保留 visibility", () => {
  const cfg = addPartition(defaultPartitionConfig(), { name: "工作", visibility: "private" }).config;
  const out = updatePartition(cfg, "工作", { name: "项目" });
  assert.equal(out.ok, true);
  const moved = out.config.partitions.find((p) => p.name === "项目");
  assert.ok(moved, "改名后应存在新名");
  assert.equal(moved.visibility, "private", "改名不该重置可见性");
  assert.ok(!out.config.partitions.some((p) => p.name === "工作"), "旧名应消失");
});

test("updatePartition: 改名撞到已有名字被拒绝", () => {
  let cfg = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  cfg = addPartition(cfg, { name: "论文" }).config;
  const out = updatePartition(cfg, "工作", { name: "论文" });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "duplicate");
});

test("updatePartition: 改成自己原来的名字不算重名", () => {
  const cfg = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  const out = updatePartition(cfg, "工作", { name: "工作", visibility: "private" });
  assert.equal(out.ok, true);
  assert.equal(out.config.partitions.find((p) => p.name === "工作").visibility, "private");
});

test("updatePartition: 不存在的区被拒绝", () => {
  const out = updatePartition(defaultPartitionConfig(), "不存在", { visibility: "private" });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "not-found");
});

test("updatePartition: 非法 visibility 被忽略（保留原值）", () => {
  const cfg = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  const out = updatePartition(cfg, "工作", { visibility: "乱写" });
  assert.equal(out.ok, true);
  assert.equal(out.config.partitions.find((p) => p.name === "工作").visibility, "public");
});

// ---------------------------------------------------------------------------
// removePartition —— 最重要的一组：数据丢失防线
// ---------------------------------------------------------------------------

test("removePartition: 删空区直接成功", () => {
  const cfg = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  const out = removePartition(cfg, "工作", { recordCount: 0 });
  assert.equal(out.ok, true);
  assert.ok(!out.config.partitions.some((p) => p.name === "工作"));
});

test("removePartition: 默认区不可删", () => {
  const out = removePartition(defaultPartitionConfig(), DEFAULT_PARTITION, { recordCount: 0 });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "builtin");
});

test("removePartition: 有记录且没给迁移目标 => 拒绝", () => {
  const cfg = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  const out = removePartition(cfg, "工作", { recordCount: 7 });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "not-empty");
  assert.equal(out.recordCount, 7, "要把条数回给 UI 提示");
});

test("removePartition: 有记录但指定迁移到默认区 => 允许", () => {
  const cfg = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  const out = removePartition(cfg, "工作", { recordCount: 7, migrateTo: DEFAULT_PARTITION });
  assert.equal(out.ok, true);
  assert.ok(!out.config.partitions.some((p) => p.name === "工作"));
});

test("removePartition: 迁移目标不能是被删的区自己", () => {
  const cfg = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  const out = removePartition(cfg, "工作", { recordCount: 7, migrateTo: "工作" });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "invalid-migrate-target");
});

test("removePartition: 迁移目标必须是真实存在的区", () => {
  const cfg = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  const out = removePartition(cfg, "工作", { recordCount: 7, migrateTo: "不存在" });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "invalid-migrate-target");
});

test("removePartition: 删掉 active 指向的区 => active 退回默认区", () => {
  const cfg = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  const withActive = { ...cfg, active: "工作" };
  const out = removePartition(withActive, "工作", { recordCount: 0 });
  assert.equal(out.ok, true);
  assert.equal(out.config.active, DEFAULT_PARTITION, "active 不能指向已删的区");
});

test("removePartition: 不存在的区被拒绝", () => {
  const out = removePartition(defaultPartitionConfig(), "不存在", { recordCount: 0 });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "not-found");
});

// ---------------------------------------------------------------------------
// countByPartition / partitionSummaries
// ---------------------------------------------------------------------------

test("countByPartition: 缺 partition 字段算默认区", () => {
  const records = [{ id: "a" }, { id: "b", partition: null }, { id: "c", partition: "工作" }];
  const counts = countByPartition(records);
  assert.equal(counts.get(DEFAULT_PARTITION), 2);
  assert.equal(counts.get("工作"), 1);
});

test("countByPartition: 空数组返回空 map", () => {
  const counts = countByPartition([]);
  assert.equal(counts.size, 0);
});

test("countByPartition: 非数组输入不抛错", () => {
  assert.equal(countByPartition(null).size, 0);
  assert.equal(countByPartition(undefined).size, 0);
});

test("partitionSummaries: 每个区都出现，含 0 条的", () => {
  const cfg = normalizePartitionConfig({
    partitions: [
      { name: "工作", visibility: "private" },
      { name: "论文", visibility: "public" },
    ],
  });
  const rows = partitionSummaries(cfg, [{ id: "a", partition: "工作" }]);
  assert.equal(rows.length, 3, "default + 工作 + 论文");
  assert.equal(rows[0].name, DEFAULT_PARTITION, "默认区永远排第一");
  assert.equal(rows[0].count, 0);
  assert.equal(rows[1].name, "工作");
  assert.equal(rows[1].count, 1);
  assert.equal(rows[1].visibility, "private");
  assert.equal(rows[2].count, 0, "空区也要出现，否则用户看不到它");
});

test("partitionSummaries: 标出 builtin 与 deletable", () => {
  const cfg = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  const rows = partitionSummaries(cfg, []);
  const def = rows.find((r) => r.name === DEFAULT_PARTITION);
  const work = rows.find((r) => r.name === "工作");
  assert.equal(def.builtin, true);
  assert.equal(def.deletable, false, "默认区不可删");
  assert.equal(work.builtin, false);
  assert.equal(work.deletable, true, "空的自建区可删");
});

test("partitionSummaries: 有记录的区 deletable 仍为 true，但要带 recordCount 供 UI 二次确认", () => {
  const cfg = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  const rows = partitionSummaries(cfg, [{ id: "a", partition: "工作" }]);
  const work = rows.find((r) => r.name === "工作");
  assert.equal(work.deletable, true);
  assert.equal(work.count, 1);
  assert.equal(work.empty, false);
});

test("partitionSummaries: 统计孤儿记录（partition 指向已不存在的区）", () => {
  const cfg = defaultPartitionConfig();
  const rows = partitionSummaries(cfg, [{ id: "a", partition: "已删除的区" }]);
  // 孤儿不该静默消失，必须让用户看见——否则这些记录谁也召不回。
  const orphan = rows.find((r) => r.orphan === true);
  assert.ok(orphan, "应有一行标记为 orphan");
  assert.equal(orphan.name, "已删除的区");
  assert.equal(orphan.count, 1);
});

// ---------------------------------------------------------------------------
// normalizePartitionName 边界（阶段2 复用，确认行为稳定）
// ---------------------------------------------------------------------------

test("normalizePartitionName: 裁剪 + 拒绝非法", () => {
  assert.equal(normalizePartitionName("  工作  "), "工作");
  assert.equal(normalizePartitionName(""), null);
  assert.equal(normalizePartitionName("   "), null);
  assert.equal(normalizePartitionName(null), null);
  assert.equal(normalizePartitionName(42), null);
});
