import { type Block, extractBlocks } from "./diff-engine";
import { findArticleContainer } from "./reader-detect";
import { ChangeTracker } from "./tracker";

/** Enough blocks to tell whether text is still arriving, without reading a huge document in full each time. */
const SETTLE_BLOCKS = 4000;

function readBlocks(doc: Document): Block[] {
  try {
    return extractBlocks(findArticleContainer(doc).el, SETTLE_BLOCKS).blocks;
  } catch {
    return []; // a page mid-render
  }
}

/**
 * Resolves once the page's text has stopped arriving for `quietMs` (but not
 * before `minMs`), or after `maxMs`.
 *
 * "Stopped arriving" is judged by the text blocks, not by raw DOM mutations:
 * a clock, a live counter or an animation keeps mutating the DOM forever, and
 * must not make every wait run to its limit. Tickers, and a few blocks being
 * replaced on a rendered page, count as quiet; text being added, removed or
 * re-rendered does not.
 *
 * `version` hands the judgement to a caller that already tracks the text (a
 * surface): it is called to take a reading, and a changed result means the
 * text changed. Its readings also let that caller learn the page's tickers
 * while the wait runs.
 */
export function waitForContentSettle(
  doc: Document = document,
  opts: { quietMs?: number; maxMs?: number; minMs?: number; pollMs?: number; version?: () => number } = {},
): Promise<void> {
  const quietMs = opts.quietMs ?? 400;
  const maxMs = opts.maxMs ?? 2500;
  const minMs = opts.minMs ?? 0;
  const pollMs = opts.pollMs ?? 100;

  return new Promise((resolve) => {
    const started = performance.now();
    let lastChange = started;
    let lastRead = started;
    let readCost = 0;
    let dirty = false;
    let mutatedAt = started;
    const tracker = new ChangeTracker();
    let seen = opts.version?.();
    /** Takes a reading; true when the text changed since the last one. */
    const changed = (): boolean => {
      if (opts.version) {
        const before = seen;
        seen = opts.version();
        return seen !== before;
      }
      const next = readBlocks(doc);
      const kind = tracker.read(next).kind;
      // With no text at all yet, any activity means the page is still getting there.
      return kind === "growth" || kind === "other" || !next.length;
    };
    if (!opts.version) changed();

    const observer = new MutationObserver(() => {
      dirty = true;
      mutatedAt = performance.now();
    });
    observer.observe(doc.documentElement, { childList: true, subtree: true, characterData: true });

    const timer = setInterval(() => {
      let now = performance.now();
      // Reading is linear in the document, so on a large page that never stops mutating it is spaced out.
      if (dirty && now - lastRead >= readCost * 5) {
        dirty = false;
        const at = mutatedAt;
        const moved = changed();
        readCost = performance.now() - now;
        now = lastRead = performance.now();
        if (moved) lastChange = at;
      }
      const elapsed = now - started;
      if (elapsed >= maxMs || (elapsed >= minMs && now - lastChange >= quietMs)) {
        observer.disconnect();
        clearInterval(timer);
        resolve();
      }
    }, pollMs);
  });
}
