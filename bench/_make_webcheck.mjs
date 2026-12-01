import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const DS = "../_cmb/repo/datasets/natural-timegrid-20261101-v2";
const readJsonl = (p) => fs.readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const keyById = new Map(readJsonl(`${DS}/review-only/answer-key.jsonl`).map((k) => [k.id, k]));

const rows = [];
const judge = new Map();
for (const p of P) {
  const d = JSON.parse(fs.readFileSync(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`, "utf8"));
  const jf = JSON.parse(fs.readFileSync(`bench/judge-mem-${p.toLowerCase()}.json`, "utf8"));
  for (const r of jf.results) judge.set(r.id, r);
  for (const r of d.rows) if (r.needRecall) rows.push(r);
}

// 候选池：memBlob <= 22000 字符（网页版可粘）
const pool = rows.filter((r) => (r.memBlob || "").length <= 22000 && judge.has(r.id));
const j = (r) => judge.get(r.id);
const tags = (r) => keyById.get(r.id)?.content_tags || [];

// 分层目标：判官YES 10 题、判官NO 10 题，尽量覆盖不同标签与 persona
function pick(target, n) {
  const out = [];
  const usedTag = new Map();
  const usedPersona = new Map();
  const cand = pool.filter((r) => !!j(r).recoverable === target);
  cand.sort((a, b) => (a.memBlob || "").length - (b.memBlob || "").length);
  for (const want of [1, 2, 3]) {
    for (const r of cand) {
      if (out.length >= n) break;
      if (out.includes(r)) continue;
      const ts = tags(r);
      if (!ts.some((t) => (usedTag.get(t) || 0) < want)) continue;
      const p = r.id.split("-")[0];
      if ((usedPersona.get(p) || 0) >= 4 && want < 3) continue;
      out.push(r);
      for (const t of ts) usedTag.set(t, (usedTag.get(t) || 0) + 1);
      usedPersona.set(p, (usedPersona.get(p) || 0) + 1);
    }
  }
  return out;
}
const yes = pick(true, 10), no = pick(false, 10);
const sample = [...yes, ...no];

const pack = sample.map((r, i) => {
  const k = keyById.get(r.id);
  const jr = j(r);
  return {
    n: i + 1, id: r.id, persona: r.id.split("-")[0], interval: r.interval,
    question: r.question, required: r.required,
    content_tags: k?.content_tags || [],
    memChars: (r.memBlob || "").length,
    judge_recoverable: jr.recoverable, judge_missing: jr.missing,
    memBlob: r.memBlob,
  };
});
fs.writeFileSync("bench/_webcheck_samples.json", JSON.stringify(pack, null, 2), "utf8");

console.log("抽取样本数 =", pack.length, " (判官YES=" + pack.filter((x) => x.judge_recoverable).length + " / NO=" + pack.filter((x) => !x.judge_recoverable).length + ")");
for (const x of pack) console.log(`#${String(x.n).padStart(2)} ${x.id.padEnd(28)} ${x.persona} ${x.interval.padEnd(4)} mem=${String(x.memChars).padStart(6)} 判官=${x.judge_recoverable ? "可得出" : "缺"} 标签=${x.content_tags.join("/")}`);
