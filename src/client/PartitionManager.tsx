/**
 * v14 阶段 2：设置页「记忆分区」栏。
 *
 * 单独一个文件而不是塞进 SettingsPage.tsx，理由有二：
 *   1. SettingsPage 已经 692 行，再塞一个带增删改的列表会失控；
 *   2. 分区的写操作是**一次一个**（add / update / remove / enable），和主设置页
 *      「攒一批改动再一次保存」的模型完全不同——混在一起容易写错。
 *
 * 这个组件不做乐观更新：每个操作都等服务器返回后重新渲染。分区操作会动真实记录
 * （删除时还要搬迁），本地先改再回滚的做法在失败时会让用户以为已经删掉了。
 */

import * as React from "react";

/** 宿主 7788 服务地址（与 SettingsPage / MemoryView 同一个服务）。 */
const HOST_URL = "http://127.0.0.1:7788";

/**
 * 颜色令牌。**必须与 SettingsPage.tsx 里的 C 保持一致** —— 两处独立定义是因为
 * 这个插件没有共享的 theme 模块（client 端只有四个文件）。改动配色时两处都要改。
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

type PartitionRow = {
  name: string;
  visibility: string;
  builtin: boolean;
  count: number;
  empty: boolean;
  deletable: boolean;
  orphan: boolean;
};

type PartitionsView = {
  enabled: boolean;
  defaultPartition: string;
  active: string;
  rows: PartitionRow[];
};

const BTN = (extra: React.CSSProperties = {}): React.CSSProperties => ({
  font: "inherit",
  fontSize: 12,
  padding: "5px 12px",
  borderRadius: 6,
  border: `1px solid ${C.border}`,
  background: "transparent",
  color: C.label,
  cursor: "pointer",
  ...extra,
});

/** 把服务端的拒绝原因翻成用户能懂的话。 */
function reasonText(reason: string | undefined, row?: PartitionRow | null): string {
  switch (reason) {
    case "duplicate":
      return "已经有同名的分区了。";
    case "invalid-name":
      return "分区名不能为空。";
    case "builtin":
      return "默认区不能改名、改可见性或删除 —— 全部旧记忆都落在默认区，动了它们会让记忆凭空消失。";
    case "not-found":
      return "这个分区已经不存在了（可能刚被别处删掉）。";
    case "not-empty":
      return row && row.count > 0
        ? `该区还有 ${row.count} 条记录，请先选择把它们迁到哪个区，再删除。`
        : "该区还有记录，请先选择迁移目标。";
    case "invalid-migrate-target":
      return "迁移目标必须是另一个存在的分区。";
    case "save-failed":
      return "写配置文件失败，改动没有生效。";
    case "migrate-failed":
      return "记录迁移失败，为避免产生孤儿记录，配置也没有改动。";
    case "unknown-op":
      return "未知操作。";
    default:
      return reason ? `操作失败：${reason}` : "操作失败。";
  }
}

export function PartitionManager() {
  const [loading, setLoading] = React.useState(true);
  const [unavailable, setUnavailable] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [view, setView] = React.useState<PartitionsView | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [status, setStatus] = React.useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // 新建表单
  const [newName, setNewName] = React.useState("");
  const [newPrivate, setNewPrivate] = React.useState(false);

  // 正在编辑的行（行内改名 / 改可见性）
  const [editing, setEditing] = React.useState<string | null>(null);
  const [editName, setEditName] = React.useState("");
  const [editPrivate, setEditPrivate] = React.useState(false);

  // 删除确认：哪个区、要迁到哪
  const [deleting, setDeleting] = React.useState<PartitionRow | null>(null);
  const [migrateTo, setMigrateTo] = React.useState("");

  const apply = React.useCallback((body: any) => {
    setView({
      enabled: body.enabled === true,
      defaultPartition: String(body.defaultPartition ?? "default"),
      active: String(body.active ?? "default"),
      rows: Array.isArray(body.rows) ? body.rows : [],
    });
  }, []);

  const load = React.useCallback(() => {
    setLoading(true);
    setError(null);
    fetch(`${HOST_URL}/partitions.get`, { cache: "no-store" })
      .then(async (r) => {
        const body = await r.json().catch(() => ({}));
        if (r.status === 503) {
          setUnavailable(true);
          return;
        }
        if (!r.ok || !body || body.ok !== true) throw new Error((body && body.reason) || `HTTP ${r.status}`);
        setUnavailable(false);
        apply(body);
      })
      .catch((e: any) => setError(String(e?.message ?? e)))
      .finally(() => setLoading(false));
  }, [apply]);

  React.useEffect(load, [load]);

  const send = React.useCallback(
    (payload: any, okText: string) => {
      if (busy) return;
      setBusy(true);
      setStatus(null);
      fetch(`${HOST_URL}/partitions.update`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        body: JSON.stringify(payload),
      })
        .then(async (r) => {
          const body = await r.json().catch(() => ({}));
          // 守卫拒绝（重名、非空区、默认区）走的是 400 + ok:false，这不是故障，
          // 是「数据不允许这么做」。把它翻译成提示，并用服务器回传的最新 rows 刷新。
          if (body && body.ok === false) {
            const target = payload?.target
              ? view?.rows.find((x) => x.name === payload.target) ?? null
              : null;
            setStatus({ kind: "err", text: reasonText(body.reason, target) });
            if (body.rows) apply(body);
            return;
          }
          if (!r.ok || !body || body.ok !== true) {
            throw new Error((body && body.reason) || `HTTP ${r.status}`);
          }
          apply(body);
          setStatus({ kind: "ok", text: okText });
          setNewName("");
          setEditing(null);
          setDeleting(null);
        })
        .catch((e: any) => setStatus({ kind: "err", text: String(e?.message ?? e) }))
        .finally(() => setBusy(false));
    },
    [busy, view, apply],
  );

  const toggleEnabled = React.useCallback(() => {
    if (!view) return;
    send(
      { op: "enable", enabled: !view.enabled },
      !view.enabled ? "分区已启用，即时生效。" : "分区已关闭，召回恢复为不分区的旧行为。",
    );
  }, [view, send]);

  const submitAdd = React.useCallback(() => {
    const name = newName.trim();
    if (name === "") {
      setStatus({ kind: "err", text: "分区名不能为空。" });
      return;
    }
    send({ op: "add", name, visibility: newPrivate ? "private" : "public" }, `已新建分区「${name}」。`);
  }, [newName, newPrivate, send]);

  const startEdit = React.useCallback((row: PartitionRow) => {
    setEditing(row.name);
    setEditName(row.name);
    setEditPrivate(row.visibility === "private");
    setStatus(null);
  }, []);

  const submitEdit = React.useCallback(
    (row: PartitionRow) => {
      const name = editName.trim();
      if (name === "") {
        setStatus({ kind: "err", text: "分区名不能为空。" });
        return;
      }
      send(
        { op: "update", target: row.name, name, visibility: editPrivate ? "private" : "public" },
        `已更新分区「${name}」。`,
      );
    },
    [editName, editPrivate, send],
  );

  const startDelete = React.useCallback(
    (row: PartitionRow) => {
      setDeleting(row);
      // 有记录时默认给默认区，用户要改可以改；空区不需要迁移目标。
      setMigrateTo(row.count > 0 ? (view?.defaultPartition ?? "default") : "");
      setStatus(null);
    },
    [view],
  );

  const submitDelete = React.useCallback(() => {
    if (!deleting) return;
    const payload: any = { op: "remove", target: deleting.name };
    if (deleting.count > 0) payload.migrateTo = migrateTo;
    send(payload, `已删除分区「${deleting.name}」。`);
  }, [deleting, migrateTo, send]);

  const title = React.createElement(
    "div",
    { style: { marginTop: 22, marginBottom: 8 } },
    React.createElement("h2", { style: { margin: "0 0 4px", fontSize: 18, fontWeight: 600, color: C.label } }, "记忆分区"),
    React.createElement(
      "p",
      { style: { margin: 0, color: C.tertiary, fontSize: 13, lineHeight: 1.6 } },
      "把长期记忆按区隔离：每个会话属于一个区。公开区能召回「本区 + 其他公开区」；私有区是双向隔离，只召回本区。关闭时所有记忆互通，行为与旧版一致。",
    ),
  );

  if (loading) {
    return React.createElement("div", { style: { marginTop: 22, color: C.tertiary, fontSize: 13 } }, "正在读取分区…");
  }
  if (unavailable) {
    return React.createElement(
      "div",
      { style: { marginTop: 22 } },
      title,
      React.createElement(
        "div",
        {
          style: {
            color: C.tertiary, fontSize: 13, lineHeight: 1.6, border: `1px solid ${C.border}`,
            borderRadius: 8, padding: "12px 14px", background: C.card,
          },
        },
        "本机没有可用的分区服务（7788 未启动或插件未挂载）。重启 DSH 桌面端后重试。",
      ),
    );
  }
  if (error && !view) {
    return React.createElement(
      "div",
      { style: { marginTop: 22 } },
      title,
      React.createElement(
        "div",
        { style: { color: C.danger, fontSize: 13 } },
        `读取失败：${error}`,
        React.createElement("button", { onClick: load, style: { ...BTN(), marginLeft: 10 } }, "重试"),
      ),
    );
  }
  if (!view) return null;

  const rows = view.rows;
  const configured = rows.filter((r) => !r.orphan);
  const orphans = rows.filter((r) => r.orphan);
  const disabled = busy;

  const rowNodes: React.ReactNode[] = [];

  // 启用开关
  rowNodes.push(
    React.createElement(
      "div",
      { key: "__enable", style: { display: "flex", alignItems: "center", gap: 12, padding: "12px 0", borderBottom: `1px solid ${C.border}` } },
      React.createElement(
        "div",
        { style: { flex: 1 } },
        React.createElement("div", { style: { fontSize: 13, color: C.label } }, "启用分区隔离"),
        React.createElement(
          "div",
          { style: { fontSize: 12, color: C.tertiary, lineHeight: 1.5, marginTop: 2 } },
          view.enabled
            ? "已启用：公开区召回「本区 + 其他公开区」；私有区是双向隔离，只召回本区。"
            : "当前关闭：所有区的记忆互通，行为与旧版完全一致。",
        ),
      ),
      React.createElement(
        "button",
        {
          onClick: toggleEnabled,
          disabled: disabled,
          style: BTN({
            background: view.enabled ? C.accent : "transparent",
            color: view.enabled ? "#fff" : C.label,
            border: view.enabled ? 0 : `1px solid ${C.border}`,
            cursor: disabled ? "default" : "pointer",
            opacity: disabled ? 0.6 : 1,
          }),
        },
        view.enabled ? "已启用" : "已关闭",
      ),
    ),
  );

  // 每个分区一行
  for (const r of configured) {
    if (editing === r.name) {
      rowNodes.push(
        React.createElement(
          "div",
          { key: r.name, style: { display: "flex", alignItems: "center", gap: 8, padding: "10px 0", borderBottom: `1px solid ${C.border}`, flexWrap: "wrap" } },
          React.createElement("input", {
            value: editName,
            onChange: (e: any) => setEditName(e.target.value),
            disabled: r.builtin || disabled,
            style: {
              font: "inherit", fontSize: 13, padding: "5px 8px", borderRadius: 6,
              border: `1px solid ${C.border}`, background: "transparent", color: C.label, width: 140,
            },
          }),
          React.createElement(
            "label",
            { style: { display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: C.tertiary } },
            React.createElement("input", {
              type: "checkbox",
              checked: editPrivate,
              onChange: (e: any) => setEditPrivate(e.target.checked),
              disabled: r.builtin || disabled,
            }),
            "私有",
          ),
          React.createElement("button", { onClick: () => submitEdit(r), disabled: disabled, style: BTN() }, "保存"),
          React.createElement("button", { onClick: () => setEditing(null), disabled: disabled, style: BTN() }, "取消"),
        ),
      );
      continue;
    }

    rowNodes.push(
      React.createElement(
        "div",
        { key: r.name, style: { display: "flex", alignItems: "center", gap: 10, padding: "10px 0", borderBottom: `1px solid ${C.border}` } },
        React.createElement(
          "div",
          { style: { flex: 1, minWidth: 0 } },
          React.createElement(
            "div",
            { style: { fontSize: 13, color: C.label, display: "flex", alignItems: "center", gap: 8 } },
            r.name,
            r.builtin
              ? React.createElement("span", { style: { fontSize: 10, padding: "1px 6px", borderRadius: 4, background: C.border, color: C.tertiary } }, "默认")
              : null,
            React.createElement(
              "span",
              { style: { fontSize: 10, padding: "1px 6px", borderRadius: 4, border: `1px solid ${C.border}`, color: r.visibility === "private" ? C.tertiary : C.ok } },
              r.visibility === "private" ? "私有" : "公开",
            ),
          ),
          React.createElement(
            "div",
            { style: { fontSize: 11, color: C.tertiary, marginTop: 2 } },
            `${r.count} 条记录`,
          ),
        ),
        React.createElement("button", { onClick: () => startEdit(r), disabled: disabled || r.builtin, style: BTN({ opacity: r.builtin ? 0.4 : 1 }) }, "编辑"),
        React.createElement(
          "button",
          { onClick: () => startDelete(r), disabled: disabled || !r.deletable, style: BTN({ opacity: r.deletable ? 1 : 0.4 }) },
          "删除",
        ),
      ),
    );
  }

  // 孤儿行
  for (const r of orphans) {
    rowNodes.push(
      React.createElement(
        "div",
        { key: `orphan:${r.name}`, style: { display: "flex", alignItems: "center", gap: 10, padding: "10px 0", borderBottom: `1px solid ${C.border}` } },
        React.createElement(
          "div",
          { style: { flex: 1 } },
          React.createElement(
            "div",
            { style: { fontSize: 13, color: C.danger } },
            `${r.name}（已不存在的区）`,
          ),
          React.createElement(
            "div",
            { style: { fontSize: 11, color: C.tertiary, marginTop: 2, lineHeight: 1.5 } },
            `${r.count} 条记录指向这个区，但配置里已经没有它 —— 这些记忆对任何会话都不可见。重新建一个同名分区即可让它们恢复可见。`,
          ),
        ),
      ),
    );
  }

  // 新建行
  rowNodes.push(
    React.createElement(
      "div",
      { key: "__add", style: { display: "flex", alignItems: "center", gap: 8, padding: "12px 0", flexWrap: "wrap" } },
      React.createElement("input", {
        value: newName,
        placeholder: "新分区名（如：工作、论文）",
        onChange: (e: any) => setNewName(e.target.value),
        onKeyDown: (e: any) => { if (e.key === "Enter") submitAdd(); },
        disabled: disabled,
        style: {
          font: "inherit", fontSize: 13, padding: "6px 10px", borderRadius: 6,
          border: `1px solid ${C.border}`, background: "transparent", color: C.label, width: 200,
        },
      }),
      React.createElement(
        "label",
        { style: { display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: C.tertiary } },
        React.createElement("input", {
          type: "checkbox",
          checked: newPrivate,
          onChange: (e: any) => setNewPrivate(e.target.checked),
          disabled: disabled,
        }),
        "私有",
      ),
      React.createElement("button", { onClick: submitAdd, disabled: disabled, style: BTN() }, "新建分区"),
    ),
  );

  // 删除确认面板
  const deletePanel = deleting
    ? React.createElement(
        "div",
        { style: { marginTop: 10, border: `1px solid ${C.border}`, borderRadius: 8, padding: "12px 14px", background: C.card } },
        React.createElement(
          "div",
          { style: { fontSize: 13, color: C.label, marginBottom: 8 } },
          `删除分区「${deleting.name}」`,
        ),
        deleting.count > 0
          ? React.createElement(
              "div",
              null,
              React.createElement(
                "div",
                { style: { fontSize: 12, color: C.tertiary, lineHeight: 1.6, marginBottom: 8 } },
                `该区有 ${deleting.count} 条记录。删除后这些记录会迁到下面选中的区，不会丢失。`,
              ),
              React.createElement(
                "div",
                { style: { display: "flex", alignItems: "center", gap: 8, marginBottom: 10 } },
                React.createElement("span", { style: { fontSize: 12, color: C.tertiary } }, "迁移到"),
                React.createElement(
                  "select",
                  {
                    value: migrateTo,
                    onChange: (e: any) => setMigrateTo(e.target.value),
                    disabled: disabled,
                    style: {
                      font: "inherit", fontSize: 12, padding: "5px 8px", borderRadius: 6,
                      border: `1px solid ${C.border}`, background: C.card, color: C.label,
                    },
                  },
                  configured
                    .filter((x) => x.name !== deleting.name)
                    .map((x) => React.createElement("option", { key: x.name, value: x.name }, x.name)),
                ),
              ),
            )
          : React.createElement(
              "div",
              { style: { fontSize: 12, color: C.tertiary, marginBottom: 10 } },
              "该区没有记录，可以直接删除。",
            ),
        React.createElement("button", { onClick: submitDelete, disabled: disabled, style: BTN({ borderColor: C.danger, color: C.danger }) }, "确认删除"),
        React.createElement("button", { onClick: () => setDeleting(null), disabled: disabled, style: { ...BTN(), marginLeft: 8 } }, "取消"),
      )
    : null;

  return React.createElement(
    "div",
    { style: { maxWidth: 720 } },
    title,
    React.createElement(
      "div",
      { style: { background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: "0 16px", marginTop: 8 } },
      rowNodes,
    ),
    deletePanel,
    status
      ? React.createElement(
          "div",
          { style: { marginTop: 10, fontSize: 12, color: status.kind === "ok" ? C.ok : C.danger, lineHeight: 1.6 } },
          status.text,
        )
      : null,
    React.createElement(
      "div",
      { style: { marginTop: 12, color: C.tertiary, fontSize: 11, lineHeight: 1.6 } },
      "默认区恒为公开且不可删除：全部旧记忆都落在默认区，若它变成私有，其他区的会话会看到记忆凭空消失。私有区是双向隔离 —— 它既不让他区召回，也不召回其他任何区（含默认区）。",
    ),
    React.createElement(
      "div",
      { style: { marginTop: 6, color: "#5e5e64", fontSize: 10, fontFamily: "monospace" } },
      "dsh-memory partitions v14",
    ),
  );
}
