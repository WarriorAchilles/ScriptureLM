import { describe, expect, it } from "vitest";
import { getClaudeModelCapabilities } from "@/lib/llm/claude-model-capabilities";

describe("Claude model capabilities", () => {
  it.each([
    "claude-haiku-4-5",
    "claude-sonnet-4-6",
    "claude-opus-4-6",
    "claude-3-5-sonnet-20241022",
  ])("allows custom temperature for %s", (model) => {
    expect(getClaudeModelCapabilities(model).supportsTemperature).toBe(true);
  });

  it.each([
    "claude-opus-4-7",
    "claude-opus-4-8",
    "claude-sonnet-5",
    "claude-fable-5",
    "claude-mythos-5",
    "claude-future-model",
  ])("omits custom temperature for %s", (model) => {
    expect(getClaudeModelCapabilities(model).supportsTemperature).toBe(false);
  });
});
