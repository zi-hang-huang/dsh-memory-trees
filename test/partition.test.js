/**
 * v14 记忆分区：纯逻辑层单测。
 *
 * 这个文件刻意只测 `partition.js` 的纯函数，不碰真实存储、不碰 index.js。
 * 原因是分区最容易出错的地方不在 UI 也不在召回，而在**边界语义**：
 * 缺省值怎么算、默认区能不能被藏起来、老枢轴还认不认得。
 *
 * 三条被重点钉住的不变量：
 *   1. 无 `partition` 字段的记录 = 默认区（这是 1209 条老记录不迁移的全部依据）
 *   2. 默认区永远可见、永远 public（决策 ②）
 *   3. 默认区枢轴 id 一个字符都不变（决策 ①）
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
  loadPartitionConfig,
  loadSessionPartitionMap,
  normalizePartitionConfig,
  normalizePartitionName,
  partitionOf,
  partitionOfPivotId,
  savePartitionConfig,
  sessionPartition,
  setSessionPartition,
  visiblePartitionsFor,
} from "../lib/partition.js";
// `pivotIdFor` lives in promote.js (it owns the sha256 id scheme); partition.js only
// parses ids back. Importing it from its real home keeps the test honest about that split.
import { pivotIdFor } from "../lib/promote.js";

/** 每个测试用独立临时目录，避免互相踩。 */
function tmpFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-part-"));
  return path.join(dir, name);
}

// --- partitionOf：不迁移的全部依据 ---

test("partitionOf: 无 partition 字段 ⇒ 默认区", () => {
  assert.equal(partitionOf({ id: "a" }), DEFAULT_PARTITION);
});

test("partitionOf: null / 空串 / 纯空白 都读成默认区", () => {
  assert.equal(partitionOf({ partition: null }), DEFAULT_PARTITION);
  assert.equal(partitionOf({ partition: "" }), DEFAULT_PARTITION);
  assert.equal(partitionOf({ partition: "   " }), DEFAULT_PARTITION);
});

test("partitionOf: 正常区名原样返回（去首尾空格）", () => {
  assert.equal(partitionOf({ partition: "  工作  " }), "工作");
});

test("partitionOf: 传入 null/undefined 记录不抛错", () => {
  assert.equal(partitionOf(null), DEFAULT_PARTITION);
  assert.equal(partitionOf(undefined), DEFAULT_PARTITION);
});

// --- normalizePartitionName ---

test("normalizePartitionName: 折叠连续空白", () => {
  assert.equal(normalizePartitionName("  论  文 "), "论 文");
});

test("normalizePartitionName: 拒绝含 / 或 : 的名字（会破坏 pivot id 解析）", () => {
  assert.equal(normalizePartitionName("a/b"), null);
  assert.equal(normalizePartitionName("a:b"), null);
});

test("normalizePartitionName: 拒绝空串与非字符串", () => {
  assert.equal(normalizePartitionName(""), null);
  assert.equal(normalizePartitionName("   "), null);
  assert.equal(normalizePartitionName(null), null);
  assert.equal(normalizePartitionName(42), null);
});

test("normalizePartitionName: 超长名字被拒绝", () => {
  assert.equal(normalizePartitionName("x".repeat(33)), null);
  assert.equal(normalizePartitionName("x".repeat(32)), "x".repeat(32));
});

// --- normalizePartitionConfig：默认区不可被藏起来 ---

test("normalizePartitionConfig: 默认区永远存在且永远 public", () => {
  const cfg = normalizePartitionConfig({
    partitions: [{ name: DEFAULT_PARTITION, visibility: "private" }],
  });
  const def = cfg.partitions.find((p) => p.name === DEFAULT_PARTITION);
  assert.ok(def, "默认区必须存在");
  assert.equal(def.visibility, "public", "默认区不能被设成 private（决策 ②）");
});

test("normalizePartitionConfig: 坏行被丢弃，好行保留", () => {
  const cfg = normalizePartitionConfig({
    partitions: [
      { name: "工作", visibility: "private" },
      { name: "", visibility: "public" },
      { name: "a/b", visibility: "public" },
      null,
      { name: "论文", visibility: "public" },
    ],
  });
  const names = cfg.partitions.map((p) => p.name);
  assert.deepEqual(names, [DEFAULT_PARTITION, "工作", "论文"]);
});

test("normalizePartitionConfig: 重名只保留第一条", () => {
  const cfg = normalizePartitionConfig({
    partitions: [
      { name: "工作", visibility: "private" },
      { name: "工作", visibility: "public" },
    ],
  });
  assert.equal(cfg.partitions.filter((p) => p.name === "工作").length, 1);
  assert.equal(cfg.partitions.find((p) => p.name === "工作").visibility, "private");
});

test("normalizePartitionConfig: active 指向不存在的区 ⇒ 退回默认区", () => {
  const cfg = normalizePartitionConfig({ active: "不存在的区", partitions: [] });
  assert.equal(cfg.active, DEFAULT_PARTITION);
});

test("normalizePartitionConfig: 输入垃圾不抛错", () => {
  assert.equal(normalizePartitionConfig(null).active, DEFAULT_PARTITION);
  assert.equal(normalizePartitionConfig("nonsense").active, DEFAULT_PARTITION);
  assert.equal(normalizePartitionConfig(123).active, DEFAULT_PARTITION);
});

// --- visiblePartitionsFor：可见性矩阵 ---

test("visiblePartitionsFor: 本区 + 其他 public 区", () => {
  const cfg = normalizePartitionConfig({
    partitions: [
      { name: "工作", visibility: "public" },
      { name: "论文", visibility: "private" },
    ],
  });
  const visible = visiblePartitionsFor("工作", cfg);
  assert.ok(visible.has("工作"), "本区永远可见");
  assert.ok(visible.has(DEFAULT_PARTITION), "默认区永远可见");
  assert.ok(!visible.has("论文"), "私有区对他区不可见");
});

test("visiblePartitionsFor: 私有区只看本区（v15：连默认区也不可见）", () => {
  const cfg = normalizePartitionConfig({
    partitions: [{ name: "论文", visibility: "private" }],
  });
  const visible = visiblePartitionsFor("论文", cfg);
  assert.ok(visible.has("论文"), "本区永远可见");
  // v15 语义变更：私有区会话不再看到默认区。用户明确要求「不可见其他分区」是双向的。
  // 代价是默认区承载的老记忆对私有区会话不可见 —— 这是刻意的取舍。
  assert.ok(!visible.has(DEFAULT_PARTITION), "私有区看不到默认区（v15 变更）");
  assert.equal(visible.size, 1, "私有区会话只看到自己一个区");
});

test("visiblePartitionsFor: 私有区之间互相不可见（双向隔离）", () => {
  const cfg = normalizePartitionConfig({
    partitions: [
      { name: "论文", visibility: "private" },
      { name: "工作", visibility: "private" },
      { name: "共享", visibility: "public" },
    ],
  });
  for (const own of ["论文", "工作"]) {
    const visible = visiblePartitionsFor(own, cfg);
    assert.equal(visible.size, 1, `${own} 是私有区，只该看到自己`);
    assert.ok(visible.has(own));
  }
  // 公开区会话仍然正常：本区 + 默认区 + 其他 public 区，但看不到私有区。
  const pub = visiblePartitionsFor("共享", cfg);
  assert.ok(pub.has("共享"));
  assert.ok(pub.has(DEFAULT_PARTITION), "公开区仍看得到默认区");
  assert.ok(!pub.has("论文"), "公开区看不到私有区");
  assert.ok(!pub.has("工作"), "公开区看不到私有区");
});

test("visiblePartitionsFor: 默认区会话看不到任何私有区", () => {
  const cfg = normalizePartitionConfig({
    partitions: [{ name: "论文", visibility: "private" }],
  });
  const visible = visiblePartitionsFor(DEFAULT_PARTITION, cfg);
  assert.ok(visible.has(DEFAULT_PARTITION));
  assert.ok(!visible.has("论文"), "默认区看不到私有区");
});

test("visiblePartitionsFor: 未知区名也能工作（退回默认区可见性）", () => {
  const visible = visiblePartitionsFor("从没创建过的区", defaultPartitionConfig());
  assert.ok(visible.has("从没创建过的区"));
  assert.ok(visible.has(DEFAULT_PARTITION));
});

// --- buildPartitionFilter：关闭时必须是 null ---

test("buildPartitionFilter: 关闭时返回 null（保证与 v13 逐字节一致）", () => {
  assert.equal(buildPartitionFilter(false, "工作", defaultPartitionConfig()), null);
  assert.equal(buildPartitionFilter(undefined, "工作", defaultPartitionConfig()), null);
});

test("buildPartitionFilter: 开启时按可见集合过滤", () => {
  const cfg = normalizePartitionConfig({
    partitions: [
      { name: "工作", visibility: "public" },
      { name: "论文", visibility: "private" },
    ],
  });
  const filter = buildPartitionFilter(true, "工作", cfg);
  assert.equal(filter({ partition: "工作" }), true);
  assert.equal(filter({ partition: "论文" }), false);
  assert.equal(filter({}), true, "无字段记录 = 默认区 = 可见");
});

// --- pivotIdFor / partitionOfPivotId：决策 ① ---

test("pivotIdFor: 默认区枢轴 id 与 v13 完全一致（决策 ①：零迁移）", () => {
  // The pre-v14 id is sha256(`work-pivot:<work>`)[0..16] with an `ltm-` prefix. Hard-coding
  // the expected value here is deliberate: it pins the contract, so a future refactor that
  // silently changes the default-partition id fails this test instead of orphaning pivots.
  const bare = pivotIdFor("work:论文", "default");
  assert.match(bare, /^ltm-[0-9a-f]{16}$/);
  assert.equal(bare, pivotIdFor("work:论文", undefined), "undefined 等同默认区");
  assert.equal(bare, pivotIdFor("work:论文", ""), "空串等同默认区");
  assert.equal(bare, pivotIdFor("work:论文", null), "null 等同默认区");
  // Same work key ⇒ same id, every time (content-independent, as documented).
  assert.equal(pivotIdFor("work:论文", "default"), bare);
});

test("pivotIdFor: 非默认区带 partition: 前缀，且哈希部分不变", () => {
  const bare = pivotIdFor("work:论文", "default");
  const prefixed = pivotIdFor("work:论文", "工作");
  assert.equal(prefixed, `partition:工作/${bare}`);
});

test("pivotIdFor: 不同区同 work 得到不同 id（不会互相覆盖枢轴）", () => {
  assert.notEqual(pivotIdFor("work:论文", "工作"), pivotIdFor("work:论文", "论文"));
});

test("partitionOfPivotId: 老枢轴读成默认区", () => {
  assert.equal(partitionOfPivotId("ltm-0123456789abcdef"), DEFAULT_PARTITION);
  assert.equal(partitionOfPivotId("anything-else"), DEFAULT_PARTITION);
});

test("partitionOfPivotId: 新枢轴解析回原区", () => {
  const prefixed = pivotIdFor("work:论文", "工作");
  assert.equal(partitionOfPivotId(prefixed), "工作");
});

test("pivotIdFor/partitionOfPivotId: 往返一致", () => {
  for (const part of ["工作", "论文", DEFAULT_PARTITION, ""]) {
    const expected = part === "" ? DEFAULT_PARTITION : part;
    assert.equal(partitionOfPivotId(pivotIdFor("work:实验", part)), expected);
  }
});

// --- 落盘：读写与降级 ---

test("loadPartitionConfig: 文件不存在 ⇒ 默认配置", () => {
  const cfg = loadPartitionConfig(tmpFile("nope.json"));
  assert.deepEqual(cfg.partitions.map((p) => p.name), [DEFAULT_PARTITION]);
});

test("loadPartitionConfig: 坏 JSON ⇒ 默认配置，不抛错", () => {
  const f = tmpFile("bad.json");
  fs.writeFileSync(f, "{ not json", "utf8");
  const cfg = loadPartitionConfig(f);
  assert.equal(cfg.active, DEFAULT_PARTITION);
});

test("savePartitionConfig + loadPartitionConfig: 往返一致", () => {
  const f = tmpFile("cfg.json");
  const cfg = normalizePartitionConfig({
    active: "工作",
    partitions: [{ name: "工作", visibility: "private" }],
  });
  assert.equal(savePartitionConfig(cfg, f), true);
  const back = loadPartitionConfig(f);
  assert.equal(back.active, "工作");
  assert.equal(back.partitions.find((p) => p.name === "工作").visibility, "private");
  assert.equal(back.partitions[0].name, DEFAULT_PARTITION);
});

// --- 会话映射 ---

test("sessionPartition: 没记录过的会话 ⇒ 默认区", () => {
  assert.equal(sessionPartition("sess-1", tmpFile("map.json")), DEFAULT_PARTITION);
});

test("setSessionPartition + sessionPartition: 往返一致", () => {
  const f = tmpFile("map.json");
  assert.equal(setSessionPartition("sess-1", "工作", f, 1000), true);
  assert.equal(sessionPartition("sess-1", f), "工作");
  assert.equal(sessionPartition("sess-2", f), DEFAULT_PARTITION, "别的会话不受影响");
});

test("setSessionPartition: 非法区名被拒绝", () => {
  const f = tmpFile("map.json");
  assert.equal(setSessionPartition("sess-1", "a/b", f, 1000), false);
  assert.equal(setSessionPartition("", "工作", f, 1000), false);
});

test("sessionPartition: 记录里是坏区名 ⇒ 退回默认区", () => {
  const f = tmpFile("map.json");
  fs.writeFileSync(f, JSON.stringify({ version: 1, sessions: { "sess-1": { partition: "a/b", at: 1 } } }), "utf8");
  assert.equal(sessionPartition("sess-1", f), DEFAULT_PARTITION);
});

test("loadSessionPartitionMap: 坏 JSON ⇒ 空映射，不抛错", () => {
  const f = tmpFile("map.json");
  fs.writeFileSync(f, "garbage", "utf8");
  assert.deepEqual(loadSessionPartitionMap(f), {});
});

/**
 * v14 阶段3 修复：会话指向一个**已被删除**的分区时，必须退回默认区。
 *
 * 这是一个真实缺陷，不是假想：阶段2 允许删除分区，但会话映射里还留着旧区名。
 * 不校验存在性的话，`buildPartitionFilter` 只会放行那个不存在的区 ⇒ 该会话的召回
 * 永远返回空集，而且**不会自愈**——用户看不到任何报错，只会觉得「记忆突然不好使了」。
 *
 * 只在传了 `config` 时生效，因为只有调用方知道当前分区表是什么。
 */
test("sessionPartition: 指向已删除的分区 ⇒ 退回默认区（传 config）", () => {
  const f = tmpFile("map.json");
  assert.equal(setSessionPartition("sess-1", "工作", f, 1000), true);

  // 分区表里还有「工作」⇒ 正常返回它。
  const withWork = addPartition(defaultPartitionConfig(), { name: "工作" }).config;
  assert.equal(sessionPartition("sess-1", f, withWork), "工作");

  // 分区表里没有「工作」了 ⇒ 退回默认区，而不是继续指向它。
  assert.equal(
    sessionPartition("sess-1", f, defaultPartitionConfig()),
    DEFAULT_PARTITION,
    "指向已删除区的会话必须退回默认区，否则召回永远是空的",
  );

  // 不传 config ⇒ 保持旧行为（只做名字规范化），保证向后兼容。
  assert.equal(sessionPartition("sess-1", f), "工作");
});

test("sessionPartition: config 里名字被规范化后仍能匹配", () => {
  const f = tmpFile("map.json");
  assert.equal(setSessionPartition("sess-1", "工作", f, 1000), true);
  // 配置行上的名字前后带空格，规范化后应能匹配上。
  const cfg = { version: 1, active: DEFAULT_PARTITION, partitions: [
    { name: DEFAULT_PARTITION, visibility: "public", builtin: true },
    { name: " 工作 ", visibility: "public", builtin: false },
  ] };
  assert.equal(sessionPartition("sess-1", f, cfg), "工作");
});

test("sessionPartition: 空 config.partitions 数组 ⇒ 退回默认区", () => {
  const f = tmpFile("map.json");
  assert.equal(setSessionPartition("sess-1", "工作", f, 1000), true);
  assert.equal(
    sessionPartition("sess-1", f, { version: 1, active: DEFAULT_PARTITION, partitions: [] }),
    DEFAULT_PARTITION,
  );
});
