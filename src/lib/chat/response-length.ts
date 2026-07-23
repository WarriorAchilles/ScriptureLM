/**
 * Chat "answer length" tier: maps UI labels (short / medium / long / extra-long)
 * to Claude model IDs for the Messages API. Parsed on the server from
 * POST /api/chat/messages so clients cannot supply arbitrary model strings.
 *
 * Model ids come from `getServerEnv()` (`ANTHROPIC_MODEL_HAIKU` / `_SONNET` /
 * `_OPUS` / `_FABLE`). Do not import `claudeModelForResponseLength` from client
 * components.
 */

import { getServerEnv } from "@/lib/config";
import {
  type ChatModelCapabilitiesByKey,
  type ChatModelKey,
} from "@/lib/chat/developer-settings";
import { getClaudeModelCapabilities } from "@/lib/llm/claude-model-capabilities";

export type ChatResponseLength = "short" | "medium" | "long" | "extra-long";

export function parseChatResponseLength(
  raw: unknown,
):
  | { ok: true; value: ChatResponseLength | undefined }
  | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (
    raw === "short" ||
    raw === "medium" ||
    raw === "long" ||
    raw === "extra-long"
  ) {
    return { ok: true, value: raw };
  }
  return {
    ok: false,
    error:
      '`responseLength` must be "short", "medium", "long", or "extra-long"',
  };
}

export function claudeModelForResponseLength(
  tier: ChatResponseLength,
): string {
  const env = getServerEnv();
  switch (tier) {
    case "short":
      return env.anthropicModelHaiku;
    case "medium":
      return env.anthropicModelSonnet;
    case "long":
      return env.anthropicModelOpus;
    case "extra-long":
      return env.anthropicModelFable;
    default: {
      const exhaustive: never = tier;
      return exhaustive;
    }
  }
}

export function claudeModelForKey(key: ChatModelKey): string | undefined {
  const env = getServerEnv();
  switch (key) {
    case "default":
      return undefined;
    case "haiku":
      return env.anthropicModelHaiku;
    case "sonnet":
      return env.anthropicModelSonnet;
    case "opus":
      return env.anthropicModelOpus;
    case "fable":
      return env.anthropicModelFable;
  }
}

/**
 * Resolves capabilities from the configured model IDs without exposing those
 * server-side IDs to the browser.
 */
export function configuredChatModelCapabilities(): ChatModelCapabilitiesByKey {
  const env = getServerEnv();
  const configuredModels: Record<ChatModelKey, string> = {
    default:
      (process.env.ANTHROPIC_MODEL ?? "").trim() || "claude-haiku-4-5",
    haiku: env.anthropicModelHaiku,
    sonnet: env.anthropicModelSonnet,
    opus: env.anthropicModelOpus,
    fable: env.anthropicModelFable,
  };

  return {
    default: getClaudeModelCapabilities(configuredModels.default),
    haiku: getClaudeModelCapabilities(configuredModels.haiku),
    sonnet: getClaudeModelCapabilities(configuredModels.sonnet),
    opus: getClaudeModelCapabilities(configuredModels.opus),
    fable: getClaudeModelCapabilities(configuredModels.fable),
  };
}
