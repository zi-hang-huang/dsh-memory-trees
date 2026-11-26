/**
 * v12 / stage 1: optional embedding backend for the 4th recall signal.
 *
 * This file is the ONLY place that touches the model. `recall.js` stays pure and
 * synchronous (see its header): encoding is async, so it lives here and its output is
 * handed to `recall()` as plain vectors.
 *
 * Three constraints, each earned from the stage-0 study or the design doc:
 *
 * 1. **Optional, never fatal.** The package ships with `files: ["cordis.patch.yml",
 *    "lib/"]` and zero hard dependencies. `@huggingface/transformers` is an
 *    optionalDependency loaded at runtime with `await import()`. If it is not
 *    installed, `load()` resolves `false` and every `encode*` returns nothing — the
 *    caller then passes no vectors and recall silently falls back to the lexical path.
 *    A turn must never fail because an optimisation is missing.
 *
 * 2. **Chunked encoding.** Encoding 2000 records in one batch spikes RSS to ~2.6 GB
 *    (measured); in chunks of 32 it peaks at ~240 MB for one extra second of wall
 *    time. This is not an optimisation, it is the difference between running on a
 *    31 GB machine and OOM-killing a smaller one.
 *
 * 3. **Side cache keyed by (id, rev, text).** Vectors are read-only derived data. They
 *    must NOT be written into the record: a retired record has its body cleared and
 *    its rev bumped, and a stale vector written into the record would feed a superseded
 *    value back to the model — silently, the worst kind. Here the vector is a plain
 *    Map entry; when `rev` (or the text) changes the key changes and the entry is
 *    recomputed. Records rebuilt from the KV store every turn carry a stable `rev`, so
 *    this cache survives across turns without ever being authoritative.
 *
 * 4. **Incremental warm-up.** First cold encode of a 5000-node store is ~10 s. Blocking
 *    a pre-step that long is unacceptable, so each call encodes at most `maxNewPerCall`
 *    new nodes (~0.5 s) and leaves the rest for later turns. Until warm, `vectorRank`
 *    simply skips the nodes it has no vector for — the ranking is a superset of lexical
 *    that improves monotonically as the cache fills.
 */

import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Chunk size for encoding. See constraint 2 — do not raise without re-measuring RSS. */
const DEFAULT_CHUNK = 32;

/** Per-call new-node budget. See constraint 4 — ~0.5 s at ~2.2 ms/record. */
const DEFAULT_MAX_NEW = 256;

/**
 * Searchable text for one record. Byte-for-byte the same as `indexText` in
 * `recall.js:154` — the vector must be encoded over exactly what the lexical rankers
 * see, or the two axes are not ranking the same documents. Duplicated rather than
 * imported to keep this module independent of `recall.js`'s import graph, but the two
 * must be kept in lockstep (there is a test asserting they agree).
 *
 * @param {object} record - LTM record.
 * @returns {string} text to embed.
 */
export function indexTextForEmbedding(record) {
  return [record?.title ?? "", record?.body ?? "", record?.subject ?? ""]
    .filter((part) => part !== "")
    .join(" ");
}

/**
 * Cache key for one record's vector. Text AND rev are both in the key: rev alone would
 * miss a body rewritten without a rev bump, text alone would keep a retired copy alive
 * under a recycled id. Together they make the key change on either kind of mutation.
 *
 * @param {object} record - LTM record.
 * @param {string} text - its searchable text.
 * @returns {string} cache key.
 */
function cacheKey(record, text) {
  const rev = Number.isFinite(record?.rev) ? record.rev : 0;
  return `${record?.id}\u0000${rev}\u0000${text}`;
}

/**
 * Resolve `@huggingface/transformers` from an explicit directory if given, else from
 * the plugin's own module graph (the optionalDependency case). Throws with an
 * actionable message when it cannot be found — the caller turns that into "disabled".
 *
 * @param {string} [moduleDir] - directory whose node_modules holds the package.
 * @returns {Promise<object>} the module namespace.
 */
async function importTransformers(moduleDir) {
  if (moduleDir) {
    const pkg = join(resolve(moduleDir), "package.json");
    if (!existsSync(pkg)) {
      throw new Error(`embeddingModuleDir has no package.json: ${pkg}`);
    }
    const req = createRequire(pkg);
    const entry = req.resolve("@huggingface/transformers");
    return import(pathToFileURL(entry).href);
  }
  // Bare specifier: resolves against this package's own node_modules, i.e. the
  // optionalDependency install location.
  return import("@huggingface/transformers");
}

export class Embedder {
  /**
   * @param {object} [options] - configuration.
   * @param {string} [options.model] - HF model id; default bge-small-zh-v1.5.
   * @param {string} [options.moduleDir] - where to resolve the runtime from.
   * @param {string} [options.cacheDir] - model file cache.
   * @param {string} [options.endpoint] - HF mirror; default hf-mirror.com.
   * @param {boolean} [options.offline] - use only the local file cache.
   * @param {number} [options.chunk] - encode batch size.
   * @param {number} [options.maxNewPerCall] - new nodes encoded per invocation.
   * @param {object} [options.logger] - optional `{ info, warn }`.
   */
  constructor(options = {}) {
    this.model = options.model || "Xenova/bge-small-zh-v1.5";
    this.moduleDir = options.moduleDir || "";
    this.cacheDir = options.cacheDir || join(homedir(), ".dsh-memory-models");
    this.endpoint = options.endpoint || "https://hf-mirror.com";
    this.offline = options.offline === true;
    this.chunk = Number.isFinite(options.chunk) && options.chunk > 0 ? options.chunk : DEFAULT_CHUNK;
    this.maxNewPerCall =
      Number.isFinite(options.maxNewPerCall) && options.maxNewPerCall > 0
        ? options.maxNewPerCall
        : DEFAULT_MAX_NEW;
    this.logger = options.logger ?? null;

    /** @type {Map<string, Float32Array>} key → normalised vector. */
    this.cache = new Map();
    /** @type {boolean} true once the pipeline is ready. */
    this.ready = false;
    /** @type {boolean} true once a load has failed; stops retrying every turn. */
    this.failed = false;
    /** @type {Promise<boolean>|null} coalesces concurrent load() calls. */
    this.loading = null;
    this.loadMs = 0;
    this.encodeCalls = 0;
    this.encodedItems = 0;
    /** @type {Function|null} the transformers `pipeline` result. */
    this.pipe = null;
  }

  /**
   * Load the model. Idempotent and coalesced: concurrent callers await one load.
   * Returns `false` (never throws) when the runtime or model is unavailable — that is
   * the intended "optional dependency not installed" path.
   *
   * @returns {Promise<boolean>} whether the embedder is ready.
   */
  async load() {
    if (this.ready) return true;
    if (this.failed) return false;
    if (this.loading) return this.loading;
    this.loading = this.#doLoad()
      .catch((error) => {
        this.failed = true;
        this.logger?.warn?.(`embedder disabled: ${error?.message ?? error}`);
        return false;
      })
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }

  async #doLoad() {
    // Point the runtime at our cache dir and (optionally) the mirror before it resolves
    // model files. Setting these only if unset leaves an operator's env vars intact.
    if (this.offline) {
      process.env.TRANSFORMERS_OFFLINE = "1";
      process.env.HF_HUB_OFFLINE = "1";
    }
    process.env.HF_ENDPOINT ||= this.endpoint;
    process.env.TRANSFORMERS_CACHE ||= this.cacheDir;

    const mod = await importTransformers(this.moduleDir);
    const { pipeline, env } = mod;
    if (env) {
      env.cacheDir = this.cacheDir;
      env.remoteHost = this.endpoint;
      env.remotePathTemplate = "{model}/resolve/{revision}/";
      // Offline means "never reach the network, fail if the cache is cold".
      env.allowRemoteModels = !this.offline;
    }

    const t0 = Date.now();
    this.pipe = await pipeline("feature-extraction", this.model, { dtype: "q8" });
    this.loadMs = Date.now() - t0;
    // Warm the JIT so the first real query is not 40 ms (measured p4 spike).
    await this.#encodeRaw(["warmup"]);
    this.ready = true;
    this.logger?.info?.(`embedder ready: ${this.model} in ${this.loadMs} ms`);
    return true;
  }

  async #encodeRaw(texts) {
    const out = await this.pipe(texts, { pooling: "mean", normalize: true });
    return out.tolist();
  }

  /**
   * Encode one query string.
   * @param {string} text - query.
   * @returns {Promise<Float32Array|null>} normalised vector, or null if disabled.
   */
  async encodeQuery(text) {
    if (!(await this.load())) return null;
    const [v] = await this.#encodeRaw([String(text ?? "")]);
    this.encodeCalls += 1;
    this.encodedItems += 1;
    return Float32Array.from(v);
  }

  /**
   * Encode a batch of records into an id → vector map, reusing the side cache.
   *
   * Only up to `maxNewPerCall` uncached records are encoded per call (constraint 4);
   * the returned map holds every cached vector, so a partially warmed index still
   * ranks the nodes it knows about and simply abstains on the rest.
   *
   * @param {{id: string, rev?: number, title?: string, body?: string, subject?: string}[]} records
   * @returns {Promise<Map<string, Float32Array>|null>} id → vector, or null if disabled.
   */
  async encodeDocs(records) {
    if (!(await this.load())) return null;
    const result = new Map();
    const todo = [];
    for (const record of records ?? []) {
      const text = indexTextForEmbedding(record);
      const key = cacheKey(record, text);
      const hit = this.cache.get(key);
      if (hit) {
        result.set(record.id, hit);
      } else if (todo.length < this.maxNewPerCall) {
        todo.push({ id: record.id, text, key });
      }
      // Records past the per-call budget are skipped for now: no vector this turn,
      // encoded on a later turn. That is a deliberate latency/coverage trade.
    }

    for (let i = 0; i < todo.length; i += this.chunk) {
      const slice = todo.slice(i, i + this.chunk);
      const vecs = await this.#encodeRaw(slice.map((item) => item.text));
      vecs.forEach((vec, j) => {
        const arr = Float32Array.from(vec);
        this.cache.set(slice[j].key, arr);
        result.set(slice[j].id, arr);
      });
      this.encodeCalls += 1;
      this.encodedItems += slice.length;
    }

    this.#prune(records);
    return result;
  }

  /**
   * Drop cache entries whose key is not among the current records, once the cache has
   * grown well past the live set. Without this, a long-running process accumulates one
   * vector per historical rev forever.
   *
   * @param {object[]} records - current searchable records.
   */
  #prune(records) {
    const live = new Set();
    for (const record of records ?? []) live.add(cacheKey(record, indexTextForEmbedding(record)));
    if (this.cache.size <= live.size * 2) return;
    for (const key of this.cache.keys()) if (!live.has(key)) this.cache.delete(key);
  }

  /** Diagnostics for `memory_stats`. */
  stats() {
    return {
      ready: this.ready,
      failed: this.failed,
      model: this.model,
      loadMs: this.loadMs,
      cached: this.cache.size,
      encodeCalls: this.encodeCalls,
      encodedItems: this.encodedItems,
    };
  }
}
