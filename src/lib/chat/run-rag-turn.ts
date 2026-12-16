/**
 * RAG chat turn orchestrator (Step 13).
 *
 * Master spec refs: §5.3 (retrieval + refusal + streaming), §5.1 (single
 * thread per user, source scope), §6.4 (query path), §15 #6 (inline citations).
 *
 * The orchestrator is exposed as an async generator yielding `RagTurnEvent`s so
 * the API route can pipe them straight to the SSE response without owning any
 * RAG logic itself. Side effects:
 *
 *   1. Persists the **user** message (lazily creating notebook + thread).
 *   2. Calls `retrieveContext` with the active scope.
 *   3. If retrieval is empty → emits the fixed refusal text and persists it as
 *      the assistant message **without** calling the model (no fabricated
 *      citations possible — required by Step 13 instruction #7).
 *   4. Otherwise streams the selected model with the labeled context and persists the
 *      accumulated assistant text + `retrieval_debug` (§5.3, §7).
 *   5. Logs a single structured line with token counts for §9 prep.
 */

import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { ensureUserThread, type ChatMessageSummary } from "@/lib/chat/thread";
import {
  retrieveContext,
  type RetrievalCorpus,
} from "@/lib/retrieval";
import { resolveExplicitSources } from "@/lib/retrieval/explicit-sources";
import { isDirectScriptureLookup } from "@/lib/retrieval/scripture-passages";
import {
  buildSystemPrompt,
  labelChunks,
  REFUSAL_TEXT,
  truncateHistoryByTokenBudget,
  type ChatTurn,
  type LabeledChunk,
} from "@/lib/chat/rag-prompt";
import {
  DEFAULT_CHAT_SOURCE_SCOPE,
  expandScopeForRetrieval,
  type ChatSourceScope,
} from "@/lib/chat/source-scope";
import { streamLlmResponse } from "@/lib/llm/provider";
import type { LlmResult } from "@/lib/llm/types";
import { isRepeatedReply } from "@/lib/llm/repeated-output";
import type { WorkspaceMode } from "@/lib/workspace-mode";
import { providerForMode } from "@/lib/workspace-mode-server";
import { buildCitationsFromLabeledChunks, type ChatCitation } from "@/lib/chat/citations";
import {
  DEFAULT_CHAT_DEVELOPER_SETTINGS,
  type ChatDeveloperSettings,
} from "@/lib/chat/developer-settings";

export type RunRagTurnParams = Readonly<{
  userId: string;
  userMessageContent: string;
  /** Preset-form scope from the UI. Defaults to `{ mode: "all" }`. */
  sourceScope?: ChatSourceScope;
  mode: WorkspaceMode;
  /**
   * Claude model id (from `responseLength` tier on the API). When omitted,
   * `streamClaudeRagResponse` uses `ANTHROPIC_MODEL` / its default.
   */
  claudeModel?: string;
  localModel?: string;
  /** Validated per-request retrieval and generation tuning values. */
  developerSettings?: ChatDeveloperSettings;
  /** AbortSignal forwarded to the model when the client disconnects. */
  signal?: AbortSignal;
}>;

export type RunRagTurnDeps = Readonly<{
  /** Inject for tests; defaults to the real implementations. */
  retrieveContextFn?: typeof retrieveContext;
  streamLlmResponseFn?: typeof streamLlmResponse;
  /** Number of nearest chunks to retrieve. Defaults to 8. */
  retrievalLimit?: number;
}>;

export type RagTurnEvent =
  | { type: "user_message"; message: ChatMessageSummary; threadId: string }
  | { type: "delta"; text: string; phase?: "context" }
  | {
      type: "done";
      message: ChatMessageSummary;
      retrievalChunkIds: string[];
      usedRefusal: boolean;
    };

const DEFAULT_RETRIEVAL_LIMIT = 15;

/**
 * Persisted shape of `Message.retrievalDebug` (master spec §7). Kept narrow on
 * purpose so future fields (e.g. corpus split, model id) can be appended
 * without breaking older rows.
 */
type RetrievalDebugRecord = {
  chunkIds: string[];
  passageCitations?: readonly ChatCitation[];
  scores: number[];
  scope: {
    mode: ChatSourceScope["mode"];
    sourceIds: string[] | null;
    corpus: RetrievalCorpus | null;
  };
  refusal: boolean;
  developerSettings: ChatDeveloperSettings;
};

export class EmptyMessageError extends Error {
  constructor() {
    super("Message content is required");
    this.name = "EmptyMessageError";
  }
}

/**
 * Runs the full RAG turn. Yields events in the order: `user_message` → zero or
 * more `delta` → `done`. Throws on retrieval, generation, or persistence errors so the
 * route can surface a typed SSE `error` event before closing the stream.
 */
export async function* runRagTurn(
  params: RunRagTurnParams,
  deps: RunRagTurnDeps = {},
): AsyncGenerator<RagTurnEvent, void, void> {
  const trimmed = params.userMessageContent.trim();
  if (!trimmed) {
    throw new EmptyMessageError();
  }

  const retrieve = deps.retrieveContextFn ?? retrieveContext;
  const streamResponse = deps.streamLlmResponseFn ?? streamLlmResponse;
  const developerSettings =
    params.developerSettings ?? DEFAULT_CHAT_DEVELOPER_SETTINGS;
  const retrievalLimit =
    deps.retrievalLimit ??
    developerSettings.retrievalLimit ??
    DEFAULT_RETRIEVAL_LIMIT;

  // 1. Persist the user message + lazily create notebook/thread atomically.
  //    Mirrors Step 11 semantics so the chat history stays consistent even if
  //    generation later errors out mid-stream.
  const { threadId, userMessage } = await persistUserMessage(
    params.userId,
    trimmed,
  );
  yield { type: "user_message", message: userMessage, threadId };

  // 2. Load short conversation history (excluding the just-persisted user
  //    message; we'll re-add it as the final user turn). Truncate by token
  //    budget per Step 13 instruction #3.
  const priorTurns = await loadPriorTurns(threadId, userMessage.id);
  const trimmedHistory: ChatTurn[] =
    developerSettings.includeConversationHistory &&
    developerSettings.historyTokenBudget > 0
      ? truncateHistoryByTokenBudget(priorTurns, {
          tokenBudget: developerSettings.historyTokenBudget,
        }).history
      : [];
  const retrievalHistory: ChatTurn[] =
    developerSettings.useHistoryInRetrieval &&
    developerSettings.historyTokenBudget > 0
      ? truncateHistoryByTokenBudget(priorTurns, {
          tokenBudget: developerSettings.historyTokenBudget,
        }).history
      : [];
  const messagesForModel: ChatTurn[] = [
    ...trimmedHistory,
    { role: "user", content: trimmed },
  ];

  // 3. Retrieve context with the active scope. Expand preset → retrieval args
  //    here (one place) so callers don't need to know the preset semantics.
  const activeScope = params.sourceScope ?? DEFAULT_CHAT_SOURCE_SCOPE;
  const retrievalScope = expandScopeForRetrieval(activeScope);
  const explicit = await resolveExplicitSources(trimmed, retrievalScope);
  const passageCitations = explicit.passages.map(({ heading, verses }, index): ChatCitation => ({
    label: `C${index + 1}`,
    heading,
    snippet: verses.join("\n"),
  }));
  const quoteBlocks = passageCitations.map(({ heading, snippet, label }) =>
    `**${escapeMarkdown(heading)}** [${label}]\n>\n${snippet.split("\n").map((verse) => `> ${escapeMarkdown(verse)}`).join("\n")}`,
  );
  if (explicit.unavailable.length) {
    quoteBlocks.push(`I couldn’t find the complete text for ${explicit.unavailable.join(", ")} in the selected sources.`);
  }
  const passagePrefix = quoteBlocks.join("\n\n");
  if (passagePrefix) {
    yield { type: "delta", text: passagePrefix, phase: "context" };
  }

  const retrievalQuery = developerSettings.useHistoryInRetrieval
    ? buildRetrievalQuery(retrievalHistory, trimmed)
    : trimmed;
  const namedSermon = explicit.sermonSourceIds.length > 0;
  const wantsSermonContext = namedSermon || retrievalScope.corpus === "sermon" ||
    (retrievalScope.corpus !== "scripture" &&
      /\b(?:branham|sermons?|transcripts?|preach(?:ed|ing)?|the spoken word)\b/i.test(trimmed));
  const directLookup = explicit.references.length > 0 && isDirectScriptureLookup(trimmed);
  const retrievedChunks = directLookup && !wantsSermonContext ? [] : await retrieve({
    mode: params.mode,
    signal: params.signal,
    query: namedSermon ? trimmed : retrievalQuery,
    limit: retrievalLimit,
    sourceIds: namedSermon ? explicit.sermonSourceIds : retrievalScope.sourceIds,
    corpus: namedSermon || (explicit.references.length > 0 && wantsSermonContext)
      ? "sermon"
      : retrievalScope.corpus,
    maxChunksPerSource: developerSettings.maxChunksPerSource,
    minimumUniqueSources: developerSettings.minimumUniqueSources,
    maximumDistance: developerSettings.maximumDistance,
    scriptureRatio: developerSettings.scriptureRatio,
    ...(explicit.references.length ? { scriptureReferences: explicit.references } : {}),
  });

  // 4a. No retrieval → emit fixed refusal verbatim. Skipping generation
  //     means we cannot accidentally hallucinate citations (Step 13 #7 test).
  if (retrievedChunks.length === 0 && passageCitations.length === 0) {
    if (!passagePrefix) yield { type: "delta", text: REFUSAL_TEXT };
    const assistantMessage = await persistAssistantMessage({
      threadId,
      content: passagePrefix || REFUSAL_TEXT,
      retrievalDebug: buildRetrievalDebug({
        chunks: [],
        scope: activeScope,
        refusal: true,
        developerSettings,
      }),
    });
    logTurnSummary({
      userId: params.userId,
      threadId,
      retrievedChunks: [],
      usage: null,
      refusal: true,
    });
    yield {
      type: "done",
      message: assistantMessage,
      retrievalChunkIds: [],
      usedRefusal: true,
    };
    return;
  }

  // 4b. Build prompts and stream the model response.
  const labeled = labelChunks(retrievedChunks, passageCitations.length);
  const systemPrompt = buildSystemPrompt(labeled, {
    targetWordCount: developerSettings.targetWordCount,
    passageCitations,
  });
  let result: LlmResult | undefined;
  let startedModelReply = false;
  let modelError: string | undefined;
  try {
    const stream = streamResponse({
      system: systemPrompt,
      messages: messagesForModel,
      provider: providerForMode(params.mode),
      claudeModel: params.claudeModel,
      localModel: params.localModel,
      maxTokens: developerSettings.maxOutputTokens,
      temperature: developerSettings.temperature,
      signal: params.signal,
    });
    while (true) {
      const next = await stream.next();
      if (next.done) {
        result = next.value;
        break;
      }
      const separator = !startedModelReply && passagePrefix ? "\n\n" : "";
      startedModelReply = true;
      yield { type: "delta", text: separator + next.value };
    }
  } catch (error) {
    if (!passageCitations.length || params.signal?.aborted) throw error;
    console.error("Scripture explanation failed", error);
    modelError = "The model couldn’t finish the explanation.";
  }

  const finalText = result?.text ?? "";
  const reply = finalText.trim() ? finalText : modelError ?? (passageCitations.length ? "" : REFUSAL_TEXT);
  const persistedContent = [passagePrefix, reply].filter(Boolean).join("\n\n");
  const usedRefusal = !finalText.trim() && !passageCitations.length;

  const assistantMessage = await persistAssistantMessage({
    threadId,
    content: persistedContent,
    retrievalDebug: buildRetrievalDebug({
      chunks: labeled,
      passageCitations,
      scope: activeScope,
      refusal: usedRefusal,
      developerSettings,
    }),
  });
  logTurnSummary({
    userId: params.userId,
    threadId,
    retrievedChunks: labeled,
    usage: result?.usage ?? null,
    refusal: usedRefusal,
  });
  const citations = {
    ...Object.fromEntries(passageCitations.map((passage) => [passage.label, passage])),
    ...buildCitationsFromLabeledChunks(labeled),
  };
  yield {
    type: "done",
    message: { ...assistantMessage, citations },
    retrievalChunkIds: labeled.map(({ chunk }) => chunk.chunkId),
    usedRefusal,
  };
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\$*_{}[\]<>|`~]/g, "\\$&");
}

async function persistUserMessage(
  userId: string,
  content: string,
): Promise<{ threadId: string; userMessage: ChatMessageSummary }> {
  return prisma.$transaction(async (transaction) => {
    const { threadId } = await ensureUserThread(userId, transaction);
    const created = await transaction.message.create({
      data: { threadId, role: "user", content },
      select: { id: true, role: true, content: true, createdAt: true },
    });
    return {
      threadId,
      userMessage: {
        id: created.id,
        role: created.role,
        content: created.content,
        createdAt: created.createdAt.toISOString(),
      },
    };
  });
}

async function persistAssistantMessage(params: {
  threadId: string;
  content: string;
  retrievalDebug: RetrievalDebugRecord;
}): Promise<ChatMessageSummary> {
  const created = await prisma.message.create({
    data: {
      threadId: params.threadId,
      role: "assistant",
      content: params.content,
      retrievalDebug: params.retrievalDebug as unknown as Prisma.InputJsonValue,
    },
    select: { id: true, role: true, content: true, createdAt: true },
  });
  return {
    id: created.id,
    role: created.role,
    content: created.content,
    createdAt: created.createdAt.toISOString(),
  };
}

/**
 * Loads the persisted history for the thread *excluding* the just-created user
 * message (which is appended explicitly to the model input). Limited to a
 * generous fixed cap because `truncateHistoryByTokenBudget` does the actual
 * budgeting downstream.
 */
async function loadPriorTurns(
  threadId: string,
  excludeMessageId: string,
): Promise<ChatTurn[]> {
  const rows = await prisma.message.findMany({
    where: {
      threadId,
      role: { in: ["user", "assistant"] },
      id: { not: excludeMessageId },
    },
    orderBy: { createdAt: "asc" },
    take: 50,
    select: { role: true, content: true },
  });
  return rows
    .filter((row) => row.role !== "assistant" || !isRepeatedReply(row.content))
    .map((row) => ({
      role: row.role as "user" | "assistant",
      content: row.content,
    }));
}

function buildRetrievalDebug(params: {
  chunks: readonly LabeledChunk[];
  passageCitations?: readonly ChatCitation[];
  scope: ChatSourceScope;
  refusal: boolean;
  developerSettings: ChatDeveloperSettings;
}): RetrievalDebugRecord {
  const expanded = expandScopeForRetrieval(params.scope);
  return {
    chunkIds: params.chunks.map(({ chunk }) => chunk.chunkId),
    ...(params.passageCitations?.length ? { passageCitations: params.passageCitations } : {}),
    scores: params.chunks.map(({ chunk }) => chunk.distance),
    scope: {
      mode: params.scope.mode,
      sourceIds: expanded.sourceIds ? Array.from(expanded.sourceIds) : null,
      corpus: expanded.corpus ?? null,
    },
    refusal: params.refusal,
    developerSettings: params.developerSettings,
  };
}

function buildRetrievalQuery(
  history: readonly ChatTurn[],
  currentQuestion: string,
): string {
  const recentUserTurns = history
    .filter((turn) => turn.role === "user")
    .slice(-4)
    .map((turn) => turn.content.trim())
    .filter(Boolean);
  if (recentUserTurns.length === 0) {
    return currentQuestion;
  }
  return [
    "Previous user questions:",
    ...recentUserTurns,
    "Current question:",
    currentQuestion,
  ].join("\n");
}

function logTurnSummary(params: {
  userId: string;
  threadId: string;
  retrievedChunks: readonly LabeledChunk[];
  usage: { inputTokens: number; outputTokens: number } | null;
  refusal: boolean;
}): void {
  const line = JSON.stringify({
    level: "info",
    event: "rag_turn_complete",
    userId: params.userId,
    threadId: params.threadId,
    chunkCount: params.retrievedChunks.length,
    chunkIds: params.retrievedChunks
      .slice(0, 5)
      .map(({ chunk }) => chunk.chunkId),
    inputTokens: params.usage?.inputTokens ?? null,
    outputTokens: params.usage?.outputTokens ?? null,
    refusal: params.refusal,
  });
  console.info(line);
}
