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
  /** Hashes among `paragraphs` that the page was seen rewriting on its own (a clock, a live counter). */
  volatile?: string[];
}

/** A diff is either a real summary or an explicit reason there is none. */
export type DiffOutcome =
  | { available: true; summary: DiffSummary }
  | {
      available: false;
      reason: Exclude<DiffUnavailableReason, "ok">;
      detail?: string;
    };
