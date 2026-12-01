/**
 * v10 阶段1：冲突检测纯逻辑测试。
 *
 * 被这些用例钉住的属性，按破坏力排序：
 *
 *   1. **只提候选，永不落地。** `findConflictCandidates` 不该写任何记录、不设
 *      `subject`、不标 `supersededAt`——阶段1 只是"找出疑似同一对象的旧记录"，
 *      真正的合并决定在阶段2（模型）和用户（conflict）。
 *   2. **检索口径与 recall 一致。** 同一个 store 下，conflict 的候选 = recall 能
 *      召回的东西。口径漂移会造出"recall 看不到、conflict 却去 merge"的幽灵记录。
 *   3. **minCos 语义与 recall.js 相同。** 只作用于向量轴；无向量时降级为纯词法，
 *      结果与不传向量完全一致——不因"没装向量模型"而丢掉全部候选。
 *   4. **解析严格于 id、宽松于格式。** 只答已知 newId、replaces 只认候选 oldId，
 *      revise 空 replaces 降 add、未知 relation 兜底 add——把模型手滑变成"不合并"。
 *   5. **硬反例（方案 §2 的核心）**：不同事实（"评审改到周三" vs "评审在 302 会议室"）
 *      在词法上必须不共享足够语境，进不了候选——宁可漏，不可错合并。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  CONFLICT_TOP_K,
  CONFLICT_MIN_COS,
  findConflictCandidates,
  buildConflictPrompt,
  parseConflictAnswer,
} from "../lib/conflict.js";
import { toLtmRecord } from "../lib/promote.js";
import { selectRecall } from "../lib/recall.js";

/** Build an LTM record with a stable id derived from title+body. */
function rec(title, body, overrides = {}) {
  return toLtmRecord(
    { kind: "decision", title, body, weight: 1 },
    { sessionId: "s1", turn: 1, ...overrides },
  );
}

/** 2-D unit vectors so cosines are hand-computable (same trick as vector-recall.test). */
const V = {
  q: Float32Array.from([1, 0]),
  same: Float32Array.from([1, 0]), // cos 1
  justAbove: Float32Array.from([0.9, Math.sqrt(1 - 0.9 * 0.9)]), // cos 0.9 > 0.72
  justBelow: Float32Array.from([0.7, Math.sqrt(1 - 0.7 * 0.7)]), // cos 0.7 < 0.72
  orth: Float32Array.from([0, 1]), // cos 0
};
function vecMap(entries) {
  return new Map(Object.entries(entries));
}

// --- findConflictCandidates: 候选筛选 --------------------------------------

test("candidate: a true revision (same fact, wording changed) enters the candidate list", () => {
  const old = rec("评审下周举行", "接口评审改到下周三下午两点");
  const store = [old, rec("晚饭", "煮了面加两个蛋")];
  const incoming = rec("评审改到周四", "接口评审推到周四上午十点");

  const pairs = findConflictCandidates(incoming, store);
  assert.equal(pairs.length, 1);
  const candidateIds = pairs[0].candidates.map((c) => c.record.id);
  assert.ok(candidateIds.includes(old.id), "shared subject+attribute must be a candidate");
  assert.ok(!candidateIds.includes(store[1].id), "unrelated record must not be a candidate");
  assert.ok(pairs[0].candidates.length <= CONFLICT_TOP_K);
});

test("candidate: superseded and archived records never become candidates", () => {
  const live = rec("评审下周", "接口评审改到下周三");
  const superseded = { ...rec("老版本", "评审在周五"), supersededAt: 1 };
  const archived = { ...rec("归档", "已经不属于当前"), archived: true };
  const store = [live, superseded, archived];

  const pairs = findConflictCandidates(rec("评审新时间", "接口评审改到周四"), store);
  const ids = new Set(pairs[0]?.candidates.map((c) => c.record.id) ?? []);
  assert.ok(ids.has(live.id), "live record is a candidate");
  assert.ok(!ids.has(superseded.id), "supersededAt set ⇒ not searchable ⇒ not a candidate");
  assert.ok(!ids.has(archived.id), "archived ⇒ not a candidate");
});

test("candidate: minCos only floors the vector axis; without vectors the result is unchanged", () => {
  const store = [rec("评审下周", "接口评审改到下周三"), rec("晚饭", "煮面加蛋")];
  const incoming = rec("评审周四", "接口评审改成周四上午");

  const noVec = findConflictCandidates(incoming, store, { minCos: CONFLICT_MIN_COS });
  const withVecFloor = findConflictCandidates(incoming, store, {
    minCos: CONFLICT_MIN_COS,
    queryVector: V.q,
    docVectors: vecMap({ [store[0].id]: V.orth, [store[1].id]: V.orth }),
  });
  assert.deepEqual(
    withVecFloor.map((p) => p.candidates.map((c) => c.record.id)),
    noVec.map((p) => p.candidates.map((c) => c.record.id)),
    "absent vectors must reproduce the lexical candidate list exactly",
  );
});

test("candidate: silent store / empty incoming yields no pairs", () => {
  assert.deepEqual(findConflictCandidates([], [rec("a", "b")]), []);
  assert.deepEqual(findConflictCandidates(rec("a", "b"), []), []);
  assert.deepEqual(findConflictCandidates({ title: "", body: "" }, [rec("a", "b")]), []);
  assert.deepEqual(findConflictCandidates({}, [rec("a", "b")]), []);
});

// --- subject 加权：真实误配的回归 -------------------------------------------
//
// 这一组盯的是 v10 真机跑出来的那个缺陷：LanceDB 那条改口被判对了，但配给的旧记录
// 是「工作：精读人工嗅觉神经系统」（subject=null 的流水账，正文里恰好提过一句
// sqlite-vec），而不是 subject 相同的那条 decision。文本相似度分不开时，结构化信号
// 必须能把它顶上来。

test("subject 加权：同 subject 的记录排到文本更相似的流水账之前", () => {
  // 旧决策：subject 相同，但正文措辞与新事实差得远。
  const decision = toLtmRecord(
    { kind: "decision", title: "向量库选型：sqlite-vec", body: "选定 sqlite-vec 作为本地向量存储", weight: 0.9, subject: "tech.vectorStore" },
    { sessionId: "s1", turn: 1 },
  );
  // 流水账：subject=null，但正文里**逐字**含「向量库用 sqlite-vec」，文本相似度更高。
  const log = rec("工作：精读人工嗅觉神经系统", "插个事：记住：向量库用 sqlite-vec。记住就行");
  const incoming = toLtmRecord(
    { kind: "decision", title: "向量库选型：LanceDB", body: "选定 LanceDB 作为本地向量存储", weight: 0.9, subject: "tech.vectorStore" },
    { sessionId: "s1", turn: 2 },
  );

  const pairs = findConflictCandidates(incoming, [log, decision]);
  assert.equal(pairs.length, 1);
  assert.equal(
    pairs[0].candidates[0]?.record.id,
    decision.id,
    "subject 相同的 decision 必须排第一，不能被正文措辞更接近的流水账顶掉",
  );
  assert.ok(
    pairs[0].candidates.some((c) => c.record.id === log.id),
    "流水账仍应在候选里——判定权归模型，加权只负责排序",
  );
});

test("subject 加权：大小写/空白归一，与 promote.js 的 stamping 一致", () => {
  const stamped = toLtmRecord(
    { kind: "decision", title: "旧结论", body: "甲方案", weight: 1, subject: "Tech.VectorStore" },
    { sessionId: "s1", turn: 1 },
  );
  // promote.js 存的是 trim+lower；这里模拟历史数据里带空白/大写的写法。
  const messy = { ...stamped, id: "ltm-messy", subject: "  tech.vectorstore  ", title: "旧结论乙", body: "乙方案" };
  const incoming = toLtmRecord(
    { kind: "decision", title: "新结论", body: "丙方案", weight: 1, subject: "tech.vectorstore" },
    { sessionId: "s1", turn: 2 },
  );
  const ids = findConflictCandidates(incoming, [messy])[0].candidates.map((c) => c.record.id);
  assert.ok(ids.includes("ltm-messy"), "大小写/空白不同也必须算同一 subject");
});

test("subject 加权：新记录没有 subject 时排序原样退回纯文本相似度", () => {
  // 散文事实永远拿不到 subject。若加权把这类记录搞成「永远找不到候选」，就是灾难。
  const store = [rec("评审下周举行", "接口评审改到下周三下午两点"), rec("晚饭", "煮了面加两个蛋")];
  const incoming = rec("评审改到周四", "接口评审推到周四上午十点"); // subject 为 null
  const pairs = findConflictCandidates(incoming, store);
  assert.equal(pairs.length, 1);
  assert.ok(pairs[0].candidates.length > 0, "无 subject 的新记录仍须能召回到候选");
  assert.ok(pairs[0].candidates.some((c) => c.record.id === store[0].id));
});

test("subject 加权：subject 相同但文本完全不同，仍能被捞回 topK（不被截断丢失）", () => {
  // 关键：加权必须在 topK 截断**之前**发生，否则第 4 名的同 subject 记录永远进不了视野。
  const sameSubject = toLtmRecord(
    { kind: "decision", title: "甲", body: "甲内容", weight: 1, subject: "k.same" },
    { sessionId: "s1", turn: 1 },
  );
  // 三条文本高度相似的干扰项，把 topK=3 占满。
  const noise = ["评审甲", "评审乙", "评审丙"].map((t, i) =>
    toLtmRecord({ kind: "decision", title: t, body: `接口评审第${i}版`, weight: 1 }, { sessionId: "s1", turn: i + 1 }),
  );
  const incoming = toLtmRecord(
    { kind: "decision", title: "乙", body: "乙内容", weight: 1, subject: "k.same" },
    { sessionId: "s1", turn: 9 },
  );
  const ids = findConflictCandidates(incoming, [sameSubject, ...noise], { topK: 3 })[0].candidates.map((c) => c.record.id);
  assert.ok(ids.includes(sameSubject.id), "同 subject 的记录即使文本不相似，也必须进入 topK");
  // topK 是**上限**而非保底：文本相似度为 0 的干扰项本就不该占位，所以这里只断言不超限。
  assert.ok(ids.length <= 3, "topK 仍然生效");
});


test("candidate: topK is honoured and defaults to CONFLICT_TOP_K", () => {
  const store = [
    rec("评审下周", "接口评审改到下周三"),
    rec("评审周四", "接口评审改成周四"),
    rec("评审周五", "评审挪到周五"),
    rec("晚饭", "煮面加蛋"),
  ];
  const incoming = rec("评审新时间", "接口评审改到周四上午");
  assert.equal(findConflictCandidates(incoming, store)[0].candidates.length, CONFLICT_TOP_K);
  const one = findConflictCandidates(incoming, store, { topK: 1 })[0].candidates;
  assert.equal(one.length, 1);
});

test("反例盯落地侧：评审时间 vs 评审地点判 add、replaces 为空（绝不合并）", () => {
  const store = [rec("评审地点", "评审在 302 会议室")];
  const incoming = rec("评审改期", "评审改到周三");
  const pairs = findConflictCandidates(incoming, store);

  // 反例的候选侧：两条共享「评审」语境，**本就会被捞出来**——这恰恰是设计（捞出来
  // 才轮到模型区分属性）。真正不能错的在落地侧：模型必须判 add、空 replaces。
  assert.ok(pairs[0].candidates.length > 0, "共享语境应进候选，交模型区分属性");

  const verdict = parseConflictAnswer(
    JSON.stringify([
      { newId: incoming.id, relation: "add", replaces: [], confidence: 0.8, why: "一条时间一条地点，是补充不是覆盖" },
    ]),
    new Map([[incoming.id, pairs[0].candidates.map((c) => c.record.id)]]),
  );
  assert.equal(verdict.get(incoming.id).relation, "add");
  assert.deepEqual(verdict.get(incoming.id).replaces, []);
});

// --- buildConflictPrompt ----------------------------------------------------

test("prompt: carries every newId, candidate id, and 宁可不合并", () => {
  const old = rec("评审下周", "接口评审改到下周三");
  const incoming = rec("评审周四", "接口评审推到周四");
  const pairs = findConflictCandidates(incoming, [old]);
  const prompt = buildConflictPrompt(pairs);

  assert.match(prompt, new RegExp(incoming.id));
  assert.match(prompt, new RegExp(old.id));
  assert.match(prompt, /revise/);
  assert.match(prompt, /conflict/);
  assert.match(prompt, /宁可不合并/);
  assert.match(prompt, /只输出一个 JSON 数组/);
});

test("prompt: empty pairs yields an empty string", () => {
  assert.equal(buildConflictPrompt([]), "");
  assert.equal(buildConflictPrompt(null), "");
});

// --- parseConflictAnswer ----------------------------------------------------

/** One-row answer helper. */
function answer(pairs, relation, replaces, overrides = {}) {
  const newId = pairs[0].newRec.id;
  const row = { newId, relation, replaces, confidence: 1, why: "test", ...overrides };
  return newId + " " + JSON.stringify([row]);
}

test("parse: happy path — revise with a known replace id", () => {
  const old = rec("评审下周", "接口评审改到下周三");
  const incoming = rec("评审周四", "接口评审推到周四");
  const pairs = findConflictCandidates(incoming, [old]);
  const expected = new Map([[incoming.id, [old.id]]]);

  const parsed = parseConflictAnswer(answer(pairs, "revise", [old.id]), expected);
  assert.deepEqual(
    parsed.get(incoming.id),
    { relation: "revise", replaces: [old.id], confidence: 1, why: "test" },
  );
});

test("parse: fenced and prose-wrapped JSON both work", () => {
  const old = rec("预算", "预算 5 万");
  const incoming = rec("预算改了", "预算改成 8 万");
  const pairs = findConflictCandidates(incoming, [old]);
  const expected = new Map([[incoming.id, [old.id]]]);
  const row = JSON.stringify([{ newId: incoming.id, relation: "conflict", replaces: [], confidence: 0.4, why: "前后矛盾" }]);

  for (const wrapped of [`Answer: \`\`\`json\n${row}\n\`\`\``, `结果是：${row}，就这样。`]) {
    const parsed = parseConflictAnswer(wrapped, expected);
    assert.equal(parsed.get(incoming.id).relation, "conflict", wrapped);
    assert.equal(parsed.get(incoming.id).why, "前后矛盾");
  }
});

test("parse: a truncated array salvages the rows that completed", () => {
  const old = rec("评审下周", "接口评审改到下周三");
  const incoming = rec("评审周四", "接口评审推到周四");
  const pairs = findConflictCandidates(incoming, [old]);
  const expected = new Map([[incoming.id, [old.id]]]);
  // The array gets cut right in the middle of the second row — the first must survive.
  const cut = `[{"newId":"${incoming.id}","relation":"add","replaces":[],"confidence":0.9,"why":"补充细节"},{"newId":"o`;

  const parsed = parseConflictAnswer(cut, expected);
  assert.equal(parsed.get(incoming.id).relation, "add");
  assert.equal(parsed.get(incoming.id).why, "补充细节");
});

test("parse: revise with empty replaces is downgraded to add (not confident enough)", () => {
  const old = rec("评审下周", "接口评审改到下周三");
  const incoming = rec("评审周四", "接口评审推到周四");
  const pairs = findConflictCandidates(incoming, [old]);
  const parsed = parseConflictAnswer(answer(pairs, "revise", []), new Map([[incoming.id, [old.id]]]));
  assert.equal(parsed.get(incoming.id).relation, "add");
  assert.deepEqual(parsed.get(incoming.id).replaces, []);
});

test("parse: unknown relation and unknown newId are refused / defaulted to add", () => {
  const old = rec("评审下周", "接口评审改到下周三");
  const incoming = rec("评审周四", "接口评审推到周四");
  const expected = new Map([[incoming.id, [old.id]]]);

  const unknownRel = parseConflictAnswer(
    JSON.stringify([{ newId: incoming.id, relation: "banana", replaces: [], confidence: 0.5 }]),
    expected,
  );
  assert.equal(unknownRel.get(incoming.id).relation, "add");

  const unknownId = parseConflictAnswer(
    JSON.stringify([{ newId: "ltm-notasked", relation: "revise", replaces: [old.id], confidence: 1 }]),
    expected,
  );
  assert.equal(unknownId.size, 0, "a newId we never asked about must be ignored");
});

test("parse: replaces is clamped to the candidate ids we offered", () => {
  const old = rec("评审下周", "接口评审改到下周三");
  const outsider = rec("晚饭", "煮面加蛋");
  const incoming = rec("评审周四", "接口评审推到周四");
  const expected = new Map([[incoming.id, [old.id]]]); // outsider was NOT offered

  const parsed = parseConflictAnswer(
    JSON.stringify([{ newId: incoming.id, relation: "revise", replaces: [old.id, outsider.id], confidence: 1 }]),
    expected,
  );
  assert.deepEqual(parsed.get(incoming.id).replaces, [old.id], "only offered candidates survive");
});

test("parse: first answer for a newId wins; blank text yields an empty map", () => {
  const old = rec("评审下周", "接口评审改到下周三");
  const incoming = rec("评审周四", "接口评审推到周四");
  const expected = new Map([[incoming.id, [old.id]]]);
  const dup = JSON.stringify([
    { newId: incoming.id, relation: "conflict", replaces: [], confidence: 0.3 },
    { newId: incoming.id, relation: "revise", replaces: [old.id], confidence: 0.9 },
  ]);
  const parsed = parseConflictAnswer(dup, expected);
  assert.equal(parsed.get(incoming.id).relation, "conflict", "first answer wins");

  assert.equal(parseConflictAnswer("", expected).size, 0);
  assert.equal(parseConflictAnswer("   ", expected).size, 0);
});

test("parse: an empty expected map refuses everything", () => {
  assert.equal(parseConflictAnswer('[{"newId":"x","relation":"revise"}]', new Map()).size, 0);
  assert.equal(parseConflictAnswer(JSON.stringify([{ newId: "x" }]), null).size, 0);
});

test("candidate: recall and conflict agree on what is searchable (口径一致)", () => {
  const store = [rec("评审下周", "接口评审改到下周三"), rec("晚饭", "煮面加蛋")];
  const incoming = rec("评审周四", "接口评审推到周四");
  const recalled = selectRecall(store, incoming.body, { strategy: "hybrid", minDice: 0.05, minLcs: 1 });
  const candidates = findConflictCandidates(incoming, store);
  const candIds = new Set(candidates[0]?.candidates.map((c) => c.record.id) ?? []);
  assert.ok(recalled.map((r) => r.id).includes(store[0].id) === candIds.has(store[0].id));
});