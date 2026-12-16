/**
 * Step 13: RAG chat with Claude (streaming) and inline citations.
 *
 * Both Anthropic and the retrieval service are mocked so the test stays fast,
 * deterministic, and offline (no `ANTHROPIC_API_KEY` required). Persistence
 * still hits the real Postgres + Prisma — same posture as the other API tests
 * — so we validate the full Route Handler path including DB writes.
 *
 * Definition of done assertions (master spec §5.3, Step 13 #7):
 *   1. With non-empty retrieval, the system prompt handed to Claude contains
 *      the chunk text and labeled citation metadata.
 *   2. With empty retrieval, the persisted assistant message contains the
 *      fixed refusal substring and no fabricated citations leak in.
 */
import "dotenv/config";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcrypt";
import { PrismaClient } from "@prisma/client";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
}));

vi.mock("@/lib/retrieval", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/retrieval")>("@/lib/retrieval");
  return {
    ...actual,
    retrieveContext: vi.fn(),
  };
});

vi.mock("@/lib/llm/claude", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/llm/claude")>("@/lib/llm/claude");
  return {
    ...actual,
    streamClaudeRagResponse: vi.fn(),
  };
});

import { auth } from "@/auth";
import type { Session } from "next-auth";
import { GET, POST } from "@/app/api/chat/messages/route";
import { getObjectBuffer } from "@/lib/storage";
import { retrieveContext, type RetrievedChunk } from "@/lib/retrieval";
import { streamClaudeRagResponse } from "@/lib/llm/claude";
import { REFUSAL_SUBSTRING } from "@/lib/chat/rag-prompt";
import { getServerEnv, resetServerEnvCacheForTests } from "@/lib/config";
import { streamOllamaResponse } from "@/lib/llm/ollama";

vi.mock("@/lib/llm/ollama", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/llm/ollama")>(),
  streamOllamaResponse: vi.fn(),
}));

vi.mock("@/lib/storage", () => ({ getObjectBuffer: vi.fn() }));

const prisma = new PrismaClient();
const createdUserIds: string[] = [];

afterAll(async () => {
  await prisma.$disconnect();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  resetServerEnvCacheForTests();
  if (createdUserIds.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    createdUserIds.length = 0;
  }
});

beforeEach(() => {
  vi.mocked(auth as () => Promise<Session | null>).mockReset();
  vi.mocked(retrieveContext).mockReset();
  vi.mocked(streamClaudeRagResponse).mockReset();
  vi.mocked(streamOllamaResponse).mockReset();
});

function enableClaude() {
  vi.stubEnv("ANTHROPIC_API_ENABLED", "1");
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  vi.stubEnv("AWS_REGION", "us-east-2");
  vi.stubEnv("BEDROCK_EMBEDDING_MODEL_ID", "amazon.titan-embed-text-v2:0");
  resetServerEnvCacheForTests();
}

async function createTestUser(prefix: string) {
  const email = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@rag-test.local`;
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash: await bcrypt.hash("testpassword123", 8),
      role: "user",
    },
  });
  createdUserIds.push(user.id);
  return user;
}

function mockSession(userId: string, email: string) {
  vi.mocked(auth as () => Promise<Session | null>).mockResolvedValue({
    user: { id: userId, email, name: null, image: null },
    expires: new Date(Date.now() + 60_000).toISOString(),
  });
}

function buildPostRequest(body: unknown): Request {
  return new Request("http://localhost/api/chat/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Minimal SSE drain — same wire format the route emits. */
async function readSseFrames(
  response: Response,
): Promise<Array<{ event: string; data: unknown }>> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffered = "";
  const frames: Array<{ event: string; data: unknown }> = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    buffered += decoder.decode(value, { stream: true });
    let separatorIndex = buffered.indexOf("\n\n");
    while (separatorIndex !== -1) {
      const rawFrame = buffered.slice(0, separatorIndex);
      buffered = buffered.slice(separatorIndex + 2);
      let event = "message";
      const dataLines: string[] = [];
      for (const line of rawFrame.split("\n")) {
        if (line.startsWith("event:")) {
          event = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (dataLines.length > 0) {
        frames.push({ event, data: JSON.parse(dataLines.join("\n")) });
      }
      separatorIndex = buffered.indexOf("\n\n");
    }
  }
  return frames;
}

/**
 * Build a minimal stub `RetrievedChunk` that satisfies the prompt builder
 * without going through the real retrieval pipeline. Only the fields the
 * prompt actually reads are populated; everything else is filled with
 * defensible defaults so a future field addition will surface as a type error.
 */
function buildScriptureChunk(overrides: Partial<RetrievedChunk> = {}): RetrievedChunk {
  return {
    chunkId: overrides.chunkId ?? "chunk-scripture-1",
    content:
      overrides.content ??
      "In the beginning God created the heaven and the earth.",
    metadata: overrides.metadata ?? { chapter: 1, verse: 1 },
    sourceId: overrides.sourceId ?? "source-genesis",
    corpus: overrides.corpus ?? "scripture",
    title: overrides.title ?? "Genesis (KJV)",
    bibleBook: overrides.bibleBook ?? "Genesis",
    bibleTranslation: overrides.bibleTranslation ?? "KJV",
    sermonCatalogId: overrides.sermonCatalogId ?? null,
    storageKey: overrides.storageKey ?? "scripture/genesis.md",
    filename: overrides.filename ?? "genesis",
    distance: overrides.distance ?? 0.05,
  };
}

/**
 * Returns an async generator that yields the supplied text deltas in order,
 * then resolves to a `ClaudeStreamResult`. Mirrors the contract of the real
 * `streamClaudeRagResponse` so the route handler is exercised end-to-end.
 */
function buildClaudeStubStream(deltas: string[]) {
  return async function* stub() {
    for (const delta of deltas) {
      yield delta;
    }
    return {
      text: deltas.join(""),
      usage: { inputTokens: 42, outputTokens: deltas.join("").length },
      stopReason: "end_turn",
    };
  };
}

it("streams only the requested verses before the model reply and restores the citation from history", async () => {
  const user = await createTestUser("exact-scripture");
  mockSession(user.id, user.email);
  const source = await prisma.source.create({
    data: {
      corpus: "scripture",
      type: "markdown",
      storageKey: "test/43_-_John_-_KJV.md",
      status: "READY",
    },
  });
  const verse16 = "For God so loved the world, that he gave his only begotten Son, that whosoever believeth in him should not perish, but have everlasting life.";
  const verse17 = "For God sent not his Son into the world to condemn the world; but that the world through him might be saved.";
  vi.mocked(getObjectBuffer).mockResolvedValueOnce(Buffer.from(
    ["## John Chapter 3", "15 Earlier verse.", "16 " + verse16, "17 " + verse17, "18 Later verse."].join("\n\n"),
  ));
  vi.mocked(streamOllamaResponse).mockImplementation(
    buildClaudeStubStream(["These verses describe God's purpose in sending his Son. [C1]"]),
  );

  try {
    const response = await POST(buildPostRequest({
      content: "What does John 3:16-17 say?",
      sourceScope: { mode: "custom", selectedSourceIds: [source.id] },
    }));
    const frames = await readSseFrames(response);
    expect(frames.map(({ event }) => event)).toEqual(["user_message", "delta", "delta", "done"]);
    expect(frames[1].data).toEqual({
      text: "**John 3:16-17 (KJV)** [C1]\n>\n> 16 " + verse16 + "\n> 17 " + verse17,
      phase: "context",
    });
    expect(frames[2].data).toEqual({ text: expect.stringContaining("These verses describe") });
    expect(retrieveContext).not.toHaveBeenCalled();
    const system = vi.mocked(streamOllamaResponse).mock.calls[0][0].system;
    expect(system).toContain(verse16);
    expect(system).toContain(verse17);
    expect(system).not.toContain("Earlier verse");
    expect(system).not.toContain("Later verse");

    const history = await (await GET()).json();
    expect(history.messages[1]).toEqual(
      expect.objectContaining({
        content: expect.stringContaining(verse17 + "\n\nThese verses describe"),
        citations: { C1: { label: "C1", heading: "John 3:16-17 (KJV)", snippet: "16 " + verse16 + "\n17 " + verse17 } },
      }),
    );
  } finally {
    await prisma.source.delete({ where: { id: source.id } });
  }
});

it("searches the matching transcript when the user names a sermon", async () => {
  const user = await createTestUser("named-sermon");
  mockSession(user.id, user.email);
  const sources = await Promise.all(["65-1204-the-rapture", "65-1207-leadership"].map((filename) =>
    prisma.source.create({
      data: {
        corpus: "sermon",
        type: "markdown",
        storageKey: "test/" + filename + ".md",
        status: "READY",
      },
    }),
  ));
  const [rapture, leadership] = sources;
  vi.mocked(retrieveContext).mockResolvedValueOnce([]);

  try {
    const question = "What does The Rapture say about the bride?";
    const response = await POST(buildPostRequest({
      content: question,
      sourceScope: { mode: "custom", selectedSourceIds: [rapture.id, leadership.id] },
    }));
    await readSseFrames(response);
    expect(retrieveContext).toHaveBeenCalledWith(expect.objectContaining({
      query: question,
      corpus: "sermon",
      sourceIds: [rapture.id],
    }));
  } finally {
    await prisma.source.deleteMany({ where: { id: { in: sources.map(({ id }) => id) } } });
  }
});

it.each([
  ["What does Bro branham say about Revelation 10:7?", "sermon"],
  ["How does Revelation 10:7 relate to other passages?", undefined],
])("quotes Scripture and runs contextual retrieval for %s", async (question, corpus) => {
  const user = await createTestUser("scripture-study");
  mockSession(user.id, user.email);
  const source = await prisma.source.create({
    data: {
      corpus: "scripture",
      type: "markdown",
      storageKey: "test/66_-_Revelation_-_KJV.md",
      status: "READY",
    },
  });
  const chunk = buildScriptureChunk({ content: "A retrieved passage gives additional context." });
  vi.mocked(getObjectBuffer).mockResolvedValueOnce(Buffer.from("## Revelation Chapter 10\n\n7 The requested verse text."));
  vi.mocked(retrieveContext).mockResolvedValueOnce([chunk]);
  vi.mocked(streamOllamaResponse).mockImplementation(buildClaudeStubStream(["Here is more context. [C2]"]));

  try {
    const response = await POST(buildPostRequest({
      content: question,
      sourceScope: { mode: "custom", selectedSourceIds: [source.id] },
    }));
    const frames = await readSseFrames(response);
    expect(retrieveContext).toHaveBeenCalledWith(expect.objectContaining({
      query: question,
      corpus,
      sourceIds: [source.id],
      scriptureReferences: [{ book: "Revelation", chapter: 10, verse: 7 }],
    }));
    expect(frames[1].data).toMatchObject({ text: expect.stringContaining("The requested verse text.") });
    expect(frames[2].data).toMatchObject({ text: "\n\nHere is more context. [C2]" });
    expect(vi.mocked(streamOllamaResponse).mock.calls[0][0].system).toContain(chunk.content);
  } finally {
    await prisma.source.delete({ where: { id: source.id } });
  }
});

describe("RAG chat streaming", () => {
  it("streams and persists a grounded local reply by default", async () => {
    const user = await createTestUser("with-context");
    mockSession(user.id, user.email);

    const scriptureChunk = buildScriptureChunk({
      chunkId: "chunk-genesis-1-1",
      content: "In the beginning God created the heaven and the earth.",
    });
    const sermonChunk = buildScriptureChunk({
      chunkId: "chunk-sermon-7",
      content: "The eternal Word is the foundation of every doctrine.",
      corpus: "sermon",
      title: "The Eternal Word",
      bibleBook: null,
      bibleTranslation: null,
      sermonCatalogId: "63-0728",
      storageKey: "sermons/63-0728.md",
      filename: "63-0728",
      distance: 0.12,
    });
    vi.mocked(retrieveContext).mockResolvedValue([scriptureChunk, sermonChunk]);

    const deltas = ["In the beginning ", "[C1] ", "the Word was God [C2]."];
    vi.mocked(streamOllamaResponse).mockImplementation(
      buildClaudeStubStream(deltas),
    );

    vi.stubEnv("OLLAMA_CHAT_MODELS", "qwen3.5:9b,gemma4:12b");
    const response = await POST(
      buildPostRequest({ message: "What is the Word?", mode: "local", localModel: "qwen3.5:9b" }),
    );
    expect(response.status).toBe(200);
    const frames = await readSseFrames(response);

    const deltaTexts = frames
      .filter((frame) => frame.event === "delta")
      .map((frame) => (frame.data as { text: string }).text);
    expect(deltaTexts).toEqual(deltas);

    const doneFrame = frames.find((frame) => frame.event === "done");
    expect(doneFrame).toBeDefined();
    const doneData = doneFrame!.data as {
      message: {
        id: string;
        role: string;
        content: string;
        citations?: Record<string, { label: string; snippet: string; heading: string }>;
      };
      retrievalChunkIds: string[];
      usedRefusal: boolean;
    };
    expect(doneData.usedRefusal).toBe(false);
    expect(doneData.retrievalChunkIds).toEqual([
      scriptureChunk.chunkId,
      sermonChunk.chunkId,
    ]);
    expect(doneData.message.content).toBe(deltas.join(""));
    expect(doneData.message.citations?.C1?.snippet).toBe(scriptureChunk.content.trim());
    expect(doneData.message.citations?.C2?.snippet).toBe(sermonChunk.content.trim());
    expect(doneData.message.citations?.C1?.heading).toContain("Genesis");
    expect(doneData.message.citations?.C2?.heading).toContain("63-0728");

    expect(streamClaudeRagResponse).not.toHaveBeenCalled();
    expect(retrieveContext).toHaveBeenCalledWith(expect.objectContaining({ mode: "local" }));
    expect(streamOllamaResponse).toHaveBeenCalledTimes(1);
    const [{ system, messages, localModel }] = vi.mocked(streamOllamaResponse).mock.calls[0];
    expect(localModel).toBe("qwen3.5:9b");
    expect(system).toContain("[C1]");
    expect(system).toContain("[C2]");
    expect(system).toContain(scriptureChunk.content);
    expect(system).toContain(sermonChunk.content);
    expect(system).toContain("Genesis 1:1 (KJV)");
    expect(system).toContain("sermon 63-0728");
    // The user's question must be the final message in chronological order.
    expect(messages[messages.length - 1]).toEqual({
      role: "user",
      content: "What is the Word?",
    });

    const persistedAssistant = await prisma.message.findFirst({
      where: { id: doneData.message.id },
      select: { content: true, role: true, retrievalDebug: true },
    });
    expect(persistedAssistant?.role).toBe("assistant");
    expect(persistedAssistant?.content).toBe(deltas.join(""));
    // `retrieval_debug` should record the chunk ids for later admin inspection
    // (master spec §7); it must not leak chunk content into the Message row.
    const debug = persistedAssistant?.retrievalDebug as {
      chunkIds: string[];
      refusal: boolean;
    } | null;
    expect(debug?.chunkIds).toEqual([scriptureChunk.chunkId, sermonChunk.chunkId]);
    expect(debug?.refusal).toBe(false);
  });

  it("maps responseLength to the corresponding Claude model id", async () => {
    enableClaude();
    const user = await createTestUser("model-tier");
    mockSession(user.id, user.email);
    vi.mocked(retrieveContext).mockResolvedValue([buildScriptureChunk()]);
    vi.mocked(streamClaudeRagResponse).mockImplementation(
      buildClaudeStubStream(["Answer."]),
    );

    const response = await POST(
      buildPostRequest({ message: "Question?", responseLength: "long", provider: "claude" }),
    );
    expect(response.status).toBe(200);
    await readSseFrames(response);

    expect(streamClaudeRagResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        model: getServerEnv().anthropicModelOpus,
      }),
    );
  });

  it("applies developer retrieval and generation settings", async () => {
    enableClaude();
    const user = await createTestUser("developer-settings");
    mockSession(user.id, user.email);
    vi.mocked(retrieveContext).mockResolvedValue([buildScriptureChunk()]);
    vi.mocked(streamClaudeRagResponse).mockImplementation(
      buildClaudeStubStream(["Configured answer."]),
    );

    const response = await POST(
      buildPostRequest({
        message: "Configured question?",
        mode: "cloud",
        developerSettings: {
          retrievalLimit: 21,
          maxChunksPerSource: 2,
          minimumUniqueSources: 4,
          maximumDistance: 0.62,
          scriptureRatio: 0.7,
          model: "sonnet",
          maxOutputTokens: 4096,
          temperature: 0.4,
          targetWordCount: 650,
          historyTokenBudget: 2500,
          includeConversationHistory: false,
          useHistoryInRetrieval: false,
        },
      }),
    );
    expect(response.status).toBe(200);
    await readSseFrames(response);

    expect(retrieveContext).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "cloud",
        query: "Configured question?",
        limit: 21,
        maxChunksPerSource: 2,
        minimumUniqueSources: 4,
        maximumDistance: 0.62,
        scriptureRatio: 0.7,
      }),
    );
    expect(streamClaudeRagResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        model: getServerEnv().anthropicModelSonnet,
        maxTokens: 4096,
        temperature: 0.4,
        system: expect.stringContaining("approximately 650 words"),
      }),
    );
  });

  it("emits the fixed refusal substring without calling Claude when retrieval is empty", async () => {
    const user = await createTestUser("refusal");
    mockSession(user.id, user.email);

    vi.mocked(retrieveContext).mockResolvedValue([]);

    const response = await POST(
      buildPostRequest({ message: "Off-topic question with no matches" }),
    );
    expect(response.status).toBe(200);
    const frames = await readSseFrames(response);

    // Step 13 #7: with empty retrieval, the assistant content must include the
    // refusal substring and we must NOT have called Claude (so there is no way
    // for the model to fabricate a citation).
    expect(streamClaudeRagResponse).not.toHaveBeenCalled();
    expect(streamOllamaResponse).not.toHaveBeenCalled();

    const doneFrame = frames.find((frame) => frame.event === "done");
    const doneData = doneFrame!.data as {
      message: { id: string; content: string; citations?: Record<string, unknown> };
      usedRefusal: boolean;
      retrievalChunkIds: string[];
    };
    expect(doneData.usedRefusal).toBe(true);
    expect(doneData.retrievalChunkIds).toEqual([]);
    expect(doneData.message.content).toContain(REFUSAL_SUBSTRING);
    expect(doneData.message.citations).toBeUndefined();
    // No bracketed `[C…]` labels should appear since there were no chunks.
    expect(doneData.message.content).not.toMatch(/\[C\d+\]/);

    // Persisted row matches the streamed content exactly — no drift.
    const persistedAssistant = await prisma.message.findFirst({
      where: { id: doneData.message.id },
      select: { content: true, role: true, retrievalDebug: true },
    });
    expect(persistedAssistant?.content).toContain(REFUSAL_SUBSTRING);
    expect(persistedAssistant?.role).toBe("assistant");
    const debug = persistedAssistant?.retrievalDebug as { refusal: boolean } | null;
    expect(debug?.refusal).toBe(true);
  });
});
