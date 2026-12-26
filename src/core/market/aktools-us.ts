import { raceWithAbort } from '../utils/abort.js';
import { AkHttp } from './aktools-http.js';
import { AkError, type RawRow, type UsDailyQuote, type UsMarketSnapshot } from './types.js';

export type UsMarketEndpoint = 'index_us_daily_sina' | 'index_us_sox_em' | 'stock_us_hist_sina';

export type ReadUsEndpoint = (
  name: UsMarketEndpoint,
  params: Record<string, string>,
  port: number,
  timeoutMs: number,
  cooldown: Map<string, number>,
  signal?: AbortSignal,
) => Promise<RawRow[]>;

const US_INDEX_SYMBOLS = ['.DJI', '.INX', '.IXIC'] as const;
const US_FETCH_CONCURRENCY = 5;

function parseDatePrefix(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  return match?.[1];
}

function finiteNumber(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

export function parseSinaDailyQuote(symbol: string, rows: RawRow[]): UsDailyQuote | undefined {
  const byDate = new Map<string, { date: string; close: number; volume?: number }>();
  for (const row of rows) {
    const date = parseDatePrefix(row.date);
    const close = finiteNumber(row.close);
    if (!date || close === undefined || close <= 0) continue;
    const volume = finiteNumber(row.volume);
    byDate.set(date, {
      date,
      close,
      ...(volume !== undefined && volume >= 0 ? { volume } : {}),
    });
  }
  const bars = [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date));
  const latest = bars[0];
  if (!latest) return undefined;
  const prev = bars[1];
  const prevClose = prev && prev.close > 0 ? prev.close : undefined;
  const change = prevClose !== undefined ? latest.close - prevClose : undefined;
  const changePct = prevClose !== undefined ? (change! / prevClose) * 100 : undefined;
  return {
    symbol,
    date: latest.date,
    close: latest.close,
    ...(prevClose !== undefined ? { prevClose, change, changePct } : {}),
    ...(latest.volume !== undefined ? { volume: latest.volume } : {}),
  };
}

export function parseSoxQuote(rows: RawRow[]): UsDailyQuote | undefined {
  const byDate = new Map<string, { date: string; close: number; changePct?: number }>();
  for (const row of rows) {
    const date = parseDatePrefix(row['日期']);
    const close = finiteNumber(row['最新值']);
    if (!date || close === undefined || close <= 0) continue;
    const changePct = finiteNumber(row['涨跌幅']);
    byDate.set(date, { date, close, ...(changePct !== undefined ? { changePct } : {}) });
  }
  const bars = [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date));
  const latest = bars[0];
  if (!latest) return undefined;
  const prev = bars[1];
  const prevClose = prev && prev.close > 0 ? prev.close : undefined;
  const change = prevClose !== undefined ? latest.close - prevClose : undefined;
  const changePct = latest.changePct ?? (prevClose !== undefined ? (change! / prevClose) * 100 : undefined);
  return {
    symbol: 'SOX',
    date: latest.date,
    close: latest.close,
    ...(prevClose !== undefined ? { prevClose, change } : {}),
    ...(changePct !== undefined ? { changePct } : {}),
  };
}

async function runWithConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  limit: number,
  onDone: (completed: number, total: number) => void,
  signal?: AbortSignal,
): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;
  let completed = 0;
  const total = tasks.length;
  const workerCount = Math.min(limit, total);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (!signal?.aborted) {
      const idx = nextIndex++;
      if (idx >= total) return;
      results[idx] = await tasks[idx]!();
      if (signal?.aborted) return;
      completed++;
      onDone(completed, total);
    }
  }));
  return results;
}

function isRetryableUsError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (error instanceof AkError) {
    return error.reason === 'network'
      || error.reason === 'timeout'
      || (error.reason === 'http' && (error.httpStatus === undefined || error.httpStatus >= 500));
  }
  return true;
}

async function readWithRetry(run: () => Promise<RawRow[]>, signal?: AbortSignal): Promise<RawRow[] | undefined> {
  if (signal?.aborted) return undefined;
  try {
    return await run();
  } catch (error) {
    if (!isRetryableUsError(error, signal)) return undefined;
    try {
      return await run();
    } catch {
      return undefined;
    }
  }
}

interface UsSnapshotCacheEntry {
  key: string;
  fetchedAtMs: number;
  snapshot: UsMarketSnapshot;
}

interface InFlightEntry {
  key: string;
  promise: Promise<UsMarketSnapshot>;
  listeners: Set<(done: number, total: number) => void>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

export class AkUsMarketCache {
  private static readonly CACHE_TTL_MS = 60_000;
  private cache?: UsSnapshotCacheEntry;
  private inFlight?: InFlightEntry;

  constructor(
    private readonly readEndpoint: ReadUsEndpoint = (name, params, port, timeoutMs, cooldown, signal) =>
      new AkHttp(port, Math.max(timeoutMs, 30_000), signal, cooldown).read(name, params),
  ) {}

  async load(
    symbols: readonly string[],
    port: number,
    timeoutMs: number,
    now: () => Date,
    cooldown: Map<string, number>,
    signal?: AbortSignal,
    onProgress?: (done: number, total: number) => void,
  ): Promise<UsMarketSnapshot> {
    signal?.throwIfAborted();
    const normalizedSymbols = [...new Set(symbols.map(s => s.trim()).filter(Boolean))].sort();
    const key = `${port}:${normalizedSymbols.join(',')}`;
    const nowMs = now().getTime();
    if (this.cache && this.cache.key === key && nowMs - this.cache.fetchedAtMs < AkUsMarketCache.CACHE_TTL_MS) {
      return this.cache.snapshot;
    }

    if (!this.inFlight || this.inFlight.key !== key || this.inFlight.controller.signal.aborted) {
      const listeners = new Set<(done: number, total: number) => void>();
      const controller = new AbortController();
      const notify = (done: number, total: number) => {
        for (const listener of listeners) listener(done, total);
      };

      const fetchSnapshot = async (): Promise<UsMarketSnapshot> => {
        const indices: Record<string, UsDailyQuote | undefined> = {};
        let sox: UsDailyQuote | undefined;
        const quotes: Record<string, UsDailyQuote | undefined> = {};

        const tasks: Array<() => Promise<void>> = [
          ...US_INDEX_SYMBOLS.map(symbol => async () => {
            const rows = await readWithRetry(
              () => this.readEndpoint('index_us_daily_sina', { symbol }, port, timeoutMs, cooldown, controller.signal),
              controller.signal,
            );
            indices[symbol] = rows ? parseSinaDailyQuote(symbol, rows) : undefined;
          }),
          async () => {
            const rows = await readWithRetry(
              () => this.readEndpoint('index_us_sox_em', {}, port, timeoutMs, cooldown, controller.signal),
              controller.signal,
            );
            sox = rows ? parseSoxQuote(rows) : undefined;
          },
          ...normalizedSymbols.map(symbol => async () => {
            const rows = await readWithRetry(
              () => this.readEndpoint('stock_us_hist_sina', { symbol, period: 'daily', adjust: '' }, port, timeoutMs, cooldown, controller.signal),
              controller.signal,
            );
            quotes[symbol] = rows ? parseSinaDailyQuote(symbol, rows) : undefined;
          }),
        ];

        await runWithConcurrency(tasks, US_FETCH_CONCURRENCY, notify, controller.signal);
        controller.signal.throwIfAborted();
        const snapshot: UsMarketSnapshot = {
          fetchedAt: now().toISOString(),
          indices,
          ...(sox ? { sox } : {}),
          quotes,
        };
        this.cache = { key, fetchedAtMs: now().getTime(), snapshot };
        return snapshot;
      };

      const entry: InFlightEntry = {
        key,
        promise: undefined as unknown as Promise<UsMarketSnapshot>,
        listeners,
        controller,
        waiters: 0,
        settled: false,
      };
      const promise = fetchSnapshot().finally(() => {
        entry.settled = true;
        if (this.inFlight?.promise === promise) {
          this.inFlight = undefined;
        }
      });
      promise.catch(() => {});
      entry.promise = promise;
      this.inFlight = entry;
    }

    const entry = this.inFlight;
    entry.waiters++;
    if (onProgress) entry.listeners.add(onProgress);
    try {
      return await raceWithAbort(entry.promise, signal);
    } finally {
      if (onProgress) entry.listeners.delete(onProgress);
      entry.waiters--;
      if (entry.waiters === 0 && !entry.settled) {
        entry.controller.abort();
        if (this.inFlight === entry) {
          this.inFlight = undefined;
        }
      }
    }
  }
}
