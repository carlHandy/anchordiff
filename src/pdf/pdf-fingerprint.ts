import { hashBytes } from "../shared/text";

/** Bytes hashed from each end of the file. */
export const CHUNK_BYTES = 64 * 1024;
/** Above this a server that ignores Range requests is not worth downloading from. */
const MAX_FULL_DOWNLOAD = 64 * 1024 * 1024;

/**
 * Identity of a PDF's bytes: `<size>-<hash of first 64 KiB>-<hash of last 64 KiB>`.
 * The same file reached through different URLs gets the same fingerprint, and
 * an edited file gets a new one.
 */
export function fingerprintFromParts(size: number, head: Uint8Array, tail: Uint8Array): string {
  return `${size.toString(36)}-${hashBytes(head)}-${hashBytes(tail, 1)}`;
}

export function fingerprintFromBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const n = Math.min(CHUNK_BYTES, bytes.length);
  return fingerprintFromParts(bytes.length, bytes.subarray(0, n), bytes.subarray(bytes.length - n));
}

function totalFromContentRange(header: string | null): number | null {
  const m = header?.match(/\/(\d+)\s*$/);
  return m ? Number(m[1]) : null;
}

/**
 * Fingerprints a PDF by URL using two small Range requests, falling back to a
 * full (normally cached) download when the server ignores Range. Resolves to
 * null on any failure; callers then fall back to URL-based identity.
 */
export async function fetchPdfFingerprint(
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 8000,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const get = (range?: string) =>
    fetchImpl(url, {
      headers: range ? { Range: range } : undefined,
      credentials: "include",
      signal: controller.signal,
    });

  try {
    const first = await get(`bytes=0-${CHUNK_BYTES - 1}`);
    if (first.status === 206) {
      const total = totalFromContentRange(first.headers.get("Content-Range"));
      const head = new Uint8Array(await first.arrayBuffer());
      if (total === null) return null;
      if (total <= head.length) return fingerprintFromParts(total, head, head);
      const from = total - Math.min(CHUNK_BYTES, total);
      const last = await get(`bytes=${from}-${total - 1}`);
      if (last.status !== 206) return null;
      return fingerprintFromParts(total, head, new Uint8Array(await last.arrayBuffer()));
    }
    if (!first.ok) return null;
    const declared = Number(first.headers.get("Content-Length") ?? 0);
    if (declared > MAX_FULL_DOWNLOAD) {
      controller.abort();
      return null;
    }
    return fingerprintFromBuffer(await first.arrayBuffer());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
