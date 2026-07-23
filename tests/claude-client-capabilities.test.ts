import { describe, expect, it, vi } from "vitest";
import {
  streamClaudeRagResponse,
  type AnthropicClient,
} from "@/lib/llm/claude";

async function drainStream(
  model: string,
  create: ReturnType<typeof vi.fn>,
): Promise<void> {
  const emptyStream = (async function* () {})();
  create.mockResolvedValue(emptyStream);
  const client = {
    messages: { create },
  } as unknown as AnthropicClient;
  const stream = streamClaudeRagResponse(
    {
      model,
      system: "System",
      messages: [{ role: "user", content: "Question" }],
      temperature: 0.2,
    },
    { client },
  );

  await stream.next();
}

describe("Claude client model capabilities", () => {
  it("omits temperature for Fable 5", async () => {
    const create = vi.fn();
    await drainStream("claude-fable-5", create);

    expect(create).toHaveBeenCalledWith(
      expect.not.objectContaining({ temperature: expect.anything() }),
      undefined,
    );
  });

  it("retains temperature for Haiku 4.5", async () => {
    const create = vi.fn();
    await drainStream("claude-haiku-4-5", create);

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ temperature: 0.2 }),
      undefined,
    );
  });
});
