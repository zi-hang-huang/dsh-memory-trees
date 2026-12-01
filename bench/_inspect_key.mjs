import fs from "node:fs";
const f = "../_cmb/repo/datasets/natural-timegrid-20261101-v2/review-only/answer-key.jsonl";
const lines = fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));
console.log("count", lines.length);
console.log("keys", Object.keys(lines[0]));
console.log(JSON.stringify(lines[0], null, 1).slice(0, 1500));
