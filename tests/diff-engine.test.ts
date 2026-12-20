// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_BLOCKS, buildDigest, diffDigests, extractBlocks, summarizeDigest } from "../src/content/diff-engine";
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
