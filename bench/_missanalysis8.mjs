import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const DS = "../_cmb/repo/datasets/natural-timegrid-20261101-v2";
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const readJsonl = (p) => fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const exams = readJsonl(`${DS}/exam-inputs.jsonl`);
const examById = new Map(exams.map((e) => [e.id, e]));
const hist = {};
for (const p of P) hist[p] = readJsonl(`${DS}/histories/${p}.jsonl`).map((t) => (t["用户消息"] || "") + " " + (t["助手回复"] || ""));

// 更宽松的子串：把 required 拆成"数字/日期/专名"三类 token，允许任意一个在历史出现
function tokens(req) {
  const t = new Set();
  for (const m of req.matchAll(/\d+月\d+[日号]|\d+年|\d+点|\d+\s*(?:岁|个|元|块|斤|根|包|次|天|件|份|杯|瓶|只|条)/g)) t.add(m[0].replace(/\s/g, ""));
  // 2-4 字连续中文块（可能是专名）
  for (const m of req.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    if (m[0].length <= 8) t.add(m[0]);
  }
  return [...t];
}

// 对 notYet 案例复核：该事实最早出现在全量历史的第几轮
const review = [];
for (const p of P) {
  const data = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`);
  const blk = rd(`bench/judge-full-hv3-${p.toLowerCase()}.json`);
  const mem = rd(`bench/judge-mem-${p.toLowerCase()}.json`);
  const bm = new Map(blk.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const mm = new Map(mem.results.filter((r) => r && r.id).map((r) => [r.id, r.recoverable]));
  const byId = new Map(data.rows.map((r) => [r.id, r]));
  for (const [id, b] of bm) {
    if (!mm.has(id) || !byId.has(id)) continue;
    if (!(b === false && mm.get(id) === false)) continue;
    const row = byId.get(id); const ex = examById.get(id); if (!ex) continue;
    const cut = ex.cutoff_turn; const H = hist[p];
    for (const req of row.required) {
      const tk = tokens(req);
      // 最早出现：任意一个 token 命中的最早轮
      let firstTurn = -1, byTok = null;
      for (const k of tk) {
        const i = H.findIndex((s) => s.includes(k));
        if (i >= 0 && (firstTurn === -1 || i + 1 < firstTurn)) { firstTurn = i + 1; byTok = k; }
      }
      // 判断：最早出现 是 在 cutoff 之前/之后，还是从没出现
      let verdict;
      if (firstTurn === -1) verdict = "历史中从未出现该token";
      else if (firstTurn <= cut) verdict = "cutoff前已出现→真丢失";
      else verdict = "cutoff后才出现→基准问太早";
      review.push({ id, req, cut, firstTurn, byTok, verdict, touches: tk.length });
    }
  }
}
const cnt = {};
for (const r of review) cnt[r.verdict] = (cnt[r.verdict] || 0) + 1;
console.log("=== 复核全部 124 缺失条目：事实最早出现在第几轮 vs cutoff ===");
for (const [k, v] of Object.entries(cnt).sort((a, b) => b[1] - a[1])) console.log(`${k}: ${v}`);

console.log("\n=== 「历史中从未出现该token」的样本（可能是换了说法，需人看）===");
const never = review.filter((r) => r.verdict === "历史中从未出现该token");
for (const r of never.slice(0, 12)) console.log(`${r.id} cutoff${r.cut} | 缺"${r.req.slice(0, 40)}" | tokens=${r.touches}`);

console.log("\n=== 「cutoff后才出现」样本（确认基准问太早）===");
const late = review.filter((r) => r.verdict.startsWith("cutoff后才"));
for (const r of late.slice(0, 10)) console.log(`${r.id} cutoff${r.cut} | 最早第${r.firstTurn}轮出现"${r.byTok}" | 缺"${r.req.slice(0, 30)}"`);

console.log("\n=== 「cutoff前已出现」全部（真丢失）===");
const real = review.filter((r) => r.verdict.startsWith("cutoff前"));
for (const r of real) console.log(`${r.id} cutoff${r.cut} 最早第${r.firstTurn}轮"${r.byTok}" | 缺"${r.req.slice(0, 40)}"`);
fs.writeFileSync("bench/_miss_review.json", JSON.stringify(review, null, 1));
