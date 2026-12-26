import { atom } from "nanostores";
import type { WritableAtom } from "nanostores";
import type {
  CachedQueryStore,
  EvictionPolicy,
  FetchWithCacheOptions,
  QueryKey,
  QuerySnapshot,
} from "./cacheTypes";

export type { EvictionPolicy };

export const DEFAULT_MAX_CACHE_ENTRIES = 500;

export function createLruEvictionPolicy(maxEntries: number): EvictionPolicy {
  if (!Number.isFinite(maxEntries) || maxEntries < 0) {
    throw new RangeError("maxEntries must be a non-negative finite number");
  }
  const limit = Math.floor(maxEntries);
  const order = new Set<string>();

  return {
    onAccess(key: string): void {
      if (!order.has(key)) return;
      order.delete(key);
      order.add(key);
    },
    onInsert(key: string): void {
      order.delete(key);
      order.add(key);
    },
    onEvict(key: string): void {
      order.delete(key);
    },
    evictionCandidates(): string[] {
      const excess = order.size - limit;
      if (excess <= 0) return [];
      const candidates: string[] = [];
      for (const key of order) {
        candidates.push(key);
        if (candidates.length >= excess) break;
      }
      return candidates;
    },
  };
}

const registry = new Map<string, CachedQueryStore<unknown>>();
let evictionPolicy: EvictionPolicy = createLruEvictionPolicy(
  DEFAULT_MAX_CACHE_ENTRIES,
);

function evictOverflow(): void {
  const candidates = evictionPolicy.evictionCandidates();
  for (const key of candidates) {
    const entry = registry.get(key);
    if (!entry) {
      evictionPolicy.onEvict?.(key);
      continue;
    }
    // Never evict an entry with an in-flight promise (would strand subscribers).
    if (entry.promise !== null) {
      continue;
    }
    registry.delete(key);
    evictionPolicy.onEvict?.(key);
    // Notify any active atom subscribers that this entry is no longer fresh.
    updateStore(entry, {
      isStale: true,
      expiresAt: 0,
    });
  }
}

export function setCacheEvictionPolicy(policy: EvictionPolicy): void {
  evictionPolicy = policy;
  for (const key of registry.keys()) {
    evictionPolicy.onInsert(key);
  }
  evictOverflow();
}

export function getCacheSize(): number {
  return registry.size;
}

export function serializeQueryKey(queryKey: QueryKey): string {
  return JSON.stringify(
    queryKey.map((part) =>
      typeof part === "bigint" ? `${part.toString()}n` : part,
    ),
  );
}

function isPrefixMatch(key: QueryKey, prefix: QueryKey): boolean {
  if (prefix.length > key.length) return false;
  return prefix.every((part, index) => Object.is(part, key[index]));
}

function createSnapshot<T>(key: string): QuerySnapshot<T> {
  return {
    key,
    data: undefined,
    error: null,
    status: "idle",
    isLoading: false,
    isFetching: false,
    isStale: false,
    updatedAt: null,
    expiresAt: null,
    requestId: 0,
  };
}

function getStore<T>(queryKey: QueryKey): CachedQueryStore<T> {
  const key = serializeQueryKey(queryKey);
  const existing = registry.get(key);
  if (existing) {
    evictionPolicy.onAccess(key);
    return existing as CachedQueryStore<T>;
  }

  const store = atom<QuerySnapshot<T>>(createSnapshot<T>(key)) as WritableAtom<
    QuerySnapshot<T>
  >;
  const entry: CachedQueryStore<T> = {
    atom: store,
    snapshot: store.get(),
    promise: null,
    requestId: 0,
  };

  store.listen((snapshot) => {
    entry.snapshot = snapshot;
  });

  registry.set(key, entry as CachedQueryStore<unknown>);
  evictionPolicy.onInsert(key);
  evictOverflow();
  return entry;
}

function updateStore<T>(
  entry: CachedQueryStore<T>,
  patch: Partial<QuerySnapshot<T>>,
): QuerySnapshot<T> {
  const next = { ...entry.snapshot, ...patch };
  entry.atom.set(next);
  entry.snapshot = next;
  return next;
}

export function getQuerySnapshot<T>(queryKey: QueryKey): QuerySnapshot<T> {
  return getStore<T>(queryKey).snapshot;
}

export function invalidateQuery(queryKey: QueryKey): void {
  const prefix = queryKey;
  for (const [serializedKey, entry] of registry.entries()) {
    const parsed = JSON.parse(serializedKey) as QueryKey;
    if (!isPrefixMatch(parsed, prefix)) continue;
    entry.requestId += 1;
    entry.promise = null;
    updateStore(entry as CachedQueryStore<any>, {
      isStale: true,
      isFetching: false,
      isLoading: false,
      error: null,
      expiresAt: 0,
      requestId: entry.requestId,
    });
  }
}

export async function fetchWithCache<T>(
  queryKey: QueryKey,
  fetcher: () => Promise<T>,
  options: FetchWithCacheOptions = {},
): Promise<T> {
  const entry = getStore<T>(queryKey);
  const now = Date.now();
  const ttlMs = options.ttlMs ?? 0;
  const hasFreshData =
    entry.snapshot.data !== undefined &&
    entry.snapshot.expiresAt !== null &&
    entry.snapshot.expiresAt > now &&
    !options.force;

  if (hasFreshData) {
    return entry.snapshot.data as T;
  }

  if (entry.promise && !options.force) {
    return entry.promise as Promise<T>;
  }

  const requestId = entry.requestId + 1;
  entry.requestId = requestId;

  const preserveData = entry.snapshot.data !== undefined;
  updateStore(entry, {
    requestId,
    isFetching: true,
    isLoading: !preserveData,
    isStale: preserveData,
    status: preserveData ? "success" : "loading",
    error: null,
  });

  const promise = (async () => {
    try {
      const data = await fetcher();
      if (entry.requestId !== requestId) return data;
      updateStore(entry, {
        data,
        status: "success",
        error: null,
        isLoading: false,
        isFetching: false,
        isStale: false,
        updatedAt: Date.now(),
        expiresAt: ttlMs > 0 ? Date.now() + ttlMs : null,
      });
      return data;
    } catch (error) {
      if (entry.requestId !== requestId) throw error;

      const err = error instanceof Error ? error : new Error(String(error));
      updateStore(entry, {
        error: err,
        isLoading: false,
        isFetching: false,
        status: entry.snapshot.data !== undefined ? "success" : "error",
        isStale: false,
      });
      throw err;
    } finally {
      if (entry.requestId === requestId) {
        entry.promise = null;
        evictOverflow();
      }
    }
  })();

  entry.promise = promise;
  return promise;
}

export async function prefetchQuery<T>(
  queryKey: QueryKey,
  fetcher: () => Promise<T>,
  options: FetchWithCacheOptions = {},
): Promise<T> {
  return fetchWithCache(queryKey, fetcher, { ...options, force: true });
}

export function readCachedQuery<T>(queryKey: QueryKey): T | undefined {
  return getStore<T>(queryKey).snapshot.data;
}

export function getCachedQueryAtom<T>(queryKey: QueryKey) {
  return getStore<T>(queryKey).atom;
}
