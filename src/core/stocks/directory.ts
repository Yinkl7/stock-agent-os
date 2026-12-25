import type { Stock, StockDataClient } from '../market/types.js';

export type RawStockToken =
  | { kind: 'pair'; code: string; name: string }
  | { kind: 'code'; code: string }
  | { kind: 'name'; name: string };

export interface AmbiguousStockMatch {
  query: string;
  candidates: Stock[];
  totalMatches: number;
}

export interface ReconcileResult {
  resolved: Stock[];
  ambiguous: AmbiguousStockMatch[];
  unmatched: string[];
  directoryUnavailable: boolean;
}

const MAX_AMBIGUOUS_CANDIDATES = 8;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export function normalizeStockName(value: string): string {
  const halfwidth = value.replace(/[\uFF01-\uFF5E]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ');
  return halfwidth.replace(/\s+/g, '').toLowerCase();
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

export class StockDirectory {
  private cache?: { fetchedAt: number; list: Stock[] };
  private inFlight?: Promise<Stock[]>;

  constructor(
    private readonly client: StockDataClient,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async getList(signal?: AbortSignal): Promise<Stock[] | undefined> {
    if (!this.client.listStocks) return undefined;
    signal?.throwIfAborted();
    if (this.cache && this.now() - this.cache.fetchedAt < CACHE_TTL_MS) {
      return this.cache.list;
    }
    if (!this.inFlight) {
      const promise = this.client.listStocks(undefined)
        .then(list => {
          this.cache = { fetchedAt: this.now(), list };
          return list;
        })
        .finally(() => {
          if (this.inFlight === promise) {
            this.inFlight = undefined;
          }
        });
      promise.catch(() => {});
      this.inFlight = promise;
    }
    try {
      return await raceWithAbort(this.inFlight, signal);
    } catch (error) {
      if (signal?.aborted && error === signal.reason) throw error;
      return undefined;
    }
  }

  async lookupName(code: string, signal?: AbortSignal): Promise<string | undefined> {
    const clean = code.trim();
    if (!/^\d{6}$/.test(clean)) return undefined;
    const list = await this.getList(signal);
    return list?.find(item => item.code === clean)?.name;
  }

  async resolveTokens(tokens: RawStockToken[], signal?: AbortSignal): Promise<ReconcileResult> {
    const resolvedByCode = new Map<string, Stock>();
    const ambiguous: AmbiguousStockMatch[] = [];
    const unmatched: string[] = [];

    if (!tokens.length) {
      return { resolved: [], ambiguous, unmatched, directoryUnavailable: false };
    }

    const needsDirectory = tokens.some(token => token.kind !== 'pair');
    const directory = needsDirectory ? await this.getList(signal) : undefined;
    const directoryUnavailable = needsDirectory && !directory;

    const byCode = new Map<string, Stock>();
    const indexed = (directory ?? []).map(stock => {
      byCode.set(stock.code, stock);
      return { stock, key: normalizeStockName(stock.name) };
    });

    for (const token of tokens) {
      if (token.kind === 'pair') {
        const official = byCode.get(token.code);
        const item = official ?? { code: token.code, name: token.name };
        if (!resolvedByCode.has(item.code)) resolvedByCode.set(item.code, item);
        continue;
      }
      if (!directory) {
        unmatched.push(token.kind === 'code' ? token.code : token.name);
        continue;
      }
      if (token.kind === 'code') {
        const found = byCode.get(token.code);
        if (found) {
          if (!resolvedByCode.has(found.code)) resolvedByCode.set(found.code, found);
        } else {
          unmatched.push(token.code);
        }
        continue;
      }

      const key = normalizeStockName(token.name);
      if (!key) {
        unmatched.push(token.name);
        continue;
      }
      const exact = indexed.filter(entry => entry.key === key).map(entry => entry.stock);
      const matches = exact.length ? exact : indexed.filter(entry => entry.key.includes(key)).map(entry => entry.stock);
      if (matches.length === 1) {
        const found = matches[0]!;
        if (!resolvedByCode.has(found.code)) resolvedByCode.set(found.code, found);
      } else if (matches.length > 1) {
        ambiguous.push({
          query: token.name,
          candidates: matches.slice(0, MAX_AMBIGUOUS_CANDIDATES),
          totalMatches: matches.length,
        });
      } else {
        unmatched.push(token.name);
      }
    }

    return {
      resolved: [...resolvedByCode.values()],
      ambiguous,
      unmatched: [...new Set(unmatched)],
      directoryUnavailable,
    };
  }
}
