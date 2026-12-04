/**
 * dsh-memory · LTM 记忆视图服务（v9 P2 路线①：插件加载时自起常驻服务）。
 *
 * 为什么单独成文件：插件宿主半 apply() 加载时调 startLtmViewServer()，卸载时 close。
 * 与 dsh-memory-eval/memory-view-server.js（独立手动脚本）逻辑一致，但这里作为插件
 * 模块，随插件一起发布/加载——用户无需手敲命令。
 *
 * 设计要点（保守，不拖垮插件）：
 *   - 端口固定默认 7788，被占用则静默放弃（不影响折叠/召回等核心功能）。
 *   - 纯只读：只在请求时读 ~/.dsh/storages/dsh_memory.json，不轮询、不写盘、不挂 watcher。
 *   - 只监听 127.0.0.1（本机），不对外。
 *   - 零第三方依赖：node 内置 http/fs/path/os。
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { recall } from "./recall.js";
import { isLikelySingleTopic } from "./work-name.js";
import { summarizeObserve } from "./conflict-observe.js";
// v16: 分区页要按区收窄记录。`partitionOf` 是唯一权威的「这条记录属于哪个区」判定，
// 直接复用而不是在这里重写一份，避免页面和召回侧对「默认区」的理解漂移。
import { partitionOf, loadPartitionConfig, countByPartition, DEFAULT_PARTITION } from "./partition.js";

/** 存储文件默认路径。 */
function storePath() {
  return path.join(os.homedir(), ".dsh", "storages", "dsh_memory.json");
}

/**
 * v13: hard cap on how much of a record body one /data.json response carries.
 * Real stores max out around 1.5k chars per record (whole live corpus ≈ 100k), so
 * this only catches a pathological runaway record — the page still shows "被截断"
 * when it bites. It exists so one giant record can never bloat the panel payload.
 */
const BODY_MAX = 40000;

/**
 * 读 dsh_memory.json，归约成面板 view-model（对齐 v9 方案 §2 的 ltm 部分）。
 * 记录存储形状：{ unit, global, tables: { records: { id: {...} } } }。
 */
export function buildLtmView(store = storePath(), options = {}) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(store, "utf8"));
  } catch (e) {
    return { error: `读存储失败: ${e.message}`, path: store };
  }
  const recTable = raw?.tables?.records;
  const allRecords = recTable && typeof recTable === "object" ? Object.values(recTable) : [];
  // v16: 按区收窄。`options.partition` 是区名；缺省/空 ⇒ 不过滤，逐字节等价于 v15 之前的
  // 全库视图（旧调用方与旧测试因此原样通过）。指定了就只保留该区的记录——判定规则与
  // 召回侧完全一致（`partitionOf`：记录上没写 `partition` 或写了空串都算默认区），
  // 否则「默认区页」会莫名其妙少掉全部老记录。
  const wantPartition =
    typeof options.partition === "string" && options.partition.trim() !== ""
      ? options.partition.trim()
      : null;
  const all =
    wantPartition === null ? allRecords : allRecords.filter((r) => partitionOf(r) === wantPartition);
  const live = all.filter((r) => r && r.archived !== true && r.supersededAt == null);
  const members = live.filter((r) => r.kind !== "work-summary");
  const withWork = members.filter((r) => typeof r.work === "string" && r.work.length > 0);

  const groups = new Map();
  for (const r of members) {
    const key = typeof r.work === "string" && r.work ? r.work : "(无 work)";
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  const pivotByWork = new Map();
  // v13: keep the FULL work-summary body so the page can expand it (was sliced to 80).
  // Previews stay capped so the collapsed list is still compact.
  const pivotFullByWork = new Map();
  for (const r of live) {
    if (r.kind === "work-summary" && typeof r.work === "string") {
      const b = typeof r.body === "string" ? r.body : "";
      pivotByWork.set(r.work, b ? b.slice(0, 80) : null);
      pivotFullByWork.set(r.work, b);
    }
  }
  const TEMP_RE = /^work:[a-z0-9]{4,24}$/;
  const works = [...groups.entries()]
    .map(([name, list]) => {
      const members = list.map((r) => ({
        // v13: carry id + FULL body so the page can expand a record's complete text.
        // Only the display preview is short; nothing here loses content any more.
        id: String(r.id ?? ""),
        title: String(r.title ?? "").slice(0, 400),
        body: String(r.body ?? "").slice(0, BODY_MAX),
        kind: String(r.kind ?? ""),
        work: name,
      }));
      // Guide the ✂️ split UI: a group whose member titles are highly alike is
      // almost certainly one topic — splitting it only makes fragments (and was
      // the historical trigger for the orphan-pivot bug). Computed server-side so
      // the client can grey out the button without shipping the heuristic.
      const st = isLikelySingleTopic(members.map((m) => m.title));
      return {
        name,
        count: list.length,
        isTemporary: TEMP_RE.test(name),
        pivotSummary: pivotByWork.get(name) ?? null,
        // v13: full pivot body (unsliced) so the page can expand the summary in place.
        pivotBody: (pivotFullByWork.get(name) ?? "") || null,
        // v10: member previews for the split UI. Same store order the host-side splitWork
        // enumerates (m0..mN), so a preview / dryRun index maps onto the right record.
        members,
        singleTopic: st.singleTopic,
        topicScore: st.score,
      };
    })
    .sort((a, b) => b.count - a.count);

  const temporaryKeys = works.filter((w) => w.isTemporary).length;
  const emptyWork = members.filter((r) => !(typeof r.work === "string" && r.work)).length;

  // v16: 分区信息只在这一层算一次，页面据此画标签栏和顶部信息头。
  // `scope` 说明这份数据是「全库」还是「某个区」，页面靠它决定标签高亮和是否显示过滤提示。
  // 配置来源可注入（测试用）：options.partitionConfig 直接给整形好的对象，
  // 或 options.partitionConfigFile 指定文件；都没有才读用户的真实配置。
  const partitionConfig =
    options.partitionConfig && typeof options.partitionConfig === "object"
      ? options.partitionConfig
      : loadPartitionConfig(options.partitionConfigFile);
  const allCounts = countByPartition(allRecords);
  const partitionList = (Array.isArray(partitionConfig.partitions) ? partitionConfig.partitions : [])
    .map((p) => {
      const name = String(p.name);
      return {
        name,
        visibility: p.visibility === "private" ? "private" : "public",
        builtin: p.builtin === true,
        // 标签上直接显示每个区有多少条，用户一眼能看出「这个区是空的」。
        count: allCounts.get(name) ?? 0,
      };
    });
  const scope = wantPartition === null ? null : wantPartition;
  const scopedEntry =
    scope === null ? null : partitionList.find((p) => p.name === scope) ?? null;
  // 记录里出现了配置中已不存在的区名（孤儿区）：那条记录对任何会话都不可见，
  // 页面上必须能看见它，否则等于让用户永久丢记忆。
  const knownNames = new Set(partitionList.map((p) => p.name));
  const orphanNames = [...allCounts.keys()].filter((n) => !knownNames.has(n));

  return {
    version: 1,
    generatedAt: Date.now(),
    counts: { total: all.length, live: live.length, withWork: withWork.length },
    works,
    health: { temporaryKeys, emptyWork, oversized: 0, skipped: {} },
    // v16: 全库总数，供标签栏显示「默认区 1214 / 小空间 0」这类对照，不受 scope 收窄影响。
    allCounts: { total: allRecords.length },
    partition: {
      scope,
      known: scopedEntry !== null || scope === null,
      entry: scopedEntry,
      list: partitionList,
      orphans: orphanNames,
      allTotal: allRecords.length,
      defaultName: DEFAULT_PARTITION,
    },
    sourcePath: store,
  };
}

/**
 * v13: read ONE record's complete text by id, straight from the store.
 * Returns { ok:true, id, title, body, kind, work } or null when the id is missing /
 * archived / superseded. Used by GET /record for bodies the page could not get whole
 * from /data.json (only when a record exceeded BODY_MAX).
 */
export function readRecord(id, store = storePath()) {
  const key = typeof id === "string" ? id.trim() : "";
  if (key === "") return null;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(store, "utf8"));
  } catch {
    return null;
  }
  const table = raw?.tables?.records;
  const r = table && typeof table === "object" ? table[key] : null;
  if (!r || r.archived === true || r.supersededAt != null) return null;
  return {
    ok: true,
    id: key,
    title: String(r.title ?? ""),
    body: String(r.body ?? ""),
    kind: String(r.kind ?? ""),
    work: typeof r.work === "string" ? r.work : null,
  };
}

/**
 * Recall 预览（v9 P3）：对给定查询跑一遍真实召回管线（filter → rank → trim → expand），
 * 返回「会召回哪些条目」。纯读取、无模型调用、无副作用——与 pre-step 自动召回走
 * 完全相同的 `recall()` 纯函数，所以预览结果就是模型真会看到的东西。
 *
 * @param {string} query - 用户输入的关键词。
 * @param {string} [store] - 存储路径，默认 ~/.dsh/storages/dsh_memory.json。
 * @param {object} [options] - {topK,minScore,maxExtra}。
 * @returns {{ok:boolean, query:string, count:number, hits:Array, expanded:Array, error?:string}}
 */
export function buildRecallPreview(query, store = storePath(), options = {}) {
  const q = typeof query === "string" ? query.trim() : "";
  if (q === "") return { ok: true, query: "", count: 0, hits: [], expanded: [] };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(store, "utf8"));
  } catch (e) {
    return { ok: false, query: q, count: 0, hits: [], expanded: [], error: `读存储失败: ${e.message}` };
  }
  const recTable = raw?.tables?.records;
  const records = recTable && typeof recTable === "object" ? Object.values(recTable) : [];
  let result;
  try {
    result = recall(records, q, {
      topK: Number.isFinite(options.topK) ? options.topK : 5,
      minScore: Number.isFinite(options.minScore) ? options.minScore : 1.0,
      maxExtra: Number.isFinite(options.maxExtra) ? options.maxExtra : 2,
    });
  } catch (e) {
    return { ok: false, query: q, count: 0, hits: [], expanded: [], error: `召回失败: ${e.message}` };
  }
  const shape = (r) => ({
    title: String(r?.title ?? "").slice(0, 120),
    work: typeof r?.work === "string" ? r.work : null,
    kind: String(r?.kind ?? ""),
  });
  const hits = (result.hits ?? []).map(shape);
  const expanded = (result.expanded ?? []).map(shape);
  return { ok: true, query: q, count: hits.length + expanded.length, hits, expanded };
}

/** 页面 HTML（内嵌，自带「刷新」按钮，点了 fetch /data.json 重渲染）。 */
const PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>dsh-memory · LTM 记忆视图</title>
<style>
  :root{color-scheme:light dark}
  body{font:14px/1.55 -apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;
       margin:0;padding:22px;max-width:860px;margin:0 auto;background:#1e1e20;color:#e6e6e6}
  @media (prefers-color-scheme:light){body{background:#fafafa;color:#222}}
  h1{font-size:17px;margin:0 0 4px}
  .bar{display:flex;align-items:center;gap:10px;margin-bottom:16px}
  button{font:inherit;padding:5px 14px;border-radius:7px;border:1px solid #555;background:#2d2d30;color:inherit;cursor:pointer}
  button:hover{background:#3a3a3d}
  @media (prefers-color-scheme:light){button{background:#fff;border-color:#ccc}}
  .muted{color:#8a8a8a;font-size:12px}
  h2{font-size:13px;margin:18px 0 6px;color:#9fb4d8}
  .kpi{display:flex;gap:22px;flex-wrap:wrap;margin:8px 0}
  .kpi div{font-size:12px;color:#8a8a8a}
  .kpi b{display:block;font-size:19px;color:inherit;font-weight:600}
  .seg{display:flex;height:12px;border-radius:6px;overflow:hidden;margin:8px 0}
  .row{display:flex;justify-content:space-between;padding:4px 0;border-top:1px solid rgba(128,128,128,.14)}
  .row:first-child{border-top:none}
  .woname{font-weight:500}
  .wtemp{color:#d9a441}
  .wcount{color:#8a8a8a;font-variant-numeric:tabular-nums}
  .psum{font-size:12px;color:#8a8a8a;margin-top:1px}
  /* v13：可展开的摘要 / 成员行 与 全文块 */
  .pclick,.mclick{cursor:pointer}
  .pclick:hover,.mclick:hover{color:#c8c8c8}
  .mline{padding:2px 0;display:flex;gap:6px;align-items:baseline;flex-wrap:wrap}
  .mline:hover{color:#c8c8c8}
  /* 折叠态：标题单行省略，保持列表紧凑；展开态：允许换行显示完整标题。 */
  .mline .tt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1 1 auto;font-size:12px}
  .mline.open .tt{white-space:normal;overflow:visible;flex:1 1 100%}
  .more{font-size:11px;color:#5b8def;white-space:nowrap}
  .bodybox{white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.6;
           background:rgba(128,128,128,.10);border-left:2px solid #5b8def;border-radius:0 6px 6px 0;
           padding:8px 10px;margin:4px 0 8px;max-height:340px;overflow:auto}
  .err{color:#e06c6c;padding:10px;border:1px solid #e06c6c;border-radius:8px}
  /* v16：分区标签栏。每个记忆区一个标签，点着切换，地址带 ?partition= 可收藏。 */
  .ptabs{display:flex;gap:6px;flex-wrap:wrap;margin:2px 0 4px;border-bottom:1px solid rgba(128,128,128,.18);padding-bottom:10px}
  .ptab{display:inline-flex;align-items:center;gap:7px;padding:6px 13px;border-radius:8px;border:1px solid #555;
        background:#2d2d30;color:inherit;cursor:pointer;font:inherit;text-decoration:none;line-height:1.3}
  .ptab:hover{background:#3a3a3d}
  .ptab.on{background:#5b8def;border-color:#5b8def;color:#fff}
  .ptab .pc{font-size:11px;opacity:.8;font-variant-numeric:tabular-nums}
  .ptab .pv{font-size:10px;padding:1px 5px;border-radius:999px;background:rgba(255,255,255,.16)}
  .ptab.on .pv{background:rgba(255,255,255,.28)}
  @media (prefers-color-scheme:light){
    .ptab{background:#fff;border-color:#ccc}
    .ptab:hover{background:#f0f0f0}
    .ptab.on{background:#5b8def;border-color:#5b8def;color:#fff}
  }
  .phead{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin:6px 0 2px}
  .phead h1{margin:0}
  .pbadge{font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid #5b8def;color:#9fb4d8}
  .pbadge.priv{border-color:#d9a441;color:#d9a441}
  input#rq{color:#e8e8e8}
  input#rq::placeholder{color:#8a8a8a;opacity:1}
  @media (prefers-color-scheme:light){input#rq{background:#fff;color:#222;border-color:#ccc}}
</style></head>
<body>
  <div class="bar">
    <h1>LTM 记忆视图</h1>
    <button id="btn">⟳ 刷新</button>
    <button id="organize">🧹 整理全部记忆</button>
    <button id="splitbtn">✂️ 拆分组</button>
    <button id="retitle">✏️ 整理旧记录标题</button>
    <button id="superseded">↩️ 已替换</button>
    <span class="muted" id="ts"></span>
  </div>
  <!-- v16：分区标签栏。每个记忆区一个标签；点标签 = 换一页（地址带 ?partition=）。 -->
  <div class="ptabs" id="ptabs"></div>
  <div id="orgmsg" class="muted" style="margin:-8px 0 10px"></div>
  <div id="titlemsg" class="muted" style="margin:-8px 0 10px"></div>  <div id="splitbox" class="muted" style="margin:-8px 0 10px"></div>
  <div id="supbox" style="display:none;margin:-8px 0 10px"></div>
  <h2 style="margin-top:16px">召回预览（输入关键词看会召回哪些记忆）</h2>
  <div class="bar" style="margin-bottom:8px">
    <input id="rq" type="text" placeholder="输入关键词，例如 AZIGZO / 专利 / 折叠…"
           style="flex:1;font:inherit;padding:6px 10px;border-radius:7px;border:1px solid #555;background:#2d2d30;color:#e8e8e8;caret-color:#e8e8e8">
    <button id="rbtn">🔍 预览召回</button>
  </div>
  <div id="rmsg" class="muted" style="margin:-4px 0 12px"></div>
  <div id="root" class="muted">加载中…</div>
<script>
const root = document.getElementById("root");
const ts = document.getElementById("ts");
const ptabs = document.getElementById("ptabs");
// v16：当前页所属的记忆区。空串 = 全库视图（未启用分区功能时的旧行为）。
// 唯一来源是地址栏的 ?partition=，这样刷新/收藏/前进后退都自然一致。
function currentPartition(){
  try{ return new URLSearchParams(location.search).get("partition") || ""; }
  catch(e){ return ""; }
}
// 切区 = 改地址栏（不重载页面），再重新拉数据。pushState 让浏览器后退键能回到上一个区。
function gotoPartition(name){
  const u = new URL(location.href);
  if(name){ u.searchParams.set("partition", name); } else { u.searchParams.delete("partition"); }
  try{ history.pushState({partition:name||""}, "", u.toString()); }catch(e){ location.search = u.search; return; }
  load();
}
window.addEventListener("popstate", function(){ load(); });
function seg(t,total,color){return '<div style="width:'+(total>0?t/total*100:0)+'%;background:'+color+'"></div>';}
function esc(s){return String(s==null?"":s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
function row(k,v){return '<div class="row"><span class="muted">'+k+'</span><span>'+v+'</span></div>';}
// v16：画分区标签栏。每个区一个标签，当前区高亮。
// 标签用 <a href> 而不是 <button>：地址可右键复制、可收藏、可新窗口打开，
// 点击仍走 gotoPartition 保持无刷新切换；JS 失效时退化为普通链接也能用。
function renderPartitionTabs(pv){
  if(!ptabs){ return; }
  const list = Array.isArray(pv && pv.list) ? pv.list : [];
  const scope = (pv && pv.scope) || "";
  // 分区功能没配（只有一个默认区）时，标签栏没有意义，直接不显示，避免多一行噪音。
  if(list.length <= 1 && scope === ""){ ptabs.innerHTML=""; return; }
  let html="";
  // 「全部」标签：回到不分区的全库视图，用于跨区总览。
  html+='<a class="ptab'+(scope===""?" on":"")+'" data-part="" href="'+esc(tabHref(""))+'">'+
        '全部 <span class="pc">'+(pv&&pv.allTotal!=null?pv.allTotal:"")+'</span></a>';
  list.forEach(function(p){
    const on = p.name === scope;
    const visTag = p.visibility === "private" ? '<span class="pv">私</span>' : "";
    html+='<a class="ptab'+(on?" on":"")+'" data-part="'+esc(p.name)+'" href="'+esc(tabHref(p.name))+'">'+
      esc(p.name)+visTag+' <span class="pc">'+p.count+'</span></a>';
  });
  // 孤儿区：配置里已不存在但记录上还写着，必须显形。
  (Array.isArray(pv && pv.orphans) ? pv.orphans : []).forEach(function(name){
    const on = name === scope;
    html+='<a class="ptab'+(on?" on":"")+'" data-part="'+esc(name)+'" href="'+esc(tabHref(name))+'">'+
      esc(name)+' <span class="pv">孤儿</span></a>';
  });
  ptabs.innerHTML=html;
  Array.prototype.forEach.call(ptabs.querySelectorAll("a[data-part]"), function(a){
    a.addEventListener("click", function(ev){
      // 让浏览器自己处理「新窗口/新标签打开」和带修饰键的点击（保留可收藏语义）。
      if(ev.metaKey||ev.ctrlKey||ev.shiftKey||ev.altKey||ev.button!==0){ return; }
      ev.preventDefault();
      gotoPartition(a.getAttribute("data-part")||"");
    });
  });
}
function tabHref(name){
  const u = new URL(location.href);
  if(name){ u.searchParams.set("partition", name); } else { u.searchParams.delete("partition"); }
  return u.pathname + u.search;
}
async function load(){
  // The observe ledger lives in the plugin host, not in the store file, so it must render
  // even when the store cannot be read. Load it first and unconditionally.
  loadObserve();
  try{
    // v16：带上当前区去取数据。服务端据此只返回该区的记录。
    const scope = currentPartition();
    const dataUrl = scope === "" ? "/data.json" : "/data.json?partition=" + encodeURIComponent(scope);
    const r = await fetch(dataUrl, {cache:"no-store"});
    const v = await r.json();
    if(v.error){
      // Keep the observe block alive: a missing store says nothing about the ledger.
      root.innerHTML='<div class="err">'+esc(v.error)+'<br><span class="muted">'+esc(v.path||"")+'</span></div><div id="observe"></div>';
      root.classList.remove("muted");
      loadObserve();
      return;
    }
    const c=v.counts, h=v.health;
    lastWorks = Array.isArray(v.works) ? v.works : [];
    const pv = v.partition || {};
    renderPartitionTabs(pv);
    let html="";
    // v16：顶部区信息头。明确写出「现在是哪个区、公开还是私有、多少条」，否则用户会
    // 把「只剩 0 条」误读成「记忆丢了」，其实只是这个区本来就是空的。
    if(pv.scope){
      const vis = pv.entry && pv.entry.visibility === "private" ? "私有" : "公开";
      const badgeCls = vis === "私有" ? "pbadge priv" : "pbadge";
      const visHint = vis === "私有"
        ? "只有本区会话能召回，其他区看不到"
        : "其他区的会话也能召回这个区";
      html+='<div class="phead"><h1>'+esc(pv.scope)+'</h1>'+
        '<span class="'+badgeCls+'">'+vis+'</span>'+
        '<span class="muted">'+c.total+' 条 · '+esc(visHint)+'</span></div>';
      if(pv.known === false){
        html+='<div class="err" style="margin:8px 0">这个区在分区配置里已不存在（孤儿区）。'+
          '它下面的记录对任何会话都不可见——要么把区名加回配置，要么把记录迁到现有区。</div>';
      }
    }
    html+='<h2>长期记忆</h2><div class="kpi">'+
      '<div><b>'+c.total+'</b>总记录</div>'+
      '<div><b>'+c.live+'</b>活跃</div>'+
      '<div><b>'+c.withWork+'</b>有 work</div>'+
      '<div><b>'+v.works.length+'</b>work 分组</div></div>';
    html+='<h2>健康</h2>'+
      row("临时键残留", h.temporaryKeys)+
      row("空 work", h.emptyWork)+
      row("超大项", h.oversized);
    // v10 phase 2: shadow 观察台账. Loaded separately because it is in-memory state in the
    // plugin host, not part of the store file — a failed /data.json must not hide it.
    html+='<div id="observe"></div>';
    const totalMembers = v.works.reduce((s,w)=>s+w.count,0);
    const palette=["#5b8def","#e0a64b","#6ec07a","#c07ad0","#e06c6c","#4bb5c1","#a0a0a0"];
    if(totalMembers>0){
      html+='<h2>work 条数占比</h2><div class="seg">';
      v.works.forEach((w,i)=>{html+=seg(w.count,totalMembers,palette[i%palette.length]);});
      html+='</div>';
    }
    html+='<h2>work 分组（'+v.works.length+'）</h2>';
    html+='<div class="bar" style="margin-bottom:8px"><input id="wf" type="text" placeholder="按 work 名过滤…" value="'+esc(workFilter)+'" style="flex:1;font:inherit;padding:5px 9px;border-radius:7px;border:1px solid #555;background:#2d2d30;color:inherit"></div>';
    html+='<div id="wlist"></div>';
    root.innerHTML=html;
    root.classList.remove("muted");
    document.getElementById("wf").addEventListener("input", function(e){ workFilter = e.target.value; renderWorkList(v.works); });
    renderWorkList(v.works);
    loadObserve();
    // supbox lives outside #root, so a data reload does not rebuild it — refresh it here to
    // keep an expanded 「已替换」 panel in sync with the store after a manual ⟳ 刷新.
    if(supOpen) loadSuperseded();
    ts.textContent = "数据源于 " + (v.sourcePath||"") + " · " + new Date(v.generatedAt).toLocaleTimeString();
  }catch(e){ root.innerHTML='<div class="err">加载失败: '+esc(e.message)+'</div>'; }
}
// ── v10 phase 2: shadow 观察台账 ────────────────────────────────────────────
// 这一块显示的**不是误判率**，而是「如果开了 on，会被合并的每一对记录」。
// 自动流程没有正确答案，所以误判率只能由人逐条判对错倒推；在一条都没判之前，
// 显示的是「尚未核对」而不是 0%——0% 会被读成「没有误判」。
function observeSummaryLine(s){
  if(s.total===0) return '还没有产生判断。shadow 档下每轮 promote 后若有 revise 结论，就会出现在这里。';
  if(s.errorRate===null){
    return '待核对的合并建议 <b>'+s.total+'</b> 条，已核对 <b>0</b> 条。'+
      '<span class="muted"> 误判率要等你逐条判完才有意义，现在还不存在。</span>';
  }
  const pct=Math.round(s.errorRate*1000)/10;
  return '合并建议 <b>'+s.total+'</b> 条，已核对 <b>'+s.reviewed+'</b> 条：'+
    '判对 <b>'+s.right+'</b>、判错 <b>'+s.wrong+'</b> → 误判率 <b>'+pct+'%</b>'+
    (s.pending>0?'（还有 '+s.pending+' 条待核对）':'');
}
// 折叠状态：默认收起。台账可能有几十条，全展开会把下面的 work 分组挤到屏幕外，
// 而它一天也就看一两次。状态存 localStorage，刷新/切区后保持用户的选择。
let observeOpen = (function(){
  try{ return localStorage.getItem("ltm.observeOpen") === "1"; }catch(e){ return false; }
})();
function setObserveOpen(v){
  observeOpen = !!v;
  try{ localStorage.setItem("ltm.observeOpen", observeOpen ? "1" : "0"); }catch(e){}
}
// 每条记录正文默认只显示两行，点「展开全文」看全。理由同上：正文常常几百字，
// 全摊开的话一条就占满一屏，几十条根本没法逐条核对。
const observeExpanded = new Set();
async function loadObserve(){
  const box=document.getElementById("observe");
  if(!box) return;
  try{
    const r=await fetch("/conflict.observe",{cache:"no-store"});
    const v=await r.json();
    if(!v.ok){
      box.innerHTML='<h2>shadow 观察台账</h2><div class="muted">不可用：'+esc(v.reason||"未挂载")+'</div>';
      return;
    }
    const s=v.summary, rows=v.entries||[];
    const arrow = observeOpen ? "▾" : "▸";
    let html='<h2><button id="obtoggle" title="折叠/展开观察台账" '+
      'style="background:none;border:0;padding:0;margin-right:4px;color:inherit;font:inherit;cursor:pointer">'+arrow+'</button>'+
      'shadow 观察台账'+(rows.length?' <span class="muted">（'+rows.length+' 条）</span>':'')+'</h2>';
    html+='<div class="muted" style="margin-bottom:8px">'+observeSummaryLine(s)+'</div>';
    if(rows.length===0){ box.innerHTML=html; bindObserveToggle(); return; }
    if(!observeOpen){ box.innerHTML=html; bindObserveToggle(); return; }
    html+='<div class="muted" style="margin-bottom:8px">下面每一行都是「新记录 X 想替换旧记录 Y」。判断这对该不该合并：该合并就判对，误合并就判错。</div>';
    rows.forEach(function(e,i){
      const mark=e.verdictHuman;
      const badge = mark==="right" ? '<span style="color:#6ec07a">✓ 已判对</span>'
                  : mark==="wrong" ? '<span style="color:#e06c6c">✗ 已判错</span>'
                  : '<span class="muted">未核对</span>';
      const score = e.score===null ? "" : ' · 相似度 '+e.score;
      const when = e.at ? new Date(e.at).toLocaleString() : "";
      const isOpen = observeExpanded.has(i);
      const clamp = isOpen ? "" : "max-height:3em;overflow:hidden";
      html+='<div class="row" style="display:block;border:1px solid #444;border-radius:8px;padding:10px;margin-bottom:8px">';
      html+='<div style="margin-bottom:6px"><b>#'+(i+1)+'</b> · '+esc(e.mode)+' · '+badge+esc(score)+
            '<span class="muted"> · '+esc(when)+'</span></div>';
      html+='<div style="margin:4px 0"><span class="muted">新：</span>'+esc(e.newTitle||"(无标题)")+
            '<div class="muted" style="margin-left:2em;'+clamp+'">'+esc(e.newBody)+'</div></div>';
      html+='<div style="margin:4px 0"><span class="muted">旧：</span>'+esc(e.oldTitle||"(无标题)")+
            '<div class="muted" style="margin-left:2em;'+clamp+'">'+esc(e.oldBody)+'</div></div>';
      if(e.why) html+='<div class="muted" style="margin:4px 0">理由：'+esc(e.why)+'</div>';
      html+='<div style="margin-top:6px">'+
            '<button data-oidx="'+i+'" data-ov="right" style="margin-right:6px">✓ 该合并</button>'+
            '<button data-oidx="'+i+'" data-ov="wrong" style="margin-right:6px">✗ 误合并</button>'+
            '<button data-oidx="'+i+'" data-ov="" style="margin-right:6px">清除</button>'+
            '<button data-oexp="'+i+'" style="margin-right:6px">'+(isOpen?"收起":"展开全文")+'</button></div>';
      html+='</div>';
    });
    box.innerHTML=html;
    bindObserveToggle();
    box.querySelectorAll("button[data-oexp]").forEach(function(btn){
      btn.addEventListener("click", function(){
        const i=Number(btn.getAttribute("data-oexp"));
        if(observeExpanded.has(i)) observeExpanded.delete(i); else observeExpanded.add(i);
        loadObserve();
      });
    });
    box.querySelectorAll("button[data-oidx]").forEach(function(btn){
      btn.addEventListener("click", async function(){
        const idx=Number(btn.getAttribute("data-oidx"));
        const raw=btn.getAttribute("data-ov");
        const verdict= raw==="" ? null : raw;
        btn.disabled=true;
        try{
          await fetch("/conflict.mark",{method:"POST",headers:{"Content-Type":"application/json"},
            body:JSON.stringify({index:idx,verdict:verdict})});
        }finally{ btn.disabled=false; loadObserve(); }
      });
    });
  }catch(e){
    box.innerHTML='<h2>shadow 观察台账</h2><div class="err">加载失败: '+esc(e.message)+'</div>';
  }
}
// 标题栏那个 ▸/▾ 的点击绑定。标题是每次重绘的，所以每次渲染后都要重绑。
function bindObserveToggle(){
  const btn=document.getElementById("obtoggle");
  if(!btn) return;
  btn.addEventListener("click", function(){ setObserveOpen(!observeOpen); loadObserve(); });
}
// v10 阶段4：「已替换」面板。默认收起，点工具栏的 ↩️ 已替换 才展开——
// 大多数时候没人要撤回，让它常驻会把召回预览挤下去。
let supOpen = false;
async function loadSuperseded(){
  const box=document.getElementById("supbox");
  if(!box) return;
  box.style.display = supOpen ? "" : "none";
  if(!supOpen) return;
  try{
    const r=await fetch("/superseded",{cache:"no-store"});
    const v=await r.json();
    if(!v.ok){
      box.innerHTML='<h2>已替换的记录</h2><div class="muted">不可用：'+esc(v.reason||"未挂载")+'</div>';
      return;
    }
    const rows=v.rows||[];
    let html='<h2>已替换的记录（'+rows.length+'）</h2>';
    html+='<div class="muted" style="margin-bottom:8px">每一条都是被新版本顶替掉的旧值。撤销会把旧值放回活跃记忆，'+
          '并从新记录的「我替换了谁」里摘掉它。是否顺带固定（防止下次改口检测再把它标回去）由设置页的「撤销替换后自动固定该记录」决定。</div>';
    if(rows.length===0){ html+='<div class="muted">没有已替换的记录。</div>'; box.innerHTML=html; return; }
    rows.forEach(function(e){
      const when = e.at ? new Date(e.at).toLocaleString() : "(无时间)";
      const frozenBadge = e.frozen ? ' <span style="color:#e0a64b">🔒 已固定</span>' : "";
      html+='<div class="row" style="display:block;border:1px solid #444;border-radius:8px;padding:10px;margin-bottom:8px">';
      html+='<div style="margin-bottom:6px"><span class="muted">被替换于 '+esc(when)+'</span>'+frozenBadge+'</div>';
      html+='<div style="margin:4px 0"><span class="muted">旧值：</span>'+esc(e.title||"(无标题)")+
            '<div class="muted" style="margin-left:2em">'+esc(e.body)+'</div></div>';
      const reps = e.replacedBy||[];
      if(reps.length>0){
        reps.forEach(function(rep){
          html+='<div style="margin:4px 0"><span class="muted">被它替换为：</span>'+esc(rep.title||"(无标题)")+
                '<div class="muted" style="margin-left:2em">'+esc(rep.body)+'</div></div>';
        });
      }else{
        // Forward pointer gone but supersededAt still set: say so rather than implying a
        // clean replacement edge that no longer exists.
        html+='<div class="muted" style="margin:4px 0">（没有记录声称替换了它，可能是手工改库留下的孤立标记）</div>';
      }
      html+='<div style="margin-top:6px"><button data-uid="'+esc(e.id)+'">↩️ 撤销替换</button></div>';
      html+='</div>';
    });
    box.innerHTML=html;
    box.querySelectorAll("button[data-uid]").forEach(function(btn){
      btn.addEventListener("click", async function(){
        const id=btn.getAttribute("data-uid");
        btn.disabled=true;
        btn.textContent="撤销中…";
        try{
          const resp=await fetch("/supersede.undo",{method:"POST",headers:{"Content-Type":"application/json"},
            body:JSON.stringify({id:id})});
          const out=await resp.json();
          if(!out.ok){ alert("撤销失败："+(out.reason||"未知原因")); }
        }catch(err){
          alert("撤销失败："+err.message);
        }finally{
          btn.disabled=false; btn.textContent="↩️ 撤销替换";
          loadSuperseded(); load();
        }
      });
    });
  }catch(e){
    box.innerHTML='<h2>已替换的记录</h2><div class="err">加载失败: '+esc(e.message)+'</div>';
  }
}
// 渲染 work 列表：支持按名过滤 + 点开某 work 展开其成员标题。
let workFilter = "";
let expandedWork = {};
// v13：点开某条成员 / 某条 pivot 摘要，在原地下方展开全文（限高、内部滚动）。
let expandedMember = {};   // key = work 名 + "#" + 记录 id
let expandedPivot = {};    // key = work 名
function fmtBody(text){
  // 保留换行与缩进（记录正文常是 Markdown 列表），只把制表符换成两空格。
  return esc(text).replace(/\t/g,"  ");
}
// 展开区块的统一样式：限高 + 内部滚动，长文不撑破页面。
function bodyBox(innerHtml){
  return '<div class="bodybox">'+innerHtml+'</div>';
}
function renderWorkList(works){
  const box = document.getElementById("wlist");
  if(!box){ return; }
  const q = workFilter.trim().toLowerCase();
  const shown = (works||[]).filter(function(w){ return q==="" || String(w.name).toLowerCase().indexOf(q)>=0; });
  if(shown.length===0){ box.innerHTML='<div class="muted" style="padding:8px 0">没有匹配的 work。</div>'; return; }
  let html="";
  shown.forEach(function(w){
    const open = !!expandedWork[w.name];
    html+='<div class="row" style="cursor:pointer" data-work="'+esc(w.name)+'"><span class="woname">'+(open?'▾ ':'▸ ')+(w.isTemporary?'<span class="wtemp">⏳ </span>':'')+esc(w.name)+'</span><span class="wcount">'+w.count+'</span></div>';
    if(w.pivotSummary){
      const pOpen = !!expandedPivot[w.name];
      const pFull = typeof w.pivotBody==="string" && w.pivotBody.length>0 ? w.pivotBody : w.pivotSummary;
      const longerThanPreview = pFull.length > w.pivotSummary.length;
      html+='<div class="psum'+(longerThanPreview?' pclick':'')+'" data-pivot="'+esc(w.name)+'">'+
        esc(pOpen ? pFull : w.pivotSummary)+
        (longerThanPreview ? ' <span class="more">'+(pOpen?'收起':'展开全文')+'</span>' : '')+'</div>';
    }
    if(open && Array.isArray(w.members) && w.members.length>0){
      html+='<div style="margin:2px 0 8px 18px">';
      w.members.forEach(function(m){
        const mk = w.name + "#" + (m.id||m.title||"");
        const mOpen = !!expandedMember[mk];
        const hasBody = typeof m.body==="string" && m.body.length>0;
        html+='<div class="mline'+(hasBody?' mclick':'')+(mOpen?' open':'')+'" data-member="'+esc(mk)+'">'+
          '<span class="muted tt">'+(hasBody?(mOpen?'▾ ':'▸ '):'• ')+esc(m.title||"(无标题)")+'</span>'+
          (hasBody?'<span class="more">'+(mOpen?'收起':'全文')+'</span>':'')+'</div>';
        if(mOpen && hasBody){
          html+=bodyBox(fmtBody(m.body));
        }
      });
      html+='</div>';
    }
  });
  box.innerHTML=html;
  Array.prototype.forEach.call(box.querySelectorAll(".row[data-work]"), function(r){
    r.addEventListener("click", function(ev){
      // 点摘要/成员时不要误触 work 折叠
      if(ev.target && ev.target.closest && ev.target.closest("[data-pivot],[data-member],.bodybox")){ return; }
      const k = r.getAttribute("data-work");
      expandedWork[k] = !expandedWork[k];
      renderWorkList(works);
    });
  });
  Array.prototype.forEach.call(box.querySelectorAll("[data-pivot]"), function(p){
    p.addEventListener("click", function(){
      const k = p.getAttribute("data-pivot");
      expandedPivot[k] = !expandedPivot[k];
      renderWorkList(works);
    });
  });
  Array.prototype.forEach.call(box.querySelectorAll("[data-member]"), function(m){
    m.addEventListener("click", function(){
      const k = m.getAttribute("data-member");
      expandedMember[k] = !expandedMember[k];
      renderWorkList(works);
    });
  });
}
// ── 召回预览（v9 P3）：GET /recall?q=... ──────────────────────────────────
async function recallPreview(){
  const msg = document.getElementById("rmsg");
  const q = (document.getElementById("rq").value || "").trim();
  if(q===""){ msg.textContent = "请先输入关键词。"; return; }
  msg.textContent = "查询中…";
  try{
    const r = await fetch("/recall?q="+encodeURIComponent(q), {cache:"no-store"});
    const v = await r.json();
    if(!v.ok){ msg.textContent = "预览失败：" + (v.error||"未知错误"); return; }
    const all = (v.hits||[]).concat(v.expanded||[]);
    if(all.length===0){ msg.textContent = "「"+q+"」没有召回任何记忆（可能低于打分门限，或库里无相关内容）。"; return; }
    let html='<div style="margin:2px 0 6px">「'+esc(q)+'」会召回 '+v.hits.length+' 条命中'+(v.expanded.length>0?' + '+v.expanded.length+' 条关联带出':'')+'：</div>';
    (v.hits||[]).forEach(function(h){ html+='<div class="row"><span class="woname">'+esc(h.title||"(无标题)")+'</span><span class="muted">'+esc((h.work||"").replace(/^work:/,""))+'</span></div>'; });
    if(v.expanded.length>0){
      html+='<div class="muted" style="margin:6px 0 2px">关联带出（同 work / 家族扩展）：</div>';
      v.expanded.forEach(function(h){ html+='<div class="row"><span class="woname" style="opacity:.85">'+esc(h.title||"(无标题)")+'</span><span class="muted">'+esc((h.work||"").replace(/^work:/,""))+'</span></div>'; });
    }
    msg.innerHTML = html;
  }catch(e){ msg.textContent = "预览失败：" + e.message; }
}
document.getElementById("rbtn").addEventListener("click", recallPreview);
document.getElementById("rq").addEventListener("keydown", function(e){ if(e.key==="Enter") recallPreview(); });
document.getElementById("btn").addEventListener("click", load);
// 整理全部记忆（v17：后台分批分析 → 一次性确认 → 一次写盘）
//  1) 点「整理」→ POST /organize.start，后台把全部 work 分组分批分析完（立刻返回）；
//  2) 每 1.2s GET /organize.status，显示「第 n/N 批，已分析 x/共 y 组」；
//  3) 跑完弹完整合并方案，可逐行取消，确认后 POST /organize {plan} 一次写盘。
// 为什么不自动写：合并只改 work 字段、旧名不留档，合错了撤不回来，所以确认必须留。
let pendingPlan = null;
let orgPoll = null;
function stopOrgPoll(){ if(orgPoll !== null){ clearInterval(orgPoll); orgPoll = null; } }
function renderOrgStatus(s){
  const msg = document.getElementById("orgmsg");
  const ob = document.getElementById("organize");
  if(!s || !s.ok){ msg.textContent = "分析未生效：" + ((s && s.reason) || "未知原因"); ob.disabled = false; return; }
  if(s.phase === "idle"){
    ob.disabled = false;
    msg.textContent = "共 "+s.totalWorks+" 个工作分组。点「整理全部记忆」一次分析全部，跑完给完整方案，你确认后才写。";
    return;
  }
  if(s.running){
    ob.disabled = false; // 允许再次点击 = 中止
    ob.textContent = "⏹ 中止分析";
    msg.innerHTML = '<span class="muted">正在分析：第 '+s.batches+'/'+s.totalBatches+' 批，已分析 '
      + s.analysed + '/共 '+s.totalWorks+' 组…（可点按钮中止，已分析的不会丢）</span>';
    return;
  }
  ob.textContent = "🧹 整理全部记忆";
  ob.disabled = false;
  const plan = Array.isArray(s.plan) ? s.plan : [];
  const tail = s.errors > 0 ? '（'+s.errors+' 批失败'+(s.lastError?'：'+s.lastError:'')+'）' : '';
  let statusLine;
  if(s.phase === "stopped"){
    statusLine = '<div class="muted">已中止，分析了 '+s.analysed+'/'+s.totalWorks+' 组，以下是已得到的 '
      + plan.length + ' 组建议'+tail+'</div>';
  }else if(plan.length === 0){
    msg.textContent = "分析完成：共 "+s.totalWorks+" 个分组，没有需要合并的"+tail+"。";
    return;
  }else{
    statusLine = '<div class="muted">分析完成：'+s.totalWorks+' 个分组里找到 '+plan.length+' 组可合并'+tail+'</div>';
  }
  msg.innerHTML = statusLine;
  if(plan.length === 0) return;
  pendingPlan = plan;
  let html = statusLine + '<div style="margin:8px 0">建议合并方案（共 '+plan.length+' 组），确认后才会写入：</div>';
  plan.forEach(function(p, i){
    const froms = p.from.map(function(k){return esc(k.replace(/^work:/,''));}).join(' + ');
    html += '<div class="row" style="display:flex;align-items:center;gap:8px">'
      + '<span class="woname">'+froms+'</span><span style="color:#9fb4d8">→ '+esc(p.to)+'</span>'
      + '<button data-orgdrop="'+i+'" style="margin-left:auto;opacity:.75" title="这一组不合并">✗ 跳过这组</button></div>';
  });
  html += '<div style="margin-top:10px"><button id="orgApply">✓ 确认执行</button> <button id="orgCancel" style="margin-left:8px">✗ 全部取消</button></div>';
  msg.innerHTML = html;
  msg.querySelectorAll("button[data-orgdrop]").forEach(function(btn){
    btn.addEventListener("click", function(){
      const i = Number(btn.getAttribute("data-orgdrop"));
      pendingPlan = pendingPlan.filter(function(_, j){ return j !== i; });
      // 重新渲染剩下的（行号会变，所以整块重画而不是只删一行）
      renderOrgPlanRows(pendingPlan);
    });
  });
  document.getElementById("orgCancel").addEventListener("click", function(){ pendingPlan = null; msg.textContent = "已取消，未做任何修改。"; });
  document.getElementById("orgApply").addEventListener("click", organizeApply);
}
// 只重画方案列表（跳过某组后调用），保留「确认/取消」按钮。
function renderOrgPlanRows(plan){
  const msg = document.getElementById("orgmsg");
  if(plan.length === 0){ pendingPlan = null; msg.textContent = "已把所有建议都跳过了，未做任何修改。"; return; }
  let html = '<div style="margin:8px 0">建议合并方案（共 '+plan.length+' 组），确认后才会写入：</div>';
  plan.forEach(function(p, i){
    const froms = p.from.map(function(k){return esc(k.replace(/^work:/,''));}).join(' + ');
    html += '<div class="row" style="display:flex;align-items:center;gap:8px">'
      + '<span class="woname">'+froms+'</span><span style="color:#9fb4d8">→ '+esc(p.to)+'</span>'
      + '<button data-orgdrop="'+i+'" style="margin-left:auto;opacity:.75" title="这一组不合并">✗ 跳过这组</button></div>';
  });
  html += '<div style="margin-top:10px"><button id="orgApply">✓ 确认执行</button> <button id="orgCancel" style="margin-left:8px">✗ 全部取消</button></div>';
  msg.innerHTML = html;
  msg.querySelectorAll("button[data-orgdrop]").forEach(function(btn){
    btn.addEventListener("click", function(){
      const i = Number(btn.getAttribute("data-orgdrop"));
      pendingPlan = pendingPlan.filter(function(_, j){ return j !== i; });
      renderOrgPlanRows(pendingPlan);
    });
  });
  document.getElementById("orgCancel").addEventListener("click", function(){ pendingPlan = null; msg.textContent = "已取消，未做任何修改。"; });
  document.getElementById("orgApply").addEventListener("click", organizeApply);
}
async function organizePreview(){
  const msg = document.getElementById("orgmsg");
  const ob = document.getElementById("organize");
  // 已在跑 → 这个点击是「中止」。
  try{
    const cur = await (await fetch("/organize.status", {cache:"no-store"})).json();
    if(cur && cur.running){
      stopOrgPoll();
      await fetch("/organize.stop", {method:"POST", headers:{"Content-Type":"application/json"}, body:"{}"});
      msg.innerHTML = '<span class="muted">正在中止…（当前批跑完就停）</span>';
      startOrgPoll();
      return;
    }
  }catch(e){ /* status 读不到就直接尝试开跑 */ }
  ob.disabled = true;
  msg.innerHTML = "正在启动分析…";
  try{
    const r = await fetch("/organize.start", {method:"POST", headers:{"Content-Type":"application/json"}, body:"{}"});
    const res = await r.json();
    if(!res.ok){ msg.textContent = "分析未生效：" + (res.reason || "未知原因"); ob.disabled = false; return; }
    renderOrgStatus(res);
    startOrgPoll();
  }catch(e){
    msg.textContent = "分析失败：" + e.message;
    ob.disabled = false;
  }
}
function startOrgPoll(){
  stopOrgPoll();
  orgPoll = setInterval(async function(){
    try{
      const s = await (await fetch("/organize.status", {cache:"no-store"})).json();
      renderOrgStatus(s);
      if(!s || s.running === false) stopOrgPoll();
    }catch(e){
      stopOrgPoll();
      document.getElementById("orgmsg").textContent = "状态读取失败：" + e.message;
    }
  }, 1200);
}
async function organizeApply(){
  const msg = document.getElementById("orgmsg");
  if(!pendingPlan){ return; }
  msg.textContent = "正在执行合并…";
  try{
    const r = await fetch("/organize", {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({plan:pendingPlan})});
    const res = await r.json();
    if(res.ok){
      msg.textContent = "整理完成：共 "+res.works+" 个工作，合并/重命名 "+res.renamed+" 项，新建枢轴 "+res.pivotsCreated+" 个";
    }else{
      msg.textContent = "执行未生效：" + (res.reason || "未知原因");
    }
  }catch(e){
    msg.textContent = "执行失败：" + e.message;
  }finally{
    pendingPlan = null;
    load();
  }
}
document.getElementById("organize").addEventListener("click", organizePreview);

// ── 整理旧记录标题（后台分批 + 进度轮询）────────────────────────────────────
//  1) 点按钮 → POST /retitle.start，服务端起后台任务、立刻返回；
//  2) 每 1.2s GET /retitle.status，显示「已改 x / 共 total，第 n 批」；
//  3) 「中止」→ POST /retitle.stop，当前批跑完就停，已改的不回滚。
let titlePoll = null;
function renderTitleStatus(s){
  const box = document.getElementById("titlemsg");
  const btn = document.getElementById("retitle");
  if(s.phase === "idle"){
    box.innerHTML = s.pending > 0
      ? "库里有 <b>"+s.pending+"</b> 条标题仍是正文截断（长、像句子）。点「整理旧记录标题」逐批重拟；只改标题、不动内容，可随时中止。"
      : "没有需要改标题的记录（都已是短标题了）。";
    btn.disabled = s.pending === 0;
    return;
  }
  const pct = s.total > 0 ? Math.min(100, Math.round(s.retitled / s.total * 100)) : 0;
  const bar = '<div style="height:8px;border-radius:4px;background:rgba(128,128,128,.25);overflow:hidden;margin:6px 0">'+
    '<div style="height:100%;width:'+pct+'%;background:#5b8def;transition:width .3s"></div></div>';
  if(s.running){
    box.innerHTML = "正在改标题… 已完成 <b>"+s.retitled+"</b> / "+s.total+"（第 "+s.batches+" 批"+(s.errors>0?"，失败 "+s.errors+" 批":"")+"）"+bar+
      '<button id="titlestop" style="margin-top:2px">⏹ 中止</button>';
    btn.disabled = true;
    document.getElementById("titlestop").addEventListener("click", titleStop);
  } else {
    const tag = s.phase === "stopped" ? "已中止" : (s.phase === "error" ? "出错" : (s.stalled ? "中止（无进展）" : "完成"));
    box.innerHTML = tag+"：共改了 <b>"+s.retitled+"</b> 条标题，跑了 "+s.batches+" 批"+(s.errors>0?"，其中 "+s.errors+" 批失败已跳过":"")+"。"+
      (s.error?(" 错误："+esc(s.error)):"")+
      (s.lastError?('<div style="margin-top:4px;color:#c0392b">最近一次失败原因：'+esc(s.lastError)+'</div>'):"");
    btn.disabled = false;
  }
}
async function titleStatusOnce(){
  try{
    const r = await fetch("/retitle.status", {cache:"no-store"});
    const s = await r.json();
    renderTitleStatus(s);
    if(!s.running && titlePoll){ clearInterval(titlePoll); titlePoll = null; }
    return s;
  }catch(e){ document.getElementById("titlemsg").textContent = "状态查询失败：" + e.message; }
}
async function titleStart(){
  const box = document.getElementById("titlemsg");
  try{
    const r = await fetch("/retitle.start", {method:"POST", headers:{"Content-Type":"application/json"}, body:"{}"});
    const res = await r.json();
    if(!res.ok){ box.textContent = "未能开始：" + (res.reason || "未知原因"); return; }
    renderTitleStatus(res);
    if(titlePoll) clearInterval(titlePoll);
    titlePoll = setInterval(titleStatusOnce, 1200);
  }catch(e){ box.textContent = "启动失败：" + e.message; }
}
async function titleStop(){
  try{ await fetch("/retitle.stop", {method:"POST", headers:{"Content-Type":"application/json"}, body:"{}"}); }
  catch(e){ /* status poll will surface the stop */ }
  titleStatusOnce();
}
document.getElementById("retitle").addEventListener("click", titleStart);
// 进页面先看一眼有没有待改的，不自动开跑。
titleStatusOnce();
// v17: 进页面也读一次整理状态。**必须**——若上次的分析还在后台跑（或刚跑完没看方案），
// 刷新后要能接着看进度/方案，而不是显示空白让人以为白跑了。
(async function initOrgStatus(){
  try{
    const s = await (await fetch("/organize.status", {cache:"no-store"})).json();
    renderOrgStatus(s);
    if(s && s.running) startOrgPoll();
  }catch(e){ /* 服务没起就什么都不显示，不影响其它区块 */ }
})();

// ── 拆分组（两步，档3）──────────────────────────────────────────────────────
//  0) 点「拆分组」→ 先列出所有 work 分组（条数≥2 的才可拆），点一个选定要拆的工作；
//  1) POST /split {work, dryRun:true} → 拿「建议拆分方案」，不写盘；
//  2) 显示每组「子组名 ← m0, m3 …」（带成员标题），点「确认拆开」→ POST /split {work, plan} 写盘。
let lastWorks = [];
// v10 阶段4：「已替换」面板的开关。展开时才拉 /superseded，收起时不发请求。
document.getElementById("superseded").addEventListener("click", function(){
  supOpen = !supOpen;
  this.style.opacity = supOpen ? "1" : ".75";
  loadSuperseded();
});
document.getElementById("splitbtn").addEventListener("click", function(){
  const box = document.getElementById("splitbox");
  const pickable = (lastWorks||[]).filter(function(w){return w.count >= 2;});
  if(pickable.length === 0){ box.textContent = "没有可拆的分组（需至少 2 条记忆的工作）。"; return; }
  let html = '<div style="margin:6px 0 8px">选择要拆开的工作（点一个）：</div>';
  const splittable = pickable.filter(function(w){return !w.singleTopic;});
  if(splittable.length === 0){
    html += '<div class="muted" style="margin:4px 0 8px">所有分组都疑似「单一主题」——成员内容高度相似，拆开只会制造碎片，因此全部禁拆。</div>';
  }
  pickable.forEach(function(w,i){
    if(w.singleTopic){
      html += '<div class="row" style="opacity:.55"><button class="pickwork" disabled title="成员内容高度相似，疑似单一主题，不建议拆" style="margin-right:8px">'+esc(w.name.replace(/^work:/,''))+'</button><span class="wcount">'+w.count+' 条 · 单一主题，禁拆</span></div>';
    }else{
      html += '<div class="row"><button class="pickwork" data-work="'+esc(w.name)+'" style="margin-right:8px">'+esc(w.name.replace(/^work:/,''))+'</button><span class="wcount">'+w.count+' 条</span></div>';
    }
  });
  html += '<div style="margin-top:8px"><button id="splitCancel">✗ 取消</button></div>';
  box.innerHTML = html;
  Array.prototype.forEach.call(box.querySelectorAll(".pickwork[data-work]"), function(b){
    b.addEventListener("click", function(){ splitPreview(b.getAttribute("data-work")); });
  });
  document.getElementById("splitCancel").addEventListener("click", function(){ box.textContent=""; });
});

async function splitPreview(work){
  const box = document.getElementById("splitbox");
  const w = (lastWorks||[]).find(function(x){return x.name===work;});
  const lines = w && Array.isArray(w.members) ? w.members : [];
  box.innerHTML = "正在分析「"+esc(work.replace(/^work:/,''))+"」里的记忆该怎么拆…可能需要十几秒";
  try{
    const r = await fetch("/split", {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({work:work, dryRun:true})});
    const res = await r.json();
    if(!res.ok){ box.textContent = "分析未生效：" + (res.reason || "未知原因"); return; }
    const plan = Array.isArray(res.plan) ? res.plan : [];
    if(plan.length <= 1){ box.textContent = "模型认为这组不需要拆（"+res.groups+" 组，共 "+res.members+" 条）。"; return; }
    pendingSplit = { work: work, plan: plan };
    let html = '<div style="margin:6px 0 8px">建议拆成 '+plan.length+' 组（确认后才写入）：</div>';
    plan.forEach(function(g){
      const mlist = (g.members||[]).map(function(idx){
        const m = lines[idx];
        return 'm'+idx+(m? "："+esc(m.title) : "");
      }).join('<br>');
      html += '<div class="row" style="align-items:flex-start"><span class="woname" style="flex:0 0 34%">'+esc(g.name)+'</span><span class="muted" style="flex:1">'+mlist+'</span></div>';
    });
    html += '<div style="margin-top:10px"><button id="splitApply">✓ 确认拆开</button> <button id="splitCancel2" style="margin-left:8px">✗ 取消</button></div>';
    box.innerHTML = html;
    document.getElementById("splitCancel2").addEventListener("click", function(){ pendingSplit=null; box.textContent="已取消，未做任何修改。"; });
    document.getElementById("splitApply").addEventListener("click", splitApply);
  }catch(e){
    box.textContent = "分析失败：" + e.message;
  }
}
let pendingSplit = null;
async function splitApply(){
  const box = document.getElementById("splitbox");
  if(!pendingSplit){ return; }
  box.textContent = "正在拆分…";
  try{
    const r = await fetch("/split", {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({work:pendingSplit.work, plan:pendingSplit.plan})});
    const res = await r.json();
    if(res.ok){
      box.textContent = "拆分完成：从「"+res.work.replace(/^work:/,'')+"」移出 "+res.moved+" 条记忆，新建枢轴 "+res.pivotsCreated+" 个";
    }else{
      box.textContent = "执行未生效：" + (res.reason || "未知原因");
    }
  }catch(e){
    box.textContent = "执行失败：" + e.message;
  }finally{
    pendingSplit = null;
    load();
  }
}

load();
</script>
</body></html>`;

/**
 * 启动 LTM 视图服务。返回 { close } 或 null（端口被占等失败时静默返回 null）。
 * @param {{port?:number, store?:string, onOrganize?:() => Promise<any>, onSplit?:() => Promise<any>}} opts
 */
export function startLtmViewServer(opts = {}) {
  // port 0 = OS-assigned ephemeral port (used by tests); otherwise the requested port.
  const port = Number.isFinite(opts.port) ? Number(opts.port) : 7788;
  const store = opts.store || storePath();
  const onOrganize = typeof opts.onOrganize === "function" ? opts.onOrganize : null;
  const onSplit = typeof opts.onSplit === "function" ? opts.onSplit : null;
  // v9-maint: the 「整理旧记录标题」 button. `onRetitleStart()` kicks off a detached
  // background sweep and returns at once; `getRetitleStatus()` is the poll target.
  const onRetitleStart = typeof opts.onRetitleStart === "function" ? opts.onRetitleStart : null;
  const onRetitleStop = typeof opts.onRetitleStop === "function" ? opts.onRetitleStop : null;
  const getRetitleStatus = typeof opts.getRetitleStatus === "function" ? opts.getRetitleStatus : null;
  // v17: 「整理全部记忆」的分批分析。与 retitle 同一个范式：start 立刻返回、页面轮询 status、
  // 跑完后 status 里带完整合并方案。写盘仍走 onOrganize（用户确认后的 plan）。
  const onOrganizeStart = typeof opts.onOrganizeStart === "function" ? opts.onOrganizeStart : null;
  const onOrganizeStop = typeof opts.onOrganizeStop === "function" ? opts.onOrganizeStop : null;
  const getOrganizeStatus = typeof opts.getOrganizeStatus === "function" ? opts.getOrganizeStatus : null;
  // v10: synchronous getter returning the latest per-message context detail the
  // host half snapshotted in `agent/pre-step`. Returns null when no snapshot yet.
  const getContext = typeof opts.getContext === "function" ? opts.getContext : null;
  // v11: the Settings-page transport. `getSettings()` returns the plugin's own
  // fenced face ({ get(): {value, revision, writable} }) when the host mounted
  // the settings service, or undefined. `updateSettings(patch, revision)` writes
  // through the SAME settings service, so a save here is a live config edit.
  const getSettings = typeof opts.getSettings === "function" ? opts.getSettings : null;
  const updateSettings = typeof opts.updateSettings === "function" ? opts.updateSettings : null;
  // v12: self-tree (自我认知) store transport. Each returns a plain view
  // ({ nodes, revision, exists, kinds }) or throws; the routes map errors to 4xx/5xx.
  const getSelf = typeof opts.getSelf === "function" ? opts.getSelf : null;
  const updateSelf = typeof opts.updateSelf === "function" ? opts.updateSelf : null;
  const resetSelf = typeof opts.resetSelf === "function" ? opts.resetSelf : null;
  // v10 phase 2: the shadow observation ledger. `getObserveLedger()` returns the current
  // rows (newest first); `markObserve(index, verdict)` records a human right/wrong call
  // and returns { ledger, changed }. Both absent ⇒ the routes answer 503 rather than
  // inventing an empty ledger that would look like "no proposals yet".
  const getObserveLedger = typeof opts.getObserveLedger === "function" ? opts.getObserveLedger : null;
  const markObserve = typeof opts.markObserve === "function" ? opts.markObserve : null;
  // v10 phase 4: 「已替换」视图 + 撤销。 `getSuperseded()` returns the rows
  // `listSuperseded` produced; `undoSupersede(id)` revives one and returns
  // { ok, stats }. Absent ⇒ the routes answer 503 rather than showing an empty list,
  // which would read as "nothing was ever replaced" — a different, misleading fact.
  const getSuperseded = typeof opts.getSuperseded === "function" ? opts.getSuperseded : null;
  const undoSupersede = typeof opts.undoSupersede === "function" ? opts.undoSupersede : null;
  // v14 phase 2: partition management (settings page). `getPartitions()` returns
  // { enabled, config, rows } where rows is `partitionSummaries` output (one row per
  // partition plus any orphans); `updatePartitions(op, payload)` applies ONE management
  // op and returns the same shape. Absent ⇒ 503, so the page can tell "this host has no
  // partition support" apart from "there are no partitions" — two very different facts.
  const getPartitions = typeof opts.getPartitions === "function" ? opts.getPartitions : null;
  const updatePartitions = typeof opts.updatePartitions === "function" ? opts.updatePartitions : null;
  // v14 phase 3: the composer's per-session partition picker.
  // `getSessionPartition(sessionId)` → { enabled, own, visible, rows }.
  // `setSessionPartition({sessionId, partition})` → same shape + ok/reason.
  // Unlike phase 2's management ops, this one NEVER moves records — it only records
  // which partition this session reads from, so trying a partition is always reversible.
  const getSessionPartition = typeof opts.getSessionPartition === "function" ? opts.getSessionPartition : null;
  const setSessionPartition = typeof opts.setSessionPartition === "function" ? opts.setSessionPartition : null;

  const server = http.createServer((req, res) => {
    const url = req.url || "/";
    // v10: this server is fetched from the DSH Web GUI on a different origin
    // (e.g. :64907 → :7788). Without CORS headers the browser rejects every
    // XHR/fetch with "Failed to fetch" even though curl works fine. Allow all
    // origins here — this is a localhost-only diagnostic server with no secrets.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    // Answer CORS preflight before any route logic.
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    // v17: 「整理全部记忆」的分批分析（与 retitle 同一范式）。POST /organize.start 起后台任务
    // 并立刻返回；页面轮询 GET /organize.status 拿「第 n/N 批、已分析 x/共 y 组」，跑完后
    // status 里带完整 plan。POST /organize.stop 让它在当前批跑完后停。
    if (url.startsWith("/organize.start") || url.startsWith("/organize.stop")) {
      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("POST only");
        return;
      }
      const fn = url.startsWith("/organize.stop") ? onOrganizeStop : onOrganizeStart;
      if (fn === null) {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, reason: "organize sweep not wired in this host" }));
        return;
      }
      Promise.resolve()
        .then(() => fn())
        .then((result) => {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify(result ?? { ok: false, reason: "no result" }));
        })
        .catch((e) => {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: String(e?.message ?? e) }));
        });
      return;
    }
    if (url.startsWith("/organize.status")) {
      const view = getOrganizeStatus ? getOrganizeStatus() : { ok: false, reason: "organize sweep not wired in this host" };
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(view));
      return;
    }
    // POST /organize — trigger a whole-store work reorganisation (v8-c-2). The model
    // call happens in the injected callback (the plugin host half owns ctx/llm).
    if (url.startsWith("/organize")) {
      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("POST only");
        return;
      }
      if (onOrganize === null) {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, reason: "organize not wired in this host" }));
        return;
      }
      // Read an optional JSON body: { dryRun?: boolean, plan?: [{from:[],to:""}] }.
      // dryRun=true → preview only (step 1); plan provided → apply approved mapping (step 2).
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 1024 * 1024) req.destroy(); // 1MB guard
      });
      req.on("end", () => {
        let payload = {};
        if (body.trim() !== "") {
          try {
            payload = JSON.parse(body);
          } catch {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, reason: "bad JSON body" }));
            return;
          }
        }
        Promise.resolve()
          .then(() => onOrganize(payload))
          .then((result) => {
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            res.end(JSON.stringify(result ?? { ok: false, reason: "no result" }));
          })
          .catch((e) => {
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, reason: String(e?.message ?? e) }));
          });
      });
      return;
    }
    // POST /split — split ONE over-merged work into sub-groups (v10). Body:
    // { work: "work:xxx", dryRun?: boolean, plan?: [{name, members:[...]}] }.
    if (url.startsWith("/split")) {
      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("POST only");
        return;
      }
      if (onSplit === null) {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, reason: "split not wired in this host" }));
        return;
      }
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 1024 * 1024) req.destroy(); // 1MB guard
      });
      req.on("end", () => {
        let payload = {};
        if (body.trim() !== "") {
          try {
            payload = JSON.parse(body);
          } catch {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, reason: "bad JSON body" }));
            return;
          }
        }
        Promise.resolve()
          .then(() => onSplit(payload))
          .then((result) => {
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            res.end(JSON.stringify(result ?? { ok: false, reason: "no result" }));
          })
          .catch((e) => {
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, reason: String(e?.message ?? e) }));
          });
      });
      return;
    }
    // v9-maint: 「整理旧记录标题」. POST /retitle.start kicks off a detached background
    // sweep and returns immediately (a 500-record sweep can take minutes). The page then
    // polls GET /retitle.status; POST /retitle.stop asks the sweep to halt after its
    // current batch. No body needed.
    if (url.startsWith("/retitle.start") || url.startsWith("/retitle.stop")) {
      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("POST only");
        return;
      }
      const fn = url.startsWith("/retitle.stop") ? onRetitleStop : onRetitleStart;
      if (fn === null) {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, reason: "retitle not wired in this host" }));
        return;
      }
      Promise.resolve()
        .then(() => fn())
        .then((result) => {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify(result ?? { ok: false, reason: "no result" }));
        })
        .catch((e) => {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: String(e?.message ?? e) }));
        });
      return;
    }
    if (url.startsWith("/retitle.status")) {
      const view = getRetitleStatus ? getRetitleStatus() : { ok: false, reason: "retitle not wired in this host" };
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(view));
      return;
    }
    try {
      // v16：`/?partition=xxx` 也是首页（深链/收藏/刷新都会带查询串）。
      // 只判 `url === "/"` 会把带参地址打到 404，页面直接白屏。
      if (url === "/" || url.startsWith("/?") || url.startsWith("/index")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(PAGE_HTML);
        return;
      }
      // GET /recall?q=... — recall preview (v9 P3). Runs the same pure recall() the
      // pre-step hook uses, so the preview shows exactly what the model would see.
      if (url.startsWith("/recall")) {
        const qs = new URLSearchParams(url.includes("?") ? url.slice(url.indexOf("?") + 1) : "");
        const view = buildRecallPreview(qs.get("q") ?? "", store);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(view));
        return;
      }
      // GET /record?id=... — v13: full body of ONE record by id. The panel's expanded
      // view uses this when a body was capped by BODY_MAX, so the cap never hides text
      // the page could otherwise show. Read-only, same store file, no mutations.
      if (url.startsWith("/record")) {
        const qs = new URLSearchParams(url.includes("?") ? url.slice(url.indexOf("?") + 1) : "");
        const id = qs.get("id") ?? "";
        const rec = readRecord(id, store);
        res.writeHead(rec ? 200 : 404, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(rec ?? { ok: false, reason: "record not found" }));
        return;
      }
      if (url.startsWith("/data.json")) {
        // v16: ?partition=区名 ⇒ 只返回该区的记录，供「每个记忆区一页」的标签栏使用。
        // 缺省不带参数 ⇒ 全库视图，与 v15 完全一致（旧书签/旧测试不受影响）。
        const qs = new URLSearchParams(url.includes("?") ? url.slice(url.indexOf("?") + 1) : "");
        const view = buildLtmView(store, {
          partition: qs.get("partition") ?? "",
          // 测试可注入分区配置文件；生产不传，读用户真实配置。
          partitionConfigFile: opts.partitionConfigFile,
        });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(view));
        return;
      }
      // ---- v10 phase 2: shadow 观察台账 ----------------------------------------
      // GET /conflict.observe — the reviewable merge proposals shadow has produced.
      // Deliberately returns the *pairs*, not a percentage: an automatic pass has no
      // ground truth, so the only honest error rate is one a human produced by reading
      // the pairs. `summary.errorRate` is null until something is reviewed.
      if (url.startsWith("/conflict.observe")) {
        // No handler ⇒ say so. An empty 200 would read as "no proposals yet", which is a
        // different and misleading fact when the ledger simply is not wired up.
        if (getObserveLedger === null) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ ok: false, reason: "observe ledger not mounted in this host" }));
          return;
        }
        const ledger = getObserveLedger();
        const body = { ok: true, summary: summarizeObserve(ledger), entries: ledger };
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(body));
        return;
      }
      // POST /conflict.mark — record a human verdict { index, verdict:"right"|"wrong"|null }.
      // The page addresses a row by index; see `markObserveEntry` for why that is enough.
      if (url.startsWith("/conflict.mark")) {
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("POST only");
          return;
        }
        if (markObserve === null) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: "observe ledger not mounted in this host" }));
          return;
        }
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
          if (body.length > 64 * 1024) req.destroy(); // 64KB guard
        });
        req.on("end", () => {
          let payload = {};
          if (body.trim() !== "") {
            try {
              payload = JSON.parse(body);
            } catch {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ ok: false, reason: "bad JSON body" }));
              return;
            }
          }
          const index = Number.isInteger(payload?.index) ? payload.index : -1;
          const verdict = payload?.verdict === "right" || payload?.verdict === "wrong" ? payload.verdict : null;
          const out = markObserve(index, verdict);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ ok: true, changed: out.changed, summary: summarizeObserve(out.ledger) }));
        });
        return;
      }
      // GET /superseded — v10 phase 4: every retired record plus who replaced it.
      // The reverse edge (`replacedBy`) is reconstructed by scanning `supersedes`, so the
      // page never needs a denormalized pointer that could drift.
      if (url.startsWith("/superseded")) {
        if (getSuperseded === null) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ ok: false, reason: "supersede audit not mounted in this host" }));
          return;
        }
        const rows = getSuperseded();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, count: rows.length, rows }));
        return;
      }
      // POST /supersede.undo — revive one retired record { id }.
      // Clears `supersededAt`, detaches it from every newer record's `supersedes`, and —
      // depending on `undoAutoFreeze` — freezes it so the next promote cannot re-retire it.
      // The freeze decision lives in the host (it reads config); this route only reports.
      if (url.startsWith("/supersede.undo")) {
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("POST only");
          return;
        }
        if (undoSupersede === null) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: "supersede audit not mounted in this host" }));
          return;
        }
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
          if (body.length > 64 * 1024) req.destroy(); // 64KB guard
        });
        req.on("end", () => {
          let payload = {};
          if (body.trim() !== "") {
            try {
              payload = JSON.parse(body);
            } catch {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ ok: false, reason: "bad JSON body" }));
              return;
            }
          }
          const id = typeof payload?.id === "string" ? payload.id : "";
          Promise.resolve()
            .then(() => undoSupersede(id))
            .then((result) => {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
              res.end(JSON.stringify(result ?? { ok: false, reason: "no result" }));
            })
            .catch((e) => {
              res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ ok: false, reason: String(e?.message ?? e) }));
            });
        });
        return;
      }
      // GET /settings.get — current live values + revision for the Settings page.
      // Returns { ok:true, value, revision, writable } or a 503 envelope when the
      // host has no settings service (the page then renders read-only defaults).
      if (url.startsWith("/settings.get")) {
        const face = getSettings ? getSettings() : null;
        if (face === null || face === undefined) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ ok: false, reason: "settings service not mounted in this host" }));
          return;
        }
        const view = face.get();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, value: view.value, revision: view.revision, writable: view.writable }));
        return;
      }
      // POST /settings.update — write live fields { patch:{...}, expectedRevision? }.
      // The client always sends the full live set; only the plugin's LIVE_FIELDS
      // survive the server-side filter. A stale revision is refused so a concurrent
      // change is never silently overwritten.
      if (url.startsWith("/settings.update")) {
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("POST only");
          return;
        }
        if (updateSettings === null) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: "settings service not mounted in this host" }));
          return;
        }
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
          if (body.length > 256 * 1024) req.destroy(); // 256KB guard
        });
        req.on("end", () => {
          let payload = {};
          if (body.trim() !== "") {
            try {
              payload = JSON.parse(body);
            } catch {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ ok: false, reason: "bad JSON body" }));
              return;
            }
          }
          const patch = payload && typeof payload.patch === "object" && payload.patch !== null ? payload.patch : {};
          const expected = Number.isFinite(payload?.expectedRevision) ? payload.expectedRevision : undefined;
          Promise.resolve()
            .then(() => updateSettings(patch, expected))
            .then((view) => {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
              res.end(JSON.stringify({ ok: true, value: view.value, revision: view.revision, writable: view.writable }));
            })
            .catch((e) => {
              const conflict = e && e.code === "settings-conflict";
              res.writeHead(conflict ? 409 : 400, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ ok: false, reason: String(e?.message ?? e) }));
            });
        });
        return;
      }
      // ---- v14 phase 2: 记忆分区管理（设置页） ---------------------------------
      // GET /partitions.get — { enabled, config, rows }. `rows` comes from
      // `partitionSummaries`: one row per configured partition (default first, zero-count
      // ones included) plus one row per ORPHAN partition found on records. Orphans matter:
      // a record whose `partition` names a partition that no longer exists is invisible to
      // every session, so hiding it would silently strand those memories.
      if (url.startsWith("/partitions.get")) {
        if (getPartitions === null) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: "partition service not wired in this host" }));
          return;
        }
        Promise.resolve()
          .then(() => getPartitions())
          .then((view) => {
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            res.end(JSON.stringify({ ok: true, ...view }));
          })
          .catch((e) => {
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, reason: String(e?.message ?? e) }));
          });
        return;
      }
      // GET /session-partition.get?sessionId=... — the composer control's read side.
      // Returns { enabled, sessionId, own, visible, rows }. `rows` carries per-partition
      // recallable counts so the picker can warn BEFORE the user switches into an empty
      // partition ("this one has 0 memories — you will remember nothing next turn").
      if (url.startsWith("/session-partition.get")) {
        if (getSessionPartition === null) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: "partition service not wired in this host" }));
          return;
        }
        const qs = new URLSearchParams(url.includes("?") ? url.slice(url.indexOf("?") + 1) : "");
        const sessionId = qs.get("sessionId") ?? "";
        Promise.resolve()
          .then(() => getSessionPartition(sessionId))
          .then((view) => {
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            res.end(JSON.stringify({ ok: true, ...view }));
          })
          .catch((e) => {
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, reason: String(e?.message ?? e) }));
          });
        return;
      }
      // POST /session-partition.set — { sessionId, partition }.
      //
      // This ONLY writes the sessionId → partition mapping; it never touches a record.
      // That is what makes the control safe to experiment with: switching back restores
      // exactly the previous view, because no data moved.
      if (url.startsWith("/session-partition.set")) {
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("POST only");
          return;
        }
        if (setSessionPartition === null) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: "partition service not wired in this host" }));
          return;
        }
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
          if (body.length > 64 * 1024) req.destroy();
        });
        req.on("end", () => {
          let payload = {};
          if (body.trim() !== "") {
            try {
              payload = JSON.parse(body);
            } catch {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ ok: false, reason: "bad JSON body" }));
              return;
            }
          }
          Promise.resolve()
            .then(() => setSessionPartition(payload))
            .then((out) => {
              // Same convention as /partitions.update: a refusal (unknown partition,
              // partitions disabled) is 400 + reason, not 500.
              const refused = out && out.ok === false;
              res.writeHead(refused ? 400 : 200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
              res.end(JSON.stringify(out));
            })
            .catch((e) => {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ ok: false, reason: String(e?.message ?? e) }));
            });
        });
        return;
      }
      // POST /partitions.update — ONE op per call:
      //   { op:"add",    name, visibility? }
      //   { op:"update", target, name?, visibility? }
      //   { op:"remove", target, migrateTo? }
      //   { op:"enable", enabled:boolean }
      //
      // One-op-per-call is deliberate: the settings page sends exactly what the user did,
      // so the server's guard (e.g. "this partition still has 7 records") answers THAT
      // action. A bulk "replace the whole config" payload would let a stale page wipe a
      // partition created in another window without ever triggering the guard.
      if (url.startsWith("/partitions.update")) {
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("POST only");
          return;
        }
        if (updatePartitions === null) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: "partition service not wired in this host" }));
          return;
        }
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
          if (body.length > 64 * 1024) req.destroy(); // 64KB is plenty for one op
        });
        req.on("end", () => {
          let payload = {};
          if (body.trim() !== "") {
            try {
              payload = JSON.parse(body);
            } catch {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ ok: false, reason: "bad JSON body" }));
              return;
            }
          }
          Promise.resolve()
            .then(() => updatePartitions(payload))
            .then((out) => {
              // A refused guard is a 400 with a machine-readable `reason` the page turns
              // into text; it is NOT a 500 — nothing broke, the user asked for something
              // the data does not allow (e.g. deleting a non-empty partition).
              const refused = out && out.ok === false;
              res.writeHead(refused ? 400 : 200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
              res.end(JSON.stringify(out));
            })
            .catch((e) => {
              res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ ok: false, reason: String(e?.message ?? e) }));
            });
        });
        return;
      }
      // ---- v12: self tree (自我认知) read/write ---------------------------------
      // GET /self.get — current nodes + revision + kind vocabulary.
      if (url.startsWith("/self.get")) {
        if (getSelf === null) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: "self store not wired in this host" }));
          return;
        }
        const view = getSelf();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, ...view }));
        return;
      }
      // POST /self.update — { nodes:[{id?,kind?,order?,title,body}], expectedRevision? }.
      // 200 on success, 409 on a stale revision, 400 on a validation rejection.
      if (url.startsWith("/self.update")) {
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("POST only");
          return;
        }
        if (updateSelf === null) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: "self store not wired in this host" }));
          return;
        }
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
          if (body.length > 256 * 1024) req.destroy(); // 256KB guard
        });
        req.on("end", () => {
          let payload = {};
          try {
            payload = body.trim() === "" ? {} : JSON.parse(body);
          } catch {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, reason: "bad JSON body" }));
            return;
          }
          const nodes = Array.isArray(payload?.nodes) ? payload.nodes : null;
          const expected = Number.isFinite(payload?.expectedRevision) ? payload.expectedRevision : undefined;
          Promise.resolve()
            .then(() => {
              if (nodes === null) throw new Error("缺少数组成员数组 nodes。");
              return updateSelf(nodes, expected);
            })
            .then((view) => {
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
              res.end(JSON.stringify({ ok: true, ...view }));
            })
            .catch((e) => {
              const conflict = e && e.code === "self-conflict";
              res.writeHead(conflict ? 409 : 400, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ ok: false, reason: String(e?.message ?? e) }));
            });
        });
        return;
      }
      // POST /self.reset — write the default four nodes back (deterministic in every session).
      if (url.startsWith("/self.reset")) {
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("POST only");
          return;
        }
        if (resetSelf === null) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, reason: "self store not wired in this host" }));
          return;
        }
        Promise.resolve()
          .then(() => resetSelf())
          .then((view) => {
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            res.end(JSON.stringify({ ok: true, ...view }));
          })
          .catch((e) => {
            res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, reason: String(e?.message ?? e) }));
          });
        return;
      }
      // GET /context.json — per-message context detail for the CURRENT session,
      // snapshotted by the host half in `agent/pre-step` (v10). Returns
      // { ready:false } until the first step has run.
      if (url.startsWith("/context.json")) {        const detail = getContext ? getContext() : null;
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(detail ?? { ready: false }));
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
    } catch (e) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(String(e));
    }
  });
  let failed = false;
  server.on("error", () => {
    failed = true;
  });
  // Capture the real bound port once `listen` completes. `server.address()` is null for the
  // first (synchronous) moment after listen(), so a getter read immediately after this
  // function returns would see null and fall back to the *requested* port — which is 0 when
  // the caller asked for an ephemeral port. We record it on the `listening` event instead.
  let boundPort = port;
  server.on("listening", () => {
    const addr = server.address();
    if (addr && typeof addr === "object") boundPort = addr.port;
  });
  try {
    server.listen(port, "127.0.0.1");
  } catch {
    return null;
  }
  return {
    // Report the actual bound port (relevant when port 0 requested an ephemeral one).
    get port() {
      const addr = server.address();
      return addr && typeof addr === "object" ? addr.port : boundPort;
    },
    close: () => {
      try {
        server.close();
      } catch {
        /* ignore */
      }
    },
    get failed() {
      return failed;
    },
  };
}
