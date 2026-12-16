import { describe, it, expect, vi, afterEach } from "vitest";
import { handleSttCore } from "../../open-sse/handlers/sttCore.js";

const CFG = {
  baseUrl: "https://api.groq.com/openai/v1/audio/transcriptions",
  authType: "bearer",
  format: "openai",
};

const CRED = { apiKey: "***" };

function mkFile() {
  return new File([new Uint8Array([1, 2, 3, 4])], "sample.wav", { type: "audio/wav" });
}

function stubFetch(responseBody = { text: "hello world" }) {
  const calls = [];
  vi.stubGlobal("fetch", async (url, opts) => {
    calls.push({ url: String(url && url.url ? url.url : url), opts });
    return new Response(JSON.stringify(responseBody), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  return calls;
}

function send(fields = {}) {
  const formData = new FormData();
  formData.set("file", mkFile());
  formData.set("model", "whisper-large-v3-turbo");
  for (const [key, values] of Object.entries(fields)) {
    for (const value of Array.isArray(values) ? values : [values]) formData.append(key, value);
  }
  return handleSttCore({
    provider: "groq",
    model: "whisper-large-v3-turbo",
    formData,
    credentials: CRED,
    sttConfig: CFG,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenAI-compatible STT timestamp granularities (decolua/9router#5663)", () => {
  it("forwards timestamp_granularities[] given as array syntax with verbose_json", async () => {
    const calls = stubFetch({
      task: "transcribe",
      text: "hello",
      words: [{ word: "hello", start: 0, end: 0.5 }],
    });
    const result = await send({ response_format: "verbose_json", "timestamp_granularities[]": "word" });
    expect(result.success).toBe(true);
    const body = calls[0].opts.body;
    expect(body.getAll("timestamp_granularities[]")).toEqual(["word"]);
    expect(body.get("response_format")).toBe("verbose_json");
  });

  it("forwards the singular timestamp_granularities spelling", async () => {
    const calls = stubFetch();
    await send({ response_format: "verbose_json", timestamp_granularities: "segment" });
    expect(calls[0].opts.body.getAll("timestamp_granularities[]")).toEqual(["segment"]);
  });

  it("forwards repeated values in order and deduplicates them", async () => {
    const calls = stubFetch();
    await send({
      response_format: "verbose_json",
      "timestamp_granularities[]": ["segment", "word", "segment"],
    });
    expect(calls[0].opts.body.getAll("timestamp_granularities[]")).toEqual(["segment", "word"]);
  });

  it("does not forward granularities unless response_format is verbose_json", async () => {
    const calls = stubFetch();
    await send({ response_format: "json", "timestamp_granularities[]": "word" });
    expect(calls[0].opts.body.getAll("timestamp_granularities[]")).toEqual([]);
  });

  it("drops values other than word/segment", async () => {
    const calls = stubFetch();
    await send({
      response_format: "verbose_json",
      "timestamp_granularities[]": ["word", "banana", "", "character"],
    });
    expect(calls[0].opts.body.getAll("timestamp_granularities[]")).toEqual(["word"]);
  });

  it("still forwards the base allowlist fields untouched", async () => {
    const calls = stubFetch();
    await send({
      response_format: "verbose_json",
      language: "id",
      prompt: "konteks",
      temperature: "0",
      "timestamp_granularities[]": "word",
    });
    const body = calls[0].opts.body;
    expect(body.get("language")).toBe("id");
    expect(body.get("prompt")).toBe("konteks");
    expect(body.get("temperature")).toBe("0");
    expect(body.get("model")).toBe("whisper-large-v3-turbo");
    expect(body.get("file").name).toBe("sample.wav");
  });

  it("passes upstream word timestamps through verbatim", async () => {
    const words = [{ word: "Dia", start: 0.26, end: 0.48 }];
    stubFetch({ task: "transcribe", text: "Dia", words, segments: [{ id: 0, text: "Dia", start: 0.2, end: 0.6 }] });
    const result = await send({ response_format: "verbose_json", "timestamp_granularities[]": "word" });
    const data = await result.response.json();
    expect(data.words).toEqual(words);
    expect(data.segments).toHaveLength(1);
  });
});
