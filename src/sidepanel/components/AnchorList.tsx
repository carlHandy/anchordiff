import { useEffect, useState } from "preact/hooks";
import { SURFACE_LABEL } from "../../content/surface";
import { ANCHOR_PREFIX, type AnchorStore, type StoredAnchor } from "../../shared/storage";
import type { ReadingAnchor } from "../../shared/types";

const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

export function timeAgo(ts: number, now = Date.now()): string {
  const minutes = Math.round((ts - now) / 60_000);
  if (Math.abs(minutes) < 1) return "just now";
  if (Math.abs(minutes) < 60) return rtf.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return rtf.format(hours, "hour");
  return rtf.format(Math.round(hours / 24), "day");
}

function position(a: ReadingAnchor): string {
  const loc = a.location;
  if (loc.pageNumber) return a.identity.pageCount ? `page ${loc.pageNumber} of ${a.identity.pageCount}` : `page ${loc.pageNumber}`;
  if (typeof loc.viewportRatio === "number") return `${Math.round(loc.viewportRatio * 100)}% through`;
  return "position unknown";
}

function displayUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.host + (u.pathname === "/" ? "" : u.pathname);
  } catch {
    return url;
  }
}

export function AnchorList({ store }: { store: AnchorStore }) {
  const [items, setItems] = useState<StoredAnchor[] | null>(null);
  const [query, setQuery] = useState("");

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        setItems(await store.list());
      } catch {
        setItems([]);
      }
    };
    const onChanged = (changes: Record<string, unknown>, area: string) => {
      if (area !== "local" || !Object.keys(changes).some((k) => k.startsWith(ANCHOR_PREFIX))) return;
      clearTimeout(timer);
      timer = setTimeout(load, 300);
    };
    void load();
    chrome.storage.onChanged.addListener(onChanged);
    return () => {
      clearTimeout(timer);
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, [store]);

  if (!items) return <p class="muted">Loading…</p>;
  if (!items.length) {
    return (
      <section class="card">
        <p class="title">No saved positions yet</p>
        <p class="muted small">Positions are saved when you stop scrolling or leave a page AnchorDiff is active on.</p>
      </section>
    );
  }

  const q = query.trim().toLowerCase();
  const shown = q
    ? items.filter(({ anchor }) => `${anchor.identity.title ?? ""} ${anchor.identity.url}`.toLowerCase().includes(q))
    : items;

  return (
    <>
      <input
        id="anchor-search"
        type="search"
        placeholder={`Search ${items.length} saved position${items.length === 1 ? "" : "s"}`}
        aria-label="Search saved positions"
        value={query}
        onInput={(e) => setQuery(e.currentTarget.value)}
      />
      <ul class="list">
        {shown.map(({ anchor, lastAccessedAt }) => (
          <li class="card" key={anchor.docKey}>
            <div class="row spread" style="flex-wrap: nowrap; align-items: flex-start">
              <a
                class="doc"
                href={anchor.identity.url}
                onClick={(e) => {
                  e.preventDefault();
                  void chrome.tabs.create({ url: anchor.identity.url });
                }}
              >
                {anchor.identity.title || displayUrl(anchor.identity.url)}
              </a>
              <button
                class="btn quiet"
                type="button"
                aria-label={`Forget saved position for ${anchor.identity.title || anchor.identity.url}`}
                onClick={() => void store.remove(anchor.docKey)}
              >
                Forget
              </button>
            </div>
            <p class="muted small">{displayUrl(anchor.identity.url)}</p>
            <div class="row small">
              <span class="chip plain">{SURFACE_LABEL[anchor.surface]}</span>
              <span class="muted">
                {position(anchor)} · {timeAgo(lastAccessedAt)}
              </span>
            </div>
          </li>
        ))}
      </ul>
      {!shown.length && <p class="muted">Nothing matches “{query}”.</p>}
    </>
  );
}
