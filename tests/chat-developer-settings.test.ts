import { describe, expect, it } from "vitest";
import {
  CHAT_DEVELOPER_PRESETS,
  DEFAULT_CHAT_DEVELOPER_SETTINGS,
  parseChatDeveloperSettings,
} from "@/lib/chat/developer-settings";

describe("chat developer settings", () => {
  it.each(CHAT_DEVELOPER_PRESETS)(
    "accepts the $label preset through the chat settings parser",
    ({ settings }) => {
      expect(parseChatDeveloperSettings(settings)).toEqual({
        ok: true,
        value: settings,
      });
    },
  );

  it("uses behavior-preserving defaults when omitted", () => {
    expect(parseChatDeveloperSettings(undefined)).toEqual({
      ok: true,
      value: DEFAULT_CHAT_DEVELOPER_SETTINGS,
    });
  });

  it("accepts a valid partial override", () => {
    const parsed = parseChatDeveloperSettings({
      retrievalLimit: 24,
      maximumDistance: 0.58,
      model: "sonnet",
      temperature: 0.35,
      includeConversationHistory: false,
    });

    expect(parsed).toEqual({
      ok: true,
      value: {
        ...DEFAULT_CHAT_DEVELOPER_SETTINGS,
        retrievalLimit: 24,
        maximumDistance: 0.58,
        model: "sonnet",
        temperature: 0.35,
        includeConversationHistory: false,
      },
    });
  });

  it.each([
    [{ retrievalLimit: 0 }, "retrievalLimit"],
    [{ minimumUniqueSources: 16 }, "minimumUniqueSources"],
    [{ maximumDistance: 2.1 }, "maximumDistance"],
    [{ scriptureRatio: -0.01 }, "scriptureRatio"],
    [{ model: "arbitrary-model-id" }, "model"],
    [{ maxOutputTokens: 100 }, "maxOutputTokens"],
    [{ temperature: 1.1 }, "temperature"],
    [{ targetWordCount: 25 }, "targetWordCount"],
    [{ historyTokenBudget: -1 }, "historyTokenBudget"],
  ])("rejects invalid override %o", (override, field) => {
    const parsed = parseChatDeveloperSettings(override);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toContain(field);
    }
  });
});
