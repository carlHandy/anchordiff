import type { RestoreResult, RestoreTier } from "../../shared/types";

/** Exact tiers read as "good"; approximate fallbacks are marked so nobody mistakes them for precise. */
const TONE: Record<RestoreTier, "good" | "warn" | ""> = {
  pdf_quote_bbox: "good",
  html_quote_match: "good",
  heading_section_ratio: "warn",
  pdf_page_hint: "warn",
  viewport_ratio: "warn",
  scroll_top_px: "warn",
  none: "",
};

export function RestoreBadge({ result, restoring }: { result?: RestoreResult; restoring?: boolean }) {
  if (restoring) return <span class="chip">Restoring position…</span>;
  if (!result) return null;
  return (
    <span class={`chip ${TONE[result.tier]}`} title={`Restore tier: ${result.tier}`} style="white-space: normal">
      {result.badgeText}
    </span>
  );
}
