import type { CaptureResult, Surface } from "../content/surface";
import type { DiffOutcome, ReadingAnchor, RestoreResult } from "../shared/types";

/**
 * Chrome's built-in PDF viewer. The document is rendered by a sandboxed
 * plugin: a content script sees only a wrapper page, with no text, no scroll
 * position and no current page. All that can honestly be recorded is a page
 * hint taken from the URL (`#page=N`) or typed in by the reader, and
 * restoring means reloading the PDF with that hint in its URL. Diffing is not
 * possible and is always reported as such.
 */
export function isNativePdf(doc: Document = document): boolean {
  return doc.contentType === "application/pdf";
}

function hashParams(hash: string): URLSearchParams {
  return new URLSearchParams(hash.replace(/^#/, ""));
}

/** Page number from a PDF open-parameter fragment (`#page=12`, `#zoom=80&page=12`). */
export function pageFromHash(hash: string): number | undefined {
  const page = Number(hashParams(hash).get("page"));
  return Number.isInteger(page) && page >= 1 ? page : undefined;
}

export function destFromHash(hash: string): string | undefined {
  return hashParams(hash).get("nameddest") ?? undefined;
}

export class NativePdfSurface implements Surface {
  readonly surface = "pdf_native" as const;
  /** Page the reader entered in the side panel, if any. */
  manualPage: number | undefined;

  capture(keep?: ReadingAnchor["location"]): CaptureResult {
    const pageNumber = this.manualPage ?? pageFromHash(location.hash) ?? keep?.pageNumber;
    const pdfDest = destFromHash(location.hash) ?? keep?.pdfDest;
    const loc: ReadingAnchor["location"] = {};
    if (pageNumber) loc.pageNumber = pageNumber;
    if (pdfDest) loc.pdfDest = pdfDest;
    return { location: loc, diffMeta: { supported: false, reason: "sandboxed_pdf" } };
  }

  /** Records a page typed in by the reader and reflects it in the URL, so a reload opens there too. */
  setPage(page: number): void {
    this.manualPage = page;
    const url = new URL(location.href);
    url.hash = `page=${page}`;
    history.replaceState(history.state, "", url);
  }

  async restore(anchor: ReadingAnchor, opts: { grace: boolean }): Promise<RestoreResult> {
    const page = anchor.location.pageNumber;
    if (!page) {
      return { restored: false, tier: "none", badgeText: "No page saved for this PDF (built-in viewer hides position)" };
    }
    // `grace: false` is an explicit "go to saved position": the reader may have moved since load, so reload anyway.
    if (pageFromHash(location.hash) === page && opts.grace) {
      return { restored: true, tier: "pdf_page_hint", badgeText: `Opened at saved page ${page} via page hint (built-in PDF)` };
    }
    // The viewer reads `#page=N` only while loading: changing the fragment afterwards does
    // nothing. So put the fragment in place and reload. The next load takes the branch above.
    const url = new URL(location.href);
    url.hash = `page=${page}`;
    location.replace(url.toString());
    location.reload();
    return { restored: false, tier: "none", badgeText: `Reloading at saved page ${page}…` };
  }

  diff(): DiffOutcome {
    return {
      available: false,
      reason: "sandboxed_pdf",
      detail: "Chrome's built-in PDF viewer does not expose document text to extensions.",
    };
  }

  ownsScroll(): boolean {
    return false;
  }

  dispose(): void {}
}
