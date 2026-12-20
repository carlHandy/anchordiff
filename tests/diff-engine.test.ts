// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  MAX_BLOCKS,
  buildDigest,
  classifyChange,
  diffDigests,
  extractBlocks,
  inheritVolatile,
  maskNumbers,
  maskedHash,
  summarizeDigest,
} from "../src/content/diff-engine";
import { findArticleContainer } from "../src/content/reader-detect";
import type { DiffSummary, DocDigest } from "../src/shared/types";

const REF = { docKey: "https://example.com/doc", anchorId: "00000000-0000-4000-8000-000000000000" };

const ARTICLE = `
  <nav><ul><li>Home</li><li>Docs</li></ul></nav>
  <article id="post">
    <header><h1>Release notes</h1></header>
    <h2>Install</h2>
    <p>Download the archive and unpack it somewhere on your path before running the installer script.</p>
    <pre><code>curl -O https://example.com/tool.tar.gz
tar xf tool.tar.gz</code></pre>
    <h2>Configure</h2>
    <p>Settings live in a single file. Every option has a default, so an empty file is valid.</p>
    <blockquote><p>Quoted advice from the maintainers about keeping configuration small.</p></blockquote>
    <ul><li>First option, explained in a sentence.</li><li>Second option, explained in a sentence.</li></ul>
  </article>
  <footer><p>Copyright notice that is not part of the article.</p></footer>`;

function digestOfDocument(): DocDigest {
  const container = findArticleContainer(document);
  const { blocks, truncated } = extractBlocks(container.el);
  return buildDigest(blocks, { kind: container.kind, sig: container.sig }, { truncated });
}

function summaryOf(base: DocDigest, cur: DocDigest): DiffSummary {
  const outcome = diffDigests(base, cur, REF);
  if (!outcome.available) throw new Error(`diff unavailable: ${outcome.reason}`);
  return outcome.summary;
}

describe("extractBlocks", () => {
  beforeEach(() => (document.body.innerHTML = ARTICLE));

  it("finds the article and extracts leaf blocks in order", () => {
    const container = findArticleContainer(document);
    expect(container.kind).toBe("article");
    expect(container.sig).toBe("article:article#post");
    const { blocks } = extractBlocks(container.el);
    expect(blocks.map((b) => b.kind)).toEqual([
      "heading", "heading", "paragraph", "code", "heading", "paragraph", "paragraph", "paragraph", "paragraph",
    ]);
    expect(blocks[0]!.level).toBe(1);
    // blockquote and ul are represented by their inner p / li, not counted twice
    expect(blocks.filter((b) => b.el.localName === "blockquote" || b.el.localName === "ul")).toHaveLength(0);
  });

  it("ignores navigation, site footers and hidden content when the whole page is used", () => {
    document.body.innerHTML = `<nav><p>Menu paragraph</p></nav><p>Real paragraph one.</p><p hidden>Hidden text here.</p>
      <div aria-hidden="true"><p>Decorative duplicate.</p></div><p>Real paragraph two.</p><p>Real paragraph three.</p>
      <footer><p>Footer text.</p></footer>`;
    const container = findArticleContainer(document);
    expect(container.kind).toBe("body");
    expect(extractBlocks(container.el).blocks.map((b) => b.text)).toEqual([
      "Real paragraph one.", "Real paragraph two.", "Real paragraph three.",
    ]);
  });

  it("falls back to bare divs when a page has no semantic blocks", () => {
    document.body.innerHTML = `<div><div>${"First block of running text in a plain div. ".repeat(2)}</div>
      <div>${"Second block of running text in a plain div. ".repeat(2)}</div><div>ok</div></div>`;
    expect(extractBlocks(document.body).blocks).toHaveLength(2);
  });
});

describe("diffDigests on real DOM changes", () => {
  let baseline: DocDigest;
  beforeEach(() => {
    document.body.innerHTML = ARTICLE;
    baseline = digestOfDocument();
  });

  it("reports nothing when nothing changed", () => {
    const s = summaryOf(baseline, digestOfDocument());
    expect([s.paragraphsAdded, s.paragraphsRemoved, s.codeBlocksChanged, s.headingsChanged]).toEqual([0, 0, 0, 0]);
    expect(s.confidence).toBe("high");
    expect(s.comparedAgainstAnchorId).toBe(REF.anchorId);
    expect(s.docKey).toBe(REF.docKey);
  });

  it("counts an added paragraph", () => {
    const p = document.createElement("p");
    p.textContent = "A brand new paragraph that was added after the reader left.";
    document.querySelector("article")!.append(p);
    const s = summaryOf(baseline, digestOfDocument());
    expect(s.paragraphsAdded).toBe(1);
    expect(s.paragraphsRemoved).toBe(0);
    expect(s.codeBlocksChanged).toBe(0);
    expect(s.headingsChanged).toBe(0);
    expect(s.confidence).toBe("high");
  });

  it("counts a removed paragraph", () => {
    document.querySelector("article li")!.remove();
    const s = summaryOf(baseline, digestOfDocument());
    expect([s.paragraphsAdded, s.paragraphsRemoved]).toEqual([0, 1]);
  });

  it("counts an edited pre > code block once, and nothing else", () => {
    document.querySelector("pre code")!.textContent = "curl -O https://example.com/tool-2.tar.gz\ntar xf tool-2.tar.gz";
    const s = summaryOf(baseline, digestOfDocument());
    expect(s.codeBlocksChanged).toBe(1);
    expect([s.paragraphsAdded, s.paragraphsRemoved, s.headingsChanged]).toEqual([0, 0, 0]);
  });

  it("treats indentation changes in code as a change, but not trailing whitespace", () => {
    const code = document.querySelector("pre code")!;
    const original = code.textContent!;
    code.textContent = original.replace("\n", "   \n");
    expect(summaryOf(baseline, digestOfDocument()).codeBlocksChanged).toBe(0);
    code.textContent = original.replace("\ntar", "\n    tar");
    expect(summaryOf(baseline, digestOfDocument()).codeBlocksChanged).toBe(1);
  });

  it("counts a renamed heading once", () => {
    document.querySelectorAll("h2")[1]!.textContent = "Configuration";
    const s = summaryOf(baseline, digestOfDocument());
    expect(s.headingsChanged).toBe(1);
    expect(s.paragraphsAdded + s.paragraphsRemoved).toBe(0);
  });

  it("does not count whitespace-only or reordering changes", () => {
    const article = document.querySelector("article")!;
    const first = article.querySelector("p")!;
    first.innerHTML = first.innerHTML.replace(/ /g, " \n   ");
    article.append(first); // moved to the end
    const s = summaryOf(baseline, digestOfDocument());
    expect([s.paragraphsAdded, s.paragraphsRemoved]).toEqual([0, 0]);
  });

  it("changes the stored content hashes when content changes", () => {
    const before = summarizeDigest(baseline);
    document.querySelector("article p")!.textContent = "Rewritten.";
    const after = summarizeDigest(digestOfDocument());
    expect(after.textDigest).not.toBe(before.textDigest);
    expect(after.headingDigest).toBe(before.headingDigest);
  });
});

describe("confidence and honesty", () => {
  const digest = (over: Partial<DocDigest> = {}): DocDigest => ({
    v: 1,
    paragraphs: Array.from({ length: 12 }, (_, i) => `p${i}`),
    headings: ["h0", "h1", "h2"],
    code: ["c0"],
    container: { kind: "article", sig: "article:article#post" },
    ...over,
  });

  it("is high for a stable container with matching headings", () => {
    expect(summaryOf(digest(), digest({ paragraphs: [...digest().paragraphs, "new"] })).confidence).toBe("high");
  });

  it("is medium when the container only partly matches", () => {
    const s = summaryOf(digest(), digest({ container: { kind: "main", sig: "main:main" } }));
    expect(s.confidence).toBe("medium");
    expect(s.notes).toMatch(/container/);
  });

  it("is medium for a whole-page comparison with intact headings", () => {
    const body = { kind: "body", sig: "body:body" } as const;
    expect(summaryOf(digest({ container: body }), digest({ container: body })).confidence).toBe("medium");
  });

  it("is low when nearly everything differs", () => {
    const s = summaryOf(digest(), digest({ paragraphs: Array.from({ length: 12 }, (_, i) => `q${i}`) }));
    expect(s.confidence).toBe("low");
    expect(s.paragraphsAdded).toBe(12);
    expect(s.paragraphsRemoved).toBe(12);
  });

  it("refuses to count a dynamic page instead of reporting noise", () => {
    for (const [a, b] of [[digest({ dynamic: true }), digest()], [digest(), digest({ dynamic: true })]] as const) {
      const outcome = diffDigests(a, b, REF);
      expect(outcome).toMatchObject({ available: false, reason: "dynamic_spa" });
    }
  });

  it("handles duplicate paragraphs as a multiset", () => {
    const s = summaryOf(digest({ paragraphs: ["a", "a", "b"] }), digest({ paragraphs: ["a", "b", "b", "b"] }));
    expect([s.paragraphsAdded, s.paragraphsRemoved]).toEqual([2, 1]);
  });

  it("handles empty documents", () => {
    const empty = digest({ paragraphs: [], headings: [], code: [] });
    const s = summaryOf(empty, empty);
    expect(s.paragraphsAdded + s.paragraphsRemoved + s.codeBlocksChanged + s.headingsChanged).toBe(0);
  });
});

describe("pages that load more as you scroll", () => {
  const ps = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `p${from + i}`);
  const digest = (paragraphs: string[], over: Partial<DocDigest> = {}): DocDigest => ({
    v: 1,
    paragraphs,
    headings: [],
    code: [],
    container: { kind: "article", sig: "article:article" },
    ...over,
  });

  it("does not count text that has not loaded yet as removed", () => {
    const s = summaryOf(digest(ps(0, 60), { grows: true }), digest(ps(0, 12)));
    expect([s.paragraphsAdded, s.paragraphsRemoved]).toEqual([0, 0]);
    expect(s.confidence).toBe("medium");
    expect(s.notes).toMatch(/loads more as you scroll/);
  });

  it("does not count text loaded further than last time as added", () => {
    const s = summaryOf(digest(ps(0, 12)), digest(ps(0, 60), { grows: true }));
    expect([s.paragraphsAdded, s.paragraphsRemoved]).toEqual([0, 0]);
  });

  it("still counts edits inside the part loaded on both visits", () => {
    const current = ps(0, 24);
    current[5] = "edited";
    const s = summaryOf(digest(ps(0, 60), { grows: true }), digest(current));
    expect([s.paragraphsAdded, s.paragraphsRemoved]).toEqual([1, 1]);
  });

  it("counts new items at the top of a list", () => {
    const s = summaryOf(digest(ps(0, 90), { grows: true }), digest(["new1", "new2", ...ps(0, 25)]));
    expect([s.paragraphsAdded, s.paragraphsRemoved]).toEqual([2, 0]);
  });

  it("is high confidence again when everything loaded both times", () => {
    const s = summaryOf(digest(ps(0, 60), { grows: true }), digest(ps(0, 60), { grows: true }));
    expect(s.confidence).toBe("high");
    expect(s.notes).toBeUndefined();
  });

  it("falls back to a plain comparison when nothing is shared", () => {
    const s = summaryOf(digest(ps(0, 12), { grows: true }), digest(ps(100, 112)));
    expect([s.paragraphsAdded, s.paragraphsRemoved]).toEqual([12, 12]);
    expect(s.confidence).toBe("low");
  });

  it("leaves a page without the flag alone", () => {
    const s = summaryOf(digest(ps(0, 60)), digest(ps(0, 12)));
    expect(s.paragraphsRemoved).toBe(48);
  });
});

describe("text a page rewrites on its own", () => {
  const base: DocDigest = {
    v: 1,
    paragraphs: ["a", "b", "c", "clock@10:00"],
    headings: [],
    code: [],
    container: { kind: "article", sig: "article:article" },
  };

  it("forgives the stale counterpart of a paragraph the caller left out", () => {
    const s = summaryOf(base, { ...base, paragraphs: ["a", "b", "c"] });
    expect(s.paragraphsRemoved).toBe(1);
    const forgiven = diffDigests(base, { ...base, paragraphs: ["a", "b", "c"] }, REF, { selfRewritten: 1 });
    expect(forgiven).toMatchObject({ available: true, summary: { paragraphsAdded: 0, paragraphsRemoved: 0 } });
    expect(forgiven.available && forgiven.summary.notes).toMatch(/rewrites on its own/);
  });

  it("still counts a real edit next to it", () => {
    const outcome = diffDigests(base, { ...base, paragraphs: ["a", "b2", "c"] }, REF, { selfRewritten: 1 });
    expect(outcome).toMatchObject({ available: true, summary: { paragraphsAdded: 1, paragraphsRemoved: 1 } });
  });
});

describe("classifyChange", () => {
  const page = Array.from({ length: 20 }, (_, i) => `p${i}`);

  it("sees no change", () => {
    expect(classifyChange(page, [...page]).kind).toBe("none");
  });

  it("calls appended text growth", () => {
    expect(classifyChange(page, [...page, "p20", "p21"])).toMatchObject({ kind: "growth", appeared: ["p20", "p21"], vanished: [] });
  });

  it("calls a spinner giving way to a batch of text growth", () => {
    const next = [...page.slice(0, 19), ...Array.from({ length: 12 }, (_, i) => `q${i}`)];
    expect(classifyChange(page, next).kind).toBe("growth");
  });

  it("calls a few replaced blocks on a rendered page a rewrite", () => {
    const next = [...page];
    next[3] = "clock@10:01";
    expect(classifyChange(page, next)).toMatchObject({ kind: "rewrite", appeared: ["clock@10:01"], vanished: ["p3"] });
  });

  it("does not mistake a re-render or a removal for either", () => {
    expect(classifyChange(["loading", "skeleton"], page).kind).toBe("other");
    expect(classifyChange(page, page.slice(0, 19)).kind).toBe("other");
    expect(classifyChange(page, page.map((h) => `${h}'`)).kind).toBe("other");
  });
});

describe("large documents", () => {
  it("diffs 200,000 paragraphs quickly and exactly", () => {
    const base = Array.from({ length: 200_000 }, (_, i) => `h${i}`);
    const cur = base.slice();
    cur.splice(100_000, 0, "added-1", "added-2");
    cur.splice(5, 1);
    const container = { kind: "article", sig: "article:article" } as const;
    const started = performance.now();
    const outcome = diffDigests(
      { v: 1, paragraphs: base, headings: [], code: [], container },
      { v: 1, paragraphs: cur, headings: [], code: [], container },
      REF,
    );
    expect(performance.now() - started).toBeLessThan(2000);
    expect(outcome).toMatchObject({ available: true, summary: { paragraphsAdded: 2, paragraphsRemoved: 1 } });
  });

  it("extracts a 6,000-block DOM and detects one added paragraph", () => {
    const parts: string[] = [];
    for (let i = 0; i < 6000; i++) {
      parts.push(i % 100 === 0 ? `<h2>Section ${i}</h2>` : `<p>Paragraph number ${i} with enough words to look real.</p>`);
    }
    document.body.innerHTML = `<article>${parts.join("")}</article>`;
    const base = digestOfDocument();
    expect(base.paragraphs.length + base.headings.length).toBe(6000);
    document.querySelector("article")!.insertAdjacentHTML("beforeend", "<p>One more paragraph at the end.</p>");
    const s = summaryOf(base, digestOfDocument());
    expect([s.paragraphsAdded, s.paragraphsRemoved, s.headingsChanged]).toEqual([1, 0, 0]);
  });

  it("caps extraction and says so instead of failing", () => {
    document.body.innerHTML = `<article>${"<p>Short repeated paragraph.</p>".repeat(60)}</article>`;
    const { blocks, truncated } = extractBlocks(document.querySelector("article")!, 50);
    expect(blocks).toHaveLength(50);
    expect(truncated).toBe(true);
    const d = buildDigest(blocks, { kind: "article", sig: "article:article" }, { truncated });
    const s = summaryOf(d, d);
    expect(s.confidence).toBe("medium");
    expect(s.notes).toContain(MAX_BLOCKS.toLocaleString("en"));
  });
});

describe("number masking", () => {
  it("reads the same when only numbers differ", () => {
    expect(maskNumbers("Published 3 hours ago · 1,204 views")).toBe(maskNumbers("Published 11 hours ago · 987 views"));
    expect(maskNumbers("Updated 12:04:59")).toBe(maskNumbers("Updated 9:15:00"));
  });

  it("ignores the plural after a number", () => {
    expect(maskNumbers("1 hour ago, 1 comment")).toBe(maskNumbers("3 hours ago, 12 comments"));
  });

  it("still tells different words apart", () => {
    expect(maskNumbers("3 hours ago")).not.toBe(maskNumbers("3 days ago"));
  });

  it("is kept only for short paragraphs with a number in them", () => {
    expect(maskedHash("Published 3 hours ago")).toBeDefined();
    expect(maskedHash("No numbers in this line")).toBeUndefined();
    expect(maskedHash(`In 2024 ${"a long sentence of prose ".repeat(12)}`)).toBeUndefined();
  });

  it("is stored in the digest by paragraph index", () => {
    const d = buildDigest(
      [
        { kind: "heading", hash: "h", text: "Chapter 1" },
        { kind: "paragraph", hash: "a", text: "Plain prose without figures." },
        { kind: "paragraph", hash: "b", text: "Seen by 1,204 readers" },
      ],
      { kind: "article", sig: "article:article" },
    );
    expect(d.masked).toEqual({ 1: maskedHash("Seen by 1,204 readers") });
    expect(buildDigest([{ kind: "paragraph", hash: "a" }], { kind: "body", sig: "body:body" }).masked).toBeUndefined();
  });
});

describe("inheritVolatile", () => {
  const TEXT: Record<string, string> = {
    a: "First paragraph of ordinary prose that never changes between visits.",
    b: "Second paragraph of ordinary prose that never changes between visits.",
    c: "Third paragraph of ordinary prose that never changes between visits.",
    clock1: "Live now: 4120 readers, updated 10:00:01",
    clock2: "Live now: 4388 readers, updated 10:07:42",
    song1: "Now playing: Blue in Green",
    song2: "Now playing: So What, again",
    stamp1: "Published 3 hours ago · 1,204 views",
    stamp2: "Published 5 hours ago · 1,377 views",
    stamp3: "Published 1 hour ago · 2,010 views",
    words2: "Published by the night desk this morning",
    fresh: "A brand new paragraph the author added where the live line used to be, which is real news for the reader and must be counted.",
  };
  const cur = (...ids: string[]) => ids.map((hash) => ({ hash, text: TEXT[hash]! }));
  const digest = (ids: string[], over: Partial<DocDigest> = {}): DocDigest => {
    const masked: Record<number, string> = {};
    ids.forEach((id, i) => {
      const m = maskedHash(TEXT[id]!);
      if (m) masked[i] = m;
    });
    return { v: 1, paragraphs: ids, headings: [], code: [], container: { kind: "article", sig: "article:article" }, masked, ...over };
  };
  const ref = (id: string, over: object = {}) => ({ hash: id, len: TEXT[id]!.length, masked: maskedHash(TEXT[id]!), ...over });
  const volatile = (r: ReturnType<typeof inheritVolatile>) => [...r.volatile.keys()];

  it("knows nothing without a record", () => {
    const r = inheritVolatile(digest(["a", "b"], { masked: undefined }), cur("a", "c"));
    expect([volatile(r), r.suspects]).toEqual([[], []]);
  });

  it("finds the new text of a volatile paragraph in the same slot", () => {
    const base = digest(["a", "clock1", "b"], { volatile: [ref("clock1")] });
    expect(volatile(inheritVolatile(base, cur("a", "clock2", "b")))).toEqual(["clock2"]);
  });

  it("finds it at the start and the end of the document", () => {
    expect(volatile(inheritVolatile(digest(["clock1", "a", "b"], { volatile: [ref("clock1")] }), cur("clock2", "a", "b")))).toEqual(["clock2"]);
    expect(volatile(inheritVolatile(digest(["a", "b", "clock1"], { volatile: [ref("clock1")] }), cur("a", "b", "clock2")))).toEqual(["clock2"]);
  });

  it("accepts a successor whose words changed when its length is close", () => {
    const base = digest(["a", "song1", "b"], { volatile: [ref("song1")] });
    expect(volatile(inheritVolatile(base, cur("a", "song2", "b")))).toEqual(["song2"]);
  });

  it("does not take a new paragraph that merely stands in the slot", () => {
    const base = digest(["a", "clock1", "b"], { volatile: [ref("clock1")] });
    expect(volatile(inheritVolatile(base, cur("a", "fresh", "b")))).toEqual([]);
    // Not even when the stored element path leads to it.
    expect(volatile(inheritVolatile(digest(["a", "clock1", "b"], { volatile: [ref("clock1", { path: "p" })] }), cur("a", "fresh", "b"), () => 1))).toEqual([]);
  });

  it("does not take text that was already there", () => {
    const base = digest(["a", "clock1", "b"], { volatile: [ref("clock1")] });
    expect(volatile(inheritVolatile(base, cur("a", "b")))).toEqual([]);
  });

  it("prefers the stored element path to the neighbours", () => {
    // Everything around the line was rewritten, so only the path can find it.
    const base = digest(["a", "clock1", "b"], { volatile: [ref("clock1", { path: "#live" })] });
    const now = cur("c", "clock2");
    expect(volatile(inheritVolatile(base, now))).toEqual([]);
    expect(volatile(inheritVolatile(base, now, (path) => (path === "#live" ? 1 : -1)))).toEqual(["clock2"]);
  });

  it("still reads the hash-only form", () => {
    expect(volatile(inheritVolatile(digest(["a", "clock1", "b"], { volatile: ["clock1"] }), cur("a", "clock2", "b")))).toEqual(["clock2"]);
  });

  it("forgets a volatile paragraph that has stopped changing", () => {
    const visit = (idle?: number) => inheritVolatile(digest(["a", "clock1", "b"], { volatile: [ref("clock1", { idle })] }), cur("a", "clock1", "b"));
    expect([...visit().volatile]).toEqual([["clock1", 1]]);
    expect([...visit(1).volatile]).toEqual([["clock1", 2]]);
    expect([...visit(2).volatile]).toEqual([]);
    // A change resets the count.
    const changed = inheritVolatile(digest(["a", "clock1", "b"], { volatile: [ref("clock1", { idle: 2 })] }), cur("a", "clock2", "b"));
    expect([...changed.volatile]).toEqual([["clock2", 0]]);
  });

  it("suspects a paragraph that changed in numbers only, and counts it this once", () => {
    const r = inheritVolatile(digest(["a", "stamp1", "b"]), cur("a", "stamp2", "b"));
    expect([volatile(r), r.suspects]).toEqual([[], ["stamp2"]]);
  });

  it("makes it volatile when it does so again on the next visit", () => {
    const r = inheritVolatile(digest(["a", "stamp2", "b"], { suspects: ["stamp2"] }), cur("a", "stamp3", "b"));
    expect([volatile(r), r.suspects]).toEqual([["stamp3"], []]);
  });

  it("needs both signals", () => {
    // Changed twice, but in words the second time: never numbers-only twice running.
    const words = inheritVolatile(digest(["a", "stamp2", "b"], { suspects: ["stamp2"] }), cur("a", "words2", "b"));
    expect([volatile(words), words.suspects]).toEqual([[], []]);
    // Numbers-only, but only once: a suspect that then stays the same is dropped by the next digest.
    const once = inheritVolatile(digest(["a", "stamp2", "b"], { suspects: ["stamp2"] }), cur("a", "stamp2", "b"));
    expect([volatile(once), once.suspects]).toEqual([[], []]);
  });
});
