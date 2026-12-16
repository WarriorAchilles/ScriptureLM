import { Prisma } from "@prisma/client";
import { setTimeout as delay } from "node:timers/promises";
import { getServerEnv } from "@/lib/config";
import type { WorkspaceMode } from "@/lib/workspace-mode";
import { embedTextsWithBedrock, type EmbedTextsBedrockOptions } from "./bedrock";

export const LOCAL_EMBEDDING_MODEL = "qwen3-embedding:0.6b";
const DIMENSIONS = 1024;

export function embeddingIndex(mode: WorkspaceMode, bedrock?: EmbedTextsBedrockOptions) {
  return mode === "local"
    ? {
        modelId: LOCAL_EMBEDDING_MODEL,
        vectorColumn: "local_embedding",
        modelColumn: "local_embedding_model",
      }
    : {
        modelId: bedrock?.modelId ?? getServerEnv().bedrockEmbeddingModelId,
        vectorColumn: "embedding",
        modelColumn: "embedding_model",
      };
}

export type EmbeddingIndex = ReturnType<typeof embeddingIndex>;

/** Column names come exclusively from the static mapping above. */
export function missingEmbedding(index: EmbeddingIndex) {
  const vector = Prisma.raw(`c.${index.vectorColumn}`);
  const model = Prisma.raw(`c.${index.modelColumn}`);
  return Prisma.sql`(${vector} IS NULL OR ${model} IS DISTINCT FROM ${index.modelId})`;
}

export async function embedForIndex(
  mode: WorkspaceMode,
  texts: readonly string[],
  options: {
    kind: "query" | "passage";
    bedrock?: EmbedTextsBedrockOptions;
    signal?: AbortSignal;
  },
): Promise<number[][]> {
  if (mode === "cloud") {
    return embedTextsWithBedrock([...texts], options.bedrock);
  }

  const input = options.kind === "query"
    ? texts.map((text) => `Instruct: Given a theological research question, retrieve passages from Scripture and sermons that help answer it.\nQuery: ${text}`)
    : texts;
  const vectors = await requestOllamaEmbeddings(input, options.signal);
  for (const [position, vector] of vectors.entries()) {
    if (isUsableVector(vector)) continue;
    // An item can return a zero vector on the GPU. Retry it on its own before
    // using the same model on the CPU if the GPU still returns an invalid vector.
    const single = [input[position]!];
    let retried: number[] | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      [retried] = await requestOllamaEmbeddings(single, options.signal);
      if (isUsableVector(retried)) break;
    }
    if (!isUsableVector(retried)) {
      [retried] = await requestOllamaEmbeddings(single, options.signal, true);
    }
    if (!isUsableVector(retried)) {
      throw new Error(`Ollama returned an invalid embedding after retrying batch position ${position + 1}.`);
    }
    vectors[position] = retried;
  }
  return vectors;
}

function isUsableVector(vector: unknown): vector is number[] {
  return Array.isArray(vector) && vector.length === DIMENSIONS &&
    vector.every(Number.isFinite) && vector.some((value) => value !== 0);
}

async function requestOllamaEmbeddings(input: readonly string[], signal?: AbortSignal, useCpu = false) {
  for (let attempt = 1; ; attempt += 1) {
    const response = await sendOllamaEmbeddingRequest(input, signal, useCpu);
    if (response.ok) {
      const data = await response.json() as { embeddings?: number[][] } | null;
      const vectors = data?.embeddings;
      if (!Array.isArray(vectors) || vectors.length !== input.length) {
        throw new Error(`Ollama returned ${vectors?.length ?? 0} embeddings for ${input.length} inputs.`);
      }
      return vectors;
    }
    const details = await response.json().catch(() => null) as { error?: unknown } | null;
    const cause = typeof details?.error === "string" ? new Error(details.error) : undefined;
    // Ollama has intermittently rejected a passage batch with HTTP 400 while a
    // subsequent request for the same passages succeeded.
    const retryable = response.status === 400 || response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= 3) {
      throw new Error(response.status === 404
        ? `Install the local embedding model with ollama pull ${LOCAL_EMBEDDING_MODEL}.`
        : `Ollama rejected the embedding request (HTTP ${response.status}).`, { cause });
    }
    await delay(250 * attempt, undefined, { signal });
  }
}

async function sendOllamaEmbeddingRequest(input: readonly string[], signal: AbortSignal | undefined, useCpu: boolean) {
  const baseUrl = process.env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434";
  try {
    return await fetch(`${baseUrl.replace(/\/+$/, "")}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: LOCAL_EMBEDDING_MODEL,
        input,
        dimensions: DIMENSIONS,
        ...(useCpu ? { options: { num_gpu: 0 }, keep_alive: 0 } : {}),
      }),
      cache: "no-store",
      redirect: "error",
      signal,
    });
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error("Could not reach Ollama for local embeddings. Start Ollama and check OLLAMA_BASE_URL.", { cause: error });
  }
}
