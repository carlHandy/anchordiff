import { classifyChange, extractBlocks } from "./diff-engine";
import { findArticleContainer } from "./reader-detect";

/** Enough blocks to tell whether text is still arriving, without reading a huge document in full each time. */
const SETTLE_BLOCKS = 4000;

function readHashes(doc: Document): string[] {
  try {
    return extractBlocks(findArticleContainer(doc).el, SETTLE_BLOCKS).blocks.map((b) => b.hash);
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
 * must not make every wait run to its limit. A few blocks being replaced on a
 * rendered page counts as quiet; text being added, removed or re-rendered does not.
 */
export function waitForContentSettle(
  doc: Document = document,
  opts: { quietMs?: number; maxMs?: number; minMs?: number; pollMs?: number } = {},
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
    let hashes = readHashes(doc);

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
        const next = readHashes(doc);
        const kind = classifyChange(hashes, next).kind;
        hashes = next;
        readCost = performance.now() - now;
        now = lastRead = performance.now();
        // With no text at all yet, any activity means the page is still getting there.
        if (kind === "growth" || kind === "other" || !next.length) lastChange = at;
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
