import { describe, expect, it, vi } from "vitest";

const models = {
  anthropicModelHaiku: "test-haiku",
  anthropicModelSonnet: "test-sonnet",
  anthropicModelOpus: "test-opus",
  anthropicModelFable: "test-fable",
};

vi.mock("@/lib/config", () => ({
  getServerEnv: () => models,
}));

import {
  claudeModelForResponseLength,
  parseChatResponseLength,
} from "@/lib/chat/response-length";

describe("chat response length", () => {
  it.each([
    ["short", models.anthropicModelHaiku],
    ["medium", models.anthropicModelSonnet],
    ["long", models.anthropicModelOpus],
    ["extra-long", models.anthropicModelFable],
  ] as const)("maps %s to its configured Claude model", (tier, model) => {
    const parsed = parseChatResponseLength(tier);

    expect(parsed).toEqual({ ok: true, value: tier });
    expect(claudeModelForResponseLength(tier)).toBe(model);
  });

  it("rejects an unknown response length", () => {
    expect(parseChatResponseLength("very-long")).toEqual({
      ok: false,
      error:
        '`responseLength` must be "short", "medium", "long", or "extra-long"',
    });
  });
});
