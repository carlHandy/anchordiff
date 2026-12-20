import { describe, expect, it } from "vitest";
import { CHUNK_BYTES, fetchPdfFingerprint, fingerprintFromBuffer } from "../src/pdf/pdf-fingerprint";
import { computeDocKey, normalizeUrl, resolveCanonical } from "../src/shared/doc-key";
import { isDenied, normalizeDenyEntry } from "../src/shared/settings";

describe("normalizeUrl", () => {
  it("strips tracking params and keeps meaningful ones", () => {
    const url =
      "https://Example.com/post?utm_source=x&utm_campaign=y&id=42&fbclid=abc&gclid=1&mc_cid=2&mc_eid=3&ref_src=tw&page=2&v=7&doc=a&pr=9";
    expect(normalizeUrl(url)).toBe("https://example.com/post?doc=a&id=42&page=2&pr=9&v=7");
  });

  it("matches tracking params case-insensitively", () => {
    expect(normalizeUrl("https://example.com/?UTM_Medium=email&FBCLID=1&q=tea")).toBe("https://example.com/?q=tea");
  });

  it("drops the fragment", () => {
    expect(normalizeUrl("https://example.com/guide#install")).toBe("https://example.com/guide");
  });

  it("keeps hash-router fragments, which identify the document", () => {
    expect(normalizeUrl("https://example.com/app#/docs/intro")).toBe("https://example.com/app#/docs/intro");
    expect(normalizeUrl("https://example.com/app#!/docs")).toBe("https://example.com/app#!/docs");
  });

  it("is independent of parameter order", () => {
    expect(normalizeUrl("https://example.com/?b=2&a=1")).toBe(normalizeUrl("https://example.com/?a=1&b=2"));
  });

  it("keeps the order of repeated keys", () => {
    expect(normalizeUrl("https://example.com/?tag=b&tag=a")).toBe("https://example.com/?tag=b&tag=a");
  });

  it("rejects URLs that cannot identify a document", () => {
    for (const url of ["blob:https://example.com/1234", "data:text/html,hi", "chrome://settings", "about:blank", "nope"]) {
      expect(normalizeUrl(url)).toBeNull();
    }
  });
});

describe("computeDocKey", () => {
  it("uses a same-origin canonical when present", () => {
    const key = computeDocKey({
      surface: "html",
      url: "https://example.com/posts/42?utm_source=x&ref=home",
      canonicalHref: "https://example.com/posts/42-the-title?utm_medium=y#top",
    });
    expect(key).toBe("https://example.com/posts/42-the-title");
  });

  it("resolves a relative canonical", () => {
    expect(computeDocKey({ surface: "html", url: "https://example.com/a/b?x=1", canonicalHref: "/a/canonical" })).toBe(
      "https://example.com/a/canonical",
    );
  });

  it("ignores a cross-origin canonical", () => {
    const key = computeDocKey({
      surface: "html",
      url: "https://mirror.example.net/post?id=1",
      canonicalHref: "https://example.com/post",
    });
    expect(key).toBe("https://mirror.example.net/post?id=1");
  });

  it("ignores a canonical that points every page at the site root", () => {
    expect(resolveCanonical("https://example.com/docs/page", "https://example.com/")).toBeUndefined();
    expect(resolveCanonical("https://example.com/", "https://example.com/")).toBe("https://example.com/");
  });

  it("gives html and reader views of a page the same key", () => {
    const url = "https://example.com/article?id=7#section";
    expect(computeDocKey({ surface: "reader", url })).toBe(computeDocKey({ surface: "html", url }));
  });

  it("keys PDFs by fingerprint, whatever the URL", () => {
    const a = computeDocKey({ surface: "pdf_native", url: "https://a.example/x.pdf", pdfFingerprint: "abc" });
    const b = computeDocKey({ surface: "pdf_js", url: "blob:https://b.example/123", pdfFingerprint: "abc" });
    expect(a).toBe("pdf:abc");
    expect(b).toBe("pdf:abc");
  });

  it("never keys a PDF by a blob: URL alone", () => {
    expect(computeDocKey({ surface: "pdf_js", url: "blob:https://example.com/123" })).toBeNull();
  });

  it("falls back to a stable URL for a PDF without a fingerprint", () => {
    expect(computeDocKey({ surface: "pdf_native", url: "https://example.com/paper.pdf?utm_source=x#page=4" })).toBe(
      "pdf:url:https://example.com/paper.pdf",
    );
  });
});

describe("pdf fingerprint", () => {
  const file = (size: number, seed = 1) => {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = (i * 31 + seed * 7 + (i >> 8)) & 0xff;
    return bytes;
  };

  it("changes when the tail or the size changes", () => {
    const a = file(300_000);
    const b = file(300_000);
    b[b.length - 1]! ^= 0xff;
    expect(fingerprintFromBuffer(a.buffer)).not.toBe(fingerprintFromBuffer(b.buffer));
    expect(fingerprintFromBuffer(a.buffer)).not.toBe(fingerprintFromBuffer(file(300_001).buffer));
  });

  it("gives the same result via Range requests and via a full download", async () => {
    for (const size of [1000, CHUNK_BYTES, 300_000]) {
      const bytes = file(size);
      const ranged = (async (_url: unknown, init?: RequestInit) => {
        const m = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("Range") ?? "")!;
        const from = Number(m[1]);
        const to = Math.min(Number(m[2]), size - 1);
        return new Response(bytes.slice(from, to + 1), {
          status: 206,
          headers: { "Content-Range": `bytes ${from}-${to}/${size}` },
        });
      }) as typeof fetch;
      const full = (async () => new Response(bytes.slice(), { status: 200 })) as typeof fetch;

      const expected = fingerprintFromBuffer(bytes.buffer);
      expect(await fetchPdfFingerprint("https://example.com/a.pdf", ranged)).toBe(expected);
      expect(await fetchPdfFingerprint("https://example.com/a.pdf", full)).toBe(expected);
    }
  });

  it("resolves to null when the fetch fails", async () => {
    const failing = (async () => {
      throw new TypeError("network");
    }) as typeof fetch;
    expect(await fetchPdfFingerprint("https://example.com/a.pdf", failing)).toBeNull();
    const forbidden = (async () => new Response("no", { status: 403 })) as typeof fetch;
    expect(await fetchPdfFingerprint("https://example.com/a.pdf", forbidden)).toBeNull();
  });
});

describe("denylist", () => {
  it("always skips browser-internal pages", () => {
    for (const url of ["chrome://extensions", "edge://settings", "about:blank", "chrome-extension://abc/page.html"]) {
      expect(isDenied(url, [])).toBe(true);
    }
    expect(isDenied("https://example.com/", [])).toBe(false);
  });

  it("matches hostnames including subdomains", () => {
    expect(isDenied("https://bank.example.com/login", ["example.com"])).toBe(true);
    expect(isDenied("https://example.com/", ["*.example.com"])).toBe(true);
    expect(isDenied("https://notexample.com/", ["example.com"])).toBe(false);
  });

  it("matches origins on a boundary, not as a bare prefix", () => {
    expect(isDenied("https://example.com/a", ["https://example.com"])).toBe(true);
    expect(isDenied("https://example.com.evil.org/", ["https://example.com"])).toBe(false);
    expect(isDenied("http://example.com/", ["https://example.com"])).toBe(false);
  });

  it("matches URL prefixes and schemes", () => {
    expect(isDenied("https://example.com/private/notes", ["https://example.com/private/"])).toBe(true);
    expect(isDenied("https://example.com/public", ["https://example.com/private/"])).toBe(false);
    expect(isDenied("file:///home/me/a.html", ["file://"])).toBe(true);
  });

  it("normalizes what the user types", () => {
    expect(normalizeDenyEntry("  Example.COM/ ")).toBe("example.com");
    expect(normalizeDenyEntry("https://Example.com/")).toBe("https://example.com");
    expect(normalizeDenyEntry("two words")).toBeNull();
    expect(normalizeDenyEntry("")).toBeNull();
  });
});
