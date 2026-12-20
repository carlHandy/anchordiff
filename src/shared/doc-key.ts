import type { SurfaceKind } from "./types";

const TRACKING_EXACT = new Set(["fbclid", "gclid", "mc_cid", "mc_eid", "ref_src"]);
const KEYABLE_PROTOCOLS = new Set(["http:", "https:", "file:"]);

export function isTrackingParam(name: string): boolean {
  const n = name.toLowerCase();
  return n.startsWith("utm_") || TRACKING_EXACT.has(n);
}

/** A fragment that is a client-side route (`#/docs/x`, `#!/x`) rather than an in-page target. */
function isRouteFragment(hash: string): boolean {
  return hash.startsWith("#/") || hash.startsWith("#!");
}

/**
 * Normalized URL used as document identity: tracking params stripped, the
 * remaining params kept and sorted by name, fragment dropped.
 *
 * One deliberate exception to "drop #fragment": hash-router fragments are
 * kept, because on those sites the fragment *is* the document and dropping it
 * would collapse every route into a single anchor.
 *
 * Returns null for URLs that cannot identify a document (blob:, data:, chrome:, ...).
 */
export function normalizeUrl(input: string, base?: string): string | null {
  let u: URL;
  try {
    u = new URL(input, base);
  } catch {
    return null;
  }
  if (!KEYABLE_PROTOCOLS.has(u.protocol)) return null;

  const kept = [...u.searchParams].filter(([k]) => !isTrackingParam(k));
  kept.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)); // stable: repeated keys keep their order
  u.search = "";
  for (const [k, v] of kept) u.searchParams.append(k, v);

  if (!isRouteFragment(u.hash)) u.hash = "";
  return u.toString();
}

/**
 * The canonical URL to trust for identity, or undefined.
 * Only same-origin canonicals count. A canonical pointing at the site root
 * from a deeper page is a common CMS/SPA misconfiguration and is ignored;
 * trusting it would merge every page of the site into one anchor.
 */
export function resolveCanonical(url: string, canonicalHref?: string | null): string | undefined {
  if (!canonicalHref) return undefined;
  let page: URL;
  let canon: URL;
  try {
    page = new URL(url);
    canon = new URL(canonicalHref, url);
  } catch {
    return undefined;
  }
  if (canon.origin !== page.origin) return undefined;
  const rootCanon = canon.pathname === "/" && canon.search === "";
  const rootPage = page.pathname === "/" && !isRouteFragment(page.hash);
  if (rootCanon && !rootPage) return undefined;
  return normalizeUrl(canon.toString()) ?? undefined;
}

export interface DocKeyInput {
  surface: SurfaceKind;
  url: string;
  canonicalHref?: string | null;
  pdfFingerprint?: string | null;
}

export function isPdfSurface(surface: SurfaceKind): boolean {
  return surface === "pdf_native" || surface === "pdf_js";
}

/**
 * Canonical identity key, or null when the document cannot be identified.
 *  - html / reader: same-origin canonical if present, else normalized URL.
 *    Both surfaces share a key so an anchor carries between them.
 *  - PDFs: `pdf:<fingerprint>`. Without a fingerprint, a stable http(s)/file
 *    URL is used as a weaker key (`pdf:url:<url>`); a blob: URL alone never is.
 */
export function computeDocKey(input: DocKeyInput): string | null {
  if (isPdfSurface(input.surface)) {
    if (input.pdfFingerprint) return `pdf:${input.pdfFingerprint}`;
    const url = normalizeUrl(input.url);
    return url ? `pdf:url:${url}` : null;
  }
  return resolveCanonical(input.url, input.canonicalHref) ?? normalizeUrl(input.url);
}
