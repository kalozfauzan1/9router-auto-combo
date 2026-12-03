// Codex-specific tool JSON Schema compatibility.
//
// `https://chatgpt.com/backend-api/codex/responses` validates every function
// tool's `parameters` with a regex engine that does not implement Unicode
// property escapes. A `pattern` such as
//
//   "^(?!__.*__$)[^\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\"\\\\./\\[\\]]{1,200}$"
//
// is a perfectly valid ECMAScript `u`-mode regex, but Codex answers
//
//   400 Invalid schema for function 'Artifact': '^\p{Cc}...' is not a 'regex'
//   param: tools[0].parameters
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

// `\p{...}` / `\P{...}` with an odd number of preceding backslashes — an even
// count means the backslash itself is escaped, so `\\p{Cc}` is a literal "p".
const UNICODE_PROPERTY_ESCAPE = /(^|[^\\])(\\\\)*\\[pP]\{/;

export function hasUnicodePropertyEscape(pattern) {
  return typeof pattern === "string" && UNICODE_PROPERTY_ESCAPE.test(pattern);
}

// Copy-on-write walk: returns the original reference when nothing changed, so
// untouched schemas keep object identity and callers can cheaply detect a no-op.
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
    if (key === "uniqueItems" || key === "not" || (key === "pattern" && hasUnicodePropertyEscape(value))) {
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
