import { bibleBookNames } from "@/lib/sources/bible-testament";

export type ScriptureReference = Readonly<{
  book: string;
  chapter: number;
  verse?: number;
  endChapter?: number;
  endVerse?: number;
}>;

type Verse = Readonly<{ chapter: number; verse: number; text: string }>;

const bookNames = bibleBookNames();
const bookPattern = [...bookNames.keys()]
  .sort((left, right) => right.length - left.length)
  .map((name) => name.replace(/^(\d) /, "$1\\s*").replaceAll(" ", "\\s+"))
  .join("|");
const referencePattern = new RegExp(
  "\\b(" + bookPattern + ")\\.?\\s*(?:(chapter)\\s+)?(\\d+)" +
  "(?:(?:\\s*:\\s*|\\s+verses?\\s+)(\\d+)(?:\\s*[-–—]\\s*(?:(\\d+)\\s*:\\s*)?(\\d+))?|\\s*[-–—]\\s*(\\d+))?\\b",
  "gi",
);
const singleChapterBooks = new Set(["Obadiah", "Philemon", "2 John", "3 John", "Jude"]);

export function isDirectScriptureLookup(question: string): boolean {
  const remainder = question.replace(referencePattern, "@").trim();
  const lookup = /^(?:what (?:does|do) |(?:(?:please|can you|could you) )?(?:quote|read|show me|give me|look up) )?@(?:\s*(?:,|;|and|&)\s*@)*(?:\s+say)?(?:\s*(?:\(?KJV\)?|in the KJV))?[.?!]?$/i;
  return lookup.test(remainder);
}

/** PostgreSQL patterns for citations written out in a transcript. */
export function transcriptReferencePatterns(references: readonly ScriptureReference[]): string[] {
  return references.map(({ book, chapter, verse }) => {
    const aliases = [...bookNames].filter(([, canonical]) => canonical === book).map(([name]) =>
      name.replace(/^(\d) /, "$1\\s*").replaceAll(" ", "\\s+"),
    );
    const bookAndChapter = "\\m(?:" + aliases.join("|") + ")\\.?\\s*(?:chapter\\s+)?" + chapter;
    if (verse === undefined) return bookAndChapter + "\\M";
    return bookAndChapter + "(?:\\s*[:.]\\s*|\\s+verses?\\s+)" + verse + "\\M";
  });
}

export function findScriptureReferences(question: string): ScriptureReference[] {
  const references = new Map<string, ScriptureReference>();
  for (const [, name, chapterWord, chapter, verse, endChapter, endVerse, endWithoutVerse] of question.matchAll(referencePattern)) {
    const key = name.toLowerCase().replace(/^(\d)\s*/, "$1 ").replace(/\s+/g, " ");
    const book = bookNames.get(key)!;
    const usesVerseShorthand = singleChapterBooks.has(book) && !chapterWord && verse === undefined;
    const reference: ScriptureReference = {
      book,
      chapter: usesVerseShorthand ? 1 : Number(chapter),
      verse: usesVerseShorthand ? Number(chapter) : verse ? Number(verse) : undefined,
      endChapter: endChapter || (!usesVerseShorthand && endWithoutVerse)
        ? Number(endChapter ?? endWithoutVerse)
        : undefined,
      endVerse: endVerse || (usesVerseShorthand && endWithoutVerse)
        ? Number(endVerse ?? endWithoutVerse)
        : undefined,
    };
    references.set(formatScriptureReference(reference), reference);
  }
  return [...references.values()];
}

export function formatScriptureReference(reference: ScriptureReference): string {
  const { book, chapter, verse, endChapter, endVerse } = reference;
  const start = verse === undefined ? String(chapter) : [chapter, verse].join(":");
  const end = endChapter === undefined ? endVerse : endVerse === undefined ? endChapter : [endChapter, endVerse].join(":");
  return book + " " + start + (end === undefined ? "" : "-" + end);
}

// The catalog's Bibles store each chapter under a heading and each verse in a numbered paragraph.
export function readScriptureVerses(text: string, reference: ScriptureReference): Verse[] {
  const chapters = new Map<number, Verse[]>();
  const chapterHeading = /^(?:#{1,6}[ \t]+)?(?:.*[ \t])?Chapter[ \t]+(\d+)[ \t]*#*[ \t]*$/i;
  const verseLine = /^(\d{1,3})\.?[ \t]+(.+)$/;
  let verses: Verse[] | undefined;
  let chapter = 0;
  if (singleChapterBooks.has(reference.book)) {
    chapter = 1;
    verses = [];
    chapters.set(chapter, verses);
  }
  for (const paragraph of text.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n+/)) {
    const lines = paragraph.trim().split("\n");
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index].trim();
      const heading = line.match(chapterHeading);
      if (heading) {
        chapter = Number(heading[1]);
        verses = [];
        chapters.set(chapter, verses);
        continue;
      }
      const verse = line.match(verseLine);
      if (!verse || !verses) continue;
      const body = [verse[2]];
      while (index + 1 < lines.length && !verseLine.test(lines[index + 1].trim()) &&
        !chapterHeading.test(lines[index + 1].trim()) && !lines[index + 1].startsWith("#")) {
        body.push(lines[++index].trim());
      }
      verses.push({ chapter, verse: Number(verse[1]), text: body.join(" ") });
    }
  }

  const lastChapter = reference.endChapter ?? reference.chapter;
  const passage: Verse[] = [];
  for (let number = reference.chapter; number <= lastChapter; number++) {
    const chapterVerses = chapters.get(number);
    if (!chapterVerses?.length) return [];
    const first = number === reference.chapter ? (reference.verse ?? 1) : 1;
    const last = number === lastChapter
      ? (reference.endVerse ?? reference.verse ?? chapterVerses.at(-1)!.verse)
      : chapterVerses.at(-1)!.verse;
    const included = chapterVerses.filter(({ verse }) => verse >= first && verse <= last);
    if (!included.length || included.length !== last - first + 1 ||
      included.some(({ verse }, index) => verse !== first + index)) return [];
    passage.push(...included);
  }
  return passage;
}
