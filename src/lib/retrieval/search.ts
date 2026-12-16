/**
 * Scoped search over the global chunk index (Step 12).
 *
 * Master spec refs: §5.3 (retrieval with corpus balancing), §5.1 (scope by source
 * selection), §6.4 query path, §15 #7 (vector-only in v1), §12 #2 (citations).
 *
 * Invariants:
 *  - Always joins `sources` to exclude soft-deleted (`deleted_at IS NOT NULL`) and
 *    non-ready sources. "Non-hidden ready sources" per the step doc == this filter.
 *  - Uses pgvector cosine distance within the selected model's index.
 *  - When neither `sourceIds` nor `corpus` is provided we run a simple quota split
 *    (`k/2` scripture + `k/2` sermon) to mitigate sermon-chunk dominance over
 *    Bible chunks (§5.3). The `other` corpus is intentionally excluded from the
 *    quota path — callers wanting it must pass an explicit `corpus` filter or
 *    `sourceIds`. This is a deliberate v1 simplification noted in the step doc.
 */

import { Prisma, type PrismaClient } from "@prisma/client";
import prisma from "@/lib/prisma";
import type { EmbedTextsBedrockOptions } from "@/lib/embeddings/bedrock";
import { embedForIndex, embeddingIndex, missingEmbedding, type EmbeddingIndex } from "@/lib/embeddings/provider";
import { formatVectorLiteral } from "@/lib/embeddings/pg-vector";
import { getServerEnv } from "@/lib/config";
import type { WorkspaceMode } from "@/lib/workspace-mode";
import {
  deriveSourceTitle,
  extractFilenameFromStorageKey,
} from "@/lib/sources/list-catalog";
import { transcriptReferencePatterns, type ScriptureReference } from "./scripture-passages";

export type RetrievalCorpus = "scripture" | "sermon" | "other";

export type RetrieveContextParams = Readonly<{
  query: string;
  mode?: WorkspaceMode;
  signal?: AbortSignal;
  /** Requested neighbour count `k`. Clamped to `[1, MAX_RETRIEVAL_LIMIT]`. */
  limit: number;
  /**
   * Explicit scope of source ids to search within. When `undefined` or an empty
   * array, retrieval falls back to "all non-hidden ready sources" (see module doc).
   */
  sourceIds?: readonly string[];
  /** Optional corpus filter joined against `sources.corpus`. */
  corpus?: RetrievalCorpus;
  /** Maximum chunks from a single source in the final result. */
  maxChunksPerSource?: number;
  /** Best-effort minimum number of distinct sources in the final result. */
  minimumUniqueSources?: number;
  /** Optional pgvector cosine-distance cutoff (0 = identical, 2 = opposite). */
  maximumDistance?: number | null;
  /** Scripture share used only by the unscoped all-corpora retrieval path. */
  scriptureRatio?: number;
  /** Explicit references from the current turn whose transcript mentions should be prioritized. */
  scriptureReferences?: readonly ScriptureReference[];
}>;

export type RetrievedChunk = {
  chunkId: string;
  content: string;
  metadata: Record<string, unknown>;
  sourceId: string;
  corpus: RetrievalCorpus;
  /** Human-readable title derived from source metadata (matches catalog UI). */
  title: string;
  bibleBook: string | null;
  bibleTranslation: string | null;
  sermonCatalogId: string | null;
  storageKey: string | null;
  filename: string | null;
  /** Raw pgvector cosine distance (0 = identical, larger = less similar). */
  distance: number;
};

export type RetrieveContextDeps = Readonly<{
  prismaClient?: PrismaClient;
  bedrock?: EmbedTextsBedrockOptions;
  /**
   * Inject a pre-computed query embedding to skip the model call (tests, or
   * future re-use when the same query is embedded once per thread turn).
   */
  queryEmbedding?: readonly number[];
}>;

export const MAX_RETRIEVAL_LIMIT = 50;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type RawSearchRow = {
  chunk_id: string;
  content: string;
  metadata: Record<string, unknown> | null;
  source_id: string;
  corpus: string;
  bible_book: string | null;
  bible_translation: string | null;
  sermon_catalog_id: string | null;
  storage_key: string | null;
  /** `numeric`/`double precision` deserializes as either `number` or `string` depending on driver. */
  distance: number | string;
};

function visibleScope(
  scopedSourceIds: readonly string[] | null,
  corpus: RetrievalCorpus | null,
) {
  const sourceIdFilter =
    scopedSourceIds && scopedSourceIds.length > 0
      ? Prisma.sql`AND c.source_id = ANY(ARRAY[${Prisma.join(
          scopedSourceIds.map((id) => Prisma.sql`${id}::uuid`),
        )}])`
      : Prisma.empty;

  // `s.corpus` is a Postgres enum — compare via `::text` to avoid forcing callers
  // to know the Prisma enum type name (`"SourceCorpus"`) and because the value
  // is a plain string coming from our own validated union.
  const corpusFilter = corpus
    ? Prisma.sql`AND s.corpus::text = ${corpus}`
    : Prisma.empty;

  return Prisma.sql`s.deleted_at IS NULL AND s.status = 'READY' ${sourceIdFilter} ${corpusFilter}`;
}

async function runVectorSearch(
  database: PrismaClient,
  index: EmbeddingIndex,
  vectorLiteral: string,
  limit: number,
  scopedSourceIds: readonly string[] | null,
  corpus: RetrievalCorpus | null,
  referencePattern?: string,
): Promise<RetrievedChunk[]> {
  const vector = Prisma.raw(`c.${index.vectorColumn}`);
  const rows = await database.$queryRaw<RawSearchRow[]>(Prisma.sql`
    SELECT
      c.id AS chunk_id,
      c.content,
      c.metadata,
      c.source_id,
      s.corpus::text AS corpus,
      s.bible_book,
      s.bible_translation,
      s.sermon_catalog_id,
      s.storage_key,
      (${vector} <=> ${vectorLiteral}::vector) AS distance
    FROM chunks c
    JOIN sources s ON s.id = c.source_id
    WHERE ${visibleScope(scopedSourceIds, corpus)}
      AND NOT ${missingEmbedding(index)}
      ${referencePattern ? Prisma.sql`AND c.content ~* ${referencePattern}` : Prisma.empty}
    ORDER BY ${vector} <=> ${vectorLiteral}::vector
    LIMIT ${limit}
  `);

  return rows.map(toRetrievedChunk);
}

function toRetrievedChunk(row: RawSearchRow): RetrievedChunk {
  const corpus = row.corpus as RetrievalCorpus;
  const title = deriveSourceTitle({
    bibleBook: row.bible_book,
    bibleTranslation: row.bible_translation,
    sermonCatalogId: row.sermon_catalog_id,
    storageKey: row.storage_key,
    corpus,
  });
  return {
    chunkId: row.chunk_id,
    content: row.content,
    metadata: row.metadata ?? {},
    sourceId: row.source_id,
    corpus,
    title,
    bibleBook: row.bible_book,
    bibleTranslation: row.bible_translation,
    sermonCatalogId: row.sermon_catalog_id,
    storageKey: row.storage_key,
    filename: extractFilenameFromStorageKey(row.storage_key),
    distance: typeof row.distance === "string" ? Number(row.distance) : row.distance,
  };
}

function normalizeSourceIds(
  rawSourceIds: readonly string[] | undefined,
): string[] | null {
  if (!rawSourceIds || rawSourceIds.length === 0) {
    return null;
  }
  const validIds: string[] = [];
  for (const candidate of rawSourceIds) {
    const trimmed = candidate.trim();
    if (UUID_REGEX.test(trimmed)) {
      validIds.push(trimmed);
    }
  }
  // If the caller passed ids but none survived validation, treat as empty scope
  // (no results) rather than silently widening to "all sources".
  return validIds;
}

function logTopSources(
  rows: readonly RetrievedChunk[],
  context: { scoped: boolean; corpus: RetrievalCorpus | null },
): void {
  // Debug-level so prod log volume stays low; JSON line for easy grep/parse.
  const line = JSON.stringify({
    level: "debug",
    event: "retrieval_result",
    hitCount: rows.length,
    topSourceIds: rows.slice(0, 5).map((row) => row.sourceId),
    scoped: context.scoped,
    corpus: context.corpus,
  });
  console.debug(line);
}

/**
 * Embed `query` (unless `queryEmbedding` is injected), run scoped vector search,
 * and return ranked chunks with citation-ready display fields.
 *
 * Returns `[]` — never throws — when there are no matches, when the validated
 * `sourceIds` scope is empty after filtering, or when the query is blank.
 */
export async function retrieveContext(
  params: RetrieveContextParams,
  deps: RetrieveContextDeps = {},
): Promise<RetrievedChunk[]> {
  const database = deps.prismaClient ?? prisma;
  const trimmedQuery = params.query.trim();
  if (!trimmedQuery) {
    return [];
  }

  const limit = clampLimit(params.limit);
  const scopedSourceIds = normalizeSourceIds(params.sourceIds);
  // Caller passed non-null `sourceIds`, but after validation the set is empty:
  // honour the scope literally (zero sources → zero results).
  if (scopedSourceIds !== null && scopedSourceIds.length === 0) {
    logTopSources([], { scoped: true, corpus: params.corpus ?? null });
    return [];
  }

  const mode = params.mode ?? getServerEnv().workspaceMode;
  const index = embeddingIndex(mode, deps.bedrock);
  const hasExplicitScope = scopedSourceIds !== null || Boolean(params.corpus);
  if (!deps.queryEmbedding) {
    const [status] = await database.$queryRaw<{ missing: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM chunks c JOIN sources s ON s.id = c.source_id
        WHERE ${visibleScope(scopedSourceIds, params.corpus ?? null)}
          ${hasExplicitScope ? Prisma.empty : Prisma.sql`AND s.corpus IN ('scripture', 'sermon')`}
          AND ${missingEmbedding(index)}
      ) AS missing
    `;
    if (status.missing) {
      throw new Error(`The ${mode} search index is incomplete for these sources. Run npm run embeddings:backfill -- ${mode} and try again.`);
    }
  }

  const queryVector = deps.queryEmbedding ?? (await embedForIndex(mode, [trimmedQuery], {
    kind: "query",
    bedrock: deps.bedrock,
    signal: params.signal,
  }))[0]!;
  const vectorLiteral = formatVectorLiteral(queryVector);
  const referencePattern = transcriptReferencePatterns(params.scriptureReferences ?? []).join("|");
  const matchesPromise = referencePattern && (!params.corpus || params.corpus === "sermon")
    ? runVectorSearch(database, index, vectorLiteral, MAX_RETRIEVAL_LIMIT, scopedSourceIds, "sermon", referencePattern)
    : Promise.resolve([]);
  const referenceLimit = Math.min(5, Math.ceil(limit / 3));

  if (hasExplicitScope) {
    const [candidates, matches] = await Promise.all([
      runVectorSearch(database, index, vectorLiteral, MAX_RETRIEVAL_LIMIT, scopedSourceIds, params.corpus ?? null),
      matchesPromise,
    ]);
    const preferred = selectReferenceMatches(matches, referenceLimit);
    const rows = selectDiversifiedCandidates(mergeCandidates(preferred, candidates), {
      limit,
      maxChunksPerSource: params.maxChunksPerSource,
      minimumUniqueSources: params.minimumUniqueSources,
      maximumDistance: params.maximumDistance,
      preferredChunkIds: new Set(preferred.map(({ chunkId }) => chunkId)),
    });
    logTopSources(rows, {
      scoped: scopedSourceIds !== null,
      corpus: params.corpus ?? null,
    });
    return rows;
  }

  // No scope + no corpus → quota split to avoid one corpus dominating top-k.
  // Over-fetch each corpus up to `limit` so we can top-up if one side is sparse.
  const scriptureRatio = clampRatio(params.scriptureRatio ?? 1 / 3);
  const scriptureQuota = Math.round(limit * scriptureRatio);
  const sermonQuota = limit - scriptureQuota;
  const [scriptureRows, sermonRows, matches] = await Promise.all([
    runVectorSearch(
      database,
      index,
      vectorLiteral,
      MAX_RETRIEVAL_LIMIT,
      null,
      "scripture",
    ),
    runVectorSearch(
      database,
      index,
      vectorLiteral,
      MAX_RETRIEVAL_LIMIT,
      null,
      "sermon",
    ),
    matchesPromise,
  ]);
  const preferred = selectReferenceMatches(matches, referenceLimit);
  const sermonCandidates = mergeCandidates(preferred, sermonRows);
  const preferredChunkIds = new Set(preferred.map(({ chunkId }) => chunkId));

  const requestedUniqueSources = Math.max(
    1,
    Math.floor(params.minimumUniqueSources ?? 1),
  );
  const scriptureUniqueTarget = Math.min(
    scriptureQuota,
    Math.round(requestedUniqueSources * scriptureRatio),
  );
  const sermonUniqueTarget = Math.min(
    sermonQuota,
    requestedUniqueSources - scriptureUniqueTarget,
  );
  const selectionOptions = {
    maxChunksPerSource: params.maxChunksPerSource,
    maximumDistance: params.maximumDistance,
  };
  const selectedScripture = selectDiversifiedCandidates(scriptureRows, {
    ...selectionOptions,
    limit: scriptureQuota,
    minimumUniqueSources: scriptureUniqueTarget,
  });
  const selectedSermons = selectDiversifiedCandidates(sermonCandidates, {
    ...selectionOptions,
    limit: sermonQuota,
    minimumUniqueSources: sermonUniqueTarget,
    preferredChunkIds,
  });
  const merged: RetrievedChunk[] = [
    ...selectedScripture,
    ...selectedSermons,
  ];
  // Top up with the leftover rows when one corpus returned fewer than its quota
  // (e.g., scripture not yet indexed). Ordering by distance keeps the best-first
  // contract regardless of which side contributed the filler.
  if (merged.length < limit) {
    topUpSelection(
      merged,
      [...scriptureRows, ...sermonCandidates],
      limit,
      params.maxChunksPerSource,
      params.maximumDistance,
      preferredChunkIds,
    );
  }
  merged.sort(byPriority(preferredChunkIds));
  const finalRows = merged.slice(0, limit);
  logTopSources(finalRows, { scoped: false, corpus: null });
  return finalRows;
}

function byAscendingDistance(
  left: RetrievedChunk,
  right: RetrievedChunk,
): number {
  return left.distance - right.distance;
}

function byPriority(preferred?: ReadonlySet<string>) {
  return (left: RetrievedChunk, right: RetrievedChunk) =>
    Number(preferred?.has(right.chunkId) ?? false) -
    Number(preferred?.has(left.chunkId) ?? false) ||
    byAscendingDistance(left, right);
}

function selectReferenceMatches(matches: readonly RetrievedChunk[], limit: number) {
  return selectDiversifiedCandidates(matches, { limit, maxChunksPerSource: 1 });
}

function mergeCandidates(preferred: readonly RetrievedChunk[], candidates: readonly RetrievedChunk[]) {
  const preferredIds = new Set(preferred.map(({ chunkId }) => chunkId));
  return [...preferred, ...candidates.filter(({ chunkId }) => !preferredIds.has(chunkId))];
}

function clampLimit(rawLimit: number): number {
  if (!Number.isFinite(rawLimit)) {
    return 1;
  }
  const rounded = Math.floor(rawLimit);
  if (rounded < 1) {
    return 1;
  }
  if (rounded > MAX_RETRIEVAL_LIMIT) {
    return MAX_RETRIEVAL_LIMIT;
  }
  return rounded;
}

type CandidateSelectionOptions = Readonly<{
  limit: number;
  maxChunksPerSource?: number;
  minimumUniqueSources?: number;
  maximumDistance?: number | null;
  preferredChunkIds?: ReadonlySet<string>;
}>;

function selectDiversifiedCandidates(
  candidates: readonly RetrievedChunk[],
  options: CandidateSelectionOptions,
): RetrievedChunk[] {
  if (!Number.isFinite(options.limit) || options.limit <= 0) {
    return [];
  }
  const limit = clampLimit(options.limit);
  const maxChunksPerSource = Math.max(
    1,
    Math.floor(options.maxChunksPerSource ?? limit),
  );
  const minimumUniqueSources = Math.min(
    limit,
    Math.max(0, Math.floor(options.minimumUniqueSources ?? 1)),
  );
  const filtered = candidates
    .filter(
      (candidate) =>
        options.preferredChunkIds?.has(candidate.chunkId) ||
        options.maximumDistance == null ||
        candidate.distance <= options.maximumDistance,
    )
    .sort(byPriority(options.preferredChunkIds));

  const selected: RetrievedChunk[] = [];
  const selectedChunkIds = new Set<string>();
  const sourceCounts = new Map<string, number>();

  // First reserve the nearest chunk from distinct sources. This makes the
  // minimum a best-effort diversity target without fabricating weak matches.
  for (const candidate of filtered) {
    if (sourceCounts.size >= minimumUniqueSources || selected.length >= limit) {
      break;
    }
    if (sourceCounts.has(candidate.sourceId)) {
      continue;
    }
    selected.push(candidate);
    selectedChunkIds.add(candidate.chunkId);
    sourceCounts.set(candidate.sourceId, 1);
  }

  for (const candidate of filtered) {
    if (selected.length >= limit) {
      break;
    }
    if (selectedChunkIds.has(candidate.chunkId)) {
      continue;
    }
    const sourceCount = sourceCounts.get(candidate.sourceId) ?? 0;
    if (sourceCount >= maxChunksPerSource) {
      continue;
    }
    selected.push(candidate);
    selectedChunkIds.add(candidate.chunkId);
    sourceCounts.set(candidate.sourceId, sourceCount + 1);
  }
  return selected.sort(byPriority(options.preferredChunkIds));
}

function topUpSelection(
  selected: RetrievedChunk[],
  candidates: readonly RetrievedChunk[],
  limit: number,
  rawMaxChunksPerSource: number | undefined,
  maximumDistance: number | null | undefined,
  preferredChunkIds: ReadonlySet<string>,
): void {
  const maxChunksPerSource = Math.max(
    1,
    Math.floor(rawMaxChunksPerSource ?? limit),
  );
  const selectedChunkIds = new Set(selected.map((chunk) => chunk.chunkId));
  const sourceCounts = new Map<string, number>();
  for (const chunk of selected) {
    sourceCounts.set(chunk.sourceId, (sourceCounts.get(chunk.sourceId) ?? 0) + 1);
  }
  for (const candidate of [...candidates].sort(byPriority(preferredChunkIds))) {
    if (selected.length >= limit) {
      break;
    }
    if (
      selectedChunkIds.has(candidate.chunkId) ||
      (maximumDistance != null && candidate.distance > maximumDistance && !preferredChunkIds.has(candidate.chunkId))
    ) {
      continue;
    }
    const sourceCount = sourceCounts.get(candidate.sourceId) ?? 0;
    if (sourceCount >= maxChunksPerSource) {
      continue;
    }
    selected.push(candidate);
    selectedChunkIds.add(candidate.chunkId);
    sourceCounts.set(candidate.sourceId, sourceCount + 1);
  }
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value)) {
    return 1 / 3;
  }
  return Math.min(1, Math.max(0, value));
}
