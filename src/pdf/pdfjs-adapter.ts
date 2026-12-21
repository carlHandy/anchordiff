import { type Attempt, restoreWithGrace } from "../content/grace";
import { buildStream, findQuote, makeQuote, selectionOffset } from "../content/html-anchor";
import { type Scroller, type UserScrollWatcher, findScroller, scrollTopFor } from "../content/scroller";
import type { CaptureResult, Surface } from "../content/surface";
import { clamp01, normalizeText } from "../shared/text";
import type { DiffOutcome, QuoteAnchor, ReadingAnchor, RestoreResult } from "../shared/types";

/**
 * Support for pages that embed Mozilla's pdf.js viewer. Works purely from the
 * viewer's DOM (`.pdfViewer .page[data-page-number]` and its `.textLayer`),
 * which is all an isolated-world content script can reach.
 */
const PAGE_SELECTOR = ".pdfViewer .page[data-page-number]";
const SPAN_SELECTOR = ".textLayer span:not(:has(*))";
const PAGE_WAIT_MS = 10_000;

export function detectPdfJs(doc: Document = document): boolean {
  return !!doc.querySelector(".pdfViewer") && !!doc.querySelector("#viewerContainer, .pdfViewer .page");
}

/** URL of the PDF a pdf.js viewer page is showing (the conventional `?file=` parameter), if discoverable. */
export function pdfJsFileUrl(loc: Location = location): string | null {
  const file = new URLSearchParams(loc.search).get("file");
  if (!file) return /\.pdf$/i.test(loc.pathname) ? loc.href.split("#")[0]! : null;
  try {
    const url = new URL(file, loc.href);
    return url.protocol === "blob:" || url.protocol === "data:" ? null : url.toString();
  } catch {
    return null;
  }
}

interface PageText {
  spans: Element[];
  starts: number[];
  text: string;
}

function readPageText(page: Element): PageText | null {
  const spans: Element[] = [];
  const texts: string[] = [];
  for (const span of page.querySelectorAll(SPAN_SELECTOR)) {
    const t = normalizeText(span.textContent ?? "");
    if (!t) continue;
    spans.push(span);
    texts.push(t);
  }
  if (!spans.length) return null;
  return { spans, ...buildStream(texts) };
}

/** Quote starting `within` characters into span `i`, with that span's box on the page. */
function quoteAt(text: PageText, i: number, within: number, pr: DOMRect): QuoteAnchor | null {
  const quote = makeQuote(text.text, text.starts[i]! + within);
  if (!quote) return null;
  const sr = text.spans[i]!.getBoundingClientRect();
  quote.bboxRatio = {
    x: clamp01((sr.left - pr.left) / pr.width),
    y: clamp01((sr.top - pr.top) / pr.height),
    w: clamp01(sr.width / pr.width),
    h: clamp01(sr.height / pr.height),
  };
  return quote;
}

export class PdfJsSurface implements Surface {
  readonly surface = "pdf_js" as const;
  private readonly aborts = new Set<() => void>();

  constructor(
    private readonly watcher: UserScrollWatcher,
    private readonly doc: Document = document,
  ) {}

  private scroller(): Scroller {
    return findScroller(this.doc.querySelector(".pdfViewer"));
  }

  private pages(): Element[] {
    return Array.from(this.doc.querySelectorAll(PAGE_SELECTOR));
  }

  pageCount(): number {
    return this.pages().length;
  }

  ownsScroll(target: EventTarget | null): boolean {
    const el = this.scroller().el;
    return el ? target === el : target === this.doc || target === this.doc.documentElement;
  }

  dispose(): void {
    for (const abort of [...this.aborts]) abort();
  }

  private onCancel(fn: () => void): () => void {
    const off = this.watcher.subscribe(fn);
    this.aborts.add(fn);
    return () => {
      off();
      this.aborts.delete(fn);
    };
  }

  capture(keep?: ReadingAnchor["location"]): CaptureResult | null {
    const pages = this.pages();
    if (!pages.length) return null; // viewer still loading
    const diffMeta = { supported: false, reason: "no_baseline" } as const;
    if (keep) return { location: keep, diffMeta, pageCount: pages.length };

    const s = this.scroller();
    const top = s.clientTop();
    const max = s.max();
    const location: ReadingAnchor["location"] = {
      viewportRatio: max > 0 ? clamp01(s.top() / max) : 0,
      scrollTopPx: Math.round(s.top()),
      zoom: window.devicePixelRatio,
    };

    // The page under the top edge of the viewport (pages are stacked, so the first whose bottom is below it).
    const page = pages.find((p) => p.getBoundingClientRect().bottom > top + 1);
    if (!page) return { location, diffMeta, pageCount: pages.length };
    const pr = page.getBoundingClientRect();
    location.pageNumber = Number(page.getAttribute("data-page-number")) || undefined;

    const text = readPageText(page);
    const first = text?.spans.findIndex((span) => span.getBoundingClientRect().bottom > top + 1) ?? -1;
    if (text && first >= 0 && pr.width > 0 && pr.height > 0) {
      const quote = quoteAt(text, first, 0, pr);
      if (quote) location.quote = quote;
    } else if (pr.height > 0) {
      // No text layer (scanned or not yet rendered): keep the position on the page as a bare box.
      location.quote = { exact: "", bboxRatio: { x: 0, y: clamp01((top - pr.top) / pr.height), w: 1, h: 0 } };
    }
    return { location, diffMeta, pageCount: pages.length };
  }

  /** The position of the selected text-layer text, or null when none is selected. */
  pin(): ReadingAnchor["location"] | null {
    const selection = this.doc.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (!normalizeText(range.toString())) return null;

    const node = range.startContainer;
    const startEl = node instanceof Element ? node : node.parentElement;
    const page = startEl?.closest(PAGE_SELECTOR) ?? this.pages().find((p) => range.intersectsNode(p));
    const pr = page?.getBoundingClientRect();
    const text = page ? readPageText(page) : null;
    if (!page || !pr || !text || pr.width <= 0 || pr.height <= 0) return null;

    let i = text.spans.findIndex((span) => span.contains(node));
    let within = 0;
    if (i >= 0) {
      const span = text.spans[i]!;
      const spanText = normalizeText(span.textContent ?? "");
      const before = this.doc.createRange();
      before.setStart(span, 0);
      before.setEnd(node, range.startOffset);
      within = selectionOffset(spanText, normalizeText(before.toString()).length);
      // Selected from the end of one span: the first selected word is in the next.
      if (within >= spanText.length && i + 1 < text.spans.length) {
        i++;
        within = 0;
      }
    } else {
      // The selection starts between spans (pdf.js anchors some selections on the layer itself).
      i = text.spans.findIndex((span) => range.intersectsNode(span));
      if (i < 0) return null;
    }
    const quote = quoteAt(text, i, within, pr);
    if (!quote) return null;

    const s = this.scroller();
    const max = s.max();
    const target = scrollTopFor(s, text.spans[i]!.getBoundingClientRect().top, 12);
    const location: ReadingAnchor["location"] = {
      viewportRatio: max > 0 ? clamp01(target / max) : 0,
      scrollTopPx: Math.round(target),
      zoom: window.devicePixelRatio,
      quote,
      pinned: true,
    };
    const pageNumber = Number(page.getAttribute("data-page-number"));
    if (pageNumber) location.pageNumber = pageNumber;
    return location;
  }

  private attempt(anchor: ReadingAnchor): Attempt | null {
    const loc = anchor.location;
    const s = this.scroller();

    if (loc.pageNumber) {
      const page = this.doc.querySelector(`.pdfViewer .page[data-page-number="${loc.pageNumber}"]`);
      const pr = page?.getBoundingClientRect();
      if (page && pr && pr.height > 0) {
        // Text layers render lazily; until this page's is ready, the saved box positions us on it.
        const text = loc.quote?.exact ? readPageText(page) : null;
        const match = text && loc.quote ? findQuote(text.text, loc.quote) : null;
        if (text && match) {
          let i = text.starts.length - 1;
          while (i > 0 && text.starts[i]! > match.start) i--;
          const y = text.spans[i]!.getBoundingClientRect().top;
          return { tier: "pdf_quote_bbox", rank: 1, top: scrollTopFor(s, y, 12), scroller: s, approx: !match.exact };
        }
        const y = pr.top + clamp01(loc.quote?.bboxRatio?.y ?? 0) * pr.height;
        return { tier: "pdf_quote_bbox", rank: 1, top: scrollTopFor(s, y, 12), scroller: s, approx: true };
      }
    }
    if (typeof loc.viewportRatio === "number" && s.max() > 0) {
      return { tier: "viewport_ratio", rank: 5, top: clamp01(loc.viewportRatio) * s.max(), scroller: s, approx: true };
    }
    return null;
  }

  /** pdf.js builds its page list asynchronously; wait for the target page unless the reader scrolls. */
  private waitForPage(pageNumber: number): Promise<boolean> {
    return new Promise((resolve) => {
      const has = () => !!this.doc.querySelector(`.pdfViewer .page[data-page-number="${pageNumber}"]`);
      if (has()) return resolve(true);
      const finish = (ok: boolean) => {
        clearInterval(poll);
        clearTimeout(cap);
        unsubscribe();
        resolve(ok);
      };
      const poll = setInterval(() => has() && finish(true), 200);
      const cap = setTimeout(() => finish(false), PAGE_WAIT_MS);
      const unsubscribe = this.onCancel(() => finish(false));
    });
  }

  async restore(anchor: ReadingAnchor, opts: { grace: boolean }): Promise<RestoreResult> {
    if (anchor.location.pageNumber && opts.grace) await this.waitForPage(anchor.location.pageNumber);

    const { attempt, cancelled } = await restoreWithGrace({
      attempt: () => this.attempt(anchor),
      observeRoot: this.doc.querySelector(".pdfViewer") ?? this.doc.body,
      onUserScroll: (fn) => this.onCancel(fn),
      grace: opts.grace,
    });
    if (!attempt) {
      return {
        restored: false,
        tier: "none",
        badgeText: cancelled ? "Not restored: you scrolled first" : "Saved position not found in this PDF",
      };
    }
    if (attempt.tier === "pdf_quote_bbox") {
      const how = attempt.approx ? "page position" : "page + text match";
      return {
        restored: true,
        tier: attempt.tier,
        badgeText: `Restored to page ${anchor.location.pageNumber} via ${how} (PDF.js)`,
      };
    }
    return { restored: true, tier: "viewport_ratio", badgeText: "Restored via scroll ratio (PDF.js), approximate" };
  }

  diff(): DiffOutcome {
    return {
      available: false,
      reason: "no_baseline",
      detail:
        "No text baseline is kept for PDFs. They are identified by a fingerprint of their bytes, so a changed file is treated as a new document.",
    };
  }
}
