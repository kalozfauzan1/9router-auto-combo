import { describe, expect, it } from "vitest";

import { CodexExecutor } from "../../open-sse/executors/codex.js";
import {
  MAX_PATTERN_CHARS_PER_REQUEST,
  hasUnsupportedRegexSyntax,
  stripCodexUnsupportedPatterns,
} from "../../open-sse/utils/codexToolSchema.js";

function normalizeTools(tools) {
  const executor = new CodexExecutor();
  const body = {
    model: "gpt-5.6-terra",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "probe" }] }],
    tools,
    stream: true,
  };

  executor.transformRequest("gpt-5.6-terra", body, true, {
    connectionId: "test-codex-tools",
    providerSpecificData: {},
  });

  return body.tools;
}

describe("CodexExecutor tool normalization", () => {
  it("preserves explicit strict flags without changing optional arguments", () => {
    const parameters = {
      type: "object",
      properties: { sessionID: { type: "string" } },
      required: [],
    };
    const tools = normalizeTools([
      { type: "function", name: "flat_false", strict: false, parameters },
      { type: "function", name: "flat_true", strict: true, parameters },
      { type: "function", function: { name: "nested_false", strict: false, parameters } },
      { type: "function", function: { name: "nested_true", strict: true, parameters } },
      { type: "function", name: "unspecified", parameters },
    ]);

    expect(tools.map((tool) => tool.strict)).toEqual([false, true, false, true, undefined]);
    for (const tool of tools) {
      expect(tool.parameters).toEqual(parameters);
      expect(tool.parameters.required).toEqual([]);
    }
    expect(tools[4]).not.toHaveProperty("strict");
  });

  it("preserves Responses text.format for structured outputs", () => {
    const executor = new CodexExecutor();
    const schema = {
      type: "object",
      additionalProperties: false,
      properties: {
        title: { type: "string" },
      },
      required: ["title"],
    };
    const body = {
      model: "gpt-5.4-mini",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "test for session title" }] }],
      stream: true,
      metadata: { unsupported: true },
      text: {
        format: {
          type: "json_schema",
          name: "codex_output_schema",
          strict: true,
          schema,
        },
      },
    };

    executor.transformRequest("gpt-5.4-mini", body, true, {
      connectionId: "test-codex-structured-output",
      providerSpecificData: {},
    });

    expect(body.text).toEqual({
      format: {
        type: "json_schema",
        name: "codex_output_schema",
        strict: true,
        schema,
      },
    });
    expect(body.metadata).toBeUndefined();
  });

  it("preserves Responses-native tool_search tools", () => {
    const tools = normalizeTools([
      {
        type: "tool_search",
        execution: "sync",
        description: "Discover deferred tools",
        parameters: { type: "object", properties: {} },
      },
      {
        type: "namespace",
        name: "codex_app",
        description: "app tools",
        tools: [
          {
            type: "function",
            name: "automation_update",
            description: "automation",
            parameters: { type: "object", properties: {} },
            defer_loading: true,
          },
        ],
      },
      {
        type: "function",
        name: "plain_fn",
        description: "plain",
        parameters: { type: "object", properties: {} },
      },
    ]);

    expect(tools.map((tool) => `${tool.type}:${tool.name || ""}`)).toEqual([
      "tool_search:",
      "namespace:codex_app",
      "function:plain_fn",
    ]);
  });

  it("preserves hosted Responses tools", () => {
    const tools = normalizeTools([
      { type: "web_search", search_context_size: "medium" },
      { type: "image_generation", size: "1024x1024" },
      { type: "mcp", server_label: "docs", server_url: "https://example.com/mcp" },
      { type: "local_shell" },
      { type: "code_interpreter", container: { type: "auto" } },
      { type: "computer", display_width: 1024, display_height: 768, environment: "browser" },
    ]);

    expect(tools.map((tool) => tool.type)).toEqual([
      "web_search",
      "image_generation",
      "mcp",
      "local_shell",
      "code_interpreter",
      "computer",
    ]);
  });

  it("strips only Unicode-property patterns rejected by Codex", () => {
    const unicodePattern = "^(?!__.*__$)[^\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]{1,200}$";
    const validPattern = "^[a-z][a-z0-9_-]{0,31}$";
    const sourceParameters = {
      type: "object",
      properties: {
        artifact: {
          type: "object",
          properties: {
            name: { type: "string", pattern: unicodePattern },
            slug: { type: "string", pattern: validPattern },
          },
        },
        // A property named "pattern" is data, not the schema keyword.
        pattern: { type: "string", pattern: validPattern },
      },
      allOf: [{ properties: { title: { type: "string", pattern: unicodePattern } } }],
    };
    const tools = normalizeTools([{
      type: "function",
      name: "Artifact",
      parameters: sourceParameters,
    }]);

    expect(tools[0].parameters.properties.artifact.properties.name.pattern).toBeUndefined();
    expect(tools[0].parameters.properties.artifact.properties.slug.pattern).toBe(validPattern);
    expect(tools[0].parameters.properties.pattern.pattern).toBe(validPattern);
    expect(tools[0].parameters.allOf[0].properties.title.pattern).toBeUndefined();
    // Copy-on-write: the caller's schema remains available for another provider.
    expect(sourceParameters.properties.artifact.properties.name.pattern).toBe(unicodePattern);
  });

  it("strips uniqueItems and not from dispatched schemas without removing like-named properties", () => {
    const not = { type: "string" };
    const uniqueItems = { type: "boolean" };
    const parameters = {
      type: "object",
      not: { required: ["not"] },
      properties: {
        tags: { type: "array", items: { type: "string" }, uniqueItems: true },
        not,
        uniqueItems,
      },
    };
    const [tool] = normalizeTools([{ type: "function", name: "probe", parameters }]);

    expect(tool.name).toBe("probe");
    expect(tool.parameters).not.toHaveProperty("not");
    expect(tool.parameters.properties.tags).toEqual({ type: "array", items: { type: "string" } });
    expect(tool.parameters.properties.not).toBe(not);
    expect(tool.parameters.properties.uniqueItems).toBe(uniqueItems);
    expect(parameters.not).toEqual({ required: ["not"] });
    expect(parameters.properties.tags.uniqueItems).toBe(true);
  });

  it("cleans definition schemas without reading map names or literal values as keywords", () => {
    const pattern = { type: "string", pattern: "^[a-z]+$" };
    const literal = { uniqueItems: true, not: { pattern: "\\p{L}" } };
    const parameters = {
      type: "object",
      properties: { pattern },
      $defs: { uniqueItems: { type: "array", uniqueItems: false } },
      definitions: { not: { type: "string", not: { const: "blocked" } } },
      default: literal,
      enum: [literal],
    };
    const stats = { removed: 0 };
    const cleaned = stripCodexUnsupportedPatterns(parameters, stats);

    expect(cleaned.$defs).toEqual({ uniqueItems: { type: "array" } });
    expect(cleaned.definitions).toEqual({ not: { type: "string" } });
    expect(cleaned.properties.pattern).toBe(pattern);
    expect(cleaned.default).toBe(literal);
    expect(cleaned.enum).toBe(parameters.enum);
    expect(stats.removed).toBe(2);
  });

  it("keeps escaped literal property text and schema identity when no strip is needed", () => {
    const parameters = {
      type: "object",
      properties: {
        literal: { type: "string", pattern: "^\\\\p{Cc}$" },
        simple: { type: "string", pattern: "^[A-Z]+$" },
      },
    };
    const tools = normalizeTools([{ type: "function", name: "probe", parameters }]);

    expect(stripCodexUnsupportedPatterns(parameters)).toBe(parameters);
    expect(tools[0].parameters).toBe(parameters);
    expect(tools[0].parameters.properties.literal.pattern).toBe("^\\\\p{Cc}$");
  });

  it("sanitizes nested namespace function schemas", () => {
    const tools = normalizeTools([{
      type: "namespace",
      name: "agent",
      tools: [{
        type: "function",
        name: "Artifact",
        parameters: {
          type: "object",
          properties: { name: { type: "string", pattern: "^\\p{Cc}+$" } },
        },
      }],
    }]);

    expect(tools[0].tools[0].parameters.properties.name.pattern).toBeUndefined();
  });

  it("preserves custom freeform tools with format payloads", () => {
    const tools = normalizeTools([
      {
        type: "custom",
        name: "apply_patch",
        description: "patch",
        format: { type: "grammar", syntax: "lark", definition: "start: /.+/" },
      },
    ]);

    expect(tools).toEqual([
      {
        type: "custom",
        name: "apply_patch",
        description: "patch",
        format: { type: "grammar", syntax: "lark", definition: "start: /.+/" },
      },
    ]);
  });

  it("strips regex syntax Codex cannot compile and keeps the syntax it accepts", () => {
    const rejected = [
      "^(?=.*x)[a-z]+$",   // look-ahead
      "^(?<=@)[a-z]+$",   // look-behind
      "^(\\w+)\\1$",      // backreference
      "^(?<n>a)\\k<n>$",  // named backreference
      "(?>a+)b",          // atomic group
      "(?#note)abc",      // comment group
      "\\Kword",          // \K
      "abc\\",            // dangling escape
    ];
    const accepted = [
      "^[a-z]+$",         // plain
      "(?i)^[a-z]+$",     // inline flag
      "(?P<x>[a-z]+)",    // named group
      "(?<x>[a-z]+)",     // named group, modern form
      "a*+",              // possessive quantifier
      "^\\\\1$",          // escaped backslash then "1", not a reference
      "\\d+\\w+",         // ordinary escapes
    ];
    const stats = { removed: 0 };

    for (const pattern of rejected) {
      expect(hasUnsupportedRegexSyntax(pattern), pattern).toBe(true);
      const cleaned = stripCodexUnsupportedPatterns({ type: "string", pattern }, stats);
      expect(cleaned.pattern, pattern).toBeUndefined();
    }
    for (const pattern of accepted) {
      expect(hasUnsupportedRegexSyntax(pattern), pattern).toBe(false);
      const cleaned = stripCodexUnsupportedPatterns({ type: "string", pattern }, stats);
      expect(cleaned.pattern, pattern).toBe(pattern);
    }
    expect(stats.removed).toBe(rejected.length);
  });

  it("enforces one shared pattern budget across every tool of a request", () => {
    const pattern = `^[a-z]${"a".repeat(480)}$`;
    const tools = [];
    for (let i = 0; i < 300; i++) {
      tools.push({
        type: "function",
        name: `t${i}`,
        parameters: {
          type: "object",
          properties: { v: { type: "string", pattern } },
        },
      });
    }

    // One stats object for the whole body, exactly as the Codex executor does.
    const stats = { removed: 0 };
    const cleaned = tools.map((tool) => stripCodexUnsupportedPatterns(tool.parameters, stats));
    const kept = cleaned.filter((params) => params.properties.v.pattern).length;

    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(tools.length);
    expect(stats.patternChars).toBeLessThanOrEqual(MAX_PATTERN_CHARS_PER_REQUEST);
    expect(stats.patternChars + pattern.length).toBeGreaterThan(MAX_PATTERN_CHARS_PER_REQUEST);
    expect(stats.removed).toBe(tools.length - kept);

    // The budget is per request: a fresh body keeps its patterns again, and the
    // caller's original schemas are untouched (copy-on-write).
    const fresh = { removed: 0 };
    expect(stripCodexUnsupportedPatterns(tools[0].parameters, fresh).properties.v.pattern).toBe(pattern);
    expect(tools[0].parameters.properties.v.pattern).toBe(pattern);

    // The executor path must survive the same load without throwing.
    const normalized = normalizeTools(tools);
    expect(normalized).toHaveLength(tools.length);
  });

  it("strips uniqueItems recursively across properties, items, combinators, $defs, and namespaces while preserving literal property names and data", () => {
    const sourceParameters = {
      type: "object",
      required: ["tags", "uniqueItems"],
      properties: {
        tags: { type: "array", items: { type: "string" }, uniqueItems: true },
        nested: {
          type: "array",
          items: {
            type: "object",
            properties: { ids: { type: "array", items: { type: "integer" }, uniqueItems: true } },
          },
        },
        combo: {
          anyOf: [
            { type: "array", items: { type: "string" }, uniqueItems: true },
            { type: "string" },
          ],
          oneOf: [{ $ref: "#/$defs/UniqueList" }],
        },
        uniqueItems: {
          type: "boolean",
          default: { uniqueItems: true },
          enum: [{ uniqueItems: false }],
        },
        data: {
          type: "object",
          properties: {
            uniqueItems: { type: "array", items: { type: "string" }, uniqueItems: false },
          },
        },
      },
      $defs: {
        UniqueList: { type: "array", items: { type: "string" }, uniqueItems: false },
      },
    };
    const nestedParams = {
      type: "object",
      properties: { items: { type: "array", items: { type: "string" }, uniqueItems: true } },
    };
    const tools = normalizeTools([
      { type: "function", name: "flat_tool", strict: true, parameters: sourceParameters },
      { type: "function", function: { name: "nested_tool", parameters: nestedParams } },
      {
        type: "namespace",
        name: "ns",
        tools: [{
          type: "function",
          name: "ns_fn",
          parameters: {
            type: "object",
            properties: { list: { type: "array", items: { type: "string" }, uniqueItems: true } },
          },
        }],
      },
    ]);

    const flatParams = tools[0].parameters;
    expect(flatParams.required).toEqual(["tags", "uniqueItems"]);
    expect(tools[0].strict).toBe(true);
    expect(flatParams.properties.tags).toEqual({ type: "array", items: { type: "string" } });
    expect(flatParams.properties.nested.items.properties.ids).toEqual({ type: "array", items: { type: "integer" } });
    expect(flatParams.properties.combo.anyOf[0]).toEqual({ type: "array", items: { type: "string" } });
    expect(flatParams.$defs.UniqueList).toEqual({ type: "array", items: { type: "string" } });
    expect(flatParams.properties.uniqueItems).toEqual({
      type: "boolean",
      default: { uniqueItems: true },
      enum: [{ uniqueItems: false }],
    });
    expect(flatParams.properties.data).toEqual({
      type: "object",
      properties: {
        uniqueItems: { type: "array", items: { type: "string" } },
      },
    });
    expect(tools[1].parameters.properties.items).toEqual({ type: "array", items: { type: "string" } });
    expect(tools[2].tools[0].parameters.properties.list).toEqual({ type: "array", items: { type: "string" } });
    expect(sourceParameters.properties.tags.uniqueItems).toBe(true);
    expect(sourceParameters.properties.data.properties.uniqueItems.uniqueItems).toBe(false);
    expect(sourceParameters.$defs.UniqueList.uniqueItems).toBe(false);
    expect(nestedParams.properties.items.uniqueItems).toBe(true);
  });

  it.each([
    { model: "gpt-6.2-sol", lite: true },
    { model: "gpt-6.2-astra", lite: false },
  ])("sanitizes unsupported schema constraints in serialized outbound tools for $model", ({ model, lite }) => {
    const executor = new CodexExecutor();
    const patterns = {
      scriptName: "^(?!\\.\\.?$)[a-z0-9-]+$",
      lookahead: "^(?=abc)abc$",
      lookbehind: "(?<=prefix)suffix$",
      negativeLookbehind: "(?<!prefix)suffix$",
      escaped: "^\\(?=literal$",
      characterClass: "^[(?=!<]+$",
      compatible: "^(?:abc|def)$",
    };
    const sourceParameters = {
      type: "object",
      properties: {
        targets: { type: "array", items: { type: "string" }, uniqueItems: true },
        uniqueItems: { type: "boolean", default: { uniqueItems: true } },
        ...Object.fromEntries(Object.entries(patterns).map(([name, pattern]) => [name, { type: "string", pattern, minLength: 1 }])),
      },
      required: ["targets"],
    };
    const body = {
      model,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "run" }] }],
      tools: [{
        type: "function",
        name: "openclaw_action",
        parameters: sourceParameters,
      }],
      stream: true,
    };

    executor.transformRequest(model, body, true, {
      connectionId: "test-codex-62",
      providerSpecificData: {},
    });

    const outboundTools = lite
      ? body.input.find((item) => item?.type === "additional_tools")?.tools
      : body.tools;
    expect(outboundTools).toBeDefined();
    const serialized = JSON.stringify(outboundTools);
    const parsed = JSON.parse(serialized);
    expect(parsed[0].parameters.properties.targets).toEqual({ type: "array", items: { type: "string" } });
    expect(parsed[0].parameters.properties.uniqueItems).toEqual({ type: "boolean", default: { uniqueItems: true } });
    expect(sourceParameters.properties.targets.uniqueItems).toBe(true);
    for (const name of ["scriptName", "lookahead", "lookbehind", "negativeLookbehind"]) {
      expect(parsed[0].parameters.properties[name]).toEqual({ type: "string", minLength: 1 });
      expect(sourceParameters.properties[name].pattern).toBe(patterns[name]);
    }
    for (const name of ["escaped", "characterClass", "compatible"]) {
      expect(parsed[0].parameters.properties[name].pattern).toBe(patterns[name]);
    }
  });
});
