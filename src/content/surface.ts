import type { DiffOutcome, DocDigest, ReadingAnchor, RestoreResult, SurfaceKind } from "../shared/types";

export interface CaptureResult {
  location: ReadingAnchor["location"];
  diffMeta: NonNullable<ReadingAnchor["diffMeta"]>;
  digest?: DocDigest;
  contentHash?: string;
  pageCount?: number;
}

/** What the content script needs from a document kind (HTML/reader, pdf.js, built-in PDF). */
export interface Surface {
  readonly surface: SurfaceKind;
  /**
   * Snapshot of the current position and content. `keep` reuses a previous
   * location (the reader has not moved since it was restored) while still
   * refreshing the diff baseline. Null means "do not save right now".
   */
  capture(keep?: ReadingAnchor["location"]): CaptureResult | null;
  /**
   * For surfaces that can read the selection: the position of the selected text, or null when
   * nothing usable is selected.
   */
  pin?(): ReadingAnchor["location"] | null;
  restore(anchor: ReadingAnchor, opts: { grace: boolean }): Promise<RestoreResult>;
  diff(baseline: DocDigest | undefined, previous: ReadingAnchor | undefined): DiffOutcome;
  /**
   * For surfaces that track their own text: reads it, and returns a number that changes when text
   * has arrived, gone or been re-rendered (not when the page merely rewrote a clock).
   */
  contentVersion?(): number;
  /** Whether a scroll event target is this document's main scroller. */
  ownsScroll(target: EventTarget | null): boolean;
  dispose(): void;
}

export const SURFACE_LABEL: Record<SurfaceKind, string> = {
  html: "HTML",
  reader: "Reader",
  pdf_js: "PDF.js",
  pdf_native: "built-in PDF",
};
