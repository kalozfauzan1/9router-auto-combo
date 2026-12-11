// Codex-specific tool JSON Schema compatibility.
//
// `https://chatgpt.com/backend-api/codex/responses` rejects certain valid JSON
// Schema keywords/patterns:
// - `pattern` values using Unicode property escapes (`\p{...}` / `\P{...}`),
//   which fail Codex's regex engine with 400 Invalid schema ... is not a 'regex'
// - `pattern` values using lookahead or lookbehind (#6040)
// - `uniqueItems`, which Codex's schema validator rejects
//
// The request is deterministically malformed for this provider, so every
// account fails identically and the combo pays a full failover before landing
// somewhere that accepts it (#3922).
//
// Scope guardrail (#3667): this is NOT a global schema sanitizer. Providers
// that support these constraints keep them untouched. On the Codex dispatch
// path, strip Unicode-property `pattern` strings and the unsupported keywords
// `uniqueItems` and `not`. Walk `properties`, `$defs`, and `definitions` as
// schema maps, not as keyword objects. Preserve `default` and `enum` verbatim.
//
// Codex additionally rejects two more classes of `pattern`:
//
//   1. Syntax its regex engine cannot compile (400 `regex parse error`):
//      look-around, backreferences, atomic groups, comment groups and `\K`.
//   2. Cumulative cost (400 `regex construction fuel exhausted`): every kept
//      `pattern` in the request shares one compile budget, so a request with
//      ~160 tools carrying a 1.6 KB alternation each fails at tools[146] even
//      though no single pattern is invalid. The budget below is enforced
//      across the whole request through the shared `stats` object the Codex
//      executor already passes to every tool.

// `\p{...}` / `\P{...}` with an odd number of preceding backslashes — an even
// count means the backslash itself is escaped, so `\\p{Cc}` is a literal "p".
const UNICODE_PROPERTY_ESCAPE = /(^|[^\\])(\\\\)*\\[pP]\{/;

export function hasUnicodePropertyEscape(pattern) {
  return typeof pattern === "string" && UNICODE_PROPERTY_ESCAPE.test(pattern);
}

// Total characters of `pattern` Codex may compile per request. Measured live:
// ~234 KB of heavy alternations still passes, ~256 KB fails at tools[146], and
// 120 KB of trivial patterns passes — so this sits well under the observed
// failure point while leaving ordinary agent payloads (150 tools x short
// patterns) untouched.
export const MAX_PATTERN_CHARS_PER_REQUEST = 96_000;

// Constructs Codex's regex engine refuses to compile (each verified live with
// a 400 `regex parse error`): look-around `(?= (?! (?<= (?<!`, backreferences
// `\1`-`\9` and `\k<name>`, atomic groups `(?>`, comment groups `(?#...)` and
// `\K`. Accepted live: inline flags `(?i)`, named groups `(?P<x>)`/`(?<x>)`,
// possessive quantifiers and plain escapes. Inside a character class `[...]`
// every one of those is literal text, not syntax, so the class is tracked and
// nothing in it is treated as unsupported (upstream `hasLookaround` behaviour).
export function hasUnsupportedRegexSyntax(pattern) {
  if (typeof pattern !== "string") return false;
  let inCharacterClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) return true; // dangling escape
      if (next === "\\") { i++; continue; } // escaped backslash, not a reference
      if (!inCharacterClass) {
        if (next >= "1" && next <= "9") return true; // backreference \1..\9
        if (next === "k" && pattern[i + 2] === "<") return true; // \k<name>
        if (next === "K") return true; // \K
      }
      i++; // consume the escaped character (\d, \w, ...)
      continue;
    }
    if (char === "[") { inCharacterClass = true; continue; }
    if (char === "]") { inCharacterClass = false; continue; }
    if (!inCharacterClass && char === "(" && pattern[i + 1] === "?") {
      const marker = pattern[i + 2];
      if (marker === "=" || marker === "!" || marker === ">" || marker === "#") return true;
      if (marker === "<" && (pattern[i + 3] === "=" || pattern[i + 3] === "!")) return true;
    }
  }
  return false;
}

// Decide whether a `pattern` survives this request, accounting for the shared
// per-request budget held on `stats` (the Codex executor reuses one object for
// every tool in the body).
function shouldKeepPattern(value, stats) {
  if (typeof value !== "string") return true; // not our call; leave it alone
  if (hasUnicodePropertyEscape(value) || hasUnsupportedRegexSyntax(value)) return false;
  const used = typeof stats.patternChars === "number" ? stats.patternChars : 0;
  if (used + value.length > MAX_PATTERN_CHARS_PER_REQUEST) return false;
  stats.patternChars = used + value.length;
  return true;
}

// Copy-on-write walk: returns the original reference when nothing changed, so
// untouched schemas keep object identity and callers can cheaply detect a no-op.
// `properties`, `$defs`, and `definitions` are schema maps whose keys are
// arbitrary names (which may themselves be "pattern" or "uniqueItems") and must
// not be read as schema keywords; `default` and `enum` hold literal data and are
// preserved verbatim without recursion. Every other key recurses as a schema node.
function stripNode(node, stats) {
  if (Array.isArray(node)) {
    let changed = false;
    const next = node.map((item) => {
      const cleaned = stripNode(item, stats);
      if (cleaned !== item) changed = true;
      return cleaned;
    });
    return changed ? next : node;
  }
  if (!node || typeof node !== "object") return node;

  let changed = false;
  const next = { ...node };
  for (const [key, value] of Object.entries(node)) {
    if (key === "uniqueItems" || key === "not" ||
        (key === "pattern" && !shouldKeepPattern(value, stats))) {
      stats.removed++;
      changed = true;
      delete next[key];
      continue;
    }
    if (key === "default" || key === "enum") continue;
    if ((key === "properties" || key === "$defs" || key === "definitions") &&
        value && typeof value === "object" && !Array.isArray(value)) {
      let schemas = value;
      for (const [name, schema] of Object.entries(value)) {
        const cleaned = stripNode(schema, stats);
        if (cleaned === schema) continue;
        if (schemas === value) schemas = { ...value };
        schemas[name] = cleaned;
      }
      if (schemas !== value) changed = true;
      next[key] = schemas;
      continue;
    }
    const cleaned = stripNode(value, stats);
    if (cleaned !== value) changed = true;
    next[key] = cleaned;
  }
  return changed ? next : node;
}

// Remove tool schema constraints Codex's validator rejects.
// Returns the same reference when the schema is already compatible.
export function stripCodexUnsupportedPatterns(schema, stats = { removed: 0 }) {
  return stripNode(schema, stats);
}
