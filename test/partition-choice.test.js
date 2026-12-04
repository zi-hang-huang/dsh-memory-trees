/**
 * 「点记忆区要不要真的发请求」——纯判定的回归测试。
 *
 * 这里钉住的是一个真实发生过的 bug（用户报：「选默认没用，必须换一个区才锁定」）。
 *
 * 根因：原实现 `if (busy || name === view.own) return;`。未选定的会话里
 * `own` 是后端回退出来的默认区名，于是点「default」被误判成「没变化」而短路，
 * 请求发不出去，`chosen` 永远 false，输入框永久被拦。
 *
 * 这组测试的价值在于：这个 bug 在代码层面只差一个 `chosen === true &&`，
 * 肉眼 review 很容易再漏一次。所以把四种组合逐一钉死。
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { shouldSkipChoose } from "../src/client/partition-choice.js";

// ── 核心回归：未选定时点默认区必须发请求 ──────────────────────

test("未选定 + 点默认区（own 也是默认区）⇒ 必须发请求，这是原 bug 的场景", () => {
  // 这一行就是用户遇到的情况：界面上 default 打着勾（own === "default"），
  // 但 chosen 是 false。点 default 必须真的发出请求去锁定。
  const view = { chosen: false, own: "default" };
  assert.equal(
    shouldSkipChoose(false, view, "default"),
    false,
    "未选定时点当前显示的回退区 = 作出选择，绝不能短路",
  );
});

test("未选定 + 点别的区 ⇒ 必须发请求", () => {
  assert.equal(shouldSkipChoose(false, { chosen: false, own: "default" }, "小空间"), false);
});

// ── 已锁定时的短路仍然要生效 ────────────────────────────────

test("已锁定 + 点当前区 ⇒ 短路（真没变化）", () => {
  assert.equal(
    shouldSkipChoose(false, { chosen: true, own: "default" }, "default"),
    true,
    "已锁定时点当前区确实无事可做",
  );
});

test("已锁定 + 点别的区 ⇒ 不短路（让后端回 already-chosen，前端据此刷新状态）", () => {
  // 前端不该自己拦这个：后端返回 already-chosen 后前端会把 view 刷成最新，
  // 这条路径是 v14-b 的正常分支，不是错误。
  assert.equal(shouldSkipChoose(false, { chosen: true, own: "default" }, "小空间"), false);
});

// ── 边界 ────────────────────────────────────────────────────

test("busy 时一律短路（避免重复提交）", () => {
  assert.equal(shouldSkipChoose(true, { chosen: false, own: "default" }, "default"), true);
  assert.equal(shouldSkipChoose(true, { chosen: false, own: "default" }, "小空间"), true);
});

test("view 还没读到时短路（没有 own 可比，也不该盲发）", () => {
  assert.equal(shouldSkipChoose(false, null, "default"), true);
  assert.equal(shouldSkipChoose(false, undefined, "default"), true);
});
