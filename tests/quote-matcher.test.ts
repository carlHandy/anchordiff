import { describe, expect, it } from "vitest";
import {
  QUOTE_MAX,
  QUOTE_MIN,
  blockIndexAt,
  buildStream,
  findQuote,
  headingPathFor,
  makeQuote,
  matchHeadingPath,
  selectionOffset,
} from "../src/content/html-anchor";
import { normalizeText } from "../src/shared/text";

const PARAGRAPHS = [
  "Anchors are positions described by the words around them rather than by a number of pixels from the top of the page.",
  "When the window is resized the same words sit at a different scroll offset, so a pixel position is wrong while a quoted passage still identifies the paragraph the reader had reached.",
  "The restore step looks for the quoted passage in the current text and scrolls to it. If the passage is gone it falls back to the heading it sat under.",
  "Repeated text is the hard case. A page may contain the same sentence many times and the surrounding context has to decide between the copies.",
  "Finally the scroll ratio is used when nothing better is available, which is honest about being approximate.",
];

describe("normalizeText", () => {
  it("collapses whitespace and strips zero-width characters", () => {
    expect(normalizeText("  a\u200Bb \n\t c\u00A0d\uFEFF  e\u00ADf ")).toBe("ab c d ef");
  });

  it("folds compatibility forms such as ligatures", () => {
    expect(normalizeText("e\uFB03cient")).toBe("efficient");
  });
});

describe("buildStream / blockIndexAt", () => {
  const stream = buildStream(["alpha", "beta", "gamma"]);

  it("joins blocks with single spaces and records starts", () => {
    expect(stream.text).toBe("alpha beta gamma");
    expect(stream.starts).toEqual([0, 6, 11]);
  });

  it("maps offsets back to blocks", () => {
    expect([0, 4, 5, 6, 10, 11, 15].map((o) => blockIndexAt(stream, o))).toEqual([0, 0, 0, 1, 1, 2, 2]);
  });
});

describe("makeQuote", () => {
  const stream = buildStream(PARAGRAPHS);

  it("produces 80-240 chars on word boundaries with context", () => {
    const q = makeQuote(stream.text, stream.starts[1]!)!;
    expect(q.exact.length).toBeGreaterThanOrEqual(QUOTE_MIN);
    expect(q.exact.length).toBeLessThanOrEqual(QUOTE_MAX);
    expect(q.exact.startsWith("When the window is resized")).toBe(true);
    expect(q.exact).toBe(q.exact.trim());
    expect(stream.text[q.charOffset! + q.exact.length]).toBe(" ");
    expect(q.prefix).toBe(stream.text.slice(q.charOffset! - 32, q.charOffset!));
    expect(q.suffix!.length).toBeLessThanOrEqual(32);
    expect(stream.text.slice(q.charOffset!, q.charOffset! + q.exact.length)).toBe(q.exact);
  });

  it("snaps a mid-word position back to the start of that word", () => {
    const pos = stream.text.indexOf("resized") + 3;
    expect(makeQuote(stream.text, pos)!.exact.startsWith("resized the same words")).toBe(true);
    // One character into a block must not drop the block's first word.
    expect(makeQuote(stream.text, stream.starts[1]! + 1)!.exact.startsWith("When the window")).toBe(true);
  });

  it("still yields a distinctive quote at the very end of the text", () => {
    const q = makeQuote(stream.text, stream.text.length - 5)!;
    expect(q.exact.length).toBeGreaterThanOrEqual(QUOTE_MIN - 12);
    expect(stream.text.endsWith(q.exact)).toBe(true);
  });

  it("handles short and empty text", () => {
    expect(makeQuote("", 0)).toBeNull();
    expect(makeQuote("tiny page", 0)!.exact).toBe("tiny page");
  });
});

describe("findQuote", () => {
  const stream = buildStream(PARAGRAPHS);

  it("finds an exact quote where it was captured", () => {
    const q = makeQuote(stream.text, stream.starts[2]!)!;
    const m = findQuote(stream.text, q)!;
    expect(m.exact).toBe(true);
    expect(blockIndexAt(stream, m.start)).toBe(2);
  });

  it("survives reflow: different whitespace and line breaks, same normalized text", () => {
    const q = makeQuote(stream.text, stream.starts[1]!)!;
    const reflowed = buildStream(PARAGRAPHS.map((p) => normalizeText(p.replace(/ /g, " \n\t ").replace(/e/g, "e\u200B"))));
    const m = findQuote(reflowed.text, q)!;
    expect(m.exact).toBe(true);
    expect(blockIndexAt(reflowed, m.start)).toBe(1);
  });

  it("finds the quote after content is inserted above it", () => {
    const q = makeQuote(stream.text, stream.starts[3]!)!;
    const grown = buildStream(["A newly added introduction paragraph that was not here before.", ...PARAGRAPHS]);
    const m = findQuote(grown.text, q)!;
    expect(m.exact).toBe(true);
    expect(blockIndexAt(grown, m.start)).toBe(4);
  });

  it("uses prefix/suffix to choose between identical passages", () => {
    const repeated = "This warning applies to every release and must be read before upgrading to a new major version of the tool.";
    const blocks = ["Version one notes come first.", repeated, "Version two notes follow here.", repeated, "Version three notes close the page.", repeated];
    const s = buildStream(blocks);
    for (const target of [1, 3, 5]) {
      const q = makeQuote(s.text, s.starts[target]!)!;
      delete q.charOffset; // context alone must be enough
      expect(blockIndexAt(s, findQuote(s.text, q)!.start)).toBe(target);
    }
  });

  it("uses the original offset when context is identical too", () => {
    const line = "The same line of text repeated verbatim with nothing around it to tell the copies apart at all.";
    const s = buildStream([line, line, line, line]);
    const q = makeQuote(s.text, s.starts[2]!)!;
    q.exact = line;
    q.prefix = undefined;
    q.suffix = undefined;
    expect(blockIndexAt(s, findQuote(s.text, q)!.start)).toBe(2);
  });

  it("matches approximately when the passage was lightly edited", () => {
    const q = makeQuote(stream.text, stream.starts[1]!)!;
    const edited = [...PARAGRAPHS];
    edited[1] = edited[1]!.replace("a different scroll offset", "another scroll position entirely");
    const s = buildStream(edited);
    const m = findQuote(s.text, q)!;
    expect(m.exact).toBe(false);
    expect(blockIndexAt(s, m.start)).toBe(1);
  });

  it("returns null when the passage is gone", () => {
    const q = makeQuote(stream.text, stream.starts[1]!)!;
    const s = buildStream([PARAGRAPHS[0]!, "Completely unrelated replacement content about something else.", PARAGRAPHS[4]!]);
    expect(findQuote(s.text, q)).toBeNull();
    expect(findQuote("", q)).toBeNull();
    expect(findQuote(s.text, { exact: "" })).toBeNull();
  });
});

describe("heading paths", () => {
  const headings = [
    { text: "Guide", level: 1 },
    { text: "Install", level: 2 },
    { text: "Examples", level: 3 },
    { text: "Configure", level: 2 },
    { text: "Options", level: 3 },
    { text: "Examples", level: 3 },
  ];

  it("builds an outermost-to-innermost path", () => {
    expect(headingPathFor(headings, 5)).toEqual(["Guide", "Configure", "Examples"]);
    expect(headingPathFor(headings, 2)).toEqual(["Guide", "Install", "Examples"]);
    expect(headingPathFor(headings, 0)).toEqual(["Guide"]);
  });

  it("limits depth to the innermost levels", () => {
    expect(headingPathFor(headings, 5, 2)).toEqual(["Configure", "Examples"]);
  });

  it("disambiguates repeated heading text by ancestors", () => {
    expect(matchHeadingPath(headings, ["Guide", "Configure", "Examples"])).toBe(5);
    expect(matchHeadingPath(headings, ["Guide", "Install", "Examples"])).toBe(2);
  });

  it("still matches when a parent section was renamed", () => {
    expect(matchHeadingPath(headings, ["Guide", "Setup", "Options"])).toBe(4);
  });

  it("returns -1 when the heading is gone", () => {
    expect(matchHeadingPath(headings, ["Guide", "Removed"])).toBe(-1);
    expect(matchHeadingPath(headings, [])).toBe(-1);
  });
});

describe("selectionOffset", () => {
  const text = "Hello world, again";

  it("skips the space a selection starts on or just after", () => {
    // "Hello " before the selection normalizes to 5 characters, as does "Hello" before " world".
    expect(selectionOffset(text, 5)).toBe(6);
    expect(makeQuote(text, selectionOffset(text, 5))!.charOffset).toBe(0); // short text: the quote backs up to stay distinctive
  });

  it("leaves a mid-word offset alone and clamps past the end", () => {
    expect(selectionOffset(text, 8)).toBe(8);
    expect(selectionOffset(text, 99)).toBe(text.length);
  });

  it("makes the quote start at the first selected word", () => {
    const stream = buildStream(PARAGRAPHS);
    const before = "When the window is resized".length; // selection: " the same words sit..."
    const q = makeQuote(stream.text, stream.starts[1]! + selectionOffset(PARAGRAPHS[1]!, before))!;
    expect(q.exact.startsWith("the same words sit")).toBe(true);
  });
});
