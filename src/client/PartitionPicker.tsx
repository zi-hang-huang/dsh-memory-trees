/**
 * v14-b：输入框下方的「记忆区」选择控件。
 *
 * 挂在 `conversation.input.left` 槽位（kind: 'list', scope: 'session'）。
 *
 * ── 行为（v14-b 起）────────────────────────────────────────────
 *
 * **一个会话只选一次，选定即锁定。** 中途换区会让同一条会话的记忆裂成两半：
 * 前半段留在旧区、后半段进新区，而记录的 `partition` 在 promote 写入那一刻就
 * 固化了，切回来也拼不回完整历史。所以与其让用户切来切去，不如一开始就定下来。
 *
 * 因此有两个状态：
 *   1. **未选定**（`chosen === false`）——通过 `ctx.conversation.blocks` 把输入框
 *      置为 inert，占位文字提示「先选记忆区」。用户不选就发不出消息。
 *   2. **已选定**（`chosen === true`）——解除拦截，控件变成只读的当前区标签。
 *
 * ── 两个必须遵守的约束（都是踩过的坑）────────────────────────────
 *
 * 1. **组件必须在 render 回调外提前创建**。`slots.register` 的第二个参数如果是
 *    `() => React.createElement(makeComponent())` 这样每次调用都产生新的组件类型，
 *    React 会把整棵子树卸载重挂。dsh-meme 实测过：turn 流式输出时每秒重建 20+ 次，
 *    每次都会唤醒宿主里的全量 MutationObserver。所以这里在模块顶层建好组件，
 *    render 回调只负责传 props。
 *
 * 2. **槽位是 session 作用域，props.sessionId 才是当前会话**。不要用 ctx 上的
 *    scopeOf —— 那是插件作用域，不是会话 id。
 */

import * as React from "react";
import { shouldSkipChoose } from "./partition-choice.js";

const HOST_URL = "http://127.0.0.1:7788";

/**
 * 颜色令牌。与 SettingsPage.tsx / PartitionManager.tsx 保持一致
 * （插件没有共享 theme 模块，三处独立定义；改配色时三处都要改）。
 */
const C = {
  label: "var(--dsw-alias-label-primary, #e6e6e6)",
  tertiary: "var(--dsw-alias-label-tertiary, #8a8a8a)",
  border: "var(--dsw-alias-border-l2, #3a3a3d)",
  card: "var(--dsw-alias-layer-2, #26262a)",
  accent: "var(--dsw-alias-state-business-primary, #5b8def)",
  danger: "#e07b7b",
  ok: "#6ec07a",
};

type Row = {
  name: string;
  visibility: string;
  builtin: boolean;
  count: number;
  current: boolean;
};

type View = {
  enabled: boolean;
  own: string;
  /** v14-b: 这个会话是否已经选过区。false ⇒ 要拦住输入。 */
  chosen: boolean;
  rows: Row[];
};

/** 未选区时给用户看的占位文字。也是 `conversation.blocks` 的 reason。 */
const PROMPT = "请先选择本会话的记忆区";

/**
 * 控件本体。props 来自槽位运行时：sessionId / input / inputActions。
 *
 * 不碰输入框内容（`input`/`inputActions` 用不上）——这个控件只决定「记忆从哪读」，
 * 与「要发什么」无关。拿到它们只是为了对齐宿主传参习惯，避免 props 解构报错。
 */
function PartitionPicker(props: any) {
  const sessionId: string = typeof props?.sessionId === "string" ? props.sessionId : "";

  const [view, setView] = React.useState<View | null>(null);
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const rootRef = React.useRef<HTMLDivElement | null>(null);

  const load = React.useCallback(() => {
    if (sessionId === "") return;
    setError(null);
    fetch(`${HOST_URL}/session-partition.get?sessionId=${encodeURIComponent(sessionId)}`, {
      cache: "no-store",
    })
      .then(async (r) => {
        const body = await r.json().catch(() => ({}));
        if (!r.ok || !body || body.ok !== true) {
          // 服务不在（插件没挂载 / 7788 没起）——静默不显示控件，不要在输入框旁边
          // 挂一个报错框，那会干扰正常对话。
          setView(null);
          return;
        }
        setView({
          enabled: body.enabled === true,
          own: String(body.own ?? "default"),
          chosen: body.chosen === true,
          rows: Array.isArray(body.rows) ? body.rows : [],
        });
      })
      .catch(() => setView(null));
  }, [sessionId]);

  // sessionId 变了（切会话）就重新读——否则会沿用上一个会话的分区显示。
  React.useEffect(load, [load]);

  // ── 未选区 ⇒ 拦住输入 ────────────────────────────────────────
  //
  // 用宿主的 ComposerBlocks（`ctx.conversation.blocks`），这是官方给插件的
  // 「让某个会话的输入框变 inert 并给出自己的理由」的入口。它比 DOM 操作可靠：
  // 宿主会在输入栏渲染时把 reason 当成 placeholder，并且拒绝提交。
  //
  // 依赖 `shouldBlock` 而不是 `view`：view 为 null（服务不可用）时必须**清除**拦截，
  // 否则一次读失败会让用户永远发不出消息。
  //
  // ⚠ 两个必须守住的点（v14-b 首版就是在这里把渲染进程打成死循环的）：
  //   1. **写入 effect 的 deps 只能是原始值**。以前 deps 里放了 `props.conversation`
  //      和 `view` 两个对象，宿主重渲染一旦换引用 effect 就重跑；而 cleanup 里
  //      `set(undefined)`、setup 里 `set({ reason })` 一清一设，store 每次都算"变了"，
  //      再触发重渲染 ⇒ 闭环。渲染进程单核 100%，连 CDP 都注入不进去。
  //   2. **别在 cleanup 里撤销写入**，只在组件卸载/切会话时清一次。中间态的清空
  //      交给正常写入路径（shouldBlock 变 false 时写 undefined）。
  const blocksApi: any = props?.conversation?.blocks;
  const blocksRef = React.useRef<any>(blocksApi);
  blocksRef.current = blocksApi;
  const shouldBlock = view !== null && view.enabled === true && view.chosen === false;
  const writtenRef = React.useRef<{ sessionId: string | null; blocked: boolean | null }>({
    sessionId: null,
    blocked: null,
  });
  React.useEffect(() => {
    const blocks = blocksRef.current;
    if (!blocks || typeof blocks.set !== "function" || sessionId === "") return;
    if (writtenRef.current.sessionId === sessionId && writtenRef.current.blocked === shouldBlock) return;
    writtenRef.current = { sessionId, blocked: shouldBlock };
    blocks.set(sessionId, shouldBlock ? { reason: PROMPT } : undefined);
  }, [sessionId, shouldBlock]);
  // 卸载 / 切会话时清掉本会话的拦截，否则这个会话会一直发不出消息。
  React.useEffect(() => {
    if (sessionId === "") return;
    return () => {
      const blocks = blocksRef.current;
      if (blocks && typeof blocks.set === "function") blocks.set(sessionId, undefined);
    };
  }, [sessionId]);

  // 点外面关掉。只在打开时挂监听，避免每个会话都常驻一个 document 监听。
  React.useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const choose = React.useCallback(
    (name: string) => {
      // 只在「已锁定且点的是当前区」时短路。**不能只比 name === view.own**：
      // 未选定会话时后端把 own 回退成 default，用户点 default 会被这条判成
      // 「没变化」而直接 return，请求根本发不出去 ⇒ chosen 永远是 false，
      // 输入框永久被拦。这正是「选默认没用、必须换一个区才锁定」的根因。
      // 判据抽到 partition-choice.js，那里有离线测试钉住。
      if (shouldSkipChoose(busy, view, name)) {
        setOpen(false);
        return;
      }
      setBusy(true);
      setError(null);
      fetch(`${HOST_URL}/session-partition.set`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ sessionId, partition: name }),
      })
        .then(async (r) => {
          const body = await r.json().catch(() => ({}));
          if (!r.ok || !body || body.ok !== true) {
            // `already-chosen` 是 v14-b 的正常结果（会话已锁定），不是故障，
            // 不显示红字；直接刷新成当前状态即可。
            if (body?.reason === "already-chosen") {
              setView({
                enabled: body.enabled === true,
                own: String(body.own ?? "default"),
                chosen: body.chosen === true,
                rows: Array.isArray(body.rows) ? body.rows : [],
              });
              setOpen(false);
              return;
            }
            setError(String(body?.reason ?? `HTTP ${r.status}`));
            return;
          }
          setView({
            enabled: body.enabled === true,
            own: String(body.own ?? "default"),
            chosen: body.chosen === true,
            rows: Array.isArray(body.rows) ? body.rows : [],
          });
          setOpen(false);
        })
        .catch((e: any) => setError(String(e?.message ?? e)))
        .finally(() => setBusy(false));
    },
    [busy, sessionId, view],
  );

  // 功能没开、或读不到服务、或没有会话 → 不渲染任何东西。
  // 输入框旁边多一个灰按钮比没有更糟：用户会去点它。
  if (!view || !view.enabled) return null;

  const current = view.rows.find((r) => r.name === view.own) ?? null;
  const label = current ? current.name : view.own;
  const locked = view.chosen === true;

  // 已锁定 ⇒ 纯标签，不可点开。未锁定 ⇒ 按钮，点开选区。
  const button = React.createElement(
    "button",
    {
      onClick: locked ? undefined : () => setOpen((v) => !v),
      disabled: busy || locked,
      title: locked
        ? `本会话的记忆区已锁定为「${label}」（新开会话才能换区）`
        : "选择本会话使用的记忆区（选定后不可更改）",
      style: {
        font: "inherit",
        fontSize: 12,
        padding: "4px 9px",
        borderRadius: 6,
        border: `1px solid ${locked ? "transparent" : C.border}`,
        background: !locked && open ? C.card : "transparent",
        color: locked ? C.tertiary : C.label,
        cursor: locked ? "default" : busy ? "default" : "pointer",
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        opacity: busy ? 0.6 : 1,
        whiteSpace: "nowrap",
      },
    },
    React.createElement("span", { "aria-hidden": true, style: { fontSize: 11 } }, locked ? "🔒" : "📁"),
    React.createElement("span", null, label),
    locked
      ? null
      : React.createElement("span", { "aria-hidden": true, style: { fontSize: 9, opacity: 0.7 } }, "▾"),
  );

  // 锁定后不再提供菜单——这是「选一次就定」的界面表达。
  const menu = open && !locked
    ? React.createElement(
        "div",
        {
          style: {
            position: "absolute",
            bottom: "100%",
            left: 0,
            marginBottom: 6,
            minWidth: 220,
            background: C.card,
            border: `1px solid ${C.border}`,
            borderRadius: 8,
            padding: 6,
            zIndex: 40,
            boxShadow: "0 6px 20px rgba(0,0,0,0.35)",
          },
        },
        React.createElement(
          "div",
          { style: { fontSize: 10, color: C.tertiary, padding: "4px 8px 6px", lineHeight: 1.6 } },
          "选定后本会话不可再更改",
        ),
        ...view.rows.map((r) =>
          React.createElement(
            "button",
            {
              key: r.name,
              onClick: () => choose(r.name),
              disabled: busy,
              style: {
                display: "flex",
                alignItems: "center",
                gap: 8,
                width: "100%",
                font: "inherit",
                fontSize: 12,
                padding: "6px 8px",
                borderRadius: 5,
                border: 0,
                background: r.current ? "rgba(91,141,239,0.15)" : "transparent",
                color: C.label,
                cursor: busy ? "default" : "pointer",
                textAlign: "left",
              },
            },
            React.createElement(
              "span",
              { style: { width: 12, color: C.accent } },
              r.current ? "✓" : "",
            ),
            React.createElement("span", { style: { flex: 1 } }, r.name),
            React.createElement(
              "span",
              { style: { fontSize: 10, color: C.tertiary } },
              // 0 条要显眼——选进去等于接下来什么也想不起来。
              r.count === 0 ? "0 条（空）" : `${r.count} 条`,
            ),
            r.visibility === "private"
              ? React.createElement(
                  "span",
                  { style: { fontSize: 9, color: C.tertiary, border: `1px solid ${C.border}`, borderRadius: 3, padding: "0 3px" } },
                  "私有",
                )
              : null,
          ),
        ),
        error
          ? React.createElement(
              "div",
              { style: { fontSize: 10, color: C.danger, padding: "6px 8px 2px", lineHeight: 1.5 } },
              `选择失败：${error}`,
            )
          : null,
      )
    : null;

  return React.createElement(
    "div",
    { ref: rootRef, style: { position: "relative", display: "inline-block" } },
    button,
    menu,
  );
}

/**
 * 注册控件。返回 disposer。
 *
 * 注意 `PartitionPicker` 是模块级函数——见文件头注释第 1 条。
 */
export function registerPartitionPicker(ctx: any) {
  const register = () =>
    ctx.slots.register(
      {
        name: "conversation.input.left",
        id: "dsh-memory-partition",
        order: 40,
        label: "记忆区",
      },
      (props: any) =>
        React.createElement(PartitionPicker, { ...props, conversation: ctx.conversation }),
    );
  return ctx.slots.inject("conversation.input.left", register);
}
