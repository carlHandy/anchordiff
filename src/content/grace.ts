import type { RestoreTier } from "../shared/types";

/** One way of restoring, evaluated against the DOM as it is right now. */
export interface Attempt {
  tier: RestoreTier;
  /** Position in the fallback chain; lower is better. */
  rank: number;
  /** Desired scrollTop, already clamped to the scroller's current range. */
  top: number;
  scroller: { top(): number; scrollTo(top: number): void };
  /** The match is approximate (e.g. fuzzy quote match). */
  approx?: boolean;
  /**
   * Not the target yet: the scroll is there to make the page load more
   * (load-on-scroll), and a better attempt is expected once it has.
   */
  loading?: boolean;
  highlight?: () => void;
}

export interface GraceOptions {
  /** Best attempt currently possible, or null. Called repeatedly during the window. */
  attempt: () => Attempt | null;
  observeRoot: Node;
  /** Subscribes to manual scroll input; returns an unsubscribe function. */
  onUserScroll: (fn: () => void) => () => void;
  /**
   * A number that changes whenever the content relevant to the attempt changes, read after each
   * attempt. When given, "quiet" means this has stopped changing; without it, any DOM mutation
   * counts, and a page with a clock or a live counter is never quiet.
   */
  contentVersion?: () => number;
  /** false = apply once and return (no waiting for late content). */
  grace?: boolean;
  /** The window lasts at least this long... */
  minMs?: number;
  /** ...ends once the DOM has been quiet for `quietMs` after that... */
  quietMs?: number;
  /** ...and never runs longer than this. */
  maxMs?: number;
  /** While the best attempt is `loading`, the window instead ends after this long without DOM changes... */
  loadQuietMs?: number;
  /** ...or at this hard limit. */
  loadMaxMs?: number;
  pollMs?: number;
}

export interface GraceResult {
  attempt: Attempt | null;
  cancelled: boolean;
}

const TOLERANCE_PX = 2;

/**
 * Applies the best restore attempt, then keeps it honest while the page
 * settles: if late content makes a better tier possible, or shifts the target,
 * it re-scrolls. It never downgrades to a worse tier, and any manual scroll
 * cancels immediately and for good. A `loading` attempt keeps the window open
 * for as long as the page keeps delivering content, within `loadMaxMs`.
 */
export function restoreWithGrace(o: GraceOptions): Promise<GraceResult> {
  const grace = o.grace ?? true;
  const minMs = o.minMs ?? 1500;
  const maxMs = o.maxMs ?? 3000;
  const quietMs = o.quietMs ?? 500;
  const loadQuietMs = o.loadQuietMs ?? 1500;
  const loadMaxMs = o.loadMaxMs ?? 8000;
  const pollMs = o.pollMs ?? 250;

  return new Promise((resolve) => {
    const start = performance.now();
    let lastMutation = start;
    let best: Attempt | null = null;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    let version = o.contentVersion?.();
    const observer = new MutationObserver(() => {
      if (!o.contentVersion) lastMutation = performance.now();
    });
    observer.observe(o.observeRoot, { childList: true, subtree: true, characterData: true });

    const finish = (cancelled: boolean) => {
      if (finished) return;
      finished = true;
      observer.disconnect();
      clearTimeout(timer);
      unsubscribe();
      resolve({ attempt: best, cancelled });
    };
    const unsubscribe = o.onUserScroll(() => finish(true));

    const tick = () => {
      if (finished) return;
      let candidate: Attempt | null = null;
      try {
        candidate = o.attempt();
      } catch {
        candidate = null; // a page mid-render must not break restoration
      }
      if (candidate && (!best || candidate.rank <= best.rank)) {
        const upgraded = !best || candidate.rank < best.rank;
        if (upgraded || Math.abs(candidate.top - candidate.scroller.top()) > TOLERANCE_PX) {
          candidate.scroller.scrollTo(candidate.top);
        }
        best = candidate;
      }
      const now = performance.now();
      const seen = o.contentVersion?.();
      if (seen !== version) {
        version = seen;
        lastMutation = now;
      }
      const elapsed = now - start;
      const done = best?.loading
        ? elapsed >= loadMaxMs || now - lastMutation >= loadQuietMs
        : elapsed >= maxMs || (elapsed >= minMs && now - lastMutation >= quietMs);
      if (!grace || done) {
        finish(false);
        return;
      }
      timer = setTimeout(tick, pollMs);
    };
    tick();
  });
}
