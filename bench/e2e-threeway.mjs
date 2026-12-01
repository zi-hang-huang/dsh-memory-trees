import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const pc = (a, b) => (b ? (100 * a) / b : 0).toFixed(1);

let T = { need: 0, both: 0, onlyMem: 0, onlyBlk: 0, neither: 0 };
const rows = [];
for (const p of P) {
  const blk = rd(`bench/judge-full-hv3-${p.toLowerCase()}.json`);
  const mem = rd(`bench/judge-mem-${p.toLowerCase()}.json`);
  const bm = new Map(blk.results.filter(Boolean).map((r) => [r.id, r.recoverable]));
  const mm = new Map(mem.results.filter(Boolean).map((r) => [r.id, r.recoverable]));
  const c = { need: 0, both: 0, onlyMem: 0, onlyBlk: 0, neither: 0 };
  for (const [id, b] of bm) {
    const m = mm.get(id);
    if (m === undefined) continue;
    c.need++;
    if (b && m) c.both++;
    else if (!b && m) c.onlyMem++;
    else if (b && !m) c.onlyBlk++;
    else c.neither++;
  }
  rows.push([p, c.need, c.both, c.onlyMem, c.onlyBlk, c.neither]);
  T.need += c.need; T.both += c.both; T.onlyMem += c.onlyMem; T.onlyBlk += c.onlyBlk; T.neither += c.neither;
}
console.log("persona | 需召回 | ①都读得出 | ②仅记忆里有(取回失败) | ③仅块里有(异常) | ④都没有(真没记住)");
for (const r of rows) console.log(r.join(" | "));
console.log([ "**合计**", T.need, T.both, T.onlyMem, T.onlyBlk, T.neither ].join(" | "));
console.log("");
console.log(`① 取回成功      : ${T.both} = ${pc(T.both, T.need)}%`);
console.log(`② 取回失败      : ${T.onlyMem} = ${pc(T.onlyMem, T.need)}%`);
console.log(`③ 仅块有(异常)  : ${T.onlyBlk} = ${pc(T.onlyBlk, T.need)}%`);
console.log(`④ 记忆里真没有  : ${T.neither} = ${pc(T.neither, T.need)}%`);
console.log("");
console.log(`取回层(块)判官 : ${T.both + T.onlyBlk} = ${pc(T.both + T.onlyBlk, T.need)}%`);
console.log(`记忆层判官     : ${T.both + T.onlyMem} = ${pc(T.both + T.onlyMem, T.need)}%`);
console.log(`未取回的 ${T.onlyMem + T.neither} 题里，取回失败占 ${pc(T.onlyMem, T.onlyMem + T.neither)}%，真没记住占 ${pc(T.neither, T.onlyMem + T.neither)}%`);
