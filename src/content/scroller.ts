import { clamp } from "../shared/text";

/** The thing that actually scrolls the document: the window, or an inner overflow container. */
export interface Scroller {
  /** null for the window. */
  readonly el: Element | null;
  top(): number;
  /** Maximum scrollTop. */
  max(): number;
  /** Viewport height in CSS px. */
  height(): number;
  width(): number;
  /** Client-space Y of the viewport's top edge. */
  clientTop(): number;
  clientLeft(): number;
  scrollTo(top: number): void;
}

export function windowScroller(): Scroller {
  const root = () => document.scrollingElement ?? document.documentElement;
  return {
    el: null,
    top: () => window.scrollY,
    max: () => Math.max(0, root().scrollHeight - window.innerHeight),
    height: () => window.innerHeight,
    width: () => window.innerWidth,
    clientTop: () => 0,
    clientLeft: () => 0,
    scrollTo: (top) => window.scrollTo({ top, behavior: "instant" }),
  };
}

export function elementScroller(el: Element): Scroller {
  return {
    el,
    top: () => el.scrollTop,
    max: () => Math.max(0, el.scrollHeight - el.clientHeight),
    height: () => el.clientHeight,
    width: () => el.clientWidth,
    clientTop: () => el.getBoundingClientRect().top + el.clientTop,
    clientLeft: () => el.getBoundingClientRect().left + el.clientLeft,
    scrollTo: (top) => el.scrollTo({ top, behavior: "instant" }),
  };
}

function isScrollable(el: Element): boolean {
  if (el.scrollHeight - el.clientHeight <= 16) return false;
  const overflowY = getComputedStyle(el).overflowY;
  return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
}

function scrollableAncestor(from: Element | null): Element | null {
  for (let el = from; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    if (isScrollable(el)) return el;
  }
  return null;
}

/**
 * Finds the scroller for the content container. App shells often scroll an
 * inner element rather than the window, so ancestors of the content are
 * checked first, then the window, then whatever sits under the viewport centre.
 */
export function findScroller(content: Element | null): Scroller {
  const ancestor = scrollableAncestor(content);
  if (ancestor) return elementScroller(ancestor);
  const win = windowScroller();
  if (win.max() > 8) return win;
  const probe = scrollableAncestor(document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2));
  return probe ? elementScroller(probe) : win;
}

/**
 * Height of a sticky/fixed bar covering the top of the scroller's viewport.
 * Text under such a bar is not what the reader is looking at, so capture and
 * restore both measure from below it.
 */
export function topInset(s: Scroller): number {
  const top = s.clientTop();
  const x = s.clientLeft() + s.width() / 2;
  for (let el = document.elementFromPoint(x, top + 2); el && el !== document.body; el = el.parentElement) {
    if (el === document.documentElement || el === s.el) break;
    const position = getComputedStyle(el).position;
    if (position !== "fixed" && position !== "sticky") continue;
    const r = el.getBoundingClientRect();
    const coversTop = r.top <= top + 4 && r.width >= s.width() * 0.5 && r.height <= s.height() * 0.4;
    return coversTop ? Math.max(0, r.bottom - top) : 0;
  }
  return 0;
}

/** scrollTop that puts client-space Y `clientY` at `offset` px below the viewport top. */
export function scrollTopFor(s: Scroller, clientY: number, offset: number): number {
  return clamp(s.top() + (clientY - s.clientTop()) - offset, 0, s.max());
}

const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

function isEditable(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null;
  return !!el?.closest("input,textarea,select,[contenteditable=''],[contenteditable='true']");
}

/**
 * Reports manual scrolling intent: wheel, touch drag, scroll keys, and
 * scrollbar drags (a scroll while a pointer is held down). Programmatic
 * scrolls and scroll-anchoring adjustments are never reported.
 */
export class UserScrollWatcher {
  /** performance.now() of the latest manual scroll input; 0 if none. */
  lastInputAt = 0;
  private readonly listeners = new Set<() => void>();
  private pointerDownAt = 0;
  private readonly controller = new AbortController();

  constructor(target: Window = window) {
    const opts = { capture: true, passive: true, signal: this.controller.signal } as const;
    target.addEventListener("wheel", () => this.fire(), opts);
    target.addEventListener("touchmove", () => this.fire(), opts);
    target.addEventListener(
      "keydown",
      (e) => {
        if (SCROLL_KEYS.has(e.key) && !isEditable(e.target)) this.fire();
      },
      opts,
    );
    target.addEventListener("pointerdown", () => (this.pointerDownAt = performance.now()), opts);
    target.addEventListener("pointerup", () => (this.pointerDownAt = 0), opts);
    target.addEventListener(
      "scroll",
      () => {
        // pointerup does not fire for native scrollbar drags, hence the time bound.
        if (this.pointerDownAt && performance.now() - this.pointerDownAt < 10_000) this.fire();
      },
      opts,
    );
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  dispose(): void {
    this.controller.abort();
    this.listeners.clear();
  }

  private fire(): void {
    this.lastInputAt = performance.now();
    for (const fn of [...this.listeners]) fn();
  }
}
