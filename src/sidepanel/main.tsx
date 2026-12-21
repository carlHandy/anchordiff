import { render } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { SURFACE_LABEL } from "../content/surface";
import { BROWSER_NAME, IS_FIREFOX } from "../shared/browser";
import type { PageState, PanelRequest } from "../shared/messages";
import { DEFAULT_SETTINGS, type Settings, loadSettings, saveSettings } from "../shared/settings";
import { ANCHOR_PREFIX, type StorageStats, createAnchorStore } from "../shared/storage";
import { AnchorList, timeAgo } from "./components/AnchorList";
import { DenylistSettings } from "./components/DenylistSettings";
import { DiffCard } from "./components/DiffCard";
import { RestoreBadge } from "./components/RestoreBadge";

const store = createAnchorStore();
const ALL_SITES = "*://*/*";
const CONTENT_SCRIPT_FILE = "content.js";

type Tab = "page" | "saved" | "settings";

/* ------------------------------ active tab ------------------------------ */

function useActivePage() {
  const [tabId, setTabId] = useState<number>();
  const [state, setState] = useState<PageState | null>(null);
  const tabIdRef = useRef<number | undefined>(undefined);

  const refresh = useCallback(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabIdRef.current = tab?.id;
    setTabId(tab?.id);
    if (tab?.id === undefined) return setState(null);
    try {
      const request: PanelRequest = { type: "getState" };
      setState((await chrome.tabs.sendMessage(tab.id, request)) ?? null);
    } catch {
      setState(null); // no content script in this tab
    }
  }, []);

  useEffect(() => {
    const onActivated = () => void refresh();
    const onUpdated = (id: number, info: { status?: string }) => {
      if (id === tabIdRef.current && info.status) void refresh();
    };
    const onMessage = (message: { type?: string; state?: PageState }, sender: chrome.runtime.MessageSender) => {
      if (message?.type === "state" && message.state && sender.tab?.id === tabIdRef.current) setState(message.state);
    };
    void refresh();
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.runtime.onMessage.addListener(onMessage);
    return () => {
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.runtime.onMessage.removeListener(onMessage);
    };
  }, [refresh]);

  const ask = useCallback(
    async (request: PanelRequest) => {
      if (tabIdRef.current === undefined) return;
      try {
        setState((await chrome.tabs.sendMessage(tabIdRef.current, request)) ?? null);
      } catch {
        await refresh();
      }
    },
    [refresh],
  );

  return { tabId, state, refresh, ask };
}

/* ------------------------------ site access ------------------------------ */

function useSiteAccess() {
  const [origins, setOrigins] = useState<string[]>([]);
  useEffect(() => {
    const load = async () => setOrigins((await chrome.permissions.getAll()).origins ?? []);
    const onChange = () => void load();
    void load();
    chrome.permissions.onAdded.addListener(onChange);
    chrome.permissions.onRemoved.addListener(onChange);
    return () => {
      chrome.permissions.onAdded.removeListener(onChange);
      chrome.permissions.onRemoved.removeListener(onChange);
    };
  }, []);
  return origins;
}

/** Asks the browser for site access (this shows its own prompt), then starts on the current tab. */
async function grantAccess(pattern: string, tabId: number | undefined, after: () => Promise<void>) {
  // Must be the first call in the click handler: the permission prompt needs the user gesture.
  const granted = await chrome.permissions.request({ origins: [pattern] });
  if (!granted) return;
  if (tabId !== undefined) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: [CONTENT_SCRIPT_FILE] });
    } catch {
      // The current tab is not covered by the grant, or is a page extensions cannot run on.
    }
  }
  await after();
}

/* -------------------------------- views -------------------------------- */

function PageView({ page, origins }: { page: ReturnType<typeof useActivePage>; origins: string[] }) {
  const { state, tabId, refresh, ask } = page;
  const allSites = origins.includes(ALL_SITES) || origins.includes("<all_urls>");

  if (!state) {
    return (
      <section class="card">
        <p class="title">Not active on this page</p>
        <p class="muted">
          Click the AnchorDiff toolbar icon to use it on this tab, or let it run on every site so positions are saved
          and restored without asking.
        </p>
        {!allSites && (
          <div class="row">
            <button class="btn primary" type="button" onClick={() => void grantAccess(ALL_SITES, tabId, refresh)}>
              Run on all sites
            </button>
          </div>
        )}
        <p class="muted small">
          {IS_FIREFOX
            ? "Browser pages such as about: pages, addons.mozilla.org and Firefox's built-in PDF viewer are never accessible."
            : "Browser pages such as chrome:// and the Chrome Web Store are never accessible."}
        </p>
      </section>
    );
  }

  if (state.status === "disabled") {
    const why =
      state.disabledReason === "incognito"
        ? `${IS_FIREFOX ? "Private" : "Incognito"} windows are skipped. You can allow them in Settings.`
        : state.disabledReason === "denylisted"
          ? "This site is on your “Never run on” list. Nothing is saved or restored here."
          : "AnchorDiff could not start on this page. Reloading the tab usually fixes it.";
    return (
      <section class="card">
        <p class="title">Off for this page</p>
        <p class="muted">{why}</p>
      </section>
    );
  }
  if (state.status === "unsupported") {
    return (
      <section class="card">
        <p class="title">This kind of page isn't supported</p>
        <p class="muted">AnchorDiff works on web pages, in-page reader views and PDFs.</p>
      </section>
    );
  }
  if (state.status === "starting") return <p class="muted">Reading the page…</p>;

  const site = state.origin.startsWith("http") ? new URL(state.origin) : null;
  const host = site?.host ?? "";
  // Firefox match patterns cannot carry a port: one with a port is accepted but never matches.
  const sitePattern = site ? `${site.protocol}//${IS_FIREFOX ? site.hostname : site.host}/*` : "";
  const hasSiteAccess = allSites || (!!sitePattern && origins.includes(sitePattern));

  return (
    <>
      <section class="card">
        <div class="row spread" style="flex-wrap: nowrap; align-items: flex-start">
          <p class="title">{state.title || state.url}</p>
          {state.surface && <span class="chip plain">{SURFACE_LABEL[state.surface]}</span>}
        </div>
        <div>
          <RestoreBadge result={state.restore} restoring={state.restoring} />
        </div>
        {state.savedAt && <p class="muted small">Previous position saved {timeAgo(state.savedAt)}.</p>}
        <div class="row">
          {state.canRestore && (
            <button class="btn primary" type="button" disabled={state.restoring} onClick={() => void ask({ type: "restoreNow" })}>
              Go to saved position
            </button>
          )}
          {state.surface !== "pdf_native" && (
            <button class="btn" type="button" onClick={() => void ask({ type: "captureNow" })}>
              Save position now
            </button>
          )}
          {state.canPin && (
            <button class="btn" type="button" onClick={() => void ask({ type: "pinSelection" })}>
              Save selected text as position
            </button>
          )}
        </div>
        {state.pinnedQuote && (
          <p class="muted small">
            Saved at the text you selected: “{state.pinnedQuote}” It stays there while you scroll; “Save position now”
            goes back to following the page.
          </p>
        )}
        {state.lastCapturedAt && <p class="muted small">Position saved {timeAgo(state.lastCapturedAt)}.</p>}
      </section>

      {state.surface === "pdf_native" && <PdfPageCard page={state.pdfPage} onSave={(n) => void ask({ type: "setPdfPage", page: n })} />}

      <DiffCard diff={state.diff} />

      {!hasSiteAccess && (
        <section class="card">
          <p class="title">Running on this tab only</p>
          <p class="muted small">
            It stops when this tab moves to another site. Grant site access to save and restore automatically.
          </p>
          <div class="row">
            {sitePattern && (
              <button class="btn" type="button" onClick={() => void grantAccess(sitePattern, tabId, refresh)}>
                Always run on {host}
              </button>
            )}
            <button class="btn" type="button" onClick={() => void grantAccess(ALL_SITES, tabId, refresh)}>
              Run on all sites
            </button>
          </div>
        </section>
      )}
    </>
  );
}

function PdfPageCard({ page, onSave }: { page?: number; onSave: (page: number) => void }) {
  const [value, setValue] = useState(page ? String(page) : "");
  useEffect(() => setValue(page ? String(page) : ""), [page]);
  const n = Number(value);
  return (
    <section class="card">
      <h2>Page</h2>
      <p class="muted small">
        {BROWSER_NAME}'s built-in PDF viewer doesn't tell extensions which page you are on. Enter it here and AnchorDiff will
        jump back to it next time.
      </p>
      <form
        class="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (Number.isInteger(n) && n >= 1) onSave(n);
        }}
      >
        <input
          id="pdf-page"
          type="number"
          min="1"
          step="1"
          inputMode="numeric"
          aria-label="Page number"
          value={value}
          onInput={(e) => setValue(e.currentTarget.value)}
        />
        <button class="btn" type="submit" disabled={!Number.isInteger(n) || n < 1}>
          Save page
        </button>
      </form>
    </section>
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function StorageCard() {
  const [stats, setStats] = useState<StorageStats | null>(null);
  const [confirming, setConfirming] = useState(false);

  const load = useCallback(async () => {
    try {
      setStats(await store.stats());
    } catch {
      setStats(null);
    }
  }, []);
  useEffect(() => {
    const onChanged = (changes: Record<string, unknown>) => {
      if (Object.keys(changes).some((k) => k.startsWith(ANCHOR_PREFIX))) void load();
    };
    void load();
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, [load]);

  if (!stats) return null;
  const used = Math.max(stats.count / stats.limits.maxAnchors, stats.bytes / stats.limits.softCapBytes);
  return (
    <section class="card">
      <h2>Storage</h2>
      <p>
        {stats.count} of {stats.limits.maxAnchors} positions, {formatBytes(stats.bytes)} of{" "}
        {formatBytes(stats.limits.softCapBytes)}
      </p>
      <div class="meter" role="img" aria-label={`${Math.round(used * 100)}% of the storage limit used`}>
        <span style={`width: ${Math.min(100, used * 100)}%`} />
      </div>
      <p class="muted small">
        Everything stays in this browser profile. The least recently used positions are removed first when a limit is
        reached, and positions unused for 180 days expire.
      </p>
      <div class="row">
        {confirming ? (
          <>
            <button
              class="btn danger"
              type="button"
              onClick={async () => {
                await store.clear();
                setConfirming(false);
                await load();
              }}
            >
              Delete all {stats.count} positions
            </button>
            <button class="btn" type="button" onClick={() => setConfirming(false)}>
              Keep them
            </button>
          </>
        ) : (
          <button class="btn danger" type="button" disabled={!stats.count} onClick={() => setConfirming(true)}>
            Delete all saved positions…
          </button>
        )}
      </div>
    </section>
  );
}

function SettingsView({ origins, currentHost }: { origins: string[]; currentHost?: string }) {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    void (async () => {
      setSettings(await loadSettings());
      setLoaded(true);
    })();
  }, []);

  const update = (patch: Partial<Settings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    void saveSettings(next);
  };
  if (!loaded) return <p class="muted">Loading…</p>;

  return (
    <>
      <section class="card">
        <h2>Behaviour</h2>
        <label class="toggle" for="auto-restore">
          <input
            id="auto-restore"
            type="checkbox"
            checked={settings.autoRestore}
            onChange={(e) => update({ autoRestore: e.currentTarget.checked })}
          />
          <span>
            Return to the saved position when a page opens
            <span class="muted small"> · scrolling yourself always cancels it</span>
          </span>
        </label>
        <label class="toggle" for="allow-incognito">
          <input
            id="allow-incognito"
            type="checkbox"
            checked={settings.allowIncognito}
            onChange={(e) => update({ allowIncognito: e.currentTarget.checked })}
          />
          <span>
            Save positions in {IS_FIREFOX ? "private" : "Incognito"} windows
            <span class="muted small">
              {" "}
              {IS_FIREFOX
                ? "· off by default, because saved positions would outlive the private session. Also requires “Run in Private Windows” on the extension's page in about:addons."
                : "· off by default, because saved positions would outlive the Incognito session. Also requires “Allow in Incognito” on Chrome's extension page."}
            </span>
          </span>
        </label>
      </section>

      <section class="card">
        <h2>Site access</h2>
        {origins.length ? (
          <ul class="plain">
            {origins.map((origin) => (
              <li key={origin}>
                <code>{origin === ALL_SITES || origin === "<all_urls>" ? "All sites" : origin.replace(/\/\*$/, "")}</code>
                <button class="btn quiet" type="button" onClick={() => void chrome.permissions.remove({ origins: [origin] })}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p class="muted small">
            None. AnchorDiff only runs on a tab after you click its toolbar icon there.
          </p>
        )}
        {!origins.includes(ALL_SITES) && (
          <div class="row">
            <button class="btn" type="button" onClick={() => void grantAccess(ALL_SITES, undefined, async () => {})}>
              Run on all sites
            </button>
          </div>
        )}
      </section>

      <DenylistSettings entries={settings.denylist} onChange={(denylist) => update({ denylist })} currentHost={currentHost} />
      <StorageCard />
    </>
  );
}

function App() {
  const [tab, setTab] = useState<Tab>("page");
  const page = useActivePage();
  const origins = useSiteAccess();
  const origin = page.state?.origin;
  const currentHost = origin?.startsWith("http") ? new URL(origin).hostname : undefined;

  const tabs: Array<[Tab, string]> = [
    ["page", "This page"],
    ["saved", "Saved"],
    ["settings", "Settings"],
  ];
  return (
    <>
      <header>
        <div class="row spread">
          <h1>AnchorDiff</h1>
          <button
            class="btn quiet help"
            type="button"
            title="Open the tutorial in a new tab"
            onClick={() => void chrome.tabs.create({ url: chrome.runtime.getURL("tutorial/index.html") })}
          >
            Tutorial
          </button>
        </div>
        <div class="tabs" role="tablist">
          {tabs.map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </div>
      </header>
      <main>
        {tab === "page" && <PageView page={page} origins={origins} />}
        {tab === "saved" && <AnchorList store={store} />}
        {tab === "settings" && <SettingsView origins={origins} currentHost={currentHost} />}
      </main>
    </>
  );
}

render(<App />, document.getElementById("app")!);
