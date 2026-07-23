import type { ClaudeModelCapabilities } from "@/lib/llm/claude-model-capabilities";

export const CHAT_MODEL_KEYS = [
  "default",
  "haiku",
  "sonnet",
  "opus",
  "fable",
] as const;

export type ChatModelKey = (typeof CHAT_MODEL_KEYS)[number];

export type ChatModelCapabilitiesByKey = Readonly<
  Record<ChatModelKey, ClaudeModelCapabilities>
>;

export type ChatDeveloperSettings = Readonly<{
  retrievalLimit: number;
  maxChunksPerSource: number;
  minimumUniqueSources: number;
  maximumDistance: number | null;
  scriptureRatio: number;
  useHistoryInRetrieval: boolean;
  model: ChatModelKey;
  maxOutputTokens: number;
  temperature: number;
  targetWordCount: number | null;
  historyTokenBudget: number;
  includeConversationHistory: boolean;
}>;

/**
 * Defaults intentionally preserve the chat behavior that existed before the
 * developer panel. Nullable fields remain disabled until explicitly set.
 */
export const DEFAULT_CHAT_DEVELOPER_SETTINGS: ChatDeveloperSettings = {
  retrievalLimit: 15,
  maxChunksPerSource: 15,
  minimumUniqueSources: 1,
  maximumDistance: null,
  scriptureRatio: 1 / 3,
  useHistoryInRetrieval: false,
  model: "haiku",
  maxOutputTokens: 2_048,
  temperature: 0.2,
  targetWordCount: null,
  historyTokenBudget: 4_000,
  includeConversationHistory: true,
};

export type ParsedChatDeveloperSettings =
  | { ok: true; value: ChatDeveloperSettings }
  | { ok: false; error: string };

export function parseChatDeveloperSettings(
  raw: unknown,
): ParsedChatDeveloperSettings {
  if (raw === undefined || raw === null) {
    return { ok: true, value: DEFAULT_CHAT_DEVELOPER_SETTINGS };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "`developerSettings` must be an object" };
  }

  const input = raw as Record<string, unknown>;
  const merged = {
    ...DEFAULT_CHAT_DEVELOPER_SETTINGS,
    ...input,
  };

  const integerChecks = [
    ["retrievalLimit", merged.retrievalLimit, 1, 50],
    ["maxChunksPerSource", merged.maxChunksPerSource, 1, 50],
    ["minimumUniqueSources", merged.minimumUniqueSources, 1, 50],
    ["maxOutputTokens", merged.maxOutputTokens, 128, 8_192],
    ["historyTokenBudget", merged.historyTokenBudget, 0, 20_000],
  ] as const;
  for (const [name, value, minimum, maximum] of integerChecks) {
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < minimum ||
      value > maximum
    ) {
      return {
        ok: false,
        error: `\`developerSettings.${name}\` must be an integer from ${minimum} to ${maximum}`,
      };
    }
  }

  if (merged.minimumUniqueSources > merged.retrievalLimit) {
    return {
      ok: false,
      error:
        "`developerSettings.minimumUniqueSources` cannot exceed `retrievalLimit`",
    };
  }

  if (
    merged.maximumDistance !== null &&
    (typeof merged.maximumDistance !== "number" ||
      !Number.isFinite(merged.maximumDistance) ||
      merged.maximumDistance < 0 ||
      merged.maximumDistance > 2)
  ) {
    return {
      ok: false,
      error:
        "`developerSettings.maximumDistance` must be null or a number from 0 to 2",
    };
  }

  if (
    typeof merged.scriptureRatio !== "number" ||
    !Number.isFinite(merged.scriptureRatio) ||
    merged.scriptureRatio < 0 ||
    merged.scriptureRatio > 1
  ) {
    return {
      ok: false,
      error: "`developerSettings.scriptureRatio` must be a number from 0 to 1",
    };
  }

  if (
    typeof merged.temperature !== "number" ||
    !Number.isFinite(merged.temperature) ||
    merged.temperature < 0 ||
    merged.temperature > 1
  ) {
    return {
      ok: false,
      error: "`developerSettings.temperature` must be a number from 0 to 1",
    };
  }

  if (
    merged.targetWordCount !== null &&
    (typeof merged.targetWordCount !== "number" ||
      !Number.isInteger(merged.targetWordCount) ||
      merged.targetWordCount < 50 ||
      merged.targetWordCount > 2_000)
  ) {
    return {
      ok: false,
      error:
        "`developerSettings.targetWordCount` must be null or an integer from 50 to 2000",
    };
  }

  for (const name of [
    "useHistoryInRetrieval",
    "includeConversationHistory",
  ] as const) {
    if (typeof merged[name] !== "boolean") {
      return {
        ok: false,
        error: `\`developerSettings.${name}\` must be a boolean`,
      };
    }
  }

  if (
    typeof merged.model !== "string" ||
    !(CHAT_MODEL_KEYS as readonly string[]).includes(merged.model)
  ) {
    return {
      ok: false,
      error: `\`developerSettings.model\` must be one of ${CHAT_MODEL_KEYS.join(", ")}`,
    };
  }

  return {
    ok: true,
    value: {
      retrievalLimit: merged.retrievalLimit,
      maxChunksPerSource: merged.maxChunksPerSource,
      minimumUniqueSources: merged.minimumUniqueSources,
      maximumDistance: merged.maximumDistance,
      scriptureRatio: merged.scriptureRatio,
      useHistoryInRetrieval: merged.useHistoryInRetrieval,
      model: merged.model as ChatModelKey,
      maxOutputTokens: merged.maxOutputTokens,
      temperature: merged.temperature,
      targetWordCount: merged.targetWordCount,
      historyTokenBudget: merged.historyTokenBudget,
      includeConversationHistory: merged.includeConversationHistory,
    },
  };
}
