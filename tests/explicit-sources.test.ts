import { describe, expect, it } from "vitest";
import { findNamedSermons } from "@/lib/retrieval/explicit-sources";
import {
  findScriptureReferences,
  formatScriptureReference,
  readScriptureVerses,
} from "@/lib/retrieval/scripture-passages";
import { effectiveBibleBookForCatalog } from "@/lib/sources/bible-testament";

describe("explicit Bible references", () => {
  const john = [
    "## John Chapter 3", "15 Earlier verse.", "16 First requested verse.",
    "17 Second requested verse.", "## John Chapter 4", "1 Third requested verse.",
    "2 Later verse.",
  ].join("\n\n");

  it("recognizes ranges, numbered books, abbreviations, and one-chapter shorthand", () => {
    const references = findScriptureReferences("Compare Jn. 3:16–17, 1John 4:8, and Jude 5-7.");
    expect(references.map(formatScriptureReference)).toEqual(["John 3:16-17", "1 John 4:8", "Jude 1:5-7"]);
    expect(effectiveBibleBookForCatalog({
      corpus: "scripture", bibleBook: null, storageKey: "sources/id/62_-_1_John_-_KJV.md",
    })).toBe("1 John");
  });

  it("reads across a chapter boundary and rejects incomplete ranges", () => {
    const [valid, incomplete] = findScriptureReferences("John 3:16-4:1 and John 4:1-3");
    expect(readScriptureVerses(john, valid).map(({ text }) => text))
      .toEqual(["First requested verse.", "Second requested verse.", "Third requested verse."]);
    expect(readScriptureVerses(john, incomplete)).toEqual([]);
  });
});

describe("explicit sermon lookup", () => {
  const sermons = [
    { id: "rapture", storageKey: "sources/id/65-1204-the-rapture.md", sermonCatalogId: null },
    { id: "leadership-a", storageKey: "sources/id/65-1031A_leadership.md", sermonCatalogId: null },
    { id: "leadership-b", storageKey: "sources/id/65-1207-leadership.md", sermonCatalogId: null },
    { id: "faith", storageKey: "sources/id/55-0000-faith.md", sermonCatalogId: null },
  ];

  it("matches named titles and disambiguates a repeated title by catalog code", () => {
    expect(findNamedSermons("What does The Rapture say about the bride?", sermons)).toEqual(["rapture"]);
    expect(findNamedSermons("What did Branham say in Leadership?", sermons)).toEqual(["leadership-a", "leadership-b"]);
    expect(findNamedSermons("Summarize Leadership (65-1031a)", sermons)).toEqual(["leadership-a"]);
    expect(findNamedSermons("How do I grow in faith?", sermons)).toEqual([]);
  });
});
