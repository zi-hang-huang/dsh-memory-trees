/**
 * v14 阶段4：分区边界隔离的单测。
 *
 * 阶段1 只做到「召回时看不见别的区」，那是**观感上的隔离**。真正的破坏性操作有三处，
 * 它们都不经过召回路径，所以必须单独钉住：
 *
 *   1. **冲突候选池**：新记录在别的区找到「冲突对象」→ 模型判定改口 → 跨区覆盖。
 *   2. **subject 覆盖**：同 subject 的不同值互相 retire，跨区也照 retire。
 *   3. **work 枢轴**：两个区的同名工作被合进一个父节点，变成一棵树。
 *
 * 这三处都不报错，只会让记忆悄悄变少或变乱——所以每一条都要有测试。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { findConflictCandidates } from "../lib/conflict.js";
import { mergeLtm, applyWorkPivots, pivotIdFor, toLtmRecord, ltmId } from "../lib/promote.js";
import { DEFAULT_PARTITION, partitionOf } from "../lib/partition.js";
import {
  buildPartitionFilter,
  defaultPartitionConfig,
  normalizePartitionConfig,
  visiblePartitionsFor,
} from "../lib/partition.js";

/** 造一条最小可用的 LTM 记录。 */
function rec(over = {}) {
  return {
    id: over.id ?? "ltm-0000000000000001",
    zone: "recall",
    kind: "decision",
    parentId: null,
    order: 0,
    work: null,
    pivotId: null,
    partition: null,
    title: "默认标题",
    body: "默认正文",
    weight: 1,
    pinned: false,
    rev: 1,
    born: 1,
    archived: false,
    firstSeenTurn: 1,
    hits: 1,
    sources: [{ sessionId: "s1", turn: 1, promotedAt: 1 }],
    subject: null,
    subjectSource: null,
    supersedes: [],
    supersededAt: null,
    frozen: false,
    ...over,
  };
}

// ===========================================================================
// 1. 冲突候选池：options.visible 必须真的挡住跨区候选
// ===========================================================================

test("冲突候选池：visible 过滤掉跨区记录", () => {
  const existing = [
    rec({ id: "ltm-aaaaaaaaaaaaaaaa", partition: "工作", title: "评审会时间周五上午十点", body: "评审会时间周五上午十点" }),
    rec({ id: "ltm-bbbbbbbbbbbbbbbb", partition: "论文", title: "评审会时间周五上午十点", body: "评审会时间周五上午十点" }),
  ];
  const incoming = rec({ id: "ltm-cccccccccccccccc", partition: "工作", title: "评审会时间周五上午十点", body: "评审会时间周五上午十点" });

  // 不加 visible：两条都是候选（这是阶段1之前的行为，也是假隔离）
  const open = findConflictCandidates(incoming, existing, { topK: 10 });
  assert.equal(open[0].candidates.length, 2);

  // 加 visible（只允许工作区）：论文区那条必须消失
  const gated = findConflictCandidates(incoming, existing, {
    topK: 10,
    visible: (r) => partitionOf(r) === "工作",
  });
  assert.equal(gated[0].candidates.length, 1);
  assert.equal(gated[0].candidates[0].record.id, "ltm-aaaaaaaaaaaaaaaa");
});

test("冲突候选池：visible 为 undefined 时行为不变（向后兼容）", () => {
  const existing = [rec({ id: "ltm-aaaaaaaaaaaaaaaa", title: "同样的内容", body: "同样的内容" })];
  const incoming = rec({ id: "ltm-bbbbbbbbbbbbbbbb", title: "同样的内容", body: "同样的内容" });
  const out = findConflictCandidates(incoming, existing, { topK: 5 });
  assert.equal(out[0].candidates.length, 1);
});

// ===========================================================================
// 2. subject 覆盖：只在同区 retire
// ===========================================================================

test("subject 覆盖：同区的新值会 retire 旧值（v10 能力不受影响）", () => {
  const old = rec({
    id: "ltm-00000000000000a1",
    partition: "工作",
    subject: "评审会时间",
    body: "周五上午十点",
    born: 1,
  });
  const fresh = rec({
    id: "ltm-00000000000000a2",
    partition: "工作",
    subject: "评审会时间",
    body: "周四下午两点",
    born: 2,
  });
  const { records } = mergeLtm([], [old, fresh], { now: 100 });
  const byId = new Map(records.map((r) => [r.id, r]));
  assert.ok(byId.get("ltm-00000000000000a1").supersededAt != null, "同区旧值应被 retire");
  assert.equal(byId.get("ltm-00000000000000a2").supersededAt, null, "新值保持 live");
});

test("subject 覆盖：跨区绝不 retire（这是阶段4 的核心）", () => {
  const workOld = rec({
    id: "ltm-00000000000000b1",
    partition: "工作",
    subject: "评审会时间",
    body: "周五上午十点",
    born: 1,
  });
  const paperNew = rec({
    id: "ltm-00000000000000b2",
    partition: "论文",
    subject: "评审会时间",
    body: "周四下午两点",
    born: 2,
  });
  const { records } = mergeLtm([], [workOld, paperNew], { now: 100 });
  const byId = new Map(records.map((r) => [r.id, r]));
  assert.equal(byId.get("ltm-00000000000000b1").supersededAt, null, "工作区旧值必须存活");
  assert.equal(byId.get("ltm-00000000000000b2").supersededAt, null, "论文区新值也存活");
});

test("subject 覆盖：默认区与命名区之间同样不 retire", () => {
  const def = rec({ id: "ltm-00000000000000c1", subject: "配置项", body: "A", born: 1 });
  const named = rec({
    id: "ltm-00000000000000c2",
    partition: "工作",
    subject: "配置项",
    body: "B",
    born: 2,
  });
  const { records } = mergeLtm([], [def, named], { now: 100 });
  const byId = new Map(records.map((r) => [r.id, r]));
  assert.equal(byId.get("ltm-00000000000000c1").supersededAt, null);
  assert.equal(byId.get("ltm-00000000000000c2").supersededAt, null);
});

// ===========================================================================
// 3. work 枢轴：每个区一个，不合并成一棵树
// ===========================================================================

test("work 枢轴：同名工作分属两个区 ⇒ 两个独立枢轴", () => {
  const records = [
    rec({ id: "ltm-00000000000000d1", work: "work:论文", partition: "工作", title: "A1", born: 1 }),
    rec({ id: "ltm-00000000000000d2", work: "work:论文", partition: "工作", title: "A2", born: 2 }),
    rec({ id: "ltm-00000000000000d3", work: "work:论文", partition: "论文", title: "B1", born: 3 }),
    rec({ id: "ltm-00000000000000d4", work: "work:论文", partition: "论文", title: "B2", born: 4 }),
  ];
  const { records: out } = applyWorkPivots(records, { now: 10 });
  const pivots = out.filter((r) => r.kind === "work-summary" && r.archived !== true);
  assert.equal(pivots.length, 2, "两个区各一个枢轴，不能合并成一个");

  const workPivot = pivots.find((p) => partitionOf(p) === "工作");
  const paperPivot = pivots.find((p) => partitionOf(p) === "论文");
  assert.ok(workPivot, "工作区枢轴存在");
  assert.ok(paperPivot, "论文区枢轴存在");
  assert.notEqual(workPivot.id, paperPivot.id, "枢轴 id 必须不同");
  // 默认区枢轴用裸 id，命名区带前缀
  assert.equal(paperPivot.id, pivotIdFor("work:论文", "论文"));
});

test("work 枢轴：默认区仍用裸 id，与 v13 一致（零迁移）", () => {
  const records = [
    rec({ id: "ltm-00000000000000e1", work: "work:实验", title: "X1", born: 1 }),
    rec({ id: "ltm-00000000000000e2", work: "work:实验", title: "X2", born: 2 }),
  ];
  const { records: out } = applyWorkPivots(records, { now: 10 });
  const pivots = out.filter((r) => r.kind === "work-summary" && r.archived !== true);
  assert.equal(pivots.length, 1);
  assert.equal(pivots[0].id, pivotIdFor("work:实验"), "默认区枢轴 id 与旧版完全一致");
});

test("work 枢轴：同区成员挂到该区枢轴下", () => {
  const records = [
    rec({ id: "ltm-00000000000000f1", work: "work:论文", partition: "论文", title: "B1", born: 1 }),
    rec({ id: "ltm-00000000000000f2", work: "work:论文", partition: "论文", title: "B2", born: 2 }),
  ];
  const { records: out } = applyWorkPivots(records, { now: 10 });
  const pivot = out.find((r) => r.kind === "work-summary" && r.archived !== true);
  const members = out.filter((r) => r.kind !== "work-summary");
  for (const m of members) {
    assert.equal(m.pivotId, pivot.id, "成员必须挂在论文区枢轴下");
    assert.equal(m.parentId, pivot.id);
  }
});

// ===========================================================================
// 4. toLtmRecord：字段真的被写进去（防止 schema 静默剔除）
// ===========================================================================

test("toLtmRecord: 默认区写 null（保持 pre-v14 记录的字节形态）", () => {
  const r = toLtmRecord({ kind: "decision", title: "t", body: "b", weight: 1, born: 1 }, {
    sessionId: "s",
    partition: undefined,
  });
  assert.equal(r.partition, null);
});

test("toLtmRecord: 非默认区原样写入", () => {
  const r = toLtmRecord({ kind: "decision", title: "t", body: "b", weight: 1, born: 1 }, {
    sessionId: "s",
    partition: "工作",
  });
  assert.equal(r.partition, "工作");
  assert.equal(partitionOf(r), "工作");
});

// ===========================================================================
// 5. v15：召回侧的可见性矩阵（两个通道必须一致）
// ===========================================================================
//
// 背景：v14 只在 `agent/pre-step` 的自动召回上装了分区过滤，`memory_recall` 工具读的
// 是整张表。所以私有区内容能通过一次工具调用被任何会话搜到——过滤装了，但只装了一半。
// v15 把两条通道统一到 `buildPartitionFilter`，并改了私有区的语义。

test("v15 可见性：私有区会话只看本区，连默认区都看不到", () => {
  const cfg = normalizePartitionConfig({
    partitions: [{ name: "小空间", visibility: "private" }],
  });
  const visible = visiblePartitionsFor("小空间", cfg);
  assert.deepEqual([...visible], ["小空间"], "私有区只看到自己");
});

test("v15 可见性：默认区会话看不到私有区", () => {
  const cfg = normalizePartitionConfig({
    partitions: [{ name: "小空间", visibility: "private" }],
  });
  const visible = visiblePartitionsFor(DEFAULT_PARTITION, cfg);
  assert.ok(visible.has(DEFAULT_PARTITION));
  assert.ok(!visible.has("小空间"));
});

test("v15 召回过滤：私有区记录对默认区会话不可见，对自己可见", () => {
  const cfg = normalizePartitionConfig({
    partitions: [{ name: "小空间", visibility: "private" }],
  });
  const secret = rec({ id: "ltm-0000000000000aa1", partition: "小空间", title: "秘密" });
  const plain = rec({ id: "ltm-0000000000000aa2", title: "普通" });

  const defFilter = buildPartitionFilter(true, DEFAULT_PARTITION, cfg);
  assert.equal(defFilter(secret), false, "默认区会话不能召回私有区记录");
  assert.equal(defFilter(plain), true);

  const ownFilter = buildPartitionFilter(true, "小空间", cfg);
  assert.equal(ownFilter(secret), true, "私有区会话能召回自己的记录");
  assert.equal(ownFilter(plain), false, "v15：私有区会话看不到默认区记录");
});

test("v15 召回过滤：分区关闭时返回 null（不过滤，与旧版逐字节一致）", () => {
  assert.equal(buildPartitionFilter(false, "小空间", defaultPartitionConfig()), null);
});

test("v15 跨区 id 隔离：同内容在两个区得到不同 id（不再互相覆盖）", () => {
  // `ltmId` 原本只哈希 title+body，不含分区。于是同一段文字在两个区里保存会算出同一个
  // id，后写的覆盖先写的——实测 mergeLtm 只留下 1 条，另一个区的记录被静默吞掉。
  // v15 把分区混进哈希；默认区保持旧哈希，所以老记录 id 一个都不动。
  const node = { kind: "decision", title: "同一句话", body: "同样的内容", weight: 1, born: 1 };
  const a = toLtmRecord(node, { sessionId: "s", partition: "工作" });
  const b = toLtmRecord(node, { sessionId: "s", partition: "论文" });
  const d = toLtmRecord(node, { sessionId: "s" });

  assert.notEqual(a.id, b.id, "两个不同分区的同内容记录必须有不同的 id");
  assert.notEqual(a.id, d.id, "非默认区不能与默认区撞 id");
  assert.notEqual(b.id, d.id);

  // 零迁移的硬保证：默认区 id 必须与不带分区时完全一致。
  assert.equal(d.id, ltmId(node), "默认区 id 与 v14 完全一致，老记录不会孤立");

  // 三条一起合并，谁都不能被吞掉。
  const { records } = mergeLtm([], [a, b, d], { now: 100 });
  assert.equal(records.length, 3, "三个区各一条，全部保留");
  assert.deepEqual(
    records.map((r) => partitionOf(r)).sort(),
    [DEFAULT_PARTITION, "工作", "论文"].sort(),
    "三个分区各有一条记录",
  );
});
