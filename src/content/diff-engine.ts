import { hashText, normalizeCode, normalizeText } from "../shared/text";
import type { ContainerKind, DiffOutcome, DiffSummary, DocDigest } from "../shared/types";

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

export function buildDigest(
  blocks: ReadonlyArray<Pick<Block, "kind" | "hash">>,
  container: { kind: ContainerKind; sig: string },
  flags: { truncated?: boolean; dynamic?: boolean } = {},
): DocDigest {
  const digest: DocDigest = { v: 1, paragraphs: [], headings: [], code: [], container };
  for (const b of blocks) {
    if (b.kind === "paragraph") digest.paragraphs.push(b.hash);
    else if (b.kind === "heading") digest.headings.push(b.hash);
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
  return { added, removed: base.length - shared, shared };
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
): DiffOutcome {
  if (baseline.dynamic || current.dynamic) {
    return {
      available: false,
      reason: "dynamic_spa",
      detail: "This page keeps changing its own content, so a change count would be noise.",
    };
  }

  const p = multisetDiff(baseline.paragraphs, current.paragraphs);
  const c = multisetDiff(baseline.code, current.code);
  const h = multisetDiff(baseline.headings, current.headings);

  const maxHeadings = Math.max(baseline.headings.length, current.headings.length);
  const headingOverlap = maxHeadings === 0 ? 1 : h.shared / maxHeadings;
  const totalParagraphs = baseline.paragraphs.length + current.paragraphs.length;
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
  } else if (containerMatch === "full" && headingOverlap >= 0.6 && churn <= 0.5 && !truncated) {
    confidence = "high";
  } else {
    confidence = "medium";
    if (containerMatch === "partial") notes.push("The article container differs from last time.");
    else if (containerMatch === "none") notes.push("No article container found; the whole page was compared.");
  }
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
