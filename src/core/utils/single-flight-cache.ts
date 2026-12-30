import { raceWithAbort } from './abort.js';

export interface SingleFlightTtlCacheOptions<V> {
  ttlMs: number;
  maxEntries?: number;
  shouldCache?: (value: V) => boolean;
}

export interface SingleFlightLoadParams<V, P = void> {
  key: string;
  nowMs: () => number;
  fetcher: (signal: AbortSignal, emitProgress: (progress: P) => void) => Promise<V>;
  signal?: AbortSignal;
  onProgress?: (progress: P) => void;
}

interface CacheEntry<V> {
  fetchedAtMs: number;
  value: V;
}

interface InFlightEntry<V, P> {
  promise: Promise<V>;
  controller: AbortController;
  listeners: Set<(progress: P) => void>;
  waiters: number;
  settled: boolean;
}

/**
 * Deduplicates concurrent fetches by key (single-flight), broadcasts progress to active waiters,
 * aborts the underlying work only when every waiter aborts, and caches settled values with TTL + LRU eviction.
 */
export class SingleFlightTtlCache<V, P = void> {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly shouldCache?: (value: V) => boolean;
  private readonly cache = new Map<string, CacheEntry<V>>();
  private readonly inFlight = new Map<string, InFlightEntry<V, P>>();
  private epoch = 0;

  constructor(options: SingleFlightTtlCacheOptions<V>) {
    this.ttlMs = options.ttlMs;
    this.maxEntries = options.maxEntries ?? 500;
    this.shouldCache = options.shouldCache;
  }

  clear(): void {
    this.epoch++;
    this.cache.clear();
  }

  async getOrLoad(params: SingleFlightLoadParams<V, P>): Promise<V> {
    const { key, nowMs, fetcher, signal, onProgress } = params;
    signal?.throwIfAborted();

    if (this.ttlMs > 0) {
      const cached = this.cache.get(key);
      if (cached && nowMs() - cached.fetchedAtMs < this.ttlMs) {
        this.cache.delete(key);
        this.cache.set(key, cached);
        return cached.value;
      }
      if (cached) this.cache.delete(key);
    }

    let entry = this.inFlight.get(key);
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      const listeners = new Set<(progress: P) => void>();
      const startEpoch = this.epoch;
      const emitProgress = (progress: P) => {
        for (const listener of [...listeners]) {
          try {
            listener(progress);
          } catch {
            // Isolate waiter callback failures so a throwing listener never aborts shared fetches.
          }
        }
      };

      const newEntry: InFlightEntry<V, P> = {
        promise: undefined as unknown as Promise<V>,
        controller,
        listeners,
        waiters: 0,
        settled: false,
      };

      const promise = fetcher(controller.signal, emitProgress)
        .then(value => {
          if (
            !controller.signal.aborted
            && this.epoch === startEpoch
            && this.ttlMs > 0
            && (!this.shouldCache || this.shouldCache(value))
          ) {
            this.store(key, nowMs(), value);
          }
          return value;
        })
        .finally(() => {
          newEntry.settled = true;
          if (this.inFlight.get(key) === newEntry) {
            this.inFlight.delete(key);
          }
        });
      // Prevent unhandled rejection if every caller aborts before the shared fetcher rejects.
      promise.catch(() => {});
      newEntry.promise = promise;
      this.inFlight.set(key, newEntry);
      entry = newEntry;
    }

    entry.waiters++;
    if (onProgress) entry.listeners.add(onProgress);
    try {
      return await raceWithAbort(entry.promise, signal);
    } finally {
      if (onProgress) entry.listeners.delete(onProgress);
      entry.waiters--;
      if (entry.waiters === 0 && !entry.settled) {
        entry.controller.abort();
        if (this.inFlight.get(key) === entry) {
          this.inFlight.delete(key);
        }
      }
    }
  }

  private store(key: string, fetchedAtMs: number, value: V): void {
    if (this.maxEntries <= 0) return;
    if (this.cache.has(key)) this.cache.delete(key);
    while (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    this.cache.set(key, { fetchedAtMs, value });
  }
}
