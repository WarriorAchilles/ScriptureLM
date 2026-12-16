import type { LlmRequest, LlmResult } from "./types";
import { defaultOllamaModel } from "./ollama-models";

const DEFAULT_CONTEXT_TOKENS = 16_384;
const RETRY_CONTEXT_TOKENS = 12_288;
const DEFAULT_BATCH_SIZE = 256;
const RETRY_BATCH_SIZE = 128;

type OllamaReply = {
  message?: { content?: string };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
};

export class LocalModelError extends Error {}

class RepeatedOutputError extends LocalModelError {
  constructor(readonly outputStarted: boolean) {
    super("Ollama produced a repeated-character reply. Try sending the question again.");
  }
}

const REPEATED_OUTPUT = /([A-Za-z0-9])\1{31}/;
const POSSIBLE_REPEATED_START = /^\s*(?:([A-Za-z0-9])\1*)?$/;

type OllamaRequest = LlmRequest & { localModel?: string };

async function requestOllama(params: OllamaRequest, stream: boolean, retry: boolean) {
  const baseUrl = process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434";
  const model = params.localModel ?? defaultOllamaModel();
  const configuredContext = Number(process.env.OLLAMA_CONTEXT_TOKENS?.trim() || DEFAULT_CONTEXT_TOKENS);
  if (!Number.isSafeInteger(configuredContext) || configuredContext <= params.maxTokens) {
    throw new LocalModelError("OLLAMA_CONTEXT_TOKENS must be an integer larger than the output token limit.");
  }
  const contextTokens = retry && params.maxTokens < RETRY_CONTEXT_TOKENS
    ? Math.min(configuredContext, RETRY_CONTEXT_TOKENS)
    : configuredContext;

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
          num_batch: retry ? RETRY_BATCH_SIZE : DEFAULT_BATCH_SIZE,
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

function parseReply(line: string, outputStarted = false): OllamaReply {
  let reply: OllamaReply;
  try {
    reply = JSON.parse(line);
  } catch (error) {
    throw new LocalModelError("Ollama returned an invalid response.", { cause: error });
  }
  if (typeof reply?.error === "string" && /token repeat limit/i.test(reply.error)) {
    throw new RepeatedOutputError(outputStarted);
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
  try {
    return await completeOllamaReply(params, false);
  } catch (error) {
    if (!(error instanceof RepeatedOutputError)) throw error;
    return completeOllamaReply(params, true);
  }
}

async function completeOllamaReply(params: OllamaRequest, retry: boolean): Promise<LlmResult> {
  const response = await requestOllama(params, false, retry);
  const reply = parseReply(await response.text());
  if (!reply.done) {
    throw new LocalModelError("Ollama ended the response before generation finished.");
  }
  const content = reply.message?.content ?? "";
  if (REPEATED_OUTPUT.test(content)) throw new RepeatedOutputError(false);
  return completed(reply, content);
}

export async function* streamOllamaResponse(
  params: OllamaRequest,
): AsyncGenerator<string, LlmResult, void> {
  try {
    return yield* streamOllamaReply(params, false);
  } catch (error) {
    if (!(error instanceof RepeatedOutputError) || error.outputStarted) throw error;
    return yield* streamOllamaReply(params, true);
  }
}

async function* streamOllamaReply(
  params: OllamaRequest,
  retry: boolean,
): AsyncGenerator<string, LlmResult, void> {
  const response = await requestOllama(params, true, retry);
  if (!response.body) {
    throw new LocalModelError("Ollama returned an empty stream.");
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = "";
  let text = "";
  let outputStarted = false;
  try {
    while (true) {
      const chunk = await reader.read();
      buffered += chunk.done ? "\n" : chunk.value;
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const reply = parseReply(line, outputStarted);
        const delta = reply.message?.content;
        if (delta) {
          if (REPEATED_OUTPUT.test(text.slice(-31) + delta)) {
            throw new RepeatedOutputError(outputStarted);
          }
          text += delta;
          if (outputStarted) {
            yield delta;
          } else if (!POSSIBLE_REPEATED_START.test(text)) {
            // Hold a suspicious prefix so a retry can replace it before it reaches chat.
            outputStarted = true;
            yield text;
          }
        }
        if (reply.done) {
          const result = completed(reply, text);
          if (!outputStarted) yield text;
          return result;
        }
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
