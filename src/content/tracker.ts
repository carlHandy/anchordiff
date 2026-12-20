import { type Block, type BlockChange, classifyChange } from "./diff-engine";

type Tracked = Pick<Block, "el" | "hash" | "text">;

interface Seen {
  /** Distinct texts this element has held, oldest first. */
  hashes: string[];
  len: number;
  /** At least one change did not make the text longer, so it is not simply being written out. */
  steady: boolean;
}

/** An element that has held this many different texts while the page was open is a ticker. */
const TICKER_VERSIONS = 3;

export interface TrackedChange extends BlockChange {
  /** Hashes held by ticker elements: every text of one that just became a ticker, the current text of the others. */
  tickerHashes: string[];
}

/**
 * Follows a page's text blocks from one reading to the next and says what
 * changed, leaving out tickers: elements that keep replacing their own text (a
 * clock, a live counter, a rotating headline).
 *
 * Tickers are recognised by element identity, which holds for as long as the
 * page is open. That works on pages of any size, where the share-based rule in
 * classifyChange cannot tell one line of three being a clock from a re-render.
 * A block that changes once or twice (a placeholder becoming content), flips
 * back and forth (expand/collapse) or only ever grows (text being streamed
 * in) is not a ticker.
 */
export class ChangeTracker {
  private last: readonly Tracked[] | undefined;
  private readonly seen = new WeakMap<Element, Seen>();
  private readonly tickers = new WeakSet<Element>();

  read(blocks: readonly Tracked[]): TrackedChange {
    const tickerHashes: string[] = [];
    for (const b of blocks) {
      const s = this.seen.get(b.el);
      if (!s) {
        this.seen.set(b.el, { hashes: [b.hash], len: b.text.length, steady: false });
        continue;
      }
      if (this.tickers.has(b.el)) {
        tickerHashes.push(b.hash);
        continue;
      }
      if (!s.hashes.includes(b.hash)) {
        s.hashes.push(b.hash);
        if (b.text.length <= s.len) s.steady = true;
        if (s.hashes.length >= TICKER_VERSIONS && s.steady) {
          this.tickers.add(b.el);
          tickerHashes.push(...s.hashes);
        }
      }
      s.len = b.text.length;
    }

    const stable = (list: readonly Tracked[]) => list.filter((b) => !this.tickers.has(b.el)).map((b) => b.hash);
    const change: BlockChange = this.last
      ? classifyChange(stable(this.last), stable(blocks))
      : { kind: "none", appeared: [], vanished: [] };
    this.last = blocks;
    return { ...change, tickerHashes };
  }
}
