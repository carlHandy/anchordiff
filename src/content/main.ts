import { detectPdfJs, pdfJsFileUrl, PdfJsSurface } from "../pdf/pdfjs-adapter";
import { fetchPdfFingerprint } from "../pdf/pdf-fingerprint";
import { isNativePdf, NativePdfSurface, pageFromHash } from "../pdf/pdf-native";
import { computeDocKey, normalizeUrl, resolveCanonical } from "../shared/doc-key";
import type { CheckResponse, ContentRequest, LoadResponse, PageState, PanelRequest } from "../shared/messages";
import { uuidv4 } from "../shared/text";
import type { DiffOutcome, DocDigest, ReadingAnchor, RestoreResult, SurfaceKind } from "../shared/types";
import { totalChanges } from "./diff-engine";
import { HtmlSurface } from "./html-anchor";
import { detectReaderContainer, waitForSettle } from "./reader-detect";
import { UserScrollWatcher } from "./scroller";
import { waitForContentSettle } from "./settle";
import type { Surface } from "./surface";
import { showToast } from "./toast";

/**
 * Content script entry point. Runs in the top frame only, holds per-page state
 * in memory (content scripts live as long as the page), and talks to the
 * service worker for anything persistent.
 */

declare global {
  // Isolated-world globals shared by every injection of this extension into the tab.
  var __anchordiffLoaded: boolean | undefined;
  /** Set by the service worker when the script is injected from the toolbar icon. */
  var __anchordiffManual: boolean | undefined;
}

interface Session {
  docKey: string;
  surface: Surface;
  /** One anchor id per visit; captures during the visit update the same record. */
  anchorId: string;
  canonicalUrl?: string;
  pdfFingerprint?: string;
  /** Anchor and digest from the previous visit: the restore target and the diff baseline. */
  previous?: ReadingAnchor;
  baseline?: DocDigest;
  /** Restore decision made; captures are allowed from here on. */
  ready: boolean;
  readyAt: number;
  /** The reader has scrolled since the position was restored (or there was nothing to restore). */
  userMoved: boolean;
  restoring: boolean;
  /** Late content is still expected, so no diff is reported yet. */
  settling: boolean;
  restore?: RestoreResult;
  diff?: DiffOutcome;
  lastCapturedAt?: number;
  /**
   * The anchor saved from a text selection during this visit. While it is set the reader's choice
   * stands: scrolling refreshes the content baseline but no longer moves the saved position.
   */
  pin?: ReadingAnchor;
}

const SCROLLEND_DEBOUNCE_MS = 250;
const SCROLL_FALLBACK_MS = 400;
/**
 * A diff is announced only after the page has had this long to finish rendering, and has gone
 * quiet (the same window a restore gets). Before that, text still on its way reads as removed.
 */
const DIFF_SETTLE = { minMs: 1500, quietMs: 500, maxMs: 3000 } as const;
/** Positions this close to the top are not worth a scroll jump. */
const TOP_THRESHOLD_PX = 48;
/** How much of a pinned passage the side panel and the toast are given to show. */
const PINNED_PREVIEW_CHARS = 120;

const manual = globalThis.__anchordiffManual === true;
const watcher = new UserScrollWatcher();
const listeners = new AbortController();

let alive = true;
let generation = 0;
let session: Session | null = null;
let status: PageState["status"] = "starting";
let disabledReason: PageState["disabledReason"];
let firstSession = true;
let lastHref = location.href;
let lastCanonical: string | null = null;
let scrollTimer: ReturnType<typeof setTimeout> | undefined;
/** A request to save the selection arrived before the page was ready for it. */
let pendingPin = false;
let hasSelection = false;

/* ------------------------------ messaging ------------------------------ */

function shutdown(): void {
  if (!alive) return;
  alive = false;
  listeners.abort();
  watcher.dispose();
  session?.surface.dispose();
  session = null;
  clearTimeout(scrollTimer);
}

async function send<T>(message: ContentRequest): Promise<T | undefined> {
  if (!alive) return undefined;
  try {
    return (await chrome.runtime.sendMessage(message)) as T;
  } catch {
    // The extension was reloaded or removed: this script is orphaned and must go quiet.
    if (!chrome.runtime?.id) shutdown();
    return undefined;
  }
}

function currentState(): PageState {
  const s = session;
  // Late content can change the picture, so the diff is recomputed on demand (cheap unless the DOM changed).
  if (s?.ready && !s.restoring && !s.settling && s.previous) s.diff = s.surface.diff(s.baseline, s.previous);
  const state: PageState = {
    status,
    url: location.href,
    origin: location.origin,
    title: document.title,
    manual,
  };
  if (disabledReason) state.disabledReason = disabledReason;
  if (!s) return state;
  state.docKey = s.docKey;
  state.surface = s.surface.surface;
  state.restoring = s.restoring;
  if (s.restore) state.restore = s.restore;
  if (s.diff) state.diff = s.diff;
  if (s.previous) state.savedAt = s.previous.capturedAt;
  if (s.pin ?? s.previous) state.canRestore = true;
  if (s.lastCapturedAt) state.lastCapturedAt = s.lastCapturedAt;
  if (s.ready && s.surface.pin && hasSelection) state.canPin = true;
  const pinned = s.pin?.location.quote?.exact;
  if (pinned) state.pinnedQuote = preview(pinned);
  if (s.surface instanceof NativePdfSurface) {
    state.pdfPage = s.surface.manualPage ?? pageFromHash(location.hash) ?? s.previous?.location.pageNumber;
  }
  return state;
}

function preview(quote: string): string {
  return quote.length > PINNED_PREVIEW_CHARS ? `${quote.slice(0, PINNED_PREVIEW_CHARS)}…` : quote;
}

function pushState(): void {
  void send({ type: "state", state: currentState() });
}

/* ------------------------------- capture ------------------------------- */

/** Saves the current position, or `pin` when the reader has just chosen one. Returns what was saved. */
function capture(pin?: ReadingAnchor["location"]): ReadingAnchor | undefined {
  const s = session;
  if (!alive || !s || !s.ready || s.restoring) return undefined;
  if (location.href !== lastHref) {
    onMaybeNavigated(); // the DOM may already belong to another document
    if (session !== s) return undefined;
  }
  // A pinned position stands for the rest of the visit, and a restored one until the reader
  // moves; in both cases only the content baseline is refreshed.
  const keep = pin ?? s.pin?.location ?? (!s.userMoved && s.previous ? s.previous.location : undefined);
  let result;
  try {
    result = s.surface.capture(keep);
  } catch {
    return undefined;
  }
  if (!result) return undefined;

  const anchor: ReadingAnchor = {
    schemaVersion: 1,
    anchorId: s.anchorId,
    docKey: s.docKey,
    surface: s.surface.surface,
    capturedAt: Date.now(),
    identity: { url: location.href, title: document.title || undefined },
    location: result.location,
    diffMeta: result.diffMeta,
  };
  if (s.canonicalUrl) anchor.identity.canonicalUrl = s.canonicalUrl;
  if (result.contentHash) anchor.identity.contentHash = result.contentHash;
  if (s.pdfFingerprint) anchor.identity.pdfFingerprint = s.pdfFingerprint;
  if (result.pageCount) anchor.identity.pageCount = result.pageCount;

  s.lastCapturedAt = anchor.capturedAt;
  if (s.pin) s.pin = anchor;
  void send({ type: "saveAnchor", anchor, digest: result.digest });
  return anchor;
}

/** Makes the selected text the saved position. */
function pinSelection(): void {
  const s = session;
  if (!s || !s.ready) {
    // Asked for from the context menu on a page this script has only just been injected into.
    if (alive && (s || status === "starting")) pendingPin = true;
    else showToast("AnchorDiff is not running on this page");
    return;
  }
  if (s.restoring) return void showToast("Still restoring the position", "Try again in a moment.");
  if (!s.surface.pin) return void showToast("Selected text can't be saved in this viewer");

  let location: ReadingAnchor["location"] | null = null;
  try {
    location = s.surface.pin();
  } catch {
    // an unusual selection (inside a shadow root, a detached node): treated as none
  }
  if (!location) return void showToast("Nothing to save", "Select some text in the document first.");

  const anchor = capture(location);
  if (session !== s) return;
  if (!anchor) return void showToast("Could not save the position on this page");
  s.pin = anchor;
  s.userMoved = true;
  const quote = location.quote?.exact;
  showToast("Position saved at the selected text", quote ? `“${preview(quote)}”` : undefined);
  pushState();
}

/** A waiting request to save the selection cannot be served: this page will not get a session. */
function dropPendingPin(): void {
  if (!pendingPin) return;
  pendingPin = false;
  showToast("AnchorDiff is not running on this page");
}

function onScrollSettled(target: EventTarget | null): void {
  const s = session;
  if (!s || !s.ready || s.restoring || !s.surface.ownsScroll(target)) return;
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => {
    if (session !== s) return;
    // A scrollend right after a restore is our own programmatic scroll finishing.
    if (performance.now() - s.readyAt > 400) s.userMoved = true;
    capture();
  }, SCROLLEND_DEBOUNCE_MS);
}

/* ------------------------------- restore ------------------------------- */

function isTopOfDocument(a: ReadingAnchor): boolean {
  const loc = a.location;
  if (a.surface === "pdf_native") return !loc.pageNumber || loc.pageNumber <= 1;
  if (typeof loc.scrollTopPx === "number") return loc.scrollTopPx < TOP_THRESHOLD_PX;
  return (loc.viewportRatio ?? 0) < 0.005 && (loc.pageNumber ?? 1) <= 1;
}

/** The link the reader followed names its own target; do not override it. */
function urlTargetsSection(surface: SurfaceKind, saved: ReadingAnchor): boolean {
  const hash = location.hash;
  if (hash.length <= 1 || hash.startsWith("#/") || hash.startsWith("#!")) return false;
  if (surface === "pdf_native" || surface === "pdf_js") {
    // A page fragment equal to the saved page is the saved position (often our own reload), not a rival target.
    const page = pageFromHash(hash);
    return page !== undefined && page !== saved.location.pageNumber;
  }
  return hash.startsWith("#:~:") || !!document.getElementById(decodeURIComponent(hash.slice(1)));
}

async function runRestore(s: Session, anchor: ReadingAnchor, grace: boolean): Promise<void> {
  s.restoring = true;
  pushState();
  try {
    s.restore = await s.surface.restore(anchor, { grace });
  } catch {
    s.restore = { restored: false, tier: "none", badgeText: "Restore failed on this page" };
  }
  s.restoring = false;
  s.readyAt = performance.now();
}

function diffLine(diff: DiffOutcome | undefined): string | undefined {
  if (!diff?.available || diff.summary.confidence === "low") return undefined;
  const n = totalChanges(diff.summary);
  return n > 0 ? `${n} change${n === 1 ? "" : "s"} since you left. Details in the side panel.` : undefined;
}

/* ------------------------------- session ------------------------------- */

function untilVisible(): Promise<void> {
  if (document.visibilityState === "visible") return Promise.resolve();
  return new Promise((resolve) => {
    const onChange = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", onChange);
      resolve();
    };
    document.addEventListener("visibilitychange", onChange);
  });
}

function canonicalHref(): string | null {
  return document.querySelector<HTMLLinkElement>("link[rel~='canonical' i][href]")?.href ?? null;
}

type SessionCause = "load" | "route" | "surface";

async function startSession(cause: SessionCause): Promise<void> {
  const gen = ++generation;
  const stale = () => gen !== generation || !alive;
  const isFirst = firstSession;
  firstSession = false;
  // Scrolling since the page loaded, or since this route or view replaced the last one, means the reader has started here.
  const inputFloor = isFirst ? 0 : performance.now();

  session?.surface.dispose();
  session = null;
  status = "starting";
  disabledReason = undefined;
  clearTimeout(scrollTimer);

  const check = await send<CheckResponse>({ type: "check", url: location.href });
  if (stale()) return;
  if (!check?.enabled) {
    status = "disabled";
    disabledReason = check?.reason ?? "error";
    pushState();
    dropPendingPin();
    return;
  }

  const nativePdf = isNativePdf();
  if (!nativePdf && !/^(text\/html|application\/xhtml\+xml)$/.test(document.contentType)) {
    status = "unsupported";
    pushState();
    dropPendingPin();
    return;
  }

  // A client-side route change swaps content after the URL; let it land before reading the page.
  if (cause !== "load") await waitForContentSettle(document, { quietMs: 400, maxMs: 2500 });
  // Background tabs often defer rendering, and nobody has read anything there yet.
  await untilVisible();
  if (stale()) return;

  let surface: Surface;
  let pdfFingerprint: string | undefined;
  let canonicalUrl: string | undefined;
  let docKey: string | null;

  if (nativePdf) {
    surface = new NativePdfSurface();
    pdfFingerprint = (await fetchPdfFingerprint(location.href.split("#")[0]!)) ?? undefined;
    docKey = computeDocKey({ surface: "pdf_native", url: location.href, pdfFingerprint });
  } else if (detectPdfJs()) {
    surface = new PdfJsSurface(watcher);
    const file = pdfJsFileUrl();
    pdfFingerprint = file ? ((await fetchPdfFingerprint(file)) ?? undefined) : undefined;
    docKey = computeDocKey({ surface: "pdf_js", url: file ?? location.href, pdfFingerprint });
  } else {
    const reader = detectReaderContainer();
    if (reader) await waitForSettle(reader, { quietMs: 300, maxMs: 2000 });
    surface = new HtmlSurface(reader ? "reader" : "html", watcher);
    // After a route change, a canonical link that has not changed is left over from the previous route.
    const href = canonicalHref();
    const trusted = cause === "route" && href === lastCanonical ? null : href;
    lastCanonical = href;
    canonicalUrl = resolveCanonical(location.href, trusted);
    docKey = computeDocKey({ surface: surface.surface, url: location.href, canonicalHref: trusted });
  }
  if (stale()) return surface.dispose();
  if (!docKey) {
    surface.dispose();
    status = "unsupported";
    pushState();
    dropPendingPin();
    return;
  }

  const loaded = await send<LoadResponse>({ type: "load", docKey });
  if (stale()) return surface.dispose();

  const s: Session = {
    docKey,
    surface,
    anchorId: uuidv4(),
    canonicalUrl,
    pdfFingerprint,
    previous: loaded?.anchor,
    baseline: loaded?.digest,
    ready: false,
    readyAt: 0,
    userMoved: false,
    restoring: false,
    settling: false,
  };
  session = s;
  status = "active";

  const previous = s.previous;
  // Injected on request into a page the reader is already using: offer the position, do not jump.
  const auto = check.autoRestore && !(manual && isFirst);
  const decidedAt = performance.now();
  if (!previous) {
    s.restore = { restored: false, tier: "none", badgeText: "No saved position for this page yet" };
    s.userMoved = true;
  } else if (isTopOfDocument(previous)) {
    s.restore = { restored: false, tier: "none", badgeText: "Saved position is the top of the page" };
  } else if (urlTargetsSection(surface.surface, previous)) {
    s.restore = { restored: false, tier: "none", badgeText: "Not restored: this link points at a specific section" };
  } else if (!auto) {
    s.restore = { restored: false, tier: "none", badgeText: "Saved position available" };
  } else if (watcher.lastInputAt > inputFloor) {
    s.restore = { restored: false, tier: "none", badgeText: "Not restored: you had already started scrolling" };
    s.userMoved = true;
  } else {
    await runRestore(s, previous, true);
    if (stale()) return;
  }

  s.ready = true;
  s.readyAt = performance.now();

  // A restore that ran its grace window has already waited for late content. Otherwise a fresh
  // page load may still be rendering, and its diff would count the missing text as removed.
  const waited = performance.now() - decidedAt;
  if (previous && cause === "load" && waited < DIFF_SETTLE.minMs) {
    s.settling = true;
    surface.diff(s.baseline, previous); // first reading: text the page rewrites on its own differs in the next ones
    pushState();
    await waitForContentSettle(document, {
      version: surface.contentVersion ? () => surface.contentVersion!() : undefined,
      minMs: DIFF_SETTLE.minMs - waited,
      quietMs: DIFF_SETTLE.quietMs,
      maxMs: DIFF_SETTLE.maxMs - waited,
    });
    if (stale()) return;
    s.settling = false;
  }
  s.diff = surface.diff(s.baseline, previous);

  if (previous && (s.restore?.restored || diffLine(s.diff))) {
    showToast(s.restore?.restored ? s.restore.badgeText : "AnchorDiff", diffLine(s.diff));
  }
  pushState();

  if (pendingPin) {
    pendingPin = false;
    pinSelection();
  }

  // First visit: record a baseline once the page has had a moment to finish rendering.
  if (!previous) setTimeout(() => session === s && capture(), 2000);
}

/** Detects client-side route changes; hash-only changes within a document are not navigations. */
function onMaybeNavigated(): void {
  if (!alive || location.href === lastHref) return;
  const before = normalizeUrl(lastHref);
  lastHref = location.href;
  if (session?.surface instanceof NativePdfSurface) {
    capture(); // a new #page= fragment is the only position signal a built-in PDF gives
    return;
  }
  if (before === normalizeUrl(location.href)) return;
  void startSession("route");
}

/** A reader view can be switched on or off inside a page that is already loaded. */
function checkSurfaceChange(): void {
  const s = session;
  if (!s || !s.ready || s.restoring || !(s.surface instanceof HtmlSurface)) return;
  const now: SurfaceKind = detectReaderContainer() ? "reader" : "html";
  if (now !== s.surface.surface) void startSession("surface");
}

/* -------------------------------- wiring -------------------------------- */

async function restoreNow(): Promise<void> {
  const s = session;
  // A position pinned during this visit is the saved position now, not the one from the last visit.
  const target = s?.pin ?? s?.previous;
  if (!s || !target || s.restoring) return;
  await runRestore(s, target, false);
  if (session !== s) return;
  s.userMoved = true; // an explicit restore is a deliberate move; save where it landed
  if (s.restore) showToast(s.restore.badgeText);
  capture();
}

function wire(): void {
  const signal = listeners.signal;
  const passive = { capture: true, passive: true, signal } as const;

  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.visibilityState === "hidden") capture();
    },
    { signal },
  );
  window.addEventListener("pagehide", () => capture(), { signal });

  // The side panel offers to save the selection only while there is one.
  let selectionTimer: ReturnType<typeof setTimeout> | undefined;
  document.addEventListener(
    "selectionchange",
    () => {
      clearTimeout(selectionTimer);
      selectionTimer = setTimeout(() => {
        const selection = document.getSelection();
        const now = !!selection && !selection.isCollapsed && selection.rangeCount > 0;
        if (now === hasSelection) return;
        hasSelection = now;
        if (session?.ready) pushState();
      }, 200);
    },
    { signal },
  );
  signal.addEventListener("abort", () => clearTimeout(selectionTimer));

  // Never snapshot on raw scroll: capture when scrolling ends. Without scrollend support, a
  // scroll event only (re)arms a timer.
  if ("onscrollend" in window) {
    document.addEventListener("scrollend", (e) => onScrollSettled(e.target), passive);
  } else {
    let fallback: ReturnType<typeof setTimeout> | undefined;
    document.addEventListener(
      "scroll",
      (e) => {
        clearTimeout(fallback);
        fallback = setTimeout(() => onScrollSettled(e.target), SCROLL_FALLBACK_MS);
      },
      passive,
    );
  }

  watcher.subscribe(() => {
    if (session?.ready) session.userMoved = true;
  });

  window.addEventListener("popstate", onMaybeNavigated, { signal });
  window.addEventListener("hashchange", onMaybeNavigated, { signal });
  const navigation = (window as { navigation?: EventTarget }).navigation;
  navigation?.addEventListener("navigatesuccess", onMaybeNavigated, { signal });

  let surfaceTimer: ReturnType<typeof setTimeout> | undefined;
  const surfaceObserver = new MutationObserver(() => {
    // A route change without the Navigation API shows up as the page re-rendering. The URL check is
    // a string compare, so it runs on every batch: a page that never goes quiet must not hide it.
    onMaybeNavigated();
    clearTimeout(surfaceTimer);
    surfaceTimer = setTimeout(checkSurfaceChange, 600);
  });
  if (document.body) surfaceObserver.observe(document.body, { childList: true, subtree: true });
  signal.addEventListener("abort", () => {
    surfaceObserver.disconnect();
    clearTimeout(surfaceTimer);
  });

  const onMessage = (message: PanelRequest, _sender: unknown, sendResponse: (state: PageState) => void): boolean => {
    switch (message?.type) {
      case "getState":
        sendResponse(currentState());
        return false;
      case "captureNow":
        if (session?.ready) {
          session.userMoved = true;
          session.pin = undefined; // an explicit save of the scroll position replaces a pinned one
        }
        capture();
        sendResponse(currentState());
        return false;
      case "pinSelection":
        pinSelection();
        sendResponse(currentState());
        return false;
      case "setPdfPage":
        if (session?.surface instanceof NativePdfSurface && Number.isInteger(message.page) && message.page >= 1) {
          session.surface.setPage(message.page);
          session.userMoved = true;
          capture();
        }
        sendResponse(currentState());
        return false;
      case "restoreNow":
        void (async () => {
          await restoreNow();
          sendResponse(currentState());
          pushState();
        })();
        return true; // response is sent asynchronously
      default:
        return false;
    }
  };
  chrome.runtime.onMessage.addListener(onMessage);
  signal.addEventListener("abort", () => chrome.runtime.onMessage?.removeListener(onMessage));
}

if (!globalThis.__anchordiffLoaded && window.top === window) {
  globalThis.__anchordiffLoaded = true;
  wire();
  void startSession("load");
} else {
  shutdown(); // duplicate injection or a subframe: leave no listeners behind
}
