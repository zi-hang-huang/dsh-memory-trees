/**
 * v14 修复回归：`LIVE_FIELDS` 与设置服务调用的一致性。
 *
 * 这是一个**真实发生过的 bug**：设置页点「启用分区隔离」报
 * `no live fields in patch`。根因是 `partitionsEnabled` 有 schema 定义、
 * 有设置页开关、有后端 update 调用，唯独没进 `LIVE_FIELDS`。
 * `settingsFace.update` 只转发 LIVE_FIELDS 里的键，一个都不匹配时抛错。
 *
 * 这类 bug 的特点是：**纯逻辑测试全绿、schema 校验通过、UI 渲染正常**，
 * 只有真的去点那个开关才炸。因为它错的是「配置项注册」这一层，不是逻辑层。
 *
 * 所以这里用静态检查钉住两条不变量：
 *   1. 代码里 `settingsFace.update({ key: ... })` 用到的每个 key 都必须在 LIVE_FIELDS 里
 *   2. 每个 LIVE_FIELD 都必须在 ConfigSchema 里有定义（否则 withLiveFields 会静默跳过，
 *      表现为「设置页有开关但改了没反应」——比报错更难查）
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, "..", "lib", "index.js"), "utf8");

/** 抽出 LIVE_FIELDS 数组里的所有字符串字面量。 */
function liveFields() {
  const m = src.match(/const LIVE_FIELDS = \[([\s\S]*?)\n\];/);
  assert.ok(m, "找不到 LIVE_FIELDS 定义");
  const body = m[1]
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, "").trim()) // 去掉行尾注释
    .join(" ");
  return [...body.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

/** 抽出 ConfigSchema 里定义的键（`name: z.xxx` 形式，只在 ConfigSchema 块内）。 */
function schemaKeys() {
  const start = src.indexOf("const ConfigSchema = z.object({");
  assert.ok(start >= 0, "找不到 ConfigSchema 定义");
  // 从 ConfigSchema 起，到下一个顶层 `});` 为止（缩进 0 的收尾）。
  const tail = src.slice(start);
  const end = tail.indexOf("\n});");
  assert.ok(end > 0, "找不到 ConfigSchema 收尾");
  const block = tail.slice(0, end);
  const keys = [];
  for (const m of block.matchAll(/^\s{2}([A-Za-z_][A-Za-z0-9_]*):\s*z\./gm)) keys.push(m[1]);
  return keys;
}

/** 抽出所有 `settingsFace.update({ ... })` 里的键名。 */
function settingsUpdateKeys() {
  const keys = [];
  for (const m of src.matchAll(/settingsFace\.update\(\{([\s\S]*?)\}\)/g)) {
    for (const k of m[1].matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:/g)) keys.push(k[1]);
  }
  return [...new Set(keys)];
}

test("LIVE_FIELDS 非空且解析成功", () => {
  const live = liveFields();
  assert.ok(live.length >= 10, `解析到 ${live.length} 个 live 字段，太少，可能正则失效`);
  // 已知的核心字段必须在（防止解析器悄悄退化）
  for (const key of ["retainTokens", "recallEnabled", "conflictDetect"]) {
    assert.ok(live.includes(key), `${key} 应该还在 LIVE_FIELDS 里`);
  }
});

test("settingsFace.update 用到的每个键都在 LIVE_FIELDS 里", () => {
  const live = liveFields();
  const used = settingsUpdateKeys();
  assert.ok(used.length > 0, "没解析到任何 settingsFace.update 调用，正则可能失效");
  for (const key of used) {
    assert.ok(
      live.includes(key),
      `settingsFace.update 用了 "${key}"，但它不在 LIVE_FIELDS 里 ⇒ 设置服务会抛 ` +
        `"no live fields in patch"。这是 v14 阶段2 真实踩过的坑。`,
    );
  }
});

test("partitionsEnabled / defaultPartition 已注册为 live 字段", () => {
  const live = liveFields();
  // 这条就是本次修复的回归钉：漏了它，设置页的「启用分区隔离」开关点不动。
  assert.ok(
    live.includes("partitionsEnabled"),
    "partitionsEnabled 必须在 LIVE_FIELDS 里，否则设置页开关报 no live fields in patch",
  );
  assert.ok(
    live.includes("defaultPartition"),
    "defaultPartition 必须可在设置页改，否则用户只能改 YAML",
  );
});

test("每个 LIVE_FIELD 都在 ConfigSchema 里有定义", () => {
  const live = liveFields();
  const defined = new Set(schemaKeys());
  assert.ok(defined.size >= 10, `ConfigSchema 只解析到 ${defined.size} 个键，正则可能失效`);
  const missing = live.filter((k) => !defined.has(k));
  assert.deepEqual(
    missing,
    [],
    `这些 live 字段在 ConfigSchema 里没有定义：${missing.join(", ")}。` +
      `withLiveFields 会静默跳过它们 ⇒ 设置页有开关但改了没反应（比报错更难查）。`,
  );
});

test("settingsFace.update 空 patch 仍然抛错（守卫仍在）", () => {
  // 防止有人为了「修好这个报错」把守卫删掉——那会让写一个不存在的字段静默成功。
  assert.ok(
    src.includes('throw new Error("no live fields in patch")'),
    "空 patch 的守卫不能被删：静默成功会让写错字段名变得无法察觉",
  );
});
