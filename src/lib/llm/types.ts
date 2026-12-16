export type LlmProvider = "local" | "claude";

export type LlmRequest = Readonly<{
  system: string;
  messages: readonly { role: "user" | "assistant"; content: string }[];
  maxTokens: number;
  temperature?: number;
  signal?: AbortSignal;
}>;

export type LlmResult = Readonly<{
  text: string;
  usage: Readonly<{ inputTokens: number; outputTokens: number }>;
  stopReason: string | null;
}>;
