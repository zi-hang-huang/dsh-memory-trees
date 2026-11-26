/**
 * 阶段 0（离线验证）用的向量编码器。**不进插件包**，只在 bench 里跑。
 *
 * 模型与依赖复用 workspace 根目录 `_spike-embed/` 里已装好的那一份：
 *   - `@huggingface/transformers` 4.3.2
 *   - `Xenova/bge-small-zh-v1.5`（q8，22.9MB，512 维），本地缓存、离线可用
 *
 * 三条硬约束（都是设计稿 §4/§2.3 里量出来的）：
 *   1. **分块编码**：一次性 batch 2000 条会把 RSS 顶到 2.6GB；分块只慢 1 秒，峰值降一个数量级。
 *   2. **旁挂缓存**：向量只由文本决定，所以缓存键 = id + 文本本身（比 rev 更准，
 *      因为 bench 回放里 record 是每轮重建的，没有稳定的 rev）。
 *   3. **绝不进 record**：这里返回的是独立 Map，不碰任何 record 字段。
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const HERE = new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const DEFAULT_SPIKE = resolve(HERE, "../../_spike-embed");
const MODEL = "Xenova/bge-small-zh-v1.5";
const CHUNK = 32; // 分块编码，压住 RSS 峰值

/** indexText 的逐字复刻（与 lib/recall.js:154 一致）：title + body + subject。 */
export function indexText(record) {
  return [record?.title ?? "", record?.body ?? "", record?.subject ?? ""]
    .filter((part) => part !== "")
    .join(" ");
}

/** 余弦相似度。编码时已 normalize，所以点积即余弦。 */
export function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

export class Embedder {
  /**
   * @param {object} [opts]
   * @param {string} [opts.spikeDir] - 含 node_modules 的 `_spike-embed` 目录。
   */
  constructor(opts = {}) {
    this.spikeDir = resolve(opts.spikeDir ?? DEFAULT_SPIKE);
    this.cache = new Map(); // key = `${id}\u0000${text}` -> Float32Array
    this.encodeCalls = 0;
    this.encodedItems = 0;
  }

  /** 加载 pipeline。首次约 0.2s（本地缓存）~7s（冷盘），一次性成本。 */
  async load() {
    if (this.embed) return this;
    const nm = join(this.spikeDir, "node_modules", "@huggingface", "transformers");
    if (!existsSync(nm)) {
      throw new Error(`找不到 @huggingface/transformers：${nm}\n请先在 ${this.spikeDir} 里 npm install`);
    }
    // 离线：只用本地模型缓存，不联网
    process.env.TRANSFORMERS_OFFLINE = "1";
    process.env.HF_HUB_OFFLINE = "1";
    process.env.HF_ENDPOINT ||= "https://hf-mirror.com";
    // cacheDir 指向 _spike-embed，让 transformers 找到 .model-cache
    process.env.TRANSFORMERS_CACHE ||= join(this.spikeDir, ".model-cache");

    const require = createRequire(join(this.spikeDir, "package.json"));
    // 从 _spike-embed 自己的 node_modules 解析，避免 bench 目录没有依赖
    const entry = require.resolve("@huggingface/transformers");
    const mod = await import(pathToFileURL(entry).href);
    const { pipeline, env } = mod;
    if (env) {
      env.remoteHost = "https://hf-mirror.com";
      env.remotePathTemplate = "{model}/resolve/{revision}/";
      env.cacheDir = join(this.spikeDir, ".model-cache");
      env.allowRemoteModels = false;
    }
    const t0 = Date.now();
    this.embed = await pipeline("feature-extraction", MODEL, { dtype: "q8" });
    this.loadMs = Date.now() - t0;
    await this._enc(["warmup"]); // 预热 JIT
    return this;
  }

  async _enc(texts) {
    const out = await this.embed(texts, { pooling: "mean", normalize: true });
    return out.tolist();
  }

  /** 编码一段文本（查询）。 */
  async encodeQuery(text) {
    const [v] = await this._enc([String(text ?? "")]);
    this.encodeCalls += 1;
    this.encodedItems += 1;
    return Float32Array.from(v);
  }

  /**
   * 编码一批 record，返回 Map<id, Float32Array>。缓存命中则不重算。
   * @param {{id: string}[]} records
   * @returns {Promise<Map<string, Float32Array>>}
   */
  async encodeDocs(records) {
    const result = new Map();
    const todo = [];
    for (const r of records) {
      const text = indexText(r);
      const key = `${r.id}\u0000${text}`;
      const hit = this.cache.get(key);
      if (hit) result.set(r.id, hit);
      else todo.push({ id: r.id, text, key });
    }
    for (let i = 0; i < todo.length; i += CHUNK) {
      const slice = todo.slice(i, i + CHUNK);
      const vecs = await this._enc(slice.map((t) => t.text));
      vecs.forEach((v, j) => {
        const fa = Float32Array.from(v);
        this.cache.set(slice[j].key, fa);
        result.set(slice[j].id, fa);
      });
      this.encodeCalls += 1;
      this.encodedItems += slice.length;
    }
    return result;
  }
}
