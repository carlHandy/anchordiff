import { describe, expect, it } from "vitest";
import { AnchorStore, MemoryBackend, type StoredAnchor, type StoredDigest } from "../src/shared/storage";
import type { DocDigest, ReadingAnchor } from "../src/shared/types";

const T0 = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function anchor(i: number): ReadingAnchor {
  return {
    schemaVersion: 1,
    anchorId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    docKey: `https://example.com/doc/${i}`,
    surface: "html",
    capturedAt: T0 + i,
    identity: { url: `https://example.com/doc/${i}`, title: `Doc ${i}` },
    location: { viewportRatio: 0.5, quote: { exact: "x".repeat(160) } },
    diffMeta: { supported: true, reason: "ok" },
  };
}

function digest(blocks: number): DocDigest {
  return {
    v: 1,
    paragraphs: Array.from({ length: blocks }, (_, i) => `hash${i}`),
    headings: [],
    code: [],
    container: { kind: "article", sig: "article:article" },
  };
}

function makeStore(limits?: Partial<AnchorStore["limits"]>) {
  const meta = new MemoryBackend<StoredAnchor>();
  const digests = new MemoryBackend<StoredDigest>();
  const store = new AnchorStore(meta, digests, { maxAnchors: 500, softCapBytes: 25 * 1024 * 1024, ttlMs: 180 * DAY, ...limits });
  return { store, meta, digests };
}

describe("AnchorStore", () => {
  it("round-trips an anchor and its digest", async () => {
    const { store } = makeStore();
    await store.save(anchor(1), digest(3), T0);
    expect((await store.get(anchor(1).docKey))?.anchor).toEqual(anchor(1));
    expect(await store.getDigest(anchor(1).docKey)).toEqual(digest(3));
    expect(await store.get("missing")).toBeUndefined();
  });

  it("keeps one anchor per docKey and drops a stale digest when none is given", async () => {
    const { store, digests } = makeStore();
    await store.save(anchor(1), digest(3), T0);
    await store.save({ ...anchor(1), surface: "pdf_native" }, undefined, T0 + 1);
    expect((await store.list()).length).toBe(1);
    expect(digests.map.size).toBe(0);
  });

  it("prunes 650 anchors down to the 500 most recently used", async () => {
    const { store, meta, digests } = makeStore();
    for (let i = 0; i < 650; i++) await store.save(anchor(i), digest(4), T0 + i * 1000);
    // Using an old anchor makes it recent again.
    await store.touch(anchor(3).docKey, T0 + 700 * 1000);

    const report = await store.prune(T0 + 800 * 1000);
    expect(report.evicted).toBe(150);
    expect(report.remaining).toBe(500);
    expect(meta.map.size).toBe(500);
    expect(digests.map.size).toBe(500);

    expect(await store.get(anchor(3).docKey)).toBeDefined(); // touched, so kept
    expect(await store.get(anchor(0).docKey)).toBeUndefined(); // oldest, evicted
    expect(await store.get(anchor(150).docKey)).toBeUndefined(); // 151st oldest goes instead of #3
    expect(await store.get(anchor(151).docKey)).toBeDefined();
    expect(await store.get(anchor(649).docKey)).toBeDefined();

    const again = await store.prune(T0 + 800 * 1000);
    expect(again.evicted + again.expired).toBe(0); // idempotent
  });

  it("enforces the byte cap by evicting least recently used first", async () => {
    const { store } = makeStore({ softCapBytes: 200_000 });
    for (let i = 0; i < 40; i++) await store.save(anchor(i), digest(1000), T0 + i * 1000); // ~11 KB each
    expect((await store.stats()).bytes).toBeGreaterThan(200_000);

    const report = await store.prune(T0 + 100 * 1000);
    const stats = await store.stats();
    expect(stats.bytes).toBeLessThanOrEqual(200_000);
    expect(report.bytes).toBe(stats.bytes);
    expect(stats.count).toBeGreaterThan(0);
    expect(stats.count).toBeLessThan(40);
    const kept = (await store.list()).map((s) => s.anchor.docKey);
    expect(kept).toContain(anchor(39).docKey);
    expect(kept).not.toContain(anchor(0).docKey);
  });

  it("expires anchors that have not been used within the TTL", async () => {
    const { store } = makeStore({ ttlMs: 30 * DAY });
    await store.save(anchor(1), digest(2), T0);
    await store.save(anchor(2), digest(2), T0 + 40 * DAY);
    const report = await store.prune(T0 + 45 * DAY);
    expect(report.expired).toBe(1);
    expect((await store.list()).map((s) => s.anchor.docKey)).toEqual([anchor(2).docKey]);
  });

  it("removes orphaned digests, but not one whose anchor write may be in flight", async () => {
    const { store, digests } = makeStore();
    await store.save(anchor(1), digest(2), T0);
    await digests.set("orphan-old", { digest: digest(1), bytes: 10, updatedAt: T0 });
    await digests.set("orphan-new", { digest: digest(1), bytes: 10, updatedAt: T0 + 10 * 60_000 - 5_000 });
    const report = await store.prune(T0 + 10 * 60_000);
    expect(report.orphanDigests).toBe(1);
    expect([...digests.map.keys()].sort()).toEqual([anchor(1).docKey, "orphan-new"].sort());
  });

  it("lists most recently used first, and removes and clears", async () => {
    const { store, meta, digests } = makeStore();
    for (let i = 0; i < 3; i++) await store.save(anchor(i), digest(1), T0 + i);
    expect((await store.list()).map((s) => s.anchor.docKey)).toEqual([2, 1, 0].map((i) => anchor(i).docKey));
    await store.remove(anchor(1).docKey);
    expect(meta.map.size).toBe(2);
    expect(digests.map.size).toBe(2);
    await store.clear();
    expect(meta.map.size + digests.map.size).toBe(0);
  });
});
