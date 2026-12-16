import type { LlmRequest, LlmResult } from "./types";
import { defaultOllamaModel } from "./ollama-models";
const DEFAULT_CONTEXT_TOKENS = 16_384;

type OllamaReply = {
  message?: { content?: string };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
};

export class LocalModelError extends Error {}

type OllamaRequest = LlmRequest & { localModel?: string };

async function requestOllama(params: OllamaRequest, stream: boolean) {
  const baseUrl = process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434";
  const model = params.localModel ?? defaultOllamaModel();
  const contextTokens = Number(process.env.OLLAMA_CONTEXT_TOKENS?.trim() || DEFAULT_CONTEXT_TOKENS);
  if (!Number.isSafeInteger(contextTokens) || contextTokens <= params.maxTokens) {
    throw new LocalModelError("OLLAMA_CONTEXT_TOKENS must be an integer larger than the output token limit.");
  }

  let response: Response;
  try {
    response = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "system", content: params.system }, ...params.messages],
        stream,
        think: false,
        options: {
          num_ctx: contextTokens,
          num_predict: params.maxTokens,
          temperature: params.temperature ?? 0.2,
        },
      }),
      signal: params.signal,
      cache: "no-store",
      redirect: "error",
    });
  } catch (error) {
    params.signal?.throwIfAborted();
    throw new LocalModelError(
      "Could not reach the local model. Start Ollama and check OLLAMA_BASE_URL.",
      { cause: error },
    );
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new LocalModelError(
      response.status === 404
        ? `Ollama could not find the local model. Run \`ollama pull ${model}\` and try again.`
        : `Ollama rejected the request (HTTP ${response.status}). Check the Ollama logs.`,
    );
  }
  return response;
}

function parseReply(line: string): OllamaReply {
  let reply: OllamaReply;
  try {
    reply = JSON.parse(line);
  } catch (error) {
    throw new LocalModelError("Ollama returned an invalid response.", { cause: error });
  }
  if (!reply || typeof reply.done !== "boolean" || reply.error) {
    throw new LocalModelError("Ollama could not complete generation. Check the Ollama logs.");
  }
  return reply;
}

function completed(reply: OllamaReply, text: string): LlmResult {
  if (!text.trim()) {
    throw new LocalModelError("The local model returned an empty reply.");
  }
  return {
    text,
    usage: {
      inputTokens: reply.prompt_eval_count ?? 0,
      outputTokens: reply.eval_count ?? 0,
    },
    stopReason: reply.done_reason ?? null,
  };
}

export async function callOllamaCompletion(params: OllamaRequest): Promise<LlmResult> {
  const response = await requestOllama(params, false);
  const reply = parseReply(await response.text());
  if (!reply.done) {
    throw new LocalModelError("Ollama ended the response before generation finished.");
  }
  return completed(reply, reply.message?.content ?? "");
}

export async function* streamOllamaResponse(
  params: OllamaRequest,
): AsyncGenerator<string, LlmResult, void> {
  const response = await requestOllama(params, true);
  if (!response.body) {
    throw new LocalModelError("Ollama returned an empty stream.");
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      buffered += chunk.done ? "\n" : chunk.value;
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const reply = parseReply(line);
        const delta = reply.message?.content;
        if (delta) {
          text += delta;
          yield delta;
        }
        if (reply.done) return completed(reply, text);
      }
      if (chunk.done) {
        throw new LocalModelError("Ollama ended the stream before generation finished.");
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
