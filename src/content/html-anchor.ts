import { clamp, clamp01, normalizeText } from "../shared/text";
import type { DiffOutcome, DocDigest, QuoteAnchor, ReadingAnchor, RestoreResult, VolatileRef } from "../shared/types";
import {
  type Block,
  buildDigest,
  classifyChange,
  diffDigests,
  extractBlocks,
  inheritVolatile,
  maskedHash,
  summarizeDigest,
} from "./diff-engine";
import { type Attempt, restoreWithGrace } from "./grace";
import { type ArticleContainer, findArticleContainer } from "./reader-detect";
import { type Scroller, type UserScrollWatcher, findScroller, scrollTopFor, topInset } from "./scroller";
import { type CaptureResult, type Surface, SURFACE_LABEL } from "./surface";
import { flashRange } from "./toast";
import { ChangeTracker } from "./tracker";

/* ====================================================================== *
 * Pure text matching. No DOM, no layout: unit-tested directly.
 * ====================================================================== */

export const QUOTE_MIN = 80;
export const QUOTE_MAX = 240;
export const CONTEXT_CHARS = 32;

/** All block texts joined by single spaces, plus where each block starts. */
export interface TextStream {
  text: string;
  starts: number[];
}

export function buildStream(texts: readonly string[]): TextStream {
  const starts: number[] = new Array(texts.length);
  let pos = 0;
  for (let i = 0; i < texts.length; i++) {
    starts[i] = pos;
    pos += texts[i]!.length + 1;
  }
  return { text: texts.join(" "), starts };
}

/** Index of the block containing stream offset `offset` (binary search). */
export function blockIndexAt(stream: TextStream, offset: number): number {
  let lo = 0;
  let hi = stream.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (stream.starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Cuts a quote of QUOTE_MIN..QUOTE_MAX chars starting at the word containing `pos`,
 * on word boundaries, with surrounding context. Near the end of the text the
 * start moves back so the quote is still long enough to be distinctive.
 */
export function makeQuote(text: string, pos: number): QuoteAnchor | null {
  if (!text) return null;
  let start = clamp(Math.floor(pos), 0, text.length);

  // Mid-word: back up to the start of that word, so the word at the reader's position is kept.
  if (start > 0 && start < text.length && text[start - 1] !== " ") start = text.lastIndexOf(" ", start - 1) + 1;
  if (text.length - start < QUOTE_MIN) {
    start = Math.max(0, text.length - QUOTE_MIN);
    if (start > 0 && text[start - 1] !== " ") start = text.lastIndexOf(" ", start - 1) + 1;
  }

  let end = Math.min(text.length, start + QUOTE_MAX);
  if (end < text.length && text[end] !== " ") {
    const space = text.lastIndexOf(" ", end);
    if (space >= start + QUOTE_MIN) end = space;
  }

  const exact = text.slice(start, end).trim();
  if (!exact) return null;
  const quote: QuoteAnchor = { exact, charOffset: start };
  const prefix = text.slice(Math.max(0, start - CONTEXT_CHARS), start);
  const suffix = text.slice(end, end + CONTEXT_CHARS);
  if (prefix) quote.prefix = prefix;
  if (suffix) quote.suffix = suffix;
  return quote;
}

export interface QuoteMatch {
  start: number;
  end: number;
  /** false when the text was matched approximately after an edit. */
  exact: boolean;
  score: number;
}

/** Fraction of `expected` matched reading backwards from the end of both strings. */
function tailMatch(actual: string, expected: string): number {
  let n = 0;
  while (n < actual.length && n < expected.length && actual[actual.length - 1 - n] === expected[expected.length - 1 - n]) n++;
  return expected.length ? n / expected.length : 0;
}

function headMatch(actual: string, expected: string): number {
  let n = 0;
  while (n < actual.length && n < expected.length && actual[n] === expected[n]) n++;
  return expected.length ? n / expected.length : 0;
}

function contextScore(text: string, start: number, end: number, q: QuoteAnchor): number {
  let score = 0;
  if (q.prefix) score += 2 * tailMatch(text.slice(Math.max(0, start - q.prefix.length), start), q.prefix);
  if (q.suffix) score += 2 * headMatch(text.slice(end, end + q.suffix.length), q.suffix);
  if (typeof q.charOffset === "number" && text.length) {
    score += 1 - Math.min(1, Math.abs(start - q.charOffset) / text.length);
  }
  return score;
}

/** Dice coefficient over word multisets. */
function tokenSimilarity(a: string, b: string): number {
  const wa = a.split(" ").filter(Boolean);
  const wb = b.split(" ").filter(Boolean);
  if (!wa.length || !wb.length) return 0;
  const counts = new Map<string, number>();
  for (const w of wa) counts.set(w, (counts.get(w) ?? 0) + 1);
  let shared = 0;
  for (const w of wb) {
    const c = counts.get(w);
    if (c) {
      counts.set(w, c - 1);
      shared++;
    }
  }
  return (2 * shared) / (wa.length + wb.length);
}

const MAX_EXACT_CANDIDATES = 64;
const FUZZY_THRESHOLD = 0.6;

/**
 * Locates a saved quote in the current text stream.
 *
 * Exact occurrences win; when the same text appears more than once, the
 * surrounding prefix/suffix and the original offset pick between them. If the
 * passage was edited, pieces of the quote are used as probes and a candidate
 * is accepted when most of its words still match.
 */
export function findQuote(text: string, q: QuoteAnchor): QuoteMatch | null {
  const exact = q.exact;
  if (!exact || !text) return null;

  let best: QuoteMatch | null = null;
  let from = 0;
  for (let n = 0; n < MAX_EXACT_CANDIDATES; n++) {
    const i = text.indexOf(exact, from);
    if (i < 0) break;
    const end = i + exact.length;
    const score = contextScore(text, i, end, q);
    if (!best || score > best.score) best = { start: i, end, exact: true, score };
    from = i + 1;
  }
  if (best) return best;

  const len = exact.length;
  if (len < 24) return null;
  const piece = clamp(Math.floor(len / 3), 16, 40);
  const seen = new Set<number>();
  for (const offset of [0, Math.floor((len - piece) / 2), len - piece]) {
    const probe = exact.slice(offset, offset + piece);
    from = 0;
    for (let n = 0; n < 16; n++) {
      const i = text.indexOf(probe, from);
      if (i < 0) break;
      from = i + 1;
      const start = Math.max(0, i - offset);
      if (seen.has(start)) continue;
      seen.add(start);
      const end = Math.min(text.length, start + len);
      const similarity = tokenSimilarity(text.slice(start, end), exact);
      if (similarity < FUZZY_THRESHOLD) continue;
      const score = similarity * 4 + contextScore(text, start, end, q);
      if (!best || score > best.score) best = { start, end, exact: false, score };
    }
  }
  return best;
}

/**
 * Offset in a block's normalized text of the first selected word, given how many normalized
 * characters come before the selection. Normalizing drops a trailing space, and a selection may
 * begin with one: either way the offset would sit on the space, which belongs to the word before.
 */
export function selectionOffset(blockText: string, before: number): number {
  let offset = clamp(before, 0, blockText.length);
  while (blockText[offset] === " ") offset++;
  return offset;
}

export interface HeadingRef {
  text: string;
  level: number;
}

/** Outermost-to-innermost heading texts ending at `headings[index]`, at most `maxDepth` long. */
export function headingPathFor(headings: readonly HeadingRef[], index: number, maxDepth = 4): string[] {
  const path: string[] = [];
  let level = Infinity;
  for (let i = index; i >= 0 && path.length < maxDepth; i--) {
    const h = headings[i]!;
    if (h.level < level) {
      path.unshift(h.text);
      level = h.level;
      if (level <= 1) break;
    }
  }
  return path;
}

/**
 * Index of the heading a saved path points at, or -1. The last path entry must
 * match a heading's text; ancestors only disambiguate between repeated titles
 * ("Examples", "Notes"...), so a renamed parent section does not lose the match.
 */
export function matchHeadingPath(headings: readonly HeadingRef[], path: readonly string[]): number {
  const leaf = path[path.length - 1];
  if (!leaf) return -1;
  let best = -1;
  let bestScore = -1;
  for (let i = 0; i < headings.length; i++) {
    if (headings[i]!.text !== leaf) continue;
    const candidate = headingPathFor(headings, i, path.length);
    let score = 0;
    for (let k = 1; k <= Math.min(candidate.length, path.length); k++) {
      if (candidate[candidate.length - k] === path[path.length - k]) score++;
      else break;
    }
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  }
  return best;
}

/* ====================================================================== *
 * DOM capture and restoration for "html" and "reader" surfaces.
 * ====================================================================== */

interface Model {
  container: ArticleContainer;
  blocks: Block[];
  /** Indices into `blocks` of the headings. */
  headingIdx: number[];
  index: Map<Element, number>;
  stream: TextStream;
  digest: DocDigest;
  scroller: Scroller;
}

/** Text below the top edge is placed this far under it on restore, so it is not flush against the edge. */
const RESTORE_PAD_PX = 12;
/** A block needs at least this much below the top edge to count as "being read". */
const MIN_VISIBLE_PX = 12;
/** A page whose content was replaced this many times while open (beyond a few self-rewriting blocks) is treated as dynamic. */
const DYNAMIC_CHANGE_COUNT = 3;
/** Bound on remembered self-rewriting block hashes; a page that exceeds it is forgotten and re-learned. */
const MAX_VOLATILE = 2000;
/** At most this many self-rewriting paragraphs are remembered between visits. */
const MAX_STORED_VOLATILE = 200;

function rectOf(el: Element): DOMRect | null {
  const r = el.getBoundingClientRect();
  return r.width === 0 && r.height === 0 ? null : r;
}

/** Client rect of the character at a normalized-text offset inside a block (approximate within a line). */
function rangeAtOffset(el: Element, offset: number, length = 1): Range | null {
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = el.ownerDocument.createRange();
  let seen = 0;
  let started = false;
  const endOffset = offset + length;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const raw = node.data;
    const norm = normalizeText(raw).length;
    if (!norm) continue;
    const span = norm + (seen > 0 && /^\s/.test(raw) ? 1 : 0);
    const at = (target: number) => clamp(Math.round(((target - seen) / span) * raw.length), 0, raw.length);
    if (!started && seen + span > offset) {
      range.setStart(node, at(offset));
      started = true;
    }
    if (started && seen + span >= endOffset) {
      range.setEnd(node, at(endOffset));
      return range;
    }
    seen += span;
  }
  if (!started) return null;
  range.setEndAfter(el.lastChild ?? el);
  return range;
}

function cssHint(el: Element, stop: Element): string {
  const parts: string[] = [];
  for (let cur: Element | null = el; cur && cur !== stop && parts.length < 5; cur = cur.parentElement) {
    if (cur.id) {
      parts.unshift(`#${CSS.escape(cur.id)}`);
      break;
    }
    let nth = 1;
    for (let sib = cur.previousElementSibling; sib; sib = sib.previousElementSibling) {
      if (sib.localName === cur.localName) nth++;
    }
    parts.unshift(`${cur.localName}:nth-of-type(${nth})`);
  }
  return parts.join(" > ");
}

/** Longest element path stored for a volatile paragraph. */
const MAX_PATH_DEPTH = 8;

/** Selector that finds `el` again inside `root` on a later visit: from the nearest id, else from the root. */
function blockPath(el: Element, root: Element): string | undefined {
  const parts: string[] = [];
  for (let cur: Element | null = el; cur !== root; cur = cur.parentElement) {
    if (!cur || parts.length >= MAX_PATH_DEPTH) return undefined;
    if (cur.id) return [`#${CSS.escape(cur.id)}`, ...parts].join(" > ");
    let nth = 1;
    for (let sib = cur.previousElementSibling; sib; sib = sib.previousElementSibling) {
      if (sib.localName === cur.localName) nth++;
    }
    parts.unshift(`${cur.localName}:nth-of-type(${nth})`);
  }
  return parts.length ? `:scope > ${parts.join(" > ")}` : undefined;
}

function caretAt(doc: Document, x: number, y: number): { node: Node; offset: number } | null {
  if (typeof doc.caretPositionFromPoint === "function") {
    const p = doc.caretPositionFromPoint(x, y);
    return p ? { node: p.offsetNode, offset: p.offset } : null;
  }
  const r = doc.caretRangeFromPoint?.(x, y);
  return r ? { node: r.startContainer, offset: r.startOffset } : null;
}

export class HtmlSurface implements Surface {
  private model: Model | null = null;
  private dirty = true;
  private readonly observer: MutationObserver;
  private readonly tracker = new ChangeTracker();
  /** Block hashes at the latest model build, and at the latest capture. */
  private lastHashes: string[] | undefined;
  private capturedHashes: string[] | undefined;
  private digestChanges = 0;
  /** Text was appended while the page was open: it loads more as you scroll. */
  private grew = false;
  /** Hashes of blocks this page has been seen replacing on its own (a clock, a live counter). */
  private readonly volatile = new Set<string>();
  /** For volatile paragraphs carried over from the last visit: visits in a row without a change. */
  private readonly idle = new Map<string, number>();
  /** Paragraphs that changed in numbers only since the last visit; volatile if they do it again. */
  private readonly suspects = new Set<string>();
  /** Bumped when text arrives, goes away or is re-rendered; self-rewriting blocks do not count. */
  private version = 0;
  /** Scroll range when a restore started scrolling to the end to make the page load more. */
  private loadFrom: number | undefined;
  private authGated = false;
  private readonly aborts = new Set<() => void>();

  constructor(
    readonly surface: "html" | "reader",
    private readonly watcher: UserScrollWatcher,
    private readonly doc: Document = document,
  ) {
    this.observer = new MutationObserver(() => (this.dirty = true));
    this.observer.observe(doc.body ?? doc.documentElement, { childList: true, subtree: true, characterData: true });
  }

  dispose(): void {
    for (const abort of [...this.aborts]) abort(); // stop any restore still in its grace window
    this.observer.disconnect();
    this.model = null;
  }

  /** Cancellation source for a running restore: manual scrolling, or this surface being torn down. */
  private onCancel(fn: () => void): () => void {
    const off = this.watcher.subscribe(fn);
    this.aborts.add(fn);
    return () => {
      off();
      this.aborts.delete(fn);
    };
  }

  /** Reads the page and returns a number that changes when its text has arrived, gone or been re-rendered. */
  contentVersion(): number {
    this.getModel();
    return this.version;
  }

  ownsScroll(target: EventTarget | null): boolean {
    const el = this.getModel().scroller.el;
    return el ? target === el : target === this.doc || target === this.doc.documentElement;
  }

  /** Blocks, text stream and digest for the current DOM; rebuilt only after mutations. */
  private getModel(): Model {
    if (this.observer.takeRecords().length) this.dirty = true;
    if (this.model && !this.dirty && this.model.container.el.isConnected) return this.model;

    const container = findArticleContainer(this.doc);
    const { blocks, truncated } = extractBlocks(container.el);
    const index = new Map<Element, number>();
    const headingIdx: number[] = [];
    blocks.forEach((b, i) => {
      index.set(b.el, i);
      if (b.kind === "heading") headingIdx.push(i);
    });
    this.model = {
      container,
      blocks,
      headingIdx,
      index,
      stream: buildStream(blocks.map((b) => b.text)),
      digest: buildDigest(blocks, { kind: container.kind, sig: container.sig }, { truncated }),
      scroller: findScroller(container.el),
    };
    this.dirty = false;

    const change = this.tracker.read(blocks);
    if (change.kind === "growth" || change.kind === "other") this.version++;
    if (change.kind === "growth") this.grew = true;
    const rewritten = change.kind === "rewrite" ? [...change.appeared, ...change.vanished] : [];
    if (rewritten.length || change.tickerHashes.length) {
      if (this.volatile.size > MAX_VOLATILE) this.volatile.clear();
      for (const h of rewritten) this.volatile.add(h);
      for (const h of change.tickerHashes) this.volatile.add(h);
    }
    this.lastHashes = blocks.map((b) => b.hash);
    return this.model;
  }

  /** Block hashes with the self-rewriting ones left out. */
  private stable(hashes: readonly string[]): string[] {
    return this.volatile.size ? hashes.filter((h) => !this.volatile.has(h)) : (hashes as string[]);
  }

  /** The page-level flags a digest carries when it is stored or compared. */
  private flags(m: Model): Pick<DocDigest, "dynamic" | "grows"> {
    return { ...(this.isDynamic(m) && { dynamic: true }), ...(this.grew && { grows: true }) };
  }

  /**
   * The digest as stored: flagged, and recording the paragraphs that change on their own (with
   * enough to recognise them next time) and the ones suspected of it.
   */
  private stored(m: Model): DocDigest {
    const volatile: VolatileRef[] = [];
    const suspects: string[] = [];
    if (this.volatile.size || this.suspects.size) {
      for (const b of m.blocks) {
        if (b.kind !== "paragraph") continue;
        if (this.volatile.has(b.hash)) {
          if (volatile.length >= MAX_STORED_VOLATILE) continue;
          const masked = maskedHash(b.text);
          const path = blockPath(b.el, m.container.el);
          const idle = this.idle.get(b.hash);
          volatile.push({ hash: b.hash, len: b.text.length, ...(masked && { masked }), ...(path && { path }), ...(idle && { idle }) });
        } else if (this.suspects.has(b.hash) && suspects.length < MAX_STORED_VOLATILE) {
          suspects.push(b.hash);
        }
      }
    }
    return {
      ...m.digest,
      ...this.flags(m),
      ...(volatile.length && { volatile }),
      ...(suspects.length && { suspects }),
    };
  }

  private isDynamic(m: Model): boolean {
    return m.container.feedLike || this.digestChanges >= DYNAMIC_CHANGE_COUNT;
  }

  /** A login wall where the article used to be: password field, and most of the text gone. */
  private looksAuthGated(baseline: DocDigest, m: Model): boolean {
    if (!this.doc.querySelector("input[type='password']")) return false;
    return m.digest.paragraphs.length < Math.max(3, baseline.paragraphs.length * 0.3);
  }

  /* ------------------------------ capture ------------------------------ */

  capture(keep?: ReadingAnchor["location"]): CaptureResult | null {
    const m = this.getModel();
    if (this.authGated) {
      // Do not replace a real baseline with a snapshot of a sign-in page.
      if (this.doc.querySelector("input[type='password']")) return null;
      this.authGated = false;
    }

    const sums = summarizeDigest(m.digest);
    // Text loading in as the reader scrolls is not churn, and neither is a block the page keeps rewriting.
    const hashes = this.stable(this.lastHashes ?? []);
    if (this.capturedHashes) {
      const kind = classifyChange(this.stable(this.capturedHashes), hashes).kind;
      if (kind === "rewrite" || kind === "other") this.digestChanges++;
    }
    this.capturedHashes = hashes;

    const dynamic = this.isDynamic(m);
    return {
      location: keep ?? this.captureLocation(m),
      digest: this.stored(m),
      contentHash: sums.textDigest,
      diffMeta: dynamic ? { supported: false, reason: "dynamic_spa", ...sums } : { supported: true, reason: "ok", ...sums },
    };
  }

  private blockIndexOf(m: Model, el: Element | null): number {
    for (let cur = el; cur && cur !== m.container.el.parentElement; cur = cur.parentElement) {
      const i = m.index.get(cur);
      if (i !== undefined) return i;
    }
    return -1;
  }

  /**
   * The block the reader is at. Preference order:
   *  1. a block that straddles the top edge of the viewport (they are mid-way through it);
   *  2. the first block whose top sits in the top 25% of the viewport;
   *  3. the first block further down.
   * Found by hit-testing a few points instead of measuring every block, so
   * cost does not grow with document length.
   */
  private findFocal(m: Model, top: number, height: number): { index: number; rect: DOMRect } | null {
    const s = m.scroller;
    const box = m.container.el.getBoundingClientRect();
    const left = Math.max(box.left, s.clientLeft());
    const right = Math.min(box.right, s.clientLeft() + s.width());
    const span = right > left ? right - left : s.width();
    const origin = right > left ? left : s.clientLeft();
    const xs = [0.5, 0.25, 0.75].map((f) => origin + span * f);
    const ys = [3, ...[0.06, 0.12, 0.18, 0.25, 0.35, 0.5, 0.75].map((f) => height * f)].map((dy) => top + dy);

    let hit = -1;
    probe: for (const y of ys) {
      for (const x of xs) {
        hit = this.blockIndexOf(m, this.doc.elementFromPoint(x, y));
        if (hit >= 0) break probe;
      }
    }
    if (hit < 0) return null;

    // Hit-testing can skip short blocks between probe points; step back to the first one below the top edge.
    for (let i = hit - 1, steps = 0; i >= 0 && steps < 200; i--, steps++) {
      const r = rectOf(m.blocks[i]!.el);
      if (!r) continue;
      if (r.bottom <= top + MIN_VISIBLE_PX) break;
      hit = i;
      if (r.top < top) break; // this one straddles the edge
    }
    let rect = rectOf(m.blocks[hit]!.el);
    // A block with only a sliver left on screen has been read; move on to the next visible one.
    for (let i = hit + 1; rect && rect.bottom <= top + MIN_VISIBLE_PX && i < m.blocks.length && i <= hit + 20; i++) {
      const next = rectOf(m.blocks[i]!.el);
      if (!next) continue;
      hit = i;
      rect = next;
    }
    return rect ? { index: hit, rect } : null;
  }

  private captureLocation(m: Model): ReadingAnchor["location"] {
    const s = m.scroller;
    const inset = topInset(s);
    const top = s.clientTop() + inset;
    const height = Math.max(1, s.height() - inset);
    const max = s.max();

    const location: ReadingAnchor["location"] = {
      viewportRatio: max > 0 ? clamp01(s.top() / max) : 0,
      scrollTopPx: Math.round(s.top()),
      zoom: window.devicePixelRatio,
    };

    const focal = this.findFocal(m, top, height);
    if (!focal) return location;
    const block = m.blocks[focal.index]!;

    // Where in the block the viewport's top edge falls.
    let offsetInBlock = 0;
    if (focal.rect.top < top - 4) {
      const caret = caretAt(this.doc, focal.rect.left + Math.min(8, focal.rect.width / 2), top + 6);
      if (caret && block.el.contains(caret.node)) {
        const before = this.doc.createRange();
        before.setStart(block.el, 0);
        before.setEnd(caret.node, caret.offset);
        offsetInBlock = normalizeText(before.toString()).length;
      } else if (focal.rect.height > 0) {
        offsetInBlock = Math.floor(((top - focal.rect.top) / focal.rect.height) * block.text.length);
      }
      offsetInBlock = clamp(offsetInBlock, 0, Math.max(0, block.text.length - 1));
    }
    this.describe(m, location, focal.index, offsetInBlock, top);
    return location;
  }

  /**
   * Fills in what identifies a point in the text: the quote starting `offsetInBlock` characters into
   * block `index`, and the section around it. `y` is the client-space height the point is measured from.
   */
  private describe(m: Model, location: ReadingAnchor["location"], index: number, offsetInBlock: number, y: number): void {
    const block = m.blocks[index]!;
    const quote = makeQuote(m.stream.text, m.stream.starts[index]! + offsetInBlock);
    if (quote) location.quote = quote;

    // Section context: nearest heading at or before the block.
    let h = -1;
    for (let lo = 0, hi = m.headingIdx.length - 1; lo <= hi; ) {
      const mid = (lo + hi) >> 1;
      if (m.headingIdx[mid]! <= index) {
        h = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    let headingEl: Element | undefined;
    if (h >= 0) {
      const refs = m.headingIdx.map((i) => m.blocks[i]!);
      location.headingPath = headingPathFor(refs, h);
      headingEl = refs[h]!.el;
      const extent = this.sectionExtent(m, h);
      if (extent && extent.bottom > extent.top) {
        location.sectionRatio = clamp01((y - extent.top) / (extent.bottom - extent.top));
      }
    }

    const id = block.el.id || headingEl?.id;
    if (id) location.elementId = id;
    location.cssSelectorHint = cssHint(block.el, m.container.el);
  }

  /**
   * The position of the text the reader has selected, or null when nothing in the article is
   * selected. The quote starts at the first selected word, so that is where a restore lands.
   */
  pin(): ReadingAnchor["location"] | null {
    const selection = this.doc.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (!normalizeText(range.toString())) return null;

    const m = this.getModel();
    const startNode = range.startContainer;
    let index = this.blockIndexOf(m, startNode instanceof Element ? startNode : startNode.parentElement);
    let offsetInBlock = 0;
    let y: number | undefined;
    if (index >= 0) {
      const block = m.blocks[index]!;
      const before = this.doc.createRange();
      before.setStart(block.el, 0);
      before.setEnd(startNode, range.startOffset);
      offsetInBlock = selectionOffset(block.text, normalizeText(before.toString()).length);
      // Selected from the end of one block into the next: the first selected word is in the next one.
      if (offsetInBlock >= block.text.length && index + 1 < m.blocks.length && range.intersectsNode(m.blocks[index + 1]!.el)) {
        index++;
        offsetInBlock = 0;
      } else {
        y = Array.from(range.getClientRects()).find((r) => r.width > 0 || r.height > 0)?.top;
      }
    } else {
      // The selection starts outside the text (in a gap, a caption, the page chrome) and runs into it.
      index = m.blocks.findIndex((b) => range.intersectsNode(b.el));
      if (index < 0) return null;
    }
    y ??= rectOf(m.blocks[index]!.el)?.top;
    if (y === undefined) return null;

    const s = m.scroller;
    const max = s.max();
    // Where a restore will scroll to: the fallback tiers should land there too.
    const target = scrollTopFor(s, y, topInset(s) + RESTORE_PAD_PX);
    const location: ReadingAnchor["location"] = {
      viewportRatio: max > 0 ? clamp01(target / max) : 0,
      scrollTopPx: Math.round(target),
      zoom: window.devicePixelRatio,
      pinned: true,
    };
    this.describe(m, location, index, offsetInBlock, y);
    return location.quote ? location : null;
  }

  /** Client-space top/bottom of the section opened by heading number `h` (index into headingIdx). */
  private sectionExtent(m: Model, h: number): { top: number; bottom: number } | null {
    const heading = m.blocks[m.headingIdx[h]!]!;
    const start = rectOf(heading.el);
    if (!start) return null;
    for (let n = h + 1; n < m.headingIdx.length; n++) {
      const next = m.blocks[m.headingIdx[n]!]!;
      if (next.level > heading.level) continue;
      const r = rectOf(next.el);
      if (r) return { top: start.top, bottom: r.top };
    }
    return { top: start.top, bottom: m.container.el.getBoundingClientRect().bottom };
  }

  /* ------------------------------ restore ------------------------------ */

  /** Best restoration currently possible, following the fallback chain for HTML/reader. */
  private attempt(anchor: ReadingAnchor, mayLoad: boolean): Attempt | null {
    const m = this.getModel();
    const s = m.scroller;
    const loc = anchor.location;
    const inset = topInset(s);

    // Tier: normalized quote + prefix/suffix.
    if (loc.quote?.exact) {
      const match = findQuote(m.stream.text, loc.quote);
      if (match) {
        const bi = blockIndexAt(m.stream, match.start);
        const block = m.blocks[bi]!;
        const within = match.start - m.stream.starts[bi]!;
        const range = within > 0 ? rangeAtOffset(block.el, within) : null;
        const y = range?.getClientRects()[0]?.top ?? rectOf(block.el)?.top;
        if (y !== undefined) {
          return {
            tier: "html_quote_match",
            rank: 2,
            top: scrollTopFor(s, y, inset + RESTORE_PAD_PX),
            scroller: s,
            approx: !match.exact,
            highlight: () => {
              const quoteRange = rangeAtOffset(block.el, within, Math.min(match.end - match.start, block.text.length - within));
              if (quoteRange) flashRange(quoteRange);
            },
          };
        }
      }
    }

    // Tier: element id, or heading path + position within that section.
    const section = this.attemptSection(m, loc, inset);
    if (section) return section;

    // The saved text is not here. On a page that loads more as you scroll, it may simply not have
    // loaded yet: when the reader was further down than the page currently reaches, go to the end
    // so the page fetches more, and try again as it arrives.
    const savedTop = loc.scrollTopPx;
    if (mayLoad && loc.quote?.exact && typeof savedTop === "number" && loc.zoom === window.devicePixelRatio) {
      if (savedTop > s.max() + 1) {
        this.loadFrom ??= s.max();
        return { tier: "viewport_ratio", rank: 5, top: s.max(), scroller: s, approx: true, loading: true };
      }
      // It grew past the saved offset. What is above was loaded in the same order, so the offset is a better guess than a ratio.
      if (this.loadFrom !== undefined && s.max() > this.loadFrom) {
        return { tier: "scroll_top_px", rank: 5, top: savedTop, scroller: s, approx: true };
      }
    }

    // Tier: clamped viewport ratio.
    if (typeof loc.viewportRatio === "number" && s.max() > 0) {
      return { tier: "viewport_ratio", rank: 5, top: clamp01(loc.viewportRatio) * s.max(), scroller: s, approx: true };
    }

    // Tier: raw pixel offset, only when content and zoom are provably the same.
    if (
      typeof loc.scrollTopPx === "number" &&
      anchor.identity.contentHash === summarizeDigest(m.digest).textDigest &&
      loc.zoom === window.devicePixelRatio
    ) {
      return { tier: "scroll_top_px", rank: 6, top: clamp(loc.scrollTopPx, 0, s.max()), scroller: s };
    }
    return null;
  }

  private attemptSection(m: Model, loc: ReadingAnchor["location"], inset: number): Attempt | null {
    const s = m.scroller;
    let h = -1;

    if (loc.elementId) {
      const el = this.doc.getElementById(loc.elementId);
      const bi = el ? m.index.get(el) : undefined;
      if (el && bi !== undefined && m.blocks[bi]!.kind === "heading") {
        h = m.headingIdx.indexOf(bi);
      } else if (el) {
        const r = rectOf(el);
        if (r) {
          return { tier: "heading_section_ratio", rank: 3, top: scrollTopFor(s, r.top, inset + RESTORE_PAD_PX), scroller: s };
        }
      }
    }
    if (h < 0 && loc.headingPath?.length) {
      h = matchHeadingPath(m.headingIdx.map((i) => m.blocks[i]!), loc.headingPath);
    }
    if (h < 0) return null;

    const extent = this.sectionExtent(m, h);
    if (!extent) return null;
    const ratio = clamp01(loc.sectionRatio ?? 0);
    const y = extent.top + ratio * Math.max(0, extent.bottom - extent.top);
    // At ratio 0 the heading itself is the target, so give it the usual padding.
    return {
      tier: "heading_section_ratio",
      rank: 3,
      top: scrollTopFor(s, y, inset + (ratio === 0 ? RESTORE_PAD_PX : 0)),
      scroller: s,
      approx: true,
    };
  }

  async restore(anchor: ReadingAnchor, opts: { grace: boolean }): Promise<RestoreResult> {
    const label = SURFACE_LABEL[this.surface];
    this.loadFrom = undefined;
    const result = await restoreWithGrace({
      attempt: () => this.attempt(anchor, opts.grace),
      observeRoot: this.doc.body ?? this.doc.documentElement,
      onUserScroll: (fn) => this.onCancel(fn),
      contentVersion: () => this.version,
      grace: opts.grace,
    });
    const cancelled = result.cancelled;
    let attempt = result.attempt;

    if (attempt?.loading) {
      // Still waiting for the page to load the saved text when the window closed.
      if (cancelled) return { restored: false, tier: "none", badgeText: "Not restored: you scrolled first" };
      if (this.getModel().scroller.max() > (this.loadFrom ?? 0) + 1) {
        return {
          restored: false,
          tier: "none",
          badgeText: "Saved position not reached: this page loads as you scroll and stopped before it",
        };
      }
      // Nothing more loaded, so the page is just shorter than it was: place the reader proportionally.
      attempt = this.attempt(anchor, false);
      attempt?.scroller.scrollTo(attempt.top);
    }

    if (!attempt) {
      return {
        restored: false,
        tier: "none",
        badgeText: cancelled ? "Not restored: you scrolled first" : "Saved position not found on this page",
      };
    }
    if (!cancelled) attempt.highlight?.();

    switch (attempt.tier) {
      case "html_quote_match":
        return {
          restored: true,
          tier: attempt.tier,
          badgeText: anchor.location.pinned
            ? `Restored to the text you selected${attempt.approx ? ", approximately" : ""} (${label})`
            : `Restored via ${attempt.approx ? "approximate quote match" : "quote match"} (${label})`,
        };
      case "heading_section_ratio":
        return { restored: true, tier: attempt.tier, badgeText: `Restored via heading section (${label}), approximate` };
      case "scroll_top_px":
        return { restored: true, tier: attempt.tier, badgeText: `Restored via saved scroll offset (${label})` };
      default:
        return { restored: true, tier: "viewport_ratio", badgeText: `Restored via scroll ratio (${label}), approximate` };
    }
  }

  /* -------------------------------- diff -------------------------------- */

  diff(baseline: DocDigest | undefined, previous: ReadingAnchor | undefined): DiffOutcome {
    if (!baseline || !previous) return { available: false, reason: "no_baseline" };
    const m = this.getModel();
    this.authGated = this.looksAuthGated(baseline, m);
    if (this.authGated) {
      return {
        available: false,
        reason: "auth_gated",
        detail: "This looks like a sign-in page, not the document you saved.",
      };
    }
    // Paragraphs that change on their own would show up as changes on every visit; compare without
    // them. Ones known from an earlier visit are recognised by where they stand, since their text
    // has moved on, and ones that only ever differ between visits are learned from the baseline.
    const current = m.blocks.filter((b) => b.kind === "paragraph");
    const inherited = inheritVolatile(baseline, current, (path) => {
      let el: Element | null = null;
      try {
        el = m.container.el.querySelector(path);
      } catch {
        // a stored selector this browser does not accept
      }
      const bi = el ? m.index.get(el) : undefined;
      return bi === undefined ? -1 : current.indexOf(m.blocks[bi]!);
    });
    for (const [hash, idle] of inherited.volatile) {
      this.volatile.add(hash);
      this.idle.set(hash, idle);
    }
    for (const hash of inherited.suspects) this.suspects.add(hash);

    const paragraphs = this.stable(m.digest.paragraphs);
    const selfRewritten = m.digest.paragraphs.length - paragraphs.length;
    const compared: DocDigest = { ...m.digest, ...this.flags(m), ...(selfRewritten && { paragraphs }) };
    return diffDigests(baseline, compared, { docKey: previous.docKey, anchorId: previous.anchorId }, { selfRewritten });
  }
}
