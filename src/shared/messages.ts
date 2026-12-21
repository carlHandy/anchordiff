import type { DiffOutcome, DocDigest, ReadingAnchor, RestoreResult, SurfaceKind } from "./types";

export type DisabledReason = "denylisted" | "incognito" | "error";

/** Content script -> service worker. */
export type ContentRequest =
  | { type: "check"; url: string }
  | { type: "load"; docKey: string }
  | { type: "saveAnchor"; anchor: ReadingAnchor; digest?: DocDigest }
  /** Broadcast for an open side panel; the service worker ignores it. */
  | { type: "state"; state: PageState };

export interface CheckResponse {
  enabled: boolean;
  reason?: DisabledReason;
  autoRestore: boolean;
}

export interface LoadResponse {
  anchor?: ReadingAnchor;
  digest?: DocDigest;
}

/** Side panel -> content script (chrome.tabs.sendMessage). */
export type PanelRequest =
  | { type: "getState" }
  | { type: "restoreNow" }
  | { type: "captureNow" }
  /** Save the selected text as the position. Also sent by the service worker, from the context menu. */
  | { type: "pinSelection" }
  | { type: "setPdfPage"; page: number };

export interface PageState {
  status: "starting" | "active" | "disabled" | "unsupported";
  disabledReason?: DisabledReason;
  url: string;
  origin: string;
  title: string;
  /** Injected on demand from the toolbar icon rather than by a site-access grant. */
  manual: boolean;
  docKey?: string;
  surface?: SurfaceKind;
  restore?: RestoreResult;
  restoring?: boolean;
  /** A position from an earlier visit exists and can be restored on request. */
  canRestore?: boolean;
  savedAt?: number;
  diff?: DiffOutcome;
  lastCapturedAt?: number;
  /** Text is selected on the page and this surface can save it as the position. */
  canPin?: boolean;
  /** Start of the passage the reader pinned during this visit; scrolling no longer moves the saved position. */
  pinnedQuote?: string;
  pdfPage?: number;
}
