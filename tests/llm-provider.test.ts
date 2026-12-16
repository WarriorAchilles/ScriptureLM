import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LlmProviderSelect } from "@/components/llm-provider-select";
import { resetServerEnvCacheForTests } from "@/lib/config";
import { callClaudeCompletion } from "@/lib/llm/claude";
import { callLlmCompletion, parseLlmProvider, streamLlmResponse } from "@/lib/llm/provider";
import type { LlmRequest } from "@/lib/llm/types";

vi.mock("@/lib/llm/claude", () => ({
  callClaudeCompletion: vi.fn(),
  streamClaudeRagResponse: vi.fn(),
}));

const request: LlmRequest = {
  system: "Answer from the supplied source.",
  messages: [{ role: "user", content: "Summarize this passage." }],
  maxTokens: 512,
};

beforeEach(() => {
  vi.stubEnv("DATABASE_URL", "postgresql://localhost/test");
  vi.stubEnv("REQUIRE_FULL_ENV", "");
  vi.stubEnv("ANTHROPIC_API_ENABLED", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  vi.stubEnv("OLLAMA_BASE_URL", "");
  vi.stubEnv("OLLAMA_MODEL", "");
  vi.stubEnv("OLLAMA_CONTEXT_TOKENS", "");
  vi.clearAllMocks();
  resetServerEnvCacheForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetServerEnvCacheForTests();
});

describe("model provider selection", () => {
  it("shows the provider picker only when Claude is available and selects local by default", () => {
    const props = {
      provider: "local" as const,
      disabled: false,
      onChange: vi.fn(),
    };
    const localOnly = renderToStaticMarkup(createElement(LlmProviderSelect, {
      ...props,
      claudeAvailable: false,
    }));
    const bothProviders = renderToStaticMarkup(createElement(LlmProviderSelect, {
      ...props,
      claudeAvailable: true,
    }));
    expect(localOnly).toContain("Local model (Ollama)");
    expect(localOnly).not.toContain("Claude API");
    expect(bothProviders).toContain('<option value="local" selected=""');
    expect(bothProviders).toContain('<option value="claude">Claude API</option>');
  });

  it("keeps Claude disabled when the key is present without the enable flag", () => {
    expect(parseLlmProvider({})).toEqual({ provider: "local" });
    expect(parseLlmProvider({ provider: "claude" })).toMatchObject({ status: 403 });
    expect(parseLlmProvider({ provider: "other" })).toMatchObject({ status: 400 });
    expect(() => callLlmCompletion({ ...request, provider: "claude" })).toThrow("disabled");
    expect(callClaudeCompletion).not.toHaveBeenCalled();
  });

  it("requires a key even when Claude is enabled", () => {
    vi.stubEnv("ANTHROPIC_API_ENABLED", "1");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect(parseLlmProvider({ provider: "claude" })).toMatchObject({ status: 403 });
  });

  it("uses local generation by default even when Claude is enabled", async () => {
    vi.stubEnv("ANTHROPIC_API_ENABLED", "1");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      message: { content: "A grounded summary." },
      done: true,
      done_reason: "stop",
      prompt_eval_count: 25,
      eval_count: 4,
    }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await callLlmCompletion(request)).toEqual({
      text: "A grounded summary.",
      usage: { inputTokens: 25, outputTokens: 4 },
      stopReason: "stop",
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://127.0.0.1:11434/api/chat");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: "qwen3:4b-instruct",
      messages: [{ role: "system", content: request.system }, ...request.messages],
      stream: false,
      options: { num_predict: 512, num_ctx: 16384 },
    });
    expect(callClaudeCompletion).not.toHaveBeenCalled();

    expect(parseLlmProvider({ provider: "claude" })).toEqual({ provider: "claude" });
    await callLlmCompletion({ ...request, provider: "claude", claudeModel: "claude-test" });
    expect(callClaudeCompletion).toHaveBeenCalledWith(expect.objectContaining({
      model: "claude-test",
    }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("streams complete text and usage across split JSON and UTF-8 bytes", async () => {
    const encoder = new TextEncoder();
    const prefix = encoder.encode('{"message":{"content":"Caf');
    const rest = encoder.encode('é [C1]"},"done":false}\n{"done":true,"eval_count":6}');
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(prefix);
        controller.enqueue(rest.slice(0, 1));
        controller.enqueue(rest.slice(1));
        controller.close();
      },
    }))));

    const generator = streamLlmResponse(request);
    expect(await generator.next()).toEqual({ done: false, value: "Café [C1]" });
    expect(await generator.next()).toEqual({
      done: true,
      value: {
        text: "Café [C1]",
        usage: { inputTokens: 0, outputTokens: 6 },
        stopReason: null,
      },
    });
  });

  it("reports local failures without falling back to Claude", async () => {
    vi.stubEnv("ANTHROPIC_API_ENABLED", "1");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));

    await expect(callLlmCompletion(request)).rejects.toThrow("ollama pull qwen3:4b-instruct");
    expect(callClaudeCompletion).not.toHaveBeenCalled();
  });
});
