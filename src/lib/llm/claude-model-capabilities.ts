/**
 * Model feature detection shared by server request construction and the chat
 * developer-settings UI. Keep this module free of server-only configuration so
 * its types can safely cross the server/client component boundary.
 */

export type ClaudeModelCapabilities = Readonly<{
  supportsTemperature: boolean;
}>;

/**
 * Anthropic deprecated custom sampling controls for models released after
 * Claude Opus 4.6. Use an allow-list so future models default to the safer
 * behavior (omitting `temperature`) until their API support is known.
 */
export function getClaudeModelCapabilities(
  model: string,
): ClaudeModelCapabilities {
  const normalized = model.trim().toLowerCase();
  const supportsTemperature =
    /(?:^|[.:/])claude-(?:1|2|3)(?:[-.@]|$)/.test(normalized) ||
    /(?:^|[.:/])claude-(?:haiku|sonnet|opus)-4-[0-6](?:[-.@]|$)/.test(
      normalized,
    );

  return { supportsTemperature };
}
