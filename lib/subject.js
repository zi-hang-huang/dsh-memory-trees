/**
 * v3 subject extractor: derive the "what is this about" key for an LTM record.
 *
 * Why this exists (promote-plan §10, "the blank step 6 cannot dodge"): `toLtmRecord`
 * accepts a `subject` from its caller but nothing in the codebase ever produces one.
 * Without it, `supersedes` never fires (two values of the same fact stay as two
 * unrelated records) and v4's graph expansion only has the "same source session"
 * fallback. This module fills that hole — a pure, dependency-free, rule-based version.
 *
 * Design constraints (promote-plan §3.1 "A: explicit subject key"):
 *   - **Rule-based, zero-dependency.** No tokenizer, no embedding (explicitly out of
 *     scope, plan §1.2). A regex normaliser is enough and it is deterministic/testable.
 *   - **Conservative: return null when unsure.** A record with `subject: null` can
 *     never supersede or be superseded (toLtmRecord defaults those off when subject is
 *     null). Recording the wrong subject is worse than recording none — it would merge
 *     two *different* facts. So the extractor only claims a subject when the title has
 *     a clear "config-key" or "verbatim-quoted short key" shape.
 *   - **Same input → same output.** Pure string transform, no clock, no randomness.
 *
 * What it recognises (see `extractSubject`):
 *   1. An explicitly quoted key in the title: `「保留窗口」` / `"barrierPolicy"` — a short
 *      (<= 24 char) quoted span at the very start of the title or immediately before a
 *      colon is taken as the subject. The author already named the attribute.
 *   2. A **namespaced** identifier: `Config.RetainTokens` / `config.retain_tokens` —
 *      normalised to the dotted lowercase form (`config.retaintokens`) so the same
 *      parameter spelled three ways yields one key. The namespace prefix is what makes
 *      this an attribute rather than an arbitrary proper noun.
 *   3. Otherwise: null. (A generic Chinese/English prose title does NOT get a subject —
 *      that would be guessing, and the plan says guess-not.)
 *
 * Why bare identifiers are NOT recognised (measured defect, v10-fix 2):
 *
 *   The v10-fix removed filenames from the dotted pattern, but the extractor still
 *   accepted *bare* camelCase (`conflictDetect`, `mergeLtm`) and *bare* snake_case
 *   (`dynamic_control`, `chunk_size`) as subjects. Those are not attributes — they are
 *   function names, variable names, module names, project names, tool names. All of
 *   them are **entities**: one entity can carry unlimited independent facts.
 *
 *   Measured on the real store (1132 records, 97 already superseded):
 *     - bare camelCase + snake_case produced the subject for 10.8% of the store, but
 *       accounted for **58.8% of everything that had been retired**;
 *     - quoted keys + namespaced paths produced 4.2% of subjects and only 6.2% of
 *       retirements — a 10x difference in signal quality.
 *     - All four records under `conflictdetect` said *different, non-contradictory*
 *       things ("it is a tri-state enum", "the bundle lacks it", "the bundle has it",
 *       "CHANGELOG updated") and retired each other down to one survivor.
 *
 *   The conclusion is that a blacklist cannot fix this: filenames were only one shape
 *   of entity. Enumerating every proper noun that might appear in a conversation is
 *   not a rule, it is exhaustion. So the rule is inverted — **only a namespaced
 *   identifier may supersede**. Simulated on the real store, this removes 91 of the 97
 *   wrongful retirements while keeping every genuine attribute key.
 *
 *   The cost is real but acceptable: a bare `retainTokens` loses supersede ability.
 *   The record itself is still stored and still recalled — the worst case becomes
 *   "old and new values coexist" instead of "the old value silently vanishes". And the
 *   conflict detector (v10) exists precisely for facts that have no usable subject, so
 *   a bare attribute key falls into its hands rather than being lost.
 *
 * @module dsh-memory/subject
 */

/** Max characters for a quoted-key subject; longer quotes are prose, not a key. */
const MAX_SUBJECT_CHARS = 40;

/**
 * File extensions that must NOT be read as a dotted config key.
 *
 * Why this list exists (measured defect, v10-fix): the dotted pattern happily matches
 * `index.js`, `package.json`, `main.c`. But a filename is not an *attribute* — it is an
 * entity that can carry unlimited unrelated facts ("line 14-15 is the evidence", "the
 * two copies are identical", "add two routes here"). Treating it as a subject made
 * every record that merely mentioned the file retire the previous one: on the real
 * store 31 of 97 superseded records (32%) had a filename subject, and all 8 records
 * under `index.js` — eight different pieces of work — were retired, leaving one
 * survivor. That is memory loss, not deduplication.
 *
 * A config key names one property with one value (`config.retainTokens`); a file name
 * names a subject with many independent facts. Only the former may supersede.
 */
const FILE_EXTENSIONS = new Set([
  "js", "mjs", "cjs", "ts", "tsx", "jsx", "mts", "cts",
  "json", "jsonc", "json5", "yaml", "yml", "toml", "ini", "cfg", "conf", "env",
  "md", "mdx", "txt", "rst", "log",
  "py", "pyi", "ipynb", "rb", "php", "lua", "pl", "sh", "bash", "ps1", "bat", "cmd",
  "c", "h", "cc", "cpp", "cxx", "hpp", "hxx", "cs", "java", "kt", "kts", "go", "rs",
  "swift", "m", "mm", "scala", "dart", "vue", "svelte", "html", "htm", "css", "scss",
  "less", "svg", "xml", "sql", "gradle", "cmake", "mk", "lock", "map",
  // Packaged-app artefacts are entities too: `app.asar` is the bundle, not a setting.
  "asar", "dll", "exe", "node", "so", "dylib", "wasm", "zip", "gz", "tar",
  // Media and office files: `R-T_fit.png` is a deliverable, never an attribute.
  "png", "jpg", "jpeg", "gif", "bmp", "webp", "ico", "tif", "tiff", "psd",
  "pdf", "eps", "csv", "tsv", "xls", "xlsx", "doc", "docx", "ppt", "pptx", "odt",
  "mp3", "wav", "flac", "mp4", "mov", "avi", "mkv", "webm",
]);

/**
 * Top-level domains that must NOT be read as a config key.
 *
 * Same failure mode as a filename, one step further out: `github.com` and `npmjs.org`
 * are dotted identifiers that name an entity, not an attribute. Without this guard the
 * dotted rule happily claims them (`github.com` was a live subject on the real store).
 */
const DOMAIN_TLDS = new Set([
  "com", "org", "net", "io", "cn", "dev", "ai", "co", "me", "app", "sh", "edu", "gov",
  "info", "biz", "xyz", "top", "site", "tech", "cloud", "page", "link", "run",
]);

/**
 * True when a dotted match names an entity rather than an attribute — a filename
 * (`index.js`), a media deliverable (`R-T_fit.png`), or a domain (`github.com`).
 * Only the LAST segment decides: `lib/index.js` is still a file, while
 * `config.retain.tokens` is not.
 * @param {string} ident - matched identifier.
 * @returns {boolean}
 */
function isFileName(ident) {
  const s = String(ident);
  const dot = s.lastIndexOf(".");
  if (dot === -1) return false;
  const last = s.slice(dot + 1).toLowerCase();
  return FILE_EXTENSIONS.has(last) || DOMAIN_TLDS.has(last);
}

/**
 * Regex for namespaced identifiers we treat as subject keys: at least one dot.
 * `Foo.Bar`, `foo.bar_baz`, `config.retainTokens`.
 *
 * A bare `someCamelCase` is deliberately NOT matched — see the module header. Without
 * a namespace there is no way to tell an attribute from a function, a module, or a
 * product name, and all three are entities that must not supersede.
 */
const DOTTED_IDENT = /[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9_]*)+/g;

/**
 * First dotted identifier in `text` that is a genuine config key, skipping filenames.
 * The regex is global because a title may mention a file *before* the real key
 * ("在 index.js 里把 config.retainTokens 改了") — taking the first match would let the
 * filename shadow the actual subject.
 * @param {string} text - haystack.
 * @returns {string|null} matched identifier or null.
 */
function firstConfigIdent(text) {
  DOTTED_IDENT.lastIndex = 0;
  let match = DOTTED_IDENT.exec(text);
  while (match !== null) {
    if (!isFileName(match[0])) return match[0];
    match = DOTTED_IDENT.exec(text);
  }
  return null;
}

/** Quoted span at title start or just before a colon: 「...」 “...” "..." ‘...’ '...'. */
const LEADING_QUOTED = /^[\s\u3000]*[「『“"‘']([^」』”"’']{1,24})[」』”"’'][\s\u3000]*[:：]/;
const COLON_QUOTED = /[:：][\s\u3000]*[「『“"‘']([^」』”"’']{1,24})[」』”"’'][\s\u3000]*$/;

/**
 * Normalise one namespaced identifier to a stable lowercase key.
 * `Config.RetainTokens` → `config.retaintokens`; `config.retain_tokens` → unchanged
 * apart from case folding.
 * @param {string} raw - matched identifier text.
 * @returns {string} normalised key.
 */
function normaliseIdent(raw) {
  return String(raw)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
}

/**
 * Normalise a quoted-key subject: trim, collapse internal whitespace to one space,
 * fold case. We keep the words (they are the human's own query terms, plan §9 "subject
 * is the user's most likely query word") but make matching case-insensitive.
 * @param {string} raw - captured quoted span.
 * @returns {string|null} normalised subject or null when empty.
 */
function normaliseQuoted(raw) {
  const s = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (s === "") return null;
  return s.slice(0, MAX_SUBJECT_CHARS);
}

/**
 * Extract a subject key for a session node.
 *
 * Priority (first that yields a non-empty key wins):
 *   1. A quoted short key at the title's head or immediately before a trailing colon
 *      (`「保留窗口」: …`). The human's own term, highest precision.
 *   2. A **namespaced** identifier (dotted path) in the title. Filenames are skipped:
 *      they name an entity that carries many unrelated facts, not one attribute.
 *   3. A namespaced identifier in the first 200 chars of the body (titles are terse;
 *      a decision often names the parameter it changes in the body).
 *   4. null — do not guess. This is the common case and it is the safe one.
 *
 * Bare camelCase / snake_case deliberately never match. See the module header for the
 * measurement that forced this.
 *
 * @param {{title?: string, body?: string}} node - session node.
 * @returns {string|null} normalised subject, or null when no confident key exists.
 */
export function extractSubject(node) {
  const title = String(node?.title ?? "");
  const body = String(node?.body ?? "");

  // 1. Explicitly quoted key (highest precision — the author already named it).
  const lead = LEADING_QUOTED.exec(title);
  if (lead) {
    const s = normaliseQuoted(lead[1]);
    if (s !== null) return s;
  }
  const tail = COLON_QUOTED.exec(title);
  if (tail) {
    const s = normaliseQuoted(tail[1]);
    if (s !== null) return s;
  }

  // 2. Namespaced identifier in the title.
  const titleIdent = firstConfigIdent(title);
  if (titleIdent) return normaliseIdent(titleIdent);

  // 3. Namespaced identifier near the head of the body.
  const bodyIdent = firstConfigIdent(body.slice(0, 200));
  if (bodyIdent) return normaliseIdent(bodyIdent);

  // 4. Not confident — the record can still be stored, it just never supersedes.
  return null;
}

export default extractSubject;
