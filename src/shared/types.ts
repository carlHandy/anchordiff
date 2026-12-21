export type SurfaceKind = "html" | "reader" | "pdf_native" | "pdf_js";

export type DiffUnavailableReason =
  | "ok"
  | "sandboxed_pdf"
  | "dynamic_spa"
  | "auth_gated"
  | "no_baseline";

export type RestoreTier =
  | "pdf_quote_bbox"
  | "html_quote_match"
  | "heading_section_ratio"
  | "pdf_page_hint"
  | "viewport_ratio"
  | "scroll_top_px"
  | "none";

export interface QuoteAnchor {
  exact: string; // ~80-240 normalized chars near top of viewport
  prefix?: string; // ~32 normalized chars before
  suffix?: string; // ~32 normalized chars after
  charOffset?: number; // approximate offset in extracted text stream
  bboxRatio?: {
    // normalized [0..1] box on PDF page
    x: number;
    y: number;
    w: number;
    h: number;
  };
}

export interface ReadingAnchor {
  schemaVersion: 1;
  anchorId: string; // uuid v4
  docKey: string; // canonical identity key
  surface: SurfaceKind;
  capturedAt: number; // epoch ms

  identity: {
    url: string;
    canonicalUrl?: string;
    title?: string;
    contentHash?: string;
    pdfFingerprint?: string;
    pageCount?: number;
  };

  location: {
    pageNumber?: number;
    pdfDest?: string;
    viewportRatio?: number; // 0..1 clamped
    scrollTopPx?: number; // diagnostic fallback only
    zoom?: number;
    headingPath?: string[];
    elementId?: string;
    cssSelectorHint?: string;
    quote?: QuoteAnchor;
    /**
     * Extension to the spec'd shape: progress (0..1) of the viewport top through
     * the section opened by the last `headingPath` entry. The
     * `heading_section_ratio` tier needs it to place the viewport inside a
     * section rather than at its heading.
     */
    sectionRatio?: number;
    /**
     * Extension to the spec'd shape: the reader chose this position by selecting text, so it was
     * not derived from where the page was scrolled to.
     */
    pinned?: boolean;
  };

  diffMeta?: {
    supported: boolean;
    reason?: DiffUnavailableReason;
    textDigest?: string;
    headingDigest?: string;
  };
}

export interface DiffSummary {
  docKey: string;
  comparedAgainstAnchorId: string;
  paragraphsAdded: number;
  paragraphsRemoved: number;
  codeBlocksChanged: number;
  headingsChanged: number;
  confidence: "high" | "medium" | "low";
  notes?: string;
}

export interface RestoreResult {
  restored: boolean;
  tier: RestoreTier;
  badgeText: string; // e.g. "Restored via quote match (Reader)"
}

/* ---- Types below are not in the spec's data model; they support it. ---- */

export type ContainerKind = "reader" | "article" | "main" | "body";

/** Per-block hashes of a document, kept out of the anchor record (IndexedDB). */
export interface DocDigest {
  v: 1;
  /** Hashes of normalized p / li / blockquote text, in document order. */
  paragraphs: string[];
  headings: string[];
  /** Hashes of `pre` blocks (line structure preserved). */
  code: string[];
  container: { kind: ContainerKind; sig: string };
  /** The document had more blocks than the extraction cap. */
  truncated?: boolean;
  /** Feed-like or repeatedly mutating page; counts would be noise. */
  dynamic?: boolean;
  /** Text was appended while the page was open (load-on-scroll), so the digest covers only what had loaded. */
  grows?: boolean;
  /**
   * Paragraphs that change on their own (a clock, a live counter, "3 hours ago"). A bare string is
   * the hash-only form written by an earlier build.
   */
  volatile?: Array<VolatileRef | string>;
  /**
   * Hash of the text with its numbers masked, by index into `paragraphs`. Kept only for short
   * paragraphs that contain a number, so a later visit can tell that nothing else in them changed.
   */
  masked?: Record<number, string>;
  /** Paragraphs that had replaced the previous visit's text with only numbers changed: once more and they are volatile. */
  suspects?: string[];
}

/** A paragraph known to change on its own, with enough to recognise it after its text has moved on. */
export interface VolatileRef {
  hash: string;
  /** Length of the normalized text. */
  len?: number;
  /** Hash of the text with its numbers masked, when it has any. */
  masked?: string;
  /** Selector for the element inside the article container. */
  path?: string;
  /** Visits in a row on which it had not changed. */
  idle?: number;
}

/** A diff is either a real summary or an explicit reason there is none. */
export type DiffOutcome =
  | { available: true; summary: DiffSummary }
  | {
      available: false;
      reason: Exclude<DiffUnavailableReason, "ok">;
      detail?: string;
    };
