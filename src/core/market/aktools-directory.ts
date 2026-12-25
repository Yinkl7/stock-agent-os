import { z } from 'zod';
import { raceWithAbort } from '../utils/abort.js';
import { text } from './aktools-fields.js';
import { AkHttp } from './aktools-http.js';
import { requireFields, stockSchema } from './aktools-shared.js';
import { AkError, type RawRow, type Stock } from './types.js';

export interface DirectorySnapshot {
  port: number;
  fetchedAt: number;
  named: RawRow[];
  incomplete: boolean;
  stocks: Stock[];
}

async function fetchDirectory(http: AkHttp): Promise<Omit<DirectorySnapshot, 'port' | 'fetchedAt'>> {
  const rows = await http.read('stock_info_a_code_name');
  const named = rows.filter(row => text.safeParse(row.name).success);
  const stocks: Stock[] = [];
  for (const row of named) {
    const parsed = stockSchema.safeParse({
      code: typeof row.code === 'string' ? row.code.trim() : row.code,
      name: typeof row.name === 'string' ? row.name.trim() : row.name,
    });
    if (parsed.success) stocks.push(parsed.data);
  }
  return { named, incomplete: named.length !== rows.length, stocks };
}

export function resolveDirectoryName(index: Pick<DirectorySnapshot, 'named' | 'incomplete'>, target: string): Stock[] {
  // 先匹配名称，再校验入选行；无关代码异常不应导致整份目录失效。
  const matches = index.named.filter(row => String(row.name).trim().includes(target));
  const exact = matches.filter(row => String(row.name).trim() === target);
  if (!exact.length && index.incomplete) throw new AkError('missing_fields');
  return requireFields(z.array(stockSchema), exact.length ? exact : matches);
}

export class AkDirectoryCache {
  private static readonly DIRECTORY_TTL_MS = 24 * 60 * 60 * 1000;
  private cache?: DirectorySnapshot;
  private inFlight?: { port: number; promise: Promise<Omit<DirectorySnapshot, 'port' | 'fetchedAt'>> };

  async load(
    port: number,
    timeoutMs: number,
    now: () => Date,
    cooldown: Map<string, number>,
    signal?: AbortSignal,
  ): Promise<DirectorySnapshot> {
    signal?.throwIfAborted();
    const nowMs = now().getTime();
    if (this.cache
      && this.cache.port === port
      && nowMs - this.cache.fetchedAt < AkDirectoryCache.DIRECTORY_TTL_MS) {
      return this.cache;
    }
    if (!this.inFlight || this.inFlight.port !== port) {
      const http = new AkHttp(port, timeoutMs, undefined, cooldown);
      const promise = fetchDirectory(http).then(data => {
        this.cache = { port, fetchedAt: now().getTime(), ...data };
        return data;
      }).finally(() => {
        if (this.inFlight?.promise === promise) {
          this.inFlight = undefined;
        }
      });
      // 防止所有调用方提前取消后，共享请求拒绝产生 UnhandledPromiseRejection。
      promise.catch(() => {});
      this.inFlight = { port, promise };
    }
    const data = await raceWithAbort(this.inFlight.promise, signal);
    return { port, fetchedAt: now().getTime(), ...data };
  }
}
