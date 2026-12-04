import fs from 'node:fs';
// 对齐旧 API 判官（arms.memory.pass）与新 freebuff（results/{p}.jsonl 的 ok）
const P = ['P01','P12','P14','P16','P17','P20'];
const agg = { both_pass:0, both_fail:0, api_pass_fb_fail:0, api_fail_fb_pass:0, n:0 };
const fb_by_p = {};
for (const p of P) {
  const lp = p.toLowerCase();
  const fb = {};
  for (const line of fs.readFileSync(`bench/handoff-answer/results/${lp}.jsonl`,'utf8').trim().split('\n').filter(Boolean)) {
    const o = JSON.parse(line); fb[o.qid] = o;
  }
  fb_by_p[p] = fb;
}
const list_cases = [];
for (const p of P) {
  const d = JSON.parse(fs.readFileSync(`bench/e2e-full-hv3-${p}.json`,'utf8'));
  for (const r of d.rows) {
    const api = r.arms && r.arms.memory ? !!r.arms.memory.pass : null;
    const fbo = fb_by_p[p][r.id];
    if (api === null || !fbo) continue;
    const fbok = fbo.ok;
    agg.n++;
    if (api && fbok) agg.both_pass++;
    else if (!api && !fbok) agg.both_fail++;
    else if (api && !fbok) { agg.api_pass_fb_fail++; list_cases.push({p,id:r.id,dir:'API对/fb错',verdict:fbo.verdict,fbReason:fbo.reason}); }
    else { agg.api_fail_fb_pass++; list_cases.push({p,id:r.id,dir:'API错/fb对',verdict:fbo.verdict,fbReason:fbo.reason,apiReason:r.arms.memory.reason}); }
  }
}
console.log('=== 两轮判官逐题一致率（n='+agg.n+'）===');
console.log('都判对:', agg.both_pass);
console.log('都判错:', agg.both_fail);
console.log('API对/fb错:', agg.api_pass_fb_fail);
console.log('API错/fb对:', agg.api_fail_fb_pass);
const agree = (agg.both_pass+agg.both_fail)/agg.n;
console.log('一致率:', Math.round(agree*100)+'%');
console.log('API 判对率:', Math.round((agg.both_pass+agg.api_pass_fb_fail)/agg.n*100)+'%');
console.log('fb  判对率:', Math.round((agg.both_pass+agg.api_fail_fb_pass)/agg.n*100)+'%');
fs.writeFileSync('bench/_judge_align.json', JSON.stringify({agg,list_cases},null,2));
console.log('明细已写 bench/_judge_align.json（共'+list_cases.length+'条差异）');
