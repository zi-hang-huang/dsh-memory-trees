/**
 * Tests for the v3 subject extractor (lib/subject.js).
 *
 * The contract (promote-plan §3.1): a confident key when the title/body names one
 * (namespaced config identifier or explicitly quoted short key), null otherwise. Never
 * guess — a wrong subject merges two different facts, so a prose title must yield null.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { extractSubject } from "../lib/subject.js";

test("subject: dotted config path in title", () => {
  assert.equal(extractSubject({ title: "Config.RetainTokens 改成 15000" }), "config.retaintokens");
});

test("subject: same parameter spelled two ways → one key", () => {
  const a = extractSubject({ title: "Config.RetainTokens 是 15000" });
  const b = extractSubject({ title: "config.retaintokens 设为 15000" });
  assert.equal(a, b, "dotted forms fold together");
});

test("subject: snake_case dotted path still works", () => {
  assert.equal(extractSubject({ title: "改 config.retain_tokens 到 15000" }), "config.retain_tokens");
});

test("subject: explicitly quoted key at title head", () => {
  assert.equal(extractSubject({ title: "「保留窗口」: 从 12000 调到 15000" }), "保留窗口");
});

test("subject: quoted key at the very end, after a colon", () => {
  assert.equal(extractSubject({ title: "注意： “barrierPolicy”" }), "barrierpolicy");
});

test("subject: a quoted span BEFORE the colon is not the COLON_QUOTED shape", () => {
  // Regression note: this title used to return "barrierpolicy" — but only because the
  // bare-camelCase path matched `barrierPolicy` inside the quotes. With that path gone
  // the record correctly gets no subject, which is the safer outcome: a bare identifier
  // is an entity, not an attribute.
  assert.equal(extractSubject({ title: "注意 “barrierPolicy”: " }), null);
});

test("subject: identifier from body when title is prose", () => {
  const node = {
    title: "把保留窗口调大了",
    body: "具体是把 config.retainTokens 从 12000 改到 15000，理由是长会话折叠太激进。",
  };
  assert.equal(extractSubject(node), "config.retaintokens");
});

test("subject: pure prose title and body → null (do not guess)", () => {
  assert.equal(extractSubject({ title: "今天讨论的方案不错", body: "我们聊了很久。" }), null);
});

test("subject: empty node → null", () => {
  assert.equal(extractSubject({}), null);
  assert.equal(extractSubject(null), null);
});

test("subject: long quoted span is prose, not a key → falls through to null", () => {
  // 25 chars inside quotes — over the 24-char key cap, so not treated as a key.
  assert.equal(extractSubject({ title: "「这是一句很长的引述超过二十四个字符了」" }), null);
});

test("subject: single capitalised word is NOT a config identifier", () => {
  assert.equal(extractSubject({ title: "Retry 的时机" }), null);
});

test("subject: deterministic — same input twice, same output", () => {
  const n = { title: "Config.BarrierPolicy 设为 newest" };
  assert.equal(extractSubject(n), extractSubject(n));
});

// --- Filenames must never become a subject (measured defect, v10-fix).
//
// On the real store 31/97 superseded records (32%) carried a filename subject, and
// all 8 records under `index.js` — eight *different* pieces of work — retired each
// other down to one survivor. A filename names an entity with unlimited facts; only
// an attribute key (`config.retainTokens`) may supersede.

test("subject: a filename in the title is NOT a subject key", () => {
  assert.equal(extractSubject({ title: "两份 index.js 完全一致，可以同步修改。" }), null);
  assert.equal(extractSubject({ title: "现在添加两条路由，并接入 index.js 的实际调用链路。" }), null);
  assert.equal(extractSubject({ title: "关键证据在 index.js 第 14–15 行" }), null);
});

test("subject: common code/config file names are all rejected", () => {
  for (const name of ["package.json", "client.ts", "main.c", "world.py", "recall.js", "README.md"]) {
    assert.equal(extractSubject({ title: `改一下 ${name} 里的逻辑` }), null, `${name} 不该成为 subject`);
  }
});

test("subject: a path-qualified filename is still a filename", () => {
  assert.equal(extractSubject({ title: "lib/index.js 手写，后端不依赖客户端构建" }), null);
});

test("subject: packaged-app artefacts are filenames, not keys", () => {
  assert.equal(extractSubject({ title: "resources/app.asar 里的构建产物是陈旧的" }), null);
});

test("subject: media deliverables are entities, not keys", () => {
  for (const name of ["R-T_fit.png", "report.pdf", "data.csv", "slide.pptx"]) {
    assert.equal(extractSubject({ title: `重新输出 ${name}` }), null, `${name} 是交付物，不该成为 subject`);
  }
});

test("subject: a domain name is an entity, not a key", () => {
  for (const name of ["github.com", "npmjs.org", "example.io"]) {
    assert.equal(extractSubject({ title: `从 ${name} 拉的` }), null, `${name} 是域名，不该成为 subject`);
  }
});

test("subject: a filename in the BODY is not picked up either", () => {
  assert.equal(
    extractSubject({ title: "接线点清楚了", body: "先看 index.js 里服务启动处和 createConflictJob 返回的 asked" }),
    null,
  );
});

test("subject: a real config key still wins when the title also mentions a file", () => {
  // The filename appears FIRST; the extractor must skip it and keep scanning rather
  // than returning the file (which is what the old first-match behaviour did).
  assert.equal(extractSubject({ title: "在 index.js 里把 Config.RetainTokens 改成 8000" }), "config.retaintokens");
});

test("subject: a dotted path that is not a file extension still works", () => {
  assert.equal(extractSubject({ title: "Config.Retain.Tokens 调到 8000" }), "config.retain.tokens");
});

// --- Bare identifiers are entities, not attributes (measured defect, v10-fix 2).
//
// Filenames were only ONE shape of entity. The extractor also accepted bare camelCase
// and bare snake_case, which cover function names, variable names, module names,
// project names and tool names. On the real store those two shapes produced 10.8% of
// all subjects but 58.8% of every retirement — and all four records under
// `conflictdetect` said different, non-contradictory things and retired each other
// down to one survivor. A blacklist cannot enumerate every proper noun, so the rule is
// inverted: only a NAMESPACED identifier may supersede.

test("subject: a bare camelCase function name is NOT a subject key", () => {
  for (const name of ["conflictDetect", "mergeLtm", "seqRange", "retainTokens", "maxHeight"]) {
    assert.equal(extractSubject({ title: `检查 ${name} 的实现` }), null, `${name} 是实体，不该成为 subject`);
  }
});

test("subject: a bare snake_case name is NOT a subject key", () => {
  for (const name of ["dynamic_control", "chunk_size", "memory_fetch", "project_data"]) {
    assert.equal(extractSubject({ title: `看一下 ${name} 这块` }), null, `${name} 是实体，不该成为 subject`);
  }
});

test("subject: a bare identifier in the body is rejected too", () => {
  const node = { title: "接线点清楚了", body: "先看 createConflictJob 返回的 asked，再决定怎么接。" };
  assert.equal(extractSubject(node), null);
});

test("subject: the four conflictdetect records no longer collapse into one", () => {
  // These four were all retired down to a single survivor on the real store, although
  // none of them contradicts another. None may now claim a subject.
  const titles = [
    "`conflictDetect` 是一个三态枚举，现有的 BOOL_FIELDS 和 NUM_FIELDS 都无法容纳它。",
    "客户端产物确实陈旧：`lib/client.js` 里没有 `conflictDetect`。",
    "产物正确：外壳形态完好，`conflictDetect` 和三态标签都在。",
    "CHANGELOG 已经写完。现在检查 README 里 conflictDetect 的说明位置。",
  ];
  for (const title of titles) {
    assert.equal(extractSubject({ title }), null, `「${title.slice(0, 20)}…」不该互相作废`);
  }
});
