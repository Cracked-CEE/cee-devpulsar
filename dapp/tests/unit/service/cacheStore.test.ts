import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "../../../src/service/cache/cacheKeys";
import {
  DEFAULT_MAX_CACHE_ENTRIES,
  createLruEvictionPolicy,
  fetchWithCache,
  getCacheSize,
  getCachedQueryAtom,
  getQuerySnapshot,
  invalidateQuery,
  setCacheEvictionPolicy,
  type EvictionPolicy,
} from "../../../src/service/cache/cacheStore";

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("cacheStore", () => {
  afterEach(() => {
    setCacheEvictionPolicy(createLruEvictionPolicy(DEFAULT_MAX_CACHE_ENTRIES));
  });

  it("deduplicates simultaneous requests for the same key", async () => {
    const key = queryKeys.projects.page(1);
    const deferred = createDeferred<string[]>();
    const fetcher = vi.fn(() => deferred.promise);

    const first = fetchWithCache(key, fetcher, { ttlMs: 1000 });
    const second = fetchWithCache(key, fetcher, { ttlMs: 1000 });

    expect(fetcher).toHaveBeenCalledTimes(1);

    deferred.resolve(["alpha", "beta"]);
    await expect(first).resolves.toEqual(["alpha", "beta"]);
    await expect(second).resolves.toEqual(["alpha", "beta"]);

    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("reuses a fresh cached value until invalidated", async () => {
    const key = queryKeys.project.byId("cached-project");
    const fetcher = vi.fn().mockResolvedValue({ name: "cached" });

    await expect(
      fetchWithCache(key, fetcher, { ttlMs: 1000 }),
    ).resolves.toEqual({ name: "cached" });
    await expect(
      fetchWithCache(key, fetcher, { ttlMs: 1000 }),
    ).resolves.toEqual({ name: "cached" });

    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("marks matching entries stale when invalidated", async () => {
    const key = queryKeys.proposals.list("project-a", 0);
    const fetcher = vi.fn().mockResolvedValue([{ id: 1 }]);

    await fetchWithCache(key, fetcher, { ttlMs: 1000 });
    invalidateQuery(queryKeys.proposals.all("project-a"));

    const snapshot = getQuerySnapshot(key);
    expect(snapshot.isStale).toBe(true);
    expect(snapshot.expiresAt).toBe(0);
    expect(snapshot.status).toBe("success");
  });

  it("drops in-flight responses after invalidation", async () => {
    const key = queryKeys.projects.page(9);
    const deferred = createDeferred<string[]>();
    const fetcher = vi.fn(() => deferred.promise);

    const request = fetchWithCache(key, fetcher, { ttlMs: 1000 });
    invalidateQuery(queryKeys.projects.all);
    deferred.resolve(["late"]);

    await expect(request).resolves.toEqual(["late"]);
    const snapshot = getQuerySnapshot(key);
    expect(snapshot.data).toBeUndefined();
    expect(snapshot.isStale).toBe(true);
  });

  it("exposes the same atom for repeated lookups", () => {
    const key = queryKeys.membership.detail("GTEST");
    const first = getCachedQueryAtom(key);
    const second = getCachedQueryAtom(key);

    expect(first).toBe(second);
  });

  it("validates maxEntries in createLruEvictionPolicy", () => {
    expect(() => createLruEvictionPolicy(-1)).toThrow(RangeError);
    expect(() => createLruEvictionPolicy(Number.NaN)).toThrow(RangeError);
    expect(() => createLruEvictionPolicy(Number.POSITIVE_INFINITY)).toThrow(
      RangeError,
    );
  });

  it("bounds registry size under thousands of distinct queries with LRU eviction", async () => {
    const maxEntries = 25;
    setCacheEvictionPolicy(createLruEvictionPolicy(maxEntries));

    for (let i = 0; i < 2000; i += 1) {
      const key = queryKeys.project.byId(`synthetic-${i}`);
      await fetchWithCache(key, async () => `value-${i}`, { ttlMs: 10_000 });
      expect(getCacheSize()).toBeLessThanOrEqual(maxEntries);
    }

    expect(getCacheSize()).toBe(maxEntries);
  });

  it("evicts the least recently used entry and refreshes recency on access", async () => {
    setCacheEvictionPolicy(createLruEvictionPolicy(0));
    setCacheEvictionPolicy(createLruEvictionPolicy(2));

    const k1 = queryKeys.project.byId("lru-1");
    const k2 = queryKeys.project.byId("lru-2");
    const k3 = queryKeys.project.byId("lru-3");

    const f1 = vi.fn().mockResolvedValue("v1");
    const f2 = vi.fn().mockResolvedValue("v2");
    const f3 = vi.fn().mockResolvedValue("v3");

    await fetchWithCache(k1, f1, { ttlMs: 10_000 });
    await fetchWithCache(k2, f2, { ttlMs: 10_000 });

    // Access k1 so k2 becomes the least recently used entry.
    await expect(fetchWithCache(k1, f1, { ttlMs: 10_000 })).resolves.toBe("v1");
    expect(f1).toHaveBeenCalledTimes(1);

    // Inserting k3 should evict k2, keeping k1 and k3.
    await fetchWithCache(k3, f3, { ttlMs: 10_000 });
    expect(getCacheSize()).toBe(2);

    // k1 is still cached; k2 was evicted so it must re-fetch.
    await expect(fetchWithCache(k1, f1, { ttlMs: 10_000 })).resolves.toBe("v1");
    expect(f1).toHaveBeenCalledTimes(1);

    await expect(fetchWithCache(k2, f2, { ttlMs: 10_000 })).resolves.toBe("v2");
    expect(f2).toHaveBeenCalledTimes(2);
  });

  it("never evicts an entry with an in-flight promise", async () => {
    setCacheEvictionPolicy(createLruEvictionPolicy(0));
    setCacheEvictionPolicy(createLruEvictionPolicy(2));

    const k1 = queryKeys.project.byId("inflight-1");
    const k2 = queryKeys.project.byId("settled-2");
    const k3 = queryKeys.project.byId("settled-3");

    const deferred = createDeferred<string>();
    const inFlightReq = fetchWithCache(k1, () => deferred.promise, {
      ttlMs: 10_000,
    });

    await fetchWithCache(k2, async () => "v2", { ttlMs: 10_000 });
    await fetchWithCache(k3, async () => "v3", { ttlMs: 10_000 });

    // k1 is oldest, but must not be evicted while in-flight.
    const k1AtomBefore = getCachedQueryAtom(k1);
    expect(k1AtomBefore.get().isFetching).toBe(true);

    deferred.resolve("v1");
    await expect(inFlightReq).resolves.toBe("v1");

    // Once settled, deferred eviction enforces the maxEntries bound.
    expect(getCacheSize()).toBeLessThanOrEqual(2);
  });

  it("notifies subscribed atoms on eviction so they degrade gracefully", async () => {
    setCacheEvictionPolicy(createLruEvictionPolicy(0));
    setCacheEvictionPolicy(createLruEvictionPolicy(1));

    const k1 = queryKeys.project.byId("sub-1");
    const k2 = queryKeys.project.byId("sub-2");

    const atom1 = getCachedQueryAtom<string>(k1);
    const observedStale: boolean[] = [];
    const unsubscribe = atom1.listen((snapshot) => {
      observedStale.push(snapshot.isStale);
    });

    await fetchWithCache(k1, async () => "first", { ttlMs: 10_000 });
    expect(atom1.get().isStale).toBe(false);

    // Inserting k2 evicts k1 and marks atom1 stale/expired for subscribers.
    await fetchWithCache(k2, async () => "second", { ttlMs: 10_000 });
    expect(atom1.get().isStale).toBe(true);
    expect(atom1.get().expiresAt).toBe(0);
    expect(observedStale[observedStale.length - 1]).toBe(true);

    // Subsequent fetch creates a fresh store entry and resolves new data.
    await expect(
      fetchWithCache(k1, async () => "refetched", { ttlMs: 10_000 }),
    ).resolves.toBe("refetched");
    expect(getQuerySnapshot<string>(k1).data).toBe("refetched");

    unsubscribe();
  });

  it("supports custom pluggable EvictionPolicy implementations", async () => {
    const inserted: string[] = [];
    const accessed: string[] = [];
    const customPolicy: EvictionPolicy = {
      onAccess(key) {
        accessed.push(key);
      },
      onInsert(key) {
        inserted.push(key);
      },
      evictionCandidates() {
        return inserted.length > 1 ? [inserted.shift()!] : [];
      },
    };

    setCacheEvictionPolicy(createLruEvictionPolicy(0));
    setCacheEvictionPolicy(customPolicy);

    const k1 = queryKeys.project.byId("custom-1");
    const k2 = queryKeys.project.byId("custom-2");

    await fetchWithCache(k1, async () => "a", { ttlMs: 10_000 });
    await fetchWithCache(k1, async () => "a", { ttlMs: 10_000 });
    await fetchWithCache(k2, async () => "b", { ttlMs: 10_000 });

    expect(accessed.length).toBeGreaterThanOrEqual(1);
    expect(getCacheSize()).toBe(1);
    expect(getQuerySnapshot(k2).data).toBe("b");
  });
});
