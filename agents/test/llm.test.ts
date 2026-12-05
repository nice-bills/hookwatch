import { describe, expect, test } from "bun:test";
import { deterministicExplanation, explainDecision, readDphnKey } from "../src/llm";

describe("LLM narration", () => {
  test("missing key file means no explanation and no network call", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const result = await explainDecision({ chosen: "pool" }, { keyPath: "/nonexistent/dphn-key", fetchImpl });
    expect(result).toBeNull();
    expect(called).toBe(false);
    expect(readDphnKey("/nonexistent/dphn-key")).toBeNull();
  });

  test("calls the OpenAI-compatible endpoint with the runtime key in the header only", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify({ choices: [{ message: { content: "  Explained.  " } }] }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const text = await explainDecision(
      { chosen: "disclosed pool", refused: ["planted pool"] },
      { key: "test-key", endpoint: "https://llm.example/v1/", fetchImpl },
    );

    expect(text).toBe("Explained.");
    expect(seen!.url).toBe("https://llm.example/v1/chat/completions");
    expect((seen!.init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
    const body = JSON.parse(String(seen!.init.body));
    expect(body.model).toBe("deepseek-ai/DeepSeek-V4.1-Flash");
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[1].content).toContain("disclosed pool");
    expect(String(seen!.init.body)).not.toContain("test-key");
  });

  test("asks the reasoner not to think, and retries when content comes back empty", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      const content = bodies.length === 1 ? null : "Second try explained it.";
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
    }) as unknown as typeof fetch;

    const text = await explainDecision({ chosen: "pool" }, { key: "test-key", fetchImpl });

    expect(text).toBe("Second try explained it.");
    expect(bodies).toHaveLength(2);
    expect(bodies[0].reasoning_effort).toBe("none");
    expect(Number(bodies[1].max_tokens)).toBeGreaterThan(Number(bodies[0].max_tokens));
  });

  test("non-200 and thrown requests return null", async () => {
    const failing = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
    expect(await explainDecision({}, { key: "k", fetchImpl: failing })).toBeNull();

    const throwing = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    expect(await explainDecision({}, { key: "k", fetchImpl: throwing })).toBeNull();
  });

  test("deterministic fallback names the chosen and refused pools", () => {
    const text = deterministicExplanation({ chosen: "clean pool", refused: ["planted pool"] });
    expect(text).toContain("clean pool");
    expect(text).toContain("planted pool");
    expect(deterministicExplanation({ chosen: undefined, reason: "none safe" })).toContain("refused");
  });
});
