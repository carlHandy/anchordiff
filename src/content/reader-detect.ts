import type { ContainerKind } from "../shared/types";

/**
 * Containers that in-page reader views are known to render into. Chrome's own
 * Reading mode lives in a browser side panel that extensions cannot see, so
 * "reader" here means reader-style views rendered inside the page's DOM.
 */
const READER_SELECTORS = [
  "#readability-page-1",
  ".moz-reader-content",
  "#reader-content",
  ".reader-content",
  ".reader-article-content",
  ".readability-content",
  "[data-reader-mode]",
  "[data-reader-view]",
  "#readerModeContainer",
];

const MIN_READER_TEXT = 200;

function isVisible(el: Element): boolean {
  return typeof el.checkVisibility === "function" ? el.checkVisibility() : true;
}

export function detectReaderContainer(doc: Document = document): Element | null {
  for (const selector of READER_SELECTORS) {
    const el = doc.querySelector(selector);
    if (el && isVisible(el) && (el.textContent?.trim().length ?? 0) >= MIN_READER_TEXT) return el;
  }
  return null;
}

export interface ArticleContainer {
  el: Element;
  kind: ContainerKind;
  /** Stable-ish identity of the container, compared across visits for diff confidence. */
  sig: string;
  /** Many sibling articles or an explicit feed: counts would be noise. */
  feedLike: boolean;
}

function describe(el: Element, kind: ContainerKind, feedLike: boolean): ArticleContainer {
  return { el, kind, sig: `${kind}:${el.localName}${el.id ? `#${el.id}` : ""}`, feedLike };
}

/** The element whose blocks represent "the document": reader view, article, main, or body. */
export function findArticleContainer(doc: Document = document): ArticleContainer {
  const reader = detectReaderContainer(doc);
  if (reader) return describe(reader, "reader", false);

  const articles = Array.from(doc.querySelectorAll("article")).filter(
    (a) => !a.parentElement?.closest("article") && isVisible(a),
  );
  const feedLike = articles.length >= 5 || !!doc.querySelector("[role='feed']");

  if (!feedLike && articles.length >= 1) {
    const sized = articles.map((el) => ({ el, len: el.textContent?.length ?? 0 }));
    const total = sized.reduce((sum, a) => sum + a.len, 0);
    const largest = sized.reduce((a, b) => (b.len > a.len ? b : a));
    // One dominant article is the document; several comparable ones are a listing.
    if (largest.len >= 200 && largest.len >= total * 0.6) return describe(largest.el, "article", false);
  }

  const main = doc.querySelector("main,[role='main']");
  if (main && isVisible(main)) return describe(main, "main", feedLike);
  return describe(doc.body ?? doc.documentElement, "body", feedLike);
}

/** Resolves once `root` has had no DOM mutations for `quietMs` (but not before `minMs`), or after `maxMs`. */
export function waitForSettle(root: Node, opts: { quietMs?: number; maxMs?: number; minMs?: number } = {}): Promise<void> {
  const quietMs = opts.quietMs ?? 300;
  const maxMs = opts.maxMs ?? 2500;
  const minMs = opts.minMs ?? 0;
  return new Promise((resolve) => {
    const started = performance.now();
    const wait = () => Math.max(quietMs, minMs - (performance.now() - started));
    let quiet: ReturnType<typeof setTimeout>;
    const finish = () => {
      observer.disconnect();
      clearTimeout(quiet);
      clearTimeout(cap);
      resolve();
    };
    const observer = new MutationObserver(() => {
      clearTimeout(quiet);
      quiet = setTimeout(finish, wait());
    });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    quiet = setTimeout(finish, wait());
    const cap = setTimeout(finish, maxMs);
  });
}

/** Waits for a reader container to appear and stop changing. Null if none shows up in time. */
export async function waitForReaderContainer(doc: Document = document, timeoutMs = 2500): Promise<Element | null> {
  const deadline = Date.now() + timeoutMs;
  let el = detectReaderContainer(doc);
  while (!el && Date.now() < deadline) {
    await waitForSettle(doc.documentElement, { quietMs: 150, maxMs: Math.max(150, deadline - Date.now()) });
    el = detectReaderContainer(doc);
  }
  if (el) await waitForSettle(el, { quietMs: 300, maxMs: Math.max(300, deadline - Date.now()) });
  return el;
}
