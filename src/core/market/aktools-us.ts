import { runWithConcurrency } from '../utils/concurrency.js';
import { SingleFlightTtlCache } from '../utils/single-flight-cache.js';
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

function hasAnyUsQuote(snapshot: UsMarketSnapshot): boolean {
  return Object.values(snapshot.indices).some(q => q !== undefined)
    || snapshot.sox !== undefined
    || Object.values(snapshot.quotes).some(q => q !== undefined);
}

export class AkUsMarketCache {
  private static readonly CACHE_TTL_MS = 60_000;
  private readonly cache = new SingleFlightTtlCache<UsMarketSnapshot, readonly [number, number]>({
    ttlMs: AkUsMarketCache.CACHE_TTL_MS,
    maxEntries: 16,
    shouldCache: hasAnyUsQuote,
  });

  constructor(private readonly readEndpoint?: ReadUsEndpoint) {}

  async load(
    symbols: readonly string[],
    port: number,
    timeoutMs: number,
    now: () => Date,
    cooldown: Map<string, number>,
    signal?: AbortSignal,
    onProgress?: (done: number, total: number) => void,
  ): Promise<UsMarketSnapshot> {
    const normalizedSymbols = [...new Set(symbols.map(s => s.trim()).filter(Boolean))].sort();
    const key = `${port}:${normalizedSymbols.join(',')}`;

    return this.cache.getOrLoad({
      key,
      nowMs: () => now().getTime(),
      signal,
      onProgress: onProgress ? ([done, total]) => onProgress(done, total) : undefined,
      fetcher: async (fetchSignal, emitProgress) => {
        let reader: ReadUsEndpoint;
        if (this.readEndpoint) {
          reader = this.readEndpoint;
        } else {
          const sharedHttp = new AkHttp(port, Math.max(timeoutMs, 30_000), fetchSignal, cooldown);
          await sharedHttp.probeInterface('index_us_daily_sina', 2_000);
          reader = (name, params) => sharedHttp.read(name, params);
        }

        const indices: Record<string, UsDailyQuote | undefined> = {};
        let sox: UsDailyQuote | undefined;
        const quotes: Record<string, UsDailyQuote | undefined> = {};

        const tasks: Array<() => Promise<void>> = [
          ...US_INDEX_SYMBOLS.map(symbol => async () => {
            const rows = await readWithRetry(
              () => reader('index_us_daily_sina', { symbol }, port, timeoutMs, cooldown, fetchSignal),
              fetchSignal,
            );
            indices[symbol] = rows ? parseSinaDailyQuote(symbol, rows) : undefined;
          }),
          async () => {
            const rows = await readWithRetry(
              () => reader('index_us_sox_em', {}, port, timeoutMs, cooldown, fetchSignal),
              fetchSignal,
            );
            sox = rows ? parseSoxQuote(rows) : undefined;
          },
          ...normalizedSymbols.map(symbol => async () => {
            const rows = await readWithRetry(
              () => reader('stock_us_hist_sina', { symbol, period: 'daily', adjust: '' }, port, timeoutMs, cooldown, fetchSignal),
              fetchSignal,
            );
            quotes[symbol] = rows ? parseSinaDailyQuote(symbol, rows) : undefined;
          }),
        ];

        await runWithConcurrency(tasks, US_FETCH_CONCURRENCY, {
          onDone: (done, total) => emitProgress([done, total]),
          signal: fetchSignal,
        });
        fetchSignal.throwIfAborted();
        return {
          fetchedAt: now().toISOString(),
          indices,
          ...(sox ? { sox } : {}),
          quotes,
        };
      },
    });
  }
}
