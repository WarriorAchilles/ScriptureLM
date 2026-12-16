import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocalModelSelect, WorkspaceModeSelect } from "@/components/workspace-mode-select";
import { WorkspaceModeProvider } from "@/components/workspace-mode-provider";
import { assertStrictServerEnv, resetServerEnvCacheForTests } from "@/lib/config";
import { callClaudeCompletion } from "@/lib/llm/claude";
import { callLlmCompletion, streamLlmResponse } from "@/lib/llm/provider";
import { embedForIndex } from "@/lib/embeddings/provider";
import { parseWorkspaceMode } from "@/lib/workspace-mode-server";
import { getLocalModelMenu } from "@/lib/llm/ollama-models";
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
  vi.stubEnv("SCRIPTURELM_MODE", "local");
  vi.stubEnv("AWS_REGION", "us-east-2");
  vi.stubEnv("BEDROCK_EMBEDDING_MODEL_ID", "amazon.titan-embed-text-v2:0");
  vi.stubEnv("OLLAMA_BASE_URL", "");
  vi.stubEnv("OLLAMA_MODEL", "");
  vi.stubEnv("OLLAMA_CHAT_MODELS", "");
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
  it("shows the mode picker only when cloud is available and selects local by default", () => {
    const renderPicker = (cloudAvailable: boolean) => {
      const children = createElement(WorkspaceModeSelect, {});
      return renderToStaticMarkup(createElement(WorkspaceModeProvider, {
        initialMode: "local",
        cloudAvailable,
        localModelMenu: getLocalModelMenu(),
        children,
      }));
    };
    expect(renderPicker(false)).toContain("Local mode");
    expect(renderPicker(false)).not.toContain("Cloud");
    expect(renderPicker(true)).toContain('<option value="local" selected=""');
    expect(renderPicker(true)).toContain('<option value="cloud">Cloud (Claude + Bedrock)</option>');
  });

  it("offers the local models and displays the remembered selection only in Local mode", () => {
    const renderPicker = (initialMode: "local" | "cloud") =>
      renderToStaticMarkup(createElement(WorkspaceModeProvider, {
        initialMode,
        cloudAvailable: true,
        localModelMenu: getLocalModelMenu(),
        initialLocalModel: "gemma4:12b",
        children: createElement(LocalModelSelect, {}),
      }));

    expect(renderPicker("local")).toContain("qwen3:4b-instruct (default)");
    expect(renderPicker("local")).toContain('<option value="gemma4:12b" selected=""');
    expect(renderPicker("local")).toContain('<option value="qwen3.5:9b"');
    expect(renderPicker("cloud")).toBe("");
  });

  it("accepts default and configured local model tags from Local requests only", () => {
    expect(parseWorkspaceMode({ mode: "local", localModel: "gemma4:12b" }))
      .toEqual({ mode: "local", localModel: "gemma4:12b" });
    expect(parseWorkspaceMode({ mode: "local", localModel: "other:latest" })).toMatchObject({ status: 400 });
    vi.stubEnv("OLLAMA_CHAT_MODELS", "gemma4:12b, custom/model:14b ,gemma4:12b, service:cloud");
    expect(getLocalModelMenu().models).toEqual(["gemma4:12b", "custom/model:14b"]);
    expect(parseWorkspaceMode({ mode: "local", localModel: "custom/model:14b" }))
      .toEqual({ mode: "local", localModel: "custom/model:14b" });
    expect(parseWorkspaceMode({ mode: "local", localModel: "service:cloud" })).toMatchObject({ status: 400 });
    vi.stubEnv("ANTHROPIC_API_ENABLED", "1");
    resetServerEnvCacheForTests();
    expect(parseWorkspaceMode({ mode: "cloud", localModel: "gemma4:12b" })).toMatchObject({ status: 400 });
  });

  it("keeps Claude disabled when the key is present without the enable flag", () => {
    expect(parseWorkspaceMode({})).toEqual({ mode: "local" });
    expect(parseWorkspaceMode({ provider: "claude" })).toMatchObject({ status: 403 });
    expect(parseWorkspaceMode({ mode: "cloud" })).toMatchObject({ status: 403 });
    expect(parseWorkspaceMode({ mode: "other" })).toMatchObject({ status: 400 });
    expect(() => callLlmCompletion({ ...request, provider: "claude" })).toThrow("disabled");
    expect(callClaudeCompletion).not.toHaveBeenCalled();
  });

  it("requires a key even when Claude is enabled", () => {
    vi.stubEnv("ANTHROPIC_API_ENABLED", "1");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect(parseWorkspaceMode({ mode: "cloud" })).toMatchObject({ status: 403 });
  });

  it("requires Bedrock configuration and honors an explicitly configured cloud default", () => {
    vi.stubEnv("ANTHROPIC_API_ENABLED", "1");
    vi.stubEnv("BEDROCK_EMBEDDING_MODEL_ID", "");
    expect(parseWorkspaceMode({ mode: "cloud" })).toMatchObject({ status: 403 });
    vi.stubEnv("BEDROCK_EMBEDDING_MODEL_ID", "amazon.titan-embed-text-v2:0");
    vi.stubEnv("SCRIPTURELM_MODE", "cloud");
    resetServerEnvCacheForTests();
    expect(parseWorkspaceMode({})).toEqual({ mode: "cloud" });
    expect(parseWorkspaceMode({ mode: "local" })).toEqual({ mode: "local" });
    expect(parseWorkspaceMode({ mode: "local", provider: "claude" })).toMatchObject({ status: 400 });
  });

  it("supports strict local startup without Anthropic or AWS configuration", () => {
    vi.stubEnv("AWS_REGION", "");
    vi.stubEnv("S3_BUCKET", "");
    vi.stubEnv("SQS_QUEUE_URL", "");
    vi.stubEnv("BEDROCK_EMBEDDING_MODEL_ID", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("STORAGE_BACKEND", "filesystem");
    vi.stubEnv("SOURCE_STORAGE_ROOT", "./data/sources");
    vi.stubEnv("AUTH_SECRET", "test-secret");
    vi.stubEnv("OPERATOR_INGEST_SECRET", "test-operator-secret");
    expect(() => assertStrictServerEnv()).not.toThrow();
  });

  it("retries a rejected Ollama request and regenerates only invalid batch items", async () => {
    const zero = Array<number>(1024).fill(0);
    const valid = [1, ...zero.slice(1)];
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: "temporary batch failure" }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ embeddings: [valid, zero] }))
      .mockResolvedValueOnce(Response.json({ embeddings: [zero] }))
      .mockResolvedValueOnce(Response.json({ embeddings: [zero] }))
      .mockResolvedValueOnce(Response.json({ embeddings: [zero] }))
      .mockResolvedValueOnce(Response.json({ embeddings: [valid] }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await embedForIndex("local", ["First", "Second"], { kind: "passage" }))
      .toEqual([valid, valid]);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body)).input).toEqual(["Second"]);
    expect(JSON.parse(String(fetchMock.mock.calls[5][1]?.body))).toMatchObject({
      input: ["Second"],
      keep_alive: 0,
      options: { num_gpu: 0 },
    });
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
      options: { num_predict: 512, num_ctx: 16384, num_batch: 256 },
    });
    expect(callClaudeCompletion).not.toHaveBeenCalled();

    expect(parseWorkspaceMode({ provider: "claude" })).toEqual({ mode: "cloud" });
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
    const fetchMock = vi.fn().mockResolvedValue(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(prefix);
        controller.enqueue(rest.slice(0, 1));
        controller.enqueue(rest.slice(1));
        controller.close();
      },
    })));
    vi.stubGlobal("fetch", fetchMock);

    const generator = streamLlmResponse({ ...request, localModel: "qwen3.5:9b" });
    expect(await generator.next()).toEqual({ done: false, value: "Café [C1]" });
    expect(await generator.next()).toEqual({
      done: true,
      value: {
        text: "Café [C1]",
        usage: { inputTokens: 0, outputTokens: 6 },
        stopReason: null,
      },
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
      model: "qwen3.5:9b",
    });
  });

  it("retries an initial repeated-character stream before publishing any output", async () => {
    vi.stubEnv("OLLAMA_CONTEXT_TOKENS", "16384");
    const zeros = JSON.stringify({ message: { content: "0".repeat(16) }, done: false });
    const answer = "The passage describes a beast rising from the sea. [C1]";
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(`${zeros}\n${zeros}\n`))
      .mockResolvedValueOnce(new Response(`${JSON.stringify({ message: { content: answer }, done: true })}\n`));
    vi.stubGlobal("fetch", fetchMock);

    const generator = streamLlmResponse(request);
    expect(await generator.next()).toEqual({ done: false, value: answer });
    expect(await generator.next()).toMatchObject({ done: true, value: { text: answer } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
      options: { num_ctx: 16384, num_batch: 256 },
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({
      options: { num_ctx: 12288, num_batch: 128 },
    });
    expect(callClaudeCompletion).not.toHaveBeenCalled();
  });

  it("stops a corrupted continuation after an answer started streaming", async () => {
    const start = JSON.stringify({ message: { content: "The passage says " }, done: false });
    const zeros = JSON.stringify({ message: { content: "0".repeat(32) }, done: false });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(`${start}\n${zeros}\n`));
    vi.stubGlobal("fetch", fetchMock);

    const generator = streamLlmResponse(request);
    expect(await generator.next()).toEqual({ done: false, value: "The passage says " });
    await expect(generator.next()).rejects.toThrow("repeated-character reply");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a repeated-character completion if the retry also fails", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({ error: "prediction aborted, token repeat limit reached" }),
    ).mockResolvedValueOnce(Response.json({ message: { content: "0".repeat(64) }, done: true }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(callLlmCompletion(request)).rejects.toThrow("repeated-character reply");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reports local failures without falling back to Claude", async () => {
    vi.stubEnv("ANTHROPIC_API_ENABLED", "1");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));

    await expect(callLlmCompletion(request)).rejects.toThrow("ollama pull qwen3:4b-instruct");
    expect(callClaudeCompletion).not.toHaveBeenCalled();
  });
});
