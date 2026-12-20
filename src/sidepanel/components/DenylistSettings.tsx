import { useState } from "preact/hooks";
import { DEFAULT_DENYLIST, normalizeDenyEntry } from "../../shared/settings";

interface Props {
  entries: string[];
  onChange: (entries: string[]) => void;
  /** Host of the page in the active tab, offered as a one-click entry. */
  currentHost?: string;
}

export function DenylistSettings({ entries, onChange, currentHost }: Props) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");

  const add = (raw: string) => {
    const entry = normalizeDenyEntry(raw);
    if (!entry) {
      setError("Enter a site like example.com, an address like https://example.com/private, or a scheme like file://");
      return;
    }
    setError("");
    setDraft("");
    if (!entries.includes(entry)) onChange([...entries, entry]);
  };

  return (
    <section class="card">
      <h2>Never run on</h2>
      <p class="muted small">
        Nothing is saved or restored on these sites, even where AnchorDiff has site access. Subdomains are included.
      </p>
      <form
        class="row"
        onSubmit={(e) => {
          e.preventDefault();
          add(draft);
        }}
      >
        <input
          id="denylist-entry"
          type="text"
          placeholder="example.com"
          aria-label="Site to exclude"
          value={draft}
          onInput={(e) => setDraft(e.currentTarget.value)}
        />
        <button class="btn" type="submit">
          Add
        </button>
      </form>
      {error && <p class="error small">{error}</p>}
      {currentHost && !entries.includes(currentHost) && (
        <button class="btn" type="button" onClick={() => add(currentHost)}>
          Exclude {currentHost}
        </button>
      )}
      <ul class="plain">
        {entries.map((entry) => (
          <li key={entry}>
            <code>{entry}</code>
            <button class="btn quiet" type="button" onClick={() => onChange(entries.filter((e) => e !== entry))}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      <p class="muted small">
        Always excluded: {DEFAULT_DENYLIST.slice(0, 3).map((d, i) => (
          <>
            {i > 0 && ", "}
            <code>{d}</code>
          </>
        ))}{" "}
        and other browser-internal pages.
      </p>
    </section>
  );
}
