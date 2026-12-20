import { hashText, normalizeCode, normalizeText } from "../shared/text";
import type { ContainerKind, DiffOutcome, DiffSummary, DocDigest, VolatileRef } from "../shared/types";

export type BlockKind = "paragraph" | "heading" | "code";

export interface Block {
  kind: BlockKind;
  /** Normalized text, as it appears in the quote stream. */
  text: string;
  /** Digest hash. For code this hashes a form that keeps line structure. */
  hash: string;
  /** 1-6 for headings, 0 otherwise. */
  level: number;
  el: Element;
}

export const BLOCK_SELECTOR = "p,pre,blockquote,li,h1,h2,h3,h4,h5,h6,article";
/** Used only when a page has almost no semantic blocks (text laid out in bare divs). */
const LOOSE_SELECTOR = `${BLOCK_SELECTOR},div,section,td,dd`;
/** Extraction stops here so pathological documents stay bounded. */
export const MAX_BLOCKS = 20_000;

const EXCLUDED = "nav,aside,template,dialog,[role='dialog'],[hidden],[aria-hidden='true'],[data-anchordiff]";

function isExcluded(el: Element): boolean {
  if (el.closest(EXCLUDED)) return true;
  if (el.parentElement?.closest("pre")) return true;
  const footer = el.closest("footer");
  return !!footer && !footer.closest("article,main"); // site footer, not an article's own
}

function collect(root: Element, selector: string, max: number, minParagraph: number) {
  const els = root.querySelectorAll(selector);
  const blocks: Block[] = [];
  let truncated = false;
  for (let i = 0; i < els.length; i++) {
    const el = els[i]!;
    const tag = el.localName;
    // Leaf blocks only: a blockquote or li that wraps paragraphs is represented by those paragraphs.
    if (tag !== "pre" && el.querySelector(selector)) continue;
    if (isExcluded(el)) continue;
    if (blocks.length >= max) {
      truncated = true;
      break;
    }
    const raw = el.textContent ?? "";
    const text = normalizeText(raw);
    if (tag === "pre") {
      if (text) blocks.push({ kind: "code", text, hash: hashText(normalizeCode(raw)), level: 0, el });
    } else if (tag.length === 2 && tag[0] === "h" && tag[1]! >= "1" && tag[1]! <= "6") {
      if (text) blocks.push({ kind: "heading", text, hash: hashText(text), level: Number(tag[1]), el });
    } else if (text.length >= minParagraph) {
      blocks.push({ kind: "paragraph", text, hash: hashText(text), level: 0, el });
    }
  }
  return { blocks, truncated };
}

/** Leaf content blocks under `root`, in document order. Single pass; bounded by `max`. */
export function extractBlocks(root: Element, max = MAX_BLOCKS): { blocks: Block[]; truncated: boolean } {
  const strict = collect(root, BLOCK_SELECTOR, max, 2);
  if (strict.blocks.length >= 3) return strict;
  const loose = collect(root, LOOSE_SELECTOR, max, 40);
  return loose.blocks.length > strict.blocks.length ? loose : strict;
}

/** Paragraphs longer than this are prose, not a stamp or a counter. */
export const MASK_MAX = 200;

/** The text with its numbers, and the plural that follows a number, taken out: "3 hours ago" and "1 hour ago" read the same. */
export function maskNumbers(text: string): string {
  return text.replace(/\d+(?:[.,:/-]\d+)*/g, "#").replace(/(# ?[a-z]+?)s\b/gi, "$1");
}

/** Hash of the number-masked text, for short paragraphs that contain a number. */
export function maskedHash(text: string): string | undefined {
  return text.length <= MASK_MAX && /\d/.test(text) ? hashText(maskNumbers(text)) : undefined;
}

export function buildDigest(
  blocks: ReadonlyArray<Pick<Block, "kind" | "hash"> & { text?: string }>,
  container: { kind: ContainerKind; sig: string },
  flags: { truncated?: boolean; dynamic?: boolean } = {},
): DocDigest {
  const digest: DocDigest = { v: 1, paragraphs: [], headings: [], code: [], container };
  for (const b of blocks) {
    if (b.kind === "paragraph") {
      const masked = b.text === undefined ? undefined : maskedHash(b.text);
      if (masked) (digest.masked ??= {})[digest.paragraphs.length] = masked;
      digest.paragraphs.push(b.hash);
    } else if (b.kind === "heading") digest.headings.push(b.hash);
    else digest.code.push(b.hash);
  }
  if (flags.truncated) digest.truncated = true;
  if (flags.dynamic) digest.dynamic = true;
  return digest;
}

/** Whole-document fingerprints stored on the anchor itself (`diffMeta`). */
export function summarizeDigest(d: DocDigest): { textDigest: string; headingDigest: string } {
  return {
    textDigest: hashText(`${d.paragraphs.join(",")}|${d.code.join(",")}`),
    headingDigest: hashText(d.headings.join(",")),
  };
}

function multisetDiff(base: string[], current: string[]) {
  const counts = new Map<string, number>();
  for (const h of base) counts.set(h, (counts.get(h) ?? 0) + 1);
  let added = 0;
  let shared = 0;
  for (const h of current) {
    const c = counts.get(h);
    if (c) {
      counts.set(h, c - 1);
      shared++;
    } else {
      added++;
    }
  }
  return { added, removed: base.length - shared, shared, skipped: 0, baseLen: base.length, curLen: current.length };
}

/**
 * multisetDiff for pages that load more text as you scroll. Whatever lies
 * beyond the last block both sides share had not loaded on one of the visits,
 * so it is left out (`skipped`) instead of being counted as added or removed.
 */
function loadedDiff(base: string[], current: string[]): ReturnType<typeof multisetDiff> {
  // Base positions of each hash, last first, so pop() hands them out in document order.
  const slots = new Map<string, number[]>();
  for (let i = base.length - 1; i >= 0; i--) {
    const list = slots.get(base[i]!);
    if (list) list.push(i);
    else slots.set(base[i]!, [i]);
  }
  let shared = 0;
  let lastBase = -1;
  let lastCur = -1;
  for (let j = 0; j < current.length; j++) {
    const i = slots.get(current[j]!)?.pop();
    if (i === undefined) continue;
    shared++;
    if (i > lastBase) lastBase = i;
    lastCur = j;
  }
  if (!shared) return multisetDiff(base, current); // nothing in common: not a partial load of the same text
  const baseLen = lastBase + 1;
  const curLen = lastCur + 1;
  return {
    added: curLen - shared,
    removed: baseLen - shared,
    shared,
    skipped: base.length - baseLen + (current.length - curLen),
    baseLen,
    curLen,
  };
}

/** How far to look for a surviving neighbour when locating a changed paragraph's slot. */
const SLOT_REACH = 3;
/** A volatile paragraph that has not changed on this many visits in a row is ordinary text again. */
const VOLATILE_IDLE_MAX = 3;
/** How much the length may differ for a successor found at the stored element path, and for one found only by its neighbours. */
const PATH_TOLERANCE = 1;
const SLOT_TOLERANCE = 0.25;

export interface Inherited {
  /** Current paragraphs that are volatile, with the number of visits in a row they have gone unchanged. */
  volatile: Map<string, number>;
  /** Current paragraphs that changed in numbers only since the baseline, for the first time. */
  suspects: string[];
}

/**
 * What an earlier visit knew about paragraphs that change on their own, applied
 * to the current text.
 *
 * A volatile paragraph of the baseline is found again as itself, or as the new
 * paragraph in its place: at the stored element path, else between the nearest
 * neighbours that survived. A candidate must look like what it replaces (same
 * text apart from numbers, or a similar length), so that a new paragraph which
 * happens to take the slot is still counted.
 *
 * Text that differs on every visit without ever changing while the page is
 * open ("3 hours ago", a view count) is learned here instead: a paragraph
 * replaced in place with only its numbers changed becomes a suspect, and one
 * that does so again on the next visit becomes volatile.
 */
export function inheritVolatile(
  baseline: DocDigest,
  current: ReadonlyArray<{ hash: string; text: string }>,
  byPath: (path: string) => number = () => -1,
): Inherited {
  const out: Inherited = { volatile: new Map(), suspects: [] };
  const refs: VolatileRef[] = (baseline.volatile ?? []).map((v) => (typeof v === "string" ? { hash: v } : v));
  const masked = baseline.masked ?? {};
  let numeric = false;
  for (const _ in masked) {
    numeric = true;
    break;
  }
  if (!refs.length && !numeric) return out;

  const base = baseline.paragraphs;
  const inBase = new Set(base);
  const baseAt = new Map<string, number>();
  base.forEach((h, i) => {
    if (!baseAt.has(h)) baseAt.set(h, i);
  });
  const at = new Map<string, number>();
  current.forEach((p, j) => {
    if (!at.has(p.hash)) at.set(p.hash, j);
  });

  /** Index of the new paragraph standing where base[i] stood, or -1. */
  const slot = (i: number): number => {
    for (let d = 1; d <= SLOT_REACH; d++) {
      const before = i - d >= 0 ? at.get(base[i - d]!) : undefined;
      const after = i + d < base.length ? at.get(base[i + d]!) : undefined;
      const j = before !== undefined ? before + d : after !== undefined ? after - d : -1;
      if (j < 0) continue;
      const candidate = current[j];
      return candidate && !inBase.has(candidate.hash) ? j : -1;
    }
    return -1;
  };
  const fits = (ref: VolatileRef, text: string, tolerance: number): boolean => {
    if (ref.len === undefined) return true; // hash-only entry: nothing to compare with
    if (ref.masked && ref.masked === maskedHash(text)) return true;
    return Math.abs(text.length - ref.len) <= Math.max(4, ref.len * tolerance);
  };

  for (const ref of refs) {
    if (at.has(ref.hash)) {
      const idle = (ref.idle ?? 0) + 1;
      if (idle < VOLATILE_IDLE_MAX) out.volatile.set(ref.hash, idle);
      continue;
    }
    let j = ref.path ? byPath(ref.path) : -1;
    const found = j >= 0 ? current[j] : undefined;
    if (!found || inBase.has(found.hash) || !fits(ref, found.text, PATH_TOLERANCE)) {
      const i = baseAt.get(ref.hash);
      j = i === undefined ? -1 : slot(i);
      if (j >= 0 && !fits(ref, current[j]!.text, SLOT_TOLERANCE)) j = -1;
    }
    if (j >= 0) out.volatile.set(current[j]!.hash, 0);
  }

  if (numeric) {
    const known = new Set(refs.map((r) => r.hash));
    const suspects = new Set(baseline.suspects);
    for (const key in masked) {
      const i = Number(key);
      const hash = base[i];
      if (hash === undefined || at.has(hash) || known.has(hash)) continue;
      const j = slot(i);
      if (j < 0 || maskedHash(current[j]!.text) !== masked[i]) continue;
      const successor = current[j]!.hash;
      if (suspects.has(hash)) out.volatile.set(successor, 0);
      else out.suspects.push(successor);
    }
  }
  return out;
}

export type BlockChangeKind = "none" | "growth" | "rewrite" | "other";

export interface BlockChange {
  kind: BlockChangeKind;
  appeared: string[];
  vanished: string[];
}

/** A page counts as "already rendered" when this share of its blocks survives a change. */
const RENDERED_SHARE = 0.8;

/**
 * What happened between two readings of the same open page:
 *  - growth: text was added and (almost) nothing went away (load-on-scroll, a spinner giving way to content);
 *  - rewrite: a rendered page replaced a few of its own blocks (a clock, a live counter);
 *  - other: anything bigger, such as a re-render or content being removed.
 */
export function classifyChange(prev: readonly string[], next: readonly string[]): BlockChange {
  const counts = new Map<string, number>();
  for (const h of prev) counts.set(h, (counts.get(h) ?? 0) + 1);
  const appeared: string[] = [];
  for (const h of next) {
    const c = counts.get(h);
    if (c) counts.set(h, c - 1);
    else appeared.push(h);
  }
  const vanished: string[] = [];
  for (const [h, c] of counts) for (let n = 0; n < c; n++) vanished.push(h);

  let kind: BlockChangeKind;
  if (!appeared.length && !vanished.length) kind = "none";
  else if (!vanished.length) kind = "growth";
  else if (prev.length - vanished.length < prev.length * RENDERED_SHARE) kind = "other";
  else if (appeared.length >= vanished.length * 4) kind = "growth";
  else kind = appeared.length ? "rewrite" : "other";
  return { kind, appeared, vanished };
}

/**
 * Compares the current digest with the baseline from the previous anchor.
 *
 * Counting is by content, not position: moving a paragraph is not a change,
 * and an edited paragraph counts once as added and once as removed. A changed
 * code block or heading counts once, whether it was edited, added or removed.
 * Linear in the number of blocks.
 */
export function diffDigests(
  baseline: DocDigest,
  current: DocDigest,
  ref: { docKey: string; anchorId: string },
  /** `selfRewritten`: paragraphs the caller left out of `current` because the page rewrites them on its own. */
  opts: { selfRewritten?: number } = {},
): DiffOutcome {
  if (baseline.dynamic || current.dynamic) {
    return {
      available: false,
      reason: "dynamic_spa",
      detail: "This page keeps changing its own content, so a change count would be noise.",
    };
  }

  const diff = baseline.grows || current.grows ? loadedDiff : multisetDiff;
  const p = diff(baseline.paragraphs, current.paragraphs);
  const c = diff(baseline.code, current.code);
  const h = diff(baseline.headings, current.headings);
  const skipped = p.skipped + c.skipped + h.skipped;

  // Each self-rewritten paragraph left out of `current` has a stale counterpart in the baseline.
  const selfRewritten = opts.selfRewritten ?? 0;
  p.removed = Math.max(0, p.removed - selfRewritten);

  const maxHeadings = Math.max(h.baseLen, h.curLen);
  const headingOverlap = maxHeadings === 0 ? 1 : h.shared / maxHeadings;
  const totalParagraphs = p.baseLen + p.curLen;
  const churn = totalParagraphs === 0 ? 0 : (p.added + p.removed) / totalParagraphs;

  const sameContainer = baseline.container.sig === current.container.sig;
  const containerMatch =
    baseline.container.kind === "body" && current.container.kind === "body"
      ? "none"
      : sameContainer
        ? "full"
        : "partial";
  const truncated = !!(baseline.truncated || current.truncated);

  const notes: string[] = [];
  let confidence: DiffSummary["confidence"];
  if ((totalParagraphs >= 10 && churn > 0.8) || (containerMatch === "none" && headingOverlap < 0.5)) {
    confidence = "low";
    notes.push("Most of the page differs from the saved baseline; it may be dynamic or rewritten.");
  } else if (containerMatch === "full" && headingOverlap >= 0.6 && churn <= 0.5 && !truncated && !skipped) {
    confidence = "high";
  } else {
    confidence = "medium";
    if (containerMatch === "partial") notes.push("The article container differs from last time.");
    else if (containerMatch === "none") notes.push("No article container found; the whole page was compared.");
  }
  if (skipped) notes.push("This page loads more as you scroll; only the part loaded on both visits was compared.");
  if (selfRewritten) notes.push("Text this page rewrites on its own was left out.");
  if (truncated) notes.push(`Only the first ${MAX_BLOCKS.toLocaleString("en")} blocks were compared.`);

  const summary: DiffSummary = {
    docKey: ref.docKey,
    comparedAgainstAnchorId: ref.anchorId,
    paragraphsAdded: p.added,
    paragraphsRemoved: p.removed,
    codeBlocksChanged: Math.max(c.added, c.removed),
    headingsChanged: Math.max(h.added, h.removed),
    confidence,
  };
  if (notes.length) summary.notes = notes.join(" ");
  return { available: true, summary };
}

export function totalChanges(s: DiffSummary): number {
  return s.paragraphsAdded + s.paragraphsRemoved + s.codeBlocksChanged + s.headingsChanged;
}
