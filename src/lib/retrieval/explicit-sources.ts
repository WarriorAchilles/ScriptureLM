import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { extractText } from "@/lib/ingest/extract-text";
import { getObjectBuffer } from "@/lib/storage";
import { effectiveBibleBookForCatalog } from "@/lib/sources/bible-testament";
import { extractFilenameFromStorageKey } from "@/lib/sources/list-catalog";
import type { RetrievalCorpus } from "./search";
import {
  findScriptureReferences,
  formatScriptureReference,
  readScriptureVerses,
} from "./scripture-passages";

const sourceFields = {
  id: true,
  corpus: true,
  type: true,
  storageKey: true,
  bibleBook: true,
  bibleTranslation: true,
  sermonCatalogId: true,
} satisfies Prisma.SourceSelect;
type Source = Prisma.SourceGetPayload<{ select: typeof sourceFields }>;
type SourceScope = { sourceIds?: readonly string[]; corpus?: RetrievalCorpus };
export type ExactPassage = Readonly<{
  heading: string;
  verses: string[];
}>;

const sermonCode = /\b\d{2}-\d{4}[a-z]?\b/i;
const sermonCodePrefix = /^(\d{2}-\d{4}[a-z]?)(?=$|[-_\s.])[-_\s]*/i;

function normalizeTitle(value: string): string {
  return value.toLowerCase().replace(/['’]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function sermonFilenameTitle(storageKey: string | null): string | null {
  const basename = storageKey?.split("/").pop();
  return extractFilenameFromStorageKey(basename?.replace(sermonCodePrefix, "") ?? null);
}

export function findNamedSermons(
  question: string,
  sources: readonly Pick<Source, "id" | "sermonCatalogId" | "storageKey">[],
): string[] {
  const codes = new Set([...question.matchAll(new RegExp(sermonCode, "gi"))].map(([code]) => code.toUpperCase()));
  if (codes.size) {
    return sources.filter((source) => {
      const filenameCode = source.storageKey?.split("/").pop()?.match(sermonCodePrefix)?.[1];
      return [source.sermonCatalogId, filenameCode].some((code) => code && codes.has(code.toUpperCase()));
    }).map(({ id }) => id);
  }

  const normalized = normalizeTitle(question);
  const quoted = new Set(
    [...question.matchAll(/"([^"]+)"|“([^”]+)”|(?:^|\s)'([^']+)'(?=\W|$)/g)]
      .map((match) => normalizeTitle(match[1] ?? match[2] ?? match[3])),
  );
  const padded = " " + normalized + " ";
  const matches = sources.flatMap((source) => {
    const title = normalizeTitle(sermonFilenameTitle(source.storageKey) ?? "");
    if (!title || !padded.includes(" " + title + " ")) return [];

    const namedByQuestion = new RegExp(
      "(?:^| )(?:sermon|message|summari[sz]e|what (?:does|is)|tell me about) (?:called |titled |the sermon |the message )?" +
      title + "(?:$| (?:say|teach|about|by|from)\\b)",
    ).test(normalized);
    const namedAsSource = new RegExp("(?:say|said|teach|taught|preached)(?: .*?)? (?:in|from) " + title + "(?:$| )")
      .test(normalized);
    const words = title.split(" ").length;
    if (title === normalized || quoted.has(title) || namedByQuestion || namedAsSource || words >= 4 ||
      (words >= 2 && ["in", "from", "of"].some((cue) => padded.includes(" " + cue + " " + title + " ")))) {
      return [{ id: source.id, title }];
    }
    return [];
  });
  // A full title can contain another title (e.g. "The Rapture" inside a longer title).
  return matches.filter(({ title }) => !matches.some((other) =>
    other.title !== title && (" " + other.title + " ").includes(" " + title + " "),
  )).map(({ id }) => id);
}

function translationFor(source: Source): string | null {
  const translation = source.bibleTranslation?.trim();
  if (translation) return translation;
  const filename = extractFilenameFromStorageKey(source.storageKey);
  return filename && /\bKJV\b/i.test(filename) ? "KJV" : null;
}

export async function resolveExplicitSources(question: string, scope: SourceScope) {
  const references = findScriptureReferences(question);
  const corpora: RetrievalCorpus[] = references.length
    ? ["scripture", "sermon"]
    : ["sermon"];
  const sources = await prisma.source.findMany({
    where: {
      deletedAt: null,
      status: "READY",
      corpus: { in: scope.corpus ? corpora.filter((corpus) => corpus === scope.corpus) : corpora },
      ...(scope.sourceIds ? { id: { in: [...scope.sourceIds] } } : {}),
    },
    select: sourceFields,
    orderBy: { id: "asc" },
  });
  const sermonSourceIds = findNamedSermons(question, sources.filter(({ corpus }) => corpus === "sermon"));
  const books = sources.filter(({ corpus }) => corpus === "scripture");
  // Favor the catalog's default KJV wherever the chosen scope contains it.
  books.sort((left, right) =>
    Number(translationFor(right)?.toUpperCase() === "KJV") -
    Number(translationFor(left)?.toUpperCase() === "KJV"),
  );
  const sourceTexts = new Map<string, Promise<string>>();

  const resolved = await Promise.all(references.map(async (reference) => {
    const heading = formatScriptureReference(reference);
    const candidates = books.filter((source) => effectiveBibleBookForCatalog(source) === reference.book);
    for (const source of candidates) {
      if (!source.storageKey) continue;
      let text = sourceTexts.get(source.id);
      if (!text) {
        text = getObjectBuffer(source.storageKey).then((buffer) => extractText(source.type, buffer));
        sourceTexts.set(source.id, text);
      }
      try {
        const verses = readScriptureVerses(await text, reference);
        if (!verses.length) continue;
        const translation = translationFor(source);
        return {
          passage: {
            heading: translation ? heading + " (" + translation + ")" : heading,
            verses: verses.map(({ chapter, verse, text }) =>
              (reference.endChapter === undefined ? verse : chapter + ":" + verse) + " " + text),
          },
        };
      } catch (error) {
        console.warn("Could not read scripture source", source.id, error);
      }
    }
    return { unavailable: heading };
  }));

  return {
    references,
    passages: resolved.flatMap(({ passage }) => passage ? [passage] : []),
    unavailable: resolved.flatMap(({ unavailable }) => unavailable ? [unavailable] : []),
    sermonSourceIds,
  };
}
