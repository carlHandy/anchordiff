export interface Settings {
  /** User entries; the built-in defaults are always applied on top. */
  denylist: string[];
  allowIncognito: boolean;
  autoRestore: boolean;
}

/** Always skipped, regardless of user settings. */
export const DEFAULT_DENYLIST: readonly string[] = [
  "chrome://",
  "edge://",
  "about:",
  "chrome-extension://",
  "moz-extension://",
  "resource://",
  "devtools://",
  "view-source:",
];

export const DEFAULT_SETTINGS: Settings = {
  denylist: [],
  allowIncognito: false,
  autoRestore: true,
};

const SETTINGS_KEY = "settings";
const SCHEME_ONLY = /^[a-z][a-z0-9+.-]*:(\/\/)?$/;

/**
 * Canonical form of a user-typed entry, or null if unusable. Accepted forms:
 *   scheme prefix   `chrome://`, `about:`
 *   origin / URL    `https://example.com`, `https://example.com/private/`
 *   hostname        `example.com`, `*.example.com` (both cover subdomains)
 */
export function normalizeDenyEntry(raw: string): string | null {
  const entry = raw.trim().toLowerCase();
  if (!entry || /\s/.test(entry)) return null;
  if (SCHEME_ONLY.test(entry)) return entry;
  if (entry.includes("://")) {
    try {
      const u = new URL(entry);
      return u.pathname === "/" && !u.search ? u.origin : u.href;
    } catch {
      return null;
    }
  }
  const host = entry.replace(/^\*\./, "").replace(/\/.*$/, "");
  return /^[a-z0-9.-]+(:\d+)?$/.test(host) ? host : null;
}

function matchesEntry(url: URL, href: string, entry: string): boolean {
  if (SCHEME_ONLY.test(entry)) return href.startsWith(entry);
  if (entry.includes("://")) {
    if (!href.startsWith(entry)) return false;
    // Boundary check so https://example.com does not match https://example.com.evil.org
    const next = href.charAt(entry.length);
    return next === "" || "/:?#".includes(next) || entry.endsWith("/");
  }
  const host = entry.includes(":") ? url.host : url.hostname;
  return host === entry || host.endsWith(`.${entry}`);
}

export function isDenied(rawUrl: string, userDenylist: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return true;
  }
  const href = url.href.toLowerCase();
  for (const raw of [...DEFAULT_DENYLIST, ...userDenylist]) {
    const entry = normalizeDenyEntry(raw);
    if (entry && matchesEntry(url, href, entry)) return true;
  }
  return false;
}

export async function loadSettings(): Promise<Settings> {
  const got = await chrome.storage.local.get(SETTINGS_KEY);
  const stored = (got[SETTINGS_KEY] ?? {}) as Partial<Settings>;
  return {
    denylist: Array.isArray(stored.denylist) ? stored.denylist.filter((e) => typeof e === "string") : [],
    allowIncognito: stored.allowIncognito === true,
    autoRestore: stored.autoRestore !== false,
  };
}

export async function saveSettings(settings: Settings): Promise<void> {
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
}
