import { Prisma, type PrismaClient } from "@prisma/client";
import { getServerEnv } from "@/lib/config";
import prisma from "@/lib/prisma";
import type { WorkspaceMode } from "@/lib/workspace-mode";
import type { EmbedTextsBedrockOptions } from "./bedrock";
import { formatVectorLiteral } from "./pg-vector";
import { embedForIndex, embeddingIndex, missingEmbedding, type EmbeddingIndex } from "./provider";

export type EmbedChunksForSourceDeps = Readonly<{
  prismaClient?: PrismaClient;
  bedrock?: EmbedTextsBedrockOptions;
  mode?: WorkspaceMode;
  chunkBatchSize?: number;
}>;

export type EmbedChunksForSourceResult =
  | { status: "skipped"; reason: "source_not_found" | "deleted" }
  | { status: "success"; embeddedCount: number; sourceStatus: "READY" | "PROCESSING" }
  | { status: "failed"; errorMessage: string };

type PendingChunk = { id: string; content: string };

function sourceEmbeddingMode(deps: EmbedChunksForSourceDeps): WorkspaceMode {
  return deps.mode ?? (deps.bedrock ? "cloud" : getServerEnv().workspaceMode);
}

export async function sourceHasCurrentEmbeddings(
  sourceId: string,
  deps: EmbedChunksForSourceDeps = {},
): Promise<boolean> {
  const db = deps.prismaClient ?? prisma;
  const index = embeddingIndex(sourceEmbeddingMode(deps), deps.bedrock);
  const [result] = await db.$queryRaw<{ complete: boolean }[]>`
    SELECT COUNT(*) > 0 AND COUNT(*) FILTER (WHERE ${missingEmbedding(index)}) = 0 AS complete
    FROM chunks c WHERE c.source_id = ${sourceId}::uuid
  `;
  return result.complete;
}

async function writeEmbeddingBatch(
  db: PrismaClient,
  batch: readonly PendingChunk[],
  mode: WorkspaceMode,
  index: EmbeddingIndex,
  bedrock?: EmbedTextsBedrockOptions,
): Promise<number> {
  const vectors = await embedForIndex(mode, batch.map(({ content }) => content), {
    kind: "passage",
    bedrock,
  });
  const values = batch.map(({ id }, position) =>
    Prisma.sql`(${id}::uuid, ${formatVectorLiteral(vectors[position]!)}::vector)`,
  );
  return db.$executeRaw(Prisma.sql`
    UPDATE chunks c
    SET ${Prisma.raw(index.vectorColumn)} = v.embedding,
        ${Prisma.raw(index.modelColumn)} = ${index.modelId}
    FROM (VALUES ${Prisma.join(values)}) AS v(id, embedding)
    JOIN chunks target ON target.id = v.id
    JOIN sources s ON s.id = target.source_id
    WHERE c.id = v.id AND s.deleted_at IS NULL AND ${missingEmbedding(index)}
  `);
}

export async function embedChunksForSource(
  sourceId: string,
  deps: EmbedChunksForSourceDeps = {},
): Promise<EmbedChunksForSourceResult> {
  const db = deps.prismaClient ?? prisma;
  const mode = sourceEmbeddingMode(deps);
  const index = embeddingIndex(mode, deps.bedrock);
  const batchSize = deps.chunkBatchSize ?? (mode === "local" ? 64 : 24);
  const source = await db.source.findUnique({ where: { id: sourceId } });
  if (!source) return { status: "skipped", reason: "source_not_found" };
  if (source.deletedAt) return { status: "skipped", reason: "deleted" };

  let embeddedCount = 0;
  try {
    let cursor: string | undefined;
    while (true) {
      const batch = await db.$queryRaw<PendingChunk[]>(Prisma.sql`
        SELECT c.id, c.content FROM chunks c
        WHERE c.source_id = ${sourceId}::uuid AND ${missingEmbedding(index)}
          ${cursor ? Prisma.sql`AND c.id > ${cursor}::uuid` : Prisma.empty}
        ORDER BY c.id LIMIT ${batchSize}
      `);
      if (batch.length === 0) break;
      embeddedCount += await writeEmbeddingBatch(db, batch, mode, index, deps.bedrock);
      cursor = batch.at(-1)!.id;
    }

    if (await sourceHasCurrentEmbeddings(sourceId, deps)) {
      await db.source.updateMany({
        where: { id: sourceId, deletedAt: null },
        data: { status: "READY", errorMessage: null },
      });
      return { status: "success", embeddedCount, sourceStatus: "READY" };
    }
    return { status: "success", embeddedCount, sourceStatus: "PROCESSING" };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ event: "embedding_batch_failed", sourceId, mode, error: errorMessage }));
    return { status: "failed", errorMessage };
  }
}

/** Builds a second index from stored passages without changing source or chunk IDs. */
export async function backfillEmbeddings(
  mode: WorkspaceMode,
  options: {
    prismaClient?: PrismaClient;
    bedrock?: EmbedTextsBedrockOptions;
    onProgress?: (written: number) => void;
  } = {},
): Promise<number> {
  const db = options.prismaClient ?? prisma;
  const index = embeddingIndex(mode, options.bedrock);
  const batchSize = mode === "local" ? 64 : 24;
  let written = 0;
  let cursor: string | undefined;
  while (true) {
    const batch = await db.$queryRaw<PendingChunk[]>(Prisma.sql`
      SELECT c.id, c.content FROM chunks c JOIN sources s ON s.id = c.source_id
      WHERE s.status = 'READY' AND s.deleted_at IS NULL AND ${missingEmbedding(index)}
        ${cursor ? Prisma.sql`AND c.id > ${cursor}::uuid` : Prisma.empty}
      ORDER BY c.id LIMIT ${batchSize}
    `);
    if (batch.length === 0) return written;
    written += await writeEmbeddingBatch(db, batch, mode, index, options.bedrock);
    cursor = batch.at(-1)!.id;
    options.onProgress?.(written);
  }
}
