import type { DiffOutcome, DiffUnavailableReason } from "../../shared/types";

const UNAVAILABLE: Record<Exclude<DiffUnavailableReason, "ok">, string> = {
  sandboxed_pdf: "Diff unavailable (built-in PDF)",
  dynamic_spa: "Diff unavailable (dynamic page)",
  auth_gated: "Diff unavailable (sign-in required)",
  no_baseline: "Nothing to compare with yet",
};

const CONFIDENCE_TONE = { high: "good", medium: "warn", low: "bad" } as const;

function Count({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd class={value === 0 ? "zero" : ""}>{value}</dd>
    </div>
  );
}

/** "What changed since you left". An unavailable diff is stated as such, never shown as zero changes. */
export function DiffCard({ diff }: { diff?: DiffOutcome }) {
  if (!diff) return null;
  if (!diff.available) {
    return (
      <section class="card">
        <h2>Changes since you left</h2>
        <p class="title">{UNAVAILABLE[diff.reason]}</p>
        <p class="muted small">
          {diff.detail ?? "A comparison needs a snapshot from an earlier visit. One is saved when you leave this page."}
        </p>
      </section>
    );
  }
  const s = diff.summary;
  const total = s.paragraphsAdded + s.paragraphsRemoved + s.codeBlocksChanged + s.headingsChanged;
  return (
    <section class="card">
      <div class="row spread">
        <h2>Changes since you left</h2>
        <span class={`chip ${CONFIDENCE_TONE[s.confidence]}`}>{s.confidence} confidence</span>
      </div>
      {total === 0 ? (
        <p class="title">No changes detected</p>
      ) : (
        <dl class="counts">
          <Count label="Paragraphs added" value={s.paragraphsAdded} />
          <Count label="Paragraphs removed" value={s.paragraphsRemoved} />
          <Count label="Code blocks changed" value={s.codeBlocksChanged} />
          <Count label="Headings changed" value={s.headingsChanged} />
        </dl>
      )}
      {total > 0 && s.paragraphsAdded > 0 && s.paragraphsRemoved > 0 && (
        <p class="muted small">An edited paragraph counts once as added and once as removed.</p>
      )}
      {s.notes && <p class="muted small">{s.notes}</p>}
    </section>
  );
}
