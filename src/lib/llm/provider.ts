import { getServerEnv } from "@/lib/config";
import { callClaudeCompletion, streamClaudeRagResponse } from "./claude";
import { callOllamaCompletion, streamOllamaResponse } from "./ollama";
import type { LlmProvider, LlmRequest } from "./types";

export function isClaudeAvailable(): boolean {
  const env = getServerEnv();
  return env.anthropicApiEnabled && Boolean(env.anthropicApiKey);
}

const CLAUDE_DISABLED = "Claude API is disabled. Enable it in the server configuration to use Claude.";

type GenerationRequest = LlmRequest & {
  provider?: LlmProvider;
  claudeModel?: string;
  localModel?: string;
};

function claudeRequest({ claudeModel, system, messages, maxTokens, temperature, signal }: GenerationRequest) {
  if (!isClaudeAvailable()) throw new Error(CLAUDE_DISABLED);
  return { system, messages, maxTokens, temperature, signal, model: claudeModel };
}

export function streamLlmResponse(params: GenerationRequest) {
  return params.provider === "claude"
    ? streamClaudeRagResponse(claudeRequest(params))
    : streamOllamaResponse(params);
}

export function callLlmCompletion(params: GenerationRequest) {
  return params.provider === "claude"
    ? callClaudeCompletion(claudeRequest(params))
    : callOllamaCompletion(params);
}
