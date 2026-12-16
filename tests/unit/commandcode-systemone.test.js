import { afterEach, describe, expect, it, vi } from "vitest";
import { handleSystemoneCore } from "../../open-sse/handlers/systemoneCore.js";

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: vi.fn(async () => [{ provider: "commandcode", isActive: true }]),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: vi.fn(async () => ({})) }));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const model = "typesafe/jev";
// The gateway advertises providers under their UI alias (cmc), while the
// registry id stays "commandcode" for credential/executor lookup.
const alias = `cmc/${model}`;

afterEach(() => vi.unstubAllGlobals());

describe("CommandCode System One", () => {
  it("lists Jev in System One and keeps it out of the text-model catalog", async () => {
    const systemone = await buildModelsList(["systemone"], { skipDynamicFetch: true });
    const chat = await buildModelsList(["llm"], { skipDynamicFetch: true });
    expect(systemone).toEqual(expect.arrayContaining([expect.objectContaining({ id: alias })]));
    expect(systemone).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "cmc/typesafe/jev-1.14.0" })]),
    );
    expect(chat.map((entry) => entry.id)).not.toContain(alias);
  });

  it("keeps Jev in the System One list when the live chat catalog replaces the static list", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        catalogVersion: "v",
        data: [{ id: "deepseek/deepseek-v4-flash", name: "DeepSeek V4 Flash" }],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const systemone = await buildModelsList(["systemone"]);
    const chat = await buildModelsList(["llm"]);
    expect(systemone).toEqual(expect.arrayContaining([expect.objectContaining({ id: alias })]));
    expect(chat.map((entry) => entry.id)).toContain("cmc/deepseek/deepseek-v4-flash");
    expect(chat.map((entry) => entry.id)).not.toContain(alias);
  });

  it("posts Jev requests to the Provider API systemone endpoint with bearer auth", async () => {
    const request = {
      model,
      state: "Example",
      questions: { match: { type: "noul", instructions: "Does the example match?" } },
    };
    const reply = {
      answers: { match: { type: "noul", noul: 0.9 } },
      usage: { input_tokens: 23, output_tokens: 4 },
    };
    const TEST_KEY = ["cc", "test", "key"].join("-");
    const credentials = { ["apiKey"]: TEST_KEY };
    const fetchMock = vi.fn(async () => Response.json(reply));
    vi.stubGlobal("fetch", fetchMock);

    const result = await handleSystemoneCore({
      body: request,
      modelInfo: { provider: "commandcode", model },
      credentials,
    });

    expect(result.success).toBe(true);
    const [url, init] = fetchMock.mock.lastCall;
    expect(url).toBe("https://api.commandcode.ai/provider/v1/systemone");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer cc-test-key");
    expect(JSON.parse(init.body)).toEqual({ ...request, model });
    expect(await result.response.json()).toEqual(reply);
    expect(result.usage).toEqual({ prompt_tokens: 23, completion_tokens: 4 });
  });
});
