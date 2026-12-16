/**
 * Step 12: retrieval service (scoped pgvector search).
 *
 * These tests seed sources + chunks with deterministic unit vectors so the
 * cosine-distance ordering is knowable without calling Bedrock. Every test
 * injects `queryEmbedding` on `retrieveContext` to bypass the real embedding
 * model.
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient, type SourceCorpus } from "@prisma/client";
import { resetServerEnvCacheForTests } from "@/lib/config";
import { retrieveContext } from "@/lib/retrieval";
import { formatVectorLiteral } from "@/lib/embeddings/pg-vector";
import { LOCAL_EMBEDDING_MODEL } from "@/lib/embeddings/provider";
import { embedChunksForSource } from "@/lib/embeddings/embed-chunks-for-source";

const EMBEDDING_DIMENSIONS = 1024;
const prisma = new PrismaClient();

let databaseReady = false;
/** All source ids created by this suite so cleanup is surgical (no TRUNCATE). */
const createdSourceIds = new Set<string>();

afterAll(async () => {
  for (const sourceId of createdSourceIds) {
    await prisma.source.delete({ where: { id: sourceId } }).catch(() => {});
  }
  await prisma.$disconnect();
});

beforeAll(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    databaseReady = true;
  } catch {
    databaseReady = false;
  }
});

beforeEach(() => {
  resetServerEnvCacheForTests();
  process.env.EMBEDDING_DIMENSIONS = String(EMBEDDING_DIMENSIONS);
});

/**
 * Builds a unit vector of length 1024 whose first two components are
 * `(cos(angle), sin(angle))` and the rest are zero. Cosine distance between two
 * such vectors equals `1 - cos(angle1 - angle2)`, so small angle differences
 * produce predictable, monotonic ordering.
 */
function unitVectorAtAngle(angleRadians: number): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  vector[0] = Math.cos(angleRadians);
  vector[1] = Math.sin(angleRadians);
  return vector;
}

async function createReadySource(
  corpus: SourceCorpus,
  labelHint: string,
): Promise<string> {
  const source = await prisma.source.create({
    data: {
      id: randomUUID(),
      type: "markdown",
      corpus,
      status: "READY",
      storageKey: `test/${labelHint}-${randomUUID()}.md`,
      bibleBook: corpus === "scripture" ? labelHint : null,
      sermonCatalogId: corpus === "sermon" ? labelHint : null,
    },
    select: { id: true },
  });
  createdSourceIds.add(source.id);
  return source.id;
}

async function createChunkWithVector(
  sourceId: string,
  content: string,
  vector: readonly number[] | null,
): Promise<string> {
  const chunk = await prisma.chunk.create({
    data: { sourceId, content },
    select: { id: true },
  });
  if (vector) {
    await prisma.$executeRawUnsafe(
      `UPDATE chunks SET local_embedding = $1::vector, local_embedding_model = $2 WHERE id = $3::uuid`,
      formatVectorLiteral(vector),
      LOCAL_EMBEDDING_MODEL,
      chunk.id,
    );
  }
  return chunk.id;
}

describe("retrieveContext", () => {
  it("prioritizes direct transcript references alongside semantic matches within the selected scope", async ({ skip }) => {
    if (!databaseReady) {
      skip();
      return;
    }
    const sermon = await createReadySource("sermon", "InScope");
    const excluded = await createReadySource("sermon", "OutOfScope");
    const semantic = await createChunkWithVector(sermon, "A semantically similar passage.", unitVectorAtAngle(0));
    const direct = await createChunkWithVector(sermon, "Here in Rev. 10:7, the mystery is finished.", unitVectorAtAngle(Math.PI / 2));
    await createChunkWithVector(sermon, "An unrelated comment on Revelation 10:70.", unitVectorAtAngle(Math.PI / 2));
    await createChunkWithVector(excluded, "Revelation 10:7 is cited here as well.", unitVectorAtAngle(0));

    const chunks = await retrieveContext({
      query: "What does Bro branham say about Revelation 10:7?",
      scriptureReferences: [{ book: "Revelation", chapter: 10, verse: 7 }],
      corpus: "sermon",
      sourceIds: [sermon],
      mode: "local",
      limit: 3,
      maximumDistance: 0.2,
    }, { queryEmbedding: unitVectorAtAngle(0), prismaClient: prisma });
    expect(chunks.map(({ chunkId }) => chunkId)).toEqual([direct, semantic]);
  });

  it("adds the local index to the same passages and ranks each mode using its own vectors", async ({ skip }) => {
    if (!databaseReady) {
      skip();
      return;
    }
    const sourceId = await createReadySource("sermon", "SharedLibrary");
    const localFirst = await createChunkWithVector(sourceId, "Local match", null);
    const cloudFirst = await createChunkWithVector(sourceId, "Cloud match", null);
    const cloudModel = "test-bedrock-model";
    await prisma.$executeRaw`
      UPDATE chunks
      SET embedding = CASE WHEN id = ${cloudFirst}::uuid THEN
        ${formatVectorLiteral(unitVectorAtAngle(0))}::vector
      ELSE ${formatVectorLiteral(unitVectorAtAngle(Math.PI / 2))}::vector END,
      embedding_model = ${cloudModel}
      WHERE source_id = ${sourceId}::uuid
    `;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      return Response.json({ embeddings: input.map((text) =>
        unitVectorAtAngle(text === "Cloud match" ? Math.PI / 2 : 0),
      ) });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const request = { query: "Match", limit: 1, sourceIds: [sourceId] };
      await expect(retrieveContext({ ...request, mode: "local" }, { prismaClient: prisma }))
        .rejects.toThrow("local search index is incomplete");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await embedChunksForSource(sourceId, { mode: "local", prismaClient: prisma }))
        .toMatchObject({ status: "success", embeddedCount: 2 });
      expect(await embedChunksForSource(sourceId, { mode: "local", prismaClient: prisma }))
        .toMatchObject({ status: "success", embeddedCount: 0 });
      const local = await retrieveContext({ ...request, mode: "local" }, { prismaClient: prisma });
      const bedrockSend = vi.fn().mockResolvedValue({
        body: new TextEncoder().encode(JSON.stringify({ embedding: unitVectorAtAngle(0) })),
      });
      const cloud = await retrieveContext({ ...request, mode: "cloud" }, {
        prismaClient: prisma,
        bedrock: { modelId: cloudModel, client: { send: bedrockSend } },
      });
      expect(local[0]).toMatchObject({ chunkId: localFirst, sourceId });
      expect(cloud[0]).toMatchObject({ chunkId: cloudFirst, sourceId });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(bedrockSend).toHaveBeenCalledTimes(1);
      expect(await prisma.chunk.count({ where: { sourceId } })).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns the nearest chunk first for the injected query vector", async ({
    skip,
  }) => {
    if (!databaseReady) {
      skip();
      return;
    }

    const sermonSource = await createReadySource("sermon", "TestSermon");
    const nearChunkId = await createChunkWithVector(
      sermonSource,
      "The nearest sermon passage.",
      unitVectorAtAngle(0),
    );
    await createChunkWithVector(
      sermonSource,
      "A less related sermon passage.",
      unitVectorAtAngle(Math.PI / 3),
    );
    await createChunkWithVector(
      sermonSource,
      "An even less related sermon passage.",
      unitVectorAtAngle(Math.PI / 2),
    );

    const results = await retrieveContext(
      {
        query: "nearest sermon",
        limit: 2,
        // Scope to this source only so pre-existing dev data cannot intrude.
        sourceIds: [sermonSource],
      },
      {
        prismaClient: prisma,
        queryEmbedding: unitVectorAtAngle(0),
      },
    );

    expect(results).toHaveLength(2);
    expect(results[0]?.chunkId).toBe(nearChunkId);
    expect(results[0]?.sourceId).toBe(sermonSource);
    expect(results[0]?.corpus).toBe("sermon");
    expect(results[0]?.title).toBe("TestSermon");
    // Distance should be monotonically non-decreasing across the ranked set.
    expect(results[0]!.distance).toBeLessThanOrEqual(results[1]!.distance);
  });

  it("excludes chunks from sources outside the scoped sourceIds", async ({
    skip,
  }) => {
    if (!databaseReady) {
      skip();
      return;
    }

    // The globally-nearest chunk lives in `sourceA`, but the caller asks only
    // for chunks from `sourceB`. The result must not leak `sourceA`.
    const sourceA = await createReadySource("sermon", "SermonA");
    const sourceB = await createReadySource("sermon", "SermonB");

    await createChunkWithVector(
      sourceA,
      "Globally nearest chunk — excluded by scope.",
      unitVectorAtAngle(0),
    );
    const inScopeChunkId = await createChunkWithVector(
      sourceB,
      "Farther chunk in the scoped source.",
      unitVectorAtAngle(Math.PI / 4),
    );

    const results = await retrieveContext(
      {
        query: "scoped retrieval",
        limit: 5,
        sourceIds: [sourceB],
      },
      {
        prismaClient: prisma,
        queryEmbedding: unitVectorAtAngle(0),
      },
    );

    expect(results).toHaveLength(1);
    expect(results[0]?.chunkId).toBe(inScopeChunkId);
    expect(results[0]?.sourceId).toBe(sourceB);
    expect(results.every((row) => row.sourceId !== sourceA)).toBe(true);
  });

  it("returns [] without throwing when the scope has no embedded chunks", async ({
    skip,
  }) => {
    if (!databaseReady) {
      skip();
      return;
    }

    const emptySource = await createReadySource("sermon", "Empty");
    // Intentionally skip writing an embedding — the source exists, is READY,
    // but has no nearest-neighbour candidate and must not throw.
    await createChunkWithVector(
      emptySource,
      "Chunk without an embedding.",
      null,
    );

    const results = await retrieveContext(
      {
        query: "anything",
        limit: 3,
        sourceIds: [emptySource],
      },
      {
        prismaClient: prisma,
        queryEmbedding: unitVectorAtAngle(0),
      },
    );

    expect(results).toEqual([]);
  });

  it("ignores soft-deleted sources even when passed explicitly", async ({
    skip,
  }) => {
    if (!databaseReady) {
      skip();
      return;
    }

    const deletedSource = await createReadySource("sermon", "Deleted");
    await createChunkWithVector(
      deletedSource,
      "Chunk from a soft-deleted source.",
      unitVectorAtAngle(0),
    );
    await prisma.source.update({
      where: { id: deletedSource },
      data: { deletedAt: new Date() },
    });

    const results = await retrieveContext(
      {
        query: "tombstoned",
        limit: 3,
        sourceIds: [deletedSource],
      },
      {
        prismaClient: prisma,
        queryEmbedding: unitVectorAtAngle(0),
      },
    );

    expect(results).toEqual([]);
  });

  it("respects an explicit corpus filter across sources", async ({ skip }) => {
    if (!databaseReady) {
      skip();
      return;
    }

    const scriptureSource = await createReadySource("scripture", "Genesis");
    const sermonSource = await createReadySource("sermon", "SermonCorpus");

    // Scripture chunk is globally nearest, but we filter to sermons only.
    await createChunkWithVector(
      scriptureSource,
      "Scripture passage that would otherwise win.",
      unitVectorAtAngle(0),
    );
    const sermonChunkId = await createChunkWithVector(
      sermonSource,
      "Sermon passage within the corpus filter.",
      unitVectorAtAngle(Math.PI / 6),
    );

    const results = await retrieveContext(
      {
        query: "doctrine",
        limit: 3,
        corpus: "sermon",
        // Scope to our two fixture sources so the assertion is not polluted by
        // pre-existing dev data in either corpus.
        sourceIds: [scriptureSource, sermonSource],
      },
      {
        prismaClient: prisma,
        queryEmbedding: unitVectorAtAngle(0),
      },
    );

    expect(results).toHaveLength(1);
    expect(results[0]?.chunkId).toBe(sermonChunkId);
    expect(results[0]?.corpus).toBe("sermon");
  });

  it("applies distance and per-source diversity controls", async ({ skip }) => {
    if (!databaseReady) {
      skip();
      return;
    }

    const sourceA = await createReadySource("sermon", "DiversityA");
    const sourceB = await createReadySource("sermon", "DiversityB");
    await createChunkWithVector(
      sourceA,
      "Nearest chunk from source A.",
      unitVectorAtAngle(0),
    );
    await createChunkWithVector(
      sourceA,
      "Second-nearest chunk from source A.",
      unitVectorAtAngle(0.05),
    );
    await createChunkWithVector(
      sourceB,
      "Nearest chunk from source B.",
      unitVectorAtAngle(0.2),
    );
    await createChunkWithVector(
      sourceB,
      "Too distant to survive the cutoff.",
      unitVectorAtAngle(Math.PI / 2),
    );

    const results = await retrieveContext(
      {
        query: "diverse evidence",
        limit: 4,
        sourceIds: [sourceA, sourceB],
        maxChunksPerSource: 1,
        minimumUniqueSources: 2,
        maximumDistance: 0.1,
      },
      {
        prismaClient: prisma,
        queryEmbedding: unitVectorAtAngle(0),
      },
    );

    expect(results).toHaveLength(2);
    expect(new Set(results.map((result) => result.sourceId))).toEqual(
      new Set([sourceA, sourceB]),
    );
    expect(results.every((result) => result.distance <= 0.1)).toBe(true);
  });
});
