import fs from "node:fs";
const P = ["P01", "P12", "P14", "P16", "P17", "P20"];
const rd = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

let show2 = 0, show4 = 0;
for (const p of P) {
  const data = rd(`bench/full-hv3-${p.toLowerCase()}/factlevel-${p}.json`);
  const blk = rd(`bench/judge-full-hv3-${p.toLowerCase()}.json`);
  const mem = rd(`bench/judge-mem-${p.toLowerCase()}.json`);
  const bm = new Map(blk.results.filter(Boolean).map((r) => [r.id, r]));
  const mm = new Map(mem.results.filter(Boolean).map((r) => [r.id, r]));
  const byId = new Map(data.rows.map((r) => [r.id, r]));

  for (const [id, b] of bm) {
    const m = mm.get(id); const row = byId.get(id);
    if (!m || !row) continue;
    // ② 取回失败样本：块no、记忆yes
    if (!b.recoverable && m.recoverable && show2 < 2) {
      show2++;
      console.log(`【②取回失败】${id} | required=${JSON.stringify(row.required)}`);
      console.log(`  块判官: 缺 ${JSON.stringify(b.missing)} | 块长${row.block.length}字 记忆长${row.memBlob.length}字`);
      const kw = row.required[0].slice(0, 3);
      const idx = row.memBlob.indexOf(kw);
      console.log(`  记忆里 "${kw}" @ ${idx}: ...${row.memBlob.slice(Math.max(0, idx - 30), idx + 40).replace(/\n/g, " ")}...`);
      console.log("");
    }
    // ④ 都没 样本：两侧都 no
    if (!b.recoverable && !m.recoverable && show4 < 3) {
      show4++;
      console.log(`【④都没记住】${id} | required=${JSON.stringify(row.required)}`);
      console.log(`  记忆判官: 缺 ${JSON.stringify(m.missing)} | 记忆长${row.memBlob.length}字 节点数${row.memRecords}`);
      // 检查是否真的是记忆里没有
      const kw = row.required[0].slice(0, 3);
      console.log(`  记忆里找 "${kw}": ${row.memBlob.indexOf(kw) >= 0 ? "找到" : "找不到"}`);
      console.log("");
    }
  }
  if (show2 >= 2 && show4 >= 3) break;
}
