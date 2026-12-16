import type { EmbedChunksForSourceDeps } from "@/lib/embeddings/embed-chunks-for-source";
import { embedChunksForSource } from "@/lib/embeddings/embed-chunks-for-source";
import { runExtractAndChunk, TEXT_EXTRACTION_VERSION } from "@/lib/ingest/run-extract-and-chunk";
import prisma from "@/lib/prisma";

export type FullIngestPipelineResult =
  | { ok: true; chunkCount: number; embeddedCount: number }
  | { ok: false; stage: "extract" | "embed"; message: string };

/**
 * One logical ingest unit (Step 07 + Step 08): extract/chunk/store rows, then embed until READY.
 * Used by both `ingest` and `reindex` jobs (after reindex clears chunks).
 */
export async function runFullIngestPipeline(
  sourceId: string,
  embedDeps?: EmbedChunksForSourceDeps,
): Promise<FullIngestPipelineResult> {
  const db = embedDeps?.prismaClient ?? prisma;
  const existing = await db.source.findUnique({
    where: { id: sourceId },
    select: { deletedAt: true, textExtractionVersion: true, _count: { select: { chunks: true } } },
  });
  if (!existing || existing.deletedAt) {
    return { ok: false, stage: "extract", message: "source deleted or unavailable" };
  }
  let chunkCount = existing._count.chunks;
  if (existing.textExtractionVersion !== TEXT_EXTRACTION_VERSION || chunkCount === 0) {
    const extract = await runExtractAndChunk(sourceId);
    if (extract.status === "skipped") {
      return { ok: false, stage: "extract", message: "source deleted or unavailable" };
    }
    if (extract.status === "failed") {
      return { ok: false, stage: "extract", message: extract.errorMessage };
    }
    chunkCount = extract.chunkCount;
  }

  const embed = await embedChunksForSource(sourceId, embedDeps);
  if (embed.status === "skipped") {
    return {
      ok: false,
      stage: "embed",
      message: `skipped: ${embed.reason}`,
    };
  }
  if (embed.status === "failed") {
    return { ok: false, stage: "embed", message: embed.errorMessage };
  }
  if (embed.sourceStatus !== "READY") {
    return { ok: false, stage: "embed", message: "source still has passages without an embedding" };
  }

  return {
    ok: true,
    chunkCount,
    embeddedCount: embed.embeddedCount,
  };
}
