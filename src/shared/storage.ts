import type { DocDigest, ReadingAnchor } from "./types";

/** Minimal async key-value contract so the store logic is testable without Chrome. */
export interface KVBackend<T> {
  get(key: string): Promise<T | undefined>;
  set(key: string, value: T): Promise<void>;
  remove(keys: string[]): Promise<void>;
  entries(): Promise<Array<[string, T]>>;
}

export interface StoredAnchor {
  anchor: ReadingAnchor;
  lastAccessedAt: number;
  /** Serialized size of the anchor plus its digest. */
  bytes: number;
}

export interface StoredDigest {
  digest: DocDigest;
  bytes: number;
  updatedAt: number;
}

export interface StorageLimits {
  maxAnchors: number;
  softCapBytes: number;
  ttlMs: number;
}

export const DEFAULT_LIMITS: StorageLimits = {
  maxAnchors: 500,
  softCapBytes: 25 * 1024 * 1024,
  ttlMs: 180 * 24 * 60 * 60 * 1000,
};

export interface PruneReport {
  expired: number;
  evicted: number;
  orphanDigests: number;
  remaining: number;
  bytes: number;
}

export interface StorageStats {
  count: number;
  bytes: number;
  limits: StorageLimits;
}

/** A digest younger than this is never treated as orphaned (its anchor write may still be in flight). */
const ORPHAN_GRACE_MS = 60_000;

const encoder = new TextEncoder();
export function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}

/** One anchor per docKey, LRU-bounded by count, total size and age. */
export class AnchorStore {
  constructor(
    private readonly meta: KVBackend<StoredAnchor>,
    private readonly digests: KVBackend<StoredDigest>,
    readonly limits: StorageLimits = DEFAULT_LIMITS,
  ) {}

  async get(docKey: string): Promise<StoredAnchor | undefined> {
    return this.meta.get(docKey);
  }

  async getDigest(docKey: string): Promise<DocDigest | undefined> {
    return (await this.digests.get(docKey))?.digest;
  }

  /** Saves the anchor; a missing digest clears any previous one for the docKey. */
  async save(anchor: ReadingAnchor, digest?: DocDigest, now = Date.now()): Promise<void> {
    let digestBytes = 0;
    if (digest) {
      digestBytes = jsonBytes(digest);
      await this.digests.set(anchor.docKey, { digest, bytes: digestBytes, updatedAt: now });
    } else {
      await this.digests.remove([anchor.docKey]);
    }
    await this.meta.set(anchor.docKey, {
      anchor,
      lastAccessedAt: now,
      bytes: jsonBytes(anchor) + digestBytes,
    });
  }

  /** Marks an anchor as recently used. */
  async touch(docKey: string, now = Date.now()): Promise<void> {
    const rec = await this.meta.get(docKey);
    if (rec) await this.meta.set(docKey, { ...rec, lastAccessedAt: now });
  }

  async remove(docKey: string): Promise<void> {
    await this.meta.remove([docKey]);
    await this.digests.remove([docKey]);
  }

  async clear(): Promise<void> {
    const keys = (await this.meta.entries()).map(([k]) => k);
    const digestKeys = (await this.digests.entries()).map(([k]) => k);
    await this.meta.remove(keys);
    await this.digests.remove(digestKeys);
  }

  /** Most recently used first. */
  async list(): Promise<StoredAnchor[]> {
    const all = (await this.meta.entries()).map(([, v]) => v);
    return all.sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);
  }

  async stats(): Promise<StorageStats> {
    const all = await this.meta.entries();
    return {
      count: all.length,
      bytes: all.reduce((sum, [, v]) => sum + v.bytes, 0),
      limits: this.limits,
    };
  }

  /** Drops expired anchors, then evicts least-recently-used ones until under both caps. */
  async prune(now = Date.now()): Promise<PruneReport> {
    const all = await this.meta.entries();
    const doomed: string[] = [];
    let expired = 0;

    const live: Array<[string, StoredAnchor]> = [];
    for (const entry of all) {
      if (now - entry[1].lastAccessedAt > this.limits.ttlMs) {
        doomed.push(entry[0]);
        expired++;
      } else {
        live.push(entry);
      }
    }

    live.sort((a, b) => a[1].lastAccessedAt - b[1].lastAccessedAt); // oldest first
    let bytes = live.reduce((sum, [, v]) => sum + v.bytes, 0);
    let evicted = 0;
    while (
      evicted < live.length &&
      (live.length - evicted > this.limits.maxAnchors || bytes > this.limits.softCapBytes)
    ) {
      const [key, rec] = live[evicted]!;
      doomed.push(key);
      bytes -= rec.bytes;
      evicted++;
    }

    const kept = new Set(live.slice(evicted).map(([k]) => k));
    const orphans = (await this.digests.entries())
      .filter(([k, d]) => !kept.has(k) && (doomed.includes(k) || now - d.updatedAt > ORPHAN_GRACE_MS))
      .map(([k]) => k);

    if (doomed.length) await this.meta.remove(doomed);
    if (orphans.length) await this.digests.remove(orphans);

    return {
      expired,
      evicted,
      orphanDigests: orphans.filter((k) => !doomed.includes(k)).length,
      remaining: kept.size,
      bytes,
    };
  }
}

/* ------------------------------ backends ------------------------------ */

export class MemoryBackend<T> implements KVBackend<T> {
  readonly map = new Map<string, T>();
  async get(key: string) {
    return this.map.get(key);
  }
  async set(key: string, value: T) {
    this.map.set(key, value);
  }
  async remove(keys: string[]) {
    for (const k of keys) this.map.delete(k);
  }
  async entries() {
    return [...this.map.entries()];
  }
}

/** chrome.storage.local, namespaced by key prefix. */
export class ChromeLocalBackend<T> implements KVBackend<T> {
  constructor(private readonly prefix: string) {}

  async get(key: string): Promise<T | undefined> {
    const k = this.prefix + key;
    return (await chrome.storage.local.get(k))[k] as T | undefined;
  }
  async set(key: string, value: T): Promise<void> {
    await chrome.storage.local.set({ [this.prefix + key]: value });
  }
  async remove(keys: string[]): Promise<void> {
    if (keys.length) await chrome.storage.local.remove(keys.map((k) => this.prefix + k));
  }
  async entries(): Promise<Array<[string, T]>> {
    const all = await chrome.storage.local.get(null);
    const out: Array<[string, T]> = [];
    for (const [k, v] of Object.entries(all)) {
      if (k.startsWith(this.prefix)) out.push([k.slice(this.prefix.length), v as T]);
    }
    return out;
  }
}

const DB_NAME = "anchordiff";
const DB_VERSION = 1;
const DIGEST_STORE = "digests";

let dbPromise: Promise<IDBDatabase> | null = null; // connection cache only; holds no application state

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(DIGEST_STORE)) req.result.createObjectStore(DIGEST_STORE);
    };
    req.onsuccess = () => {
      req.result.onclose = () => (dbPromise = null);
      req.result.onversionchange = () => {
        req.result.close();
        dbPromise = null;
      };
      resolve(req.result);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

function done<R>(req: IDBRequest<R>): Promise<R> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** IndexedDB object store in the extension origin (shared by service worker and side panel). */
export class IdbBackend<T> implements KVBackend<T> {
  constructor(private readonly storeName: string = DIGEST_STORE) {}

  private async store(mode: IDBTransactionMode): Promise<IDBObjectStore> {
    return (await openDb()).transaction(this.storeName, mode).objectStore(this.storeName);
  }
  async get(key: string): Promise<T | undefined> {
    return done((await this.store("readonly")).get(key) as IDBRequest<T | undefined>);
  }
  async set(key: string, value: T): Promise<void> {
    await done((await this.store("readwrite")).put(value, key));
  }
  async remove(keys: string[]): Promise<void> {
    if (!keys.length) return;
    const store = await this.store("readwrite");
    await Promise.all(keys.map((k) => done(store.delete(k))));
  }
  async entries(): Promise<Array<[string, T]>> {
    const store = await this.store("readonly");
    const [keys, values] = await Promise.all([done(store.getAllKeys()), done(store.getAll() as IDBRequest<T[]>)]);
    return keys.map((k, i) => [String(k), values[i]!]);
  }
}

export const ANCHOR_PREFIX = "anchor:";

/** The production store: anchor records in chrome.storage.local, digests in IndexedDB. */
export function createAnchorStore(limits: StorageLimits = DEFAULT_LIMITS): AnchorStore {
  return new AnchorStore(
    new ChromeLocalBackend<StoredAnchor>(ANCHOR_PREFIX),
    new IdbBackend<StoredDigest>(DIGEST_STORE),
    limits,
  );
}
