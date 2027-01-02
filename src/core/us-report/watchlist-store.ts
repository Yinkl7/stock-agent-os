import { access } from 'node:fs/promises';
import { z } from 'zod';
import { JsonStore } from '../storage/json-store.js';
import {
  US_INDICES,
  US_SECTORS,
  US_SEMICONDUCTOR_ETF,
  US_TECH_GROUPS,
  type UsNamedSymbol,
  type UsTechGroupSpec,
} from './catalog.js';

export const US_TICKER_PATTERN = /^[A-Z][A-Z0-9.-]{0,9}$/;
export const MAX_CUSTOM_US_STOCKS = 20;

export interface CustomUsStockEntry {
  symbol: string;
  name?: string;
}

export interface UsWatchlistConfig {
  customStocks: CustomUsStockEntry[];
  excludedSymbols: string[];
}

const RESERVED_SYMBOLS = new Set<string>([
  ...US_INDICES.map(item => item.symbol.toUpperCase()),
  'SOX',
  US_SEMICONDUCTOR_ETF.symbol.toUpperCase(),
  ...US_SECTORS.map(item => item.symbol.toUpperCase()),
]);

export const DEFAULT_US_TECH_STOCK_MAP = new Map<string, UsNamedSymbol>(
  US_TECH_GROUPS.flatMap(group => group.stocks.map(stock => [stock.symbol.toUpperCase(), stock] as const)),
);

const customStockSchema = z.strictObject({
  symbol: z.string().trim().min(1).transform(s => s.toUpperCase()).refine(s => US_TICKER_PATTERN.test(s)),
  name: z.string().trim().min(1).max(40).optional(),
});

const usWatchlistSchema = z.strictObject({
  customStocks: z.array(customStockSchema).max(MAX_CUSTOM_US_STOCKS).default([]),
  excludedSymbols: z.array(z.string().trim().min(1).transform(s => s.toUpperCase())).default([]),
});

export function resolveEffectiveUsTechGroups(config?: UsWatchlistConfig): UsTechGroupSpec[] {
  const excluded = new Set((config?.excludedSymbols ?? []).map(s => s.toUpperCase()));
  const groups: UsTechGroupSpec[] = [];
  for (const group of US_TECH_GROUPS) {
    const kept = group.stocks.filter(stock => !excluded.has(stock.symbol.toUpperCase()));
    if (kept.length) {
      groups.push({ ...group, stocks: kept });
    }
  }
  const customStocks = (config?.customStocks ?? []).map((entry): UsNamedSymbol => {
    const label = entry.name ? `${entry.name} (${entry.symbol})` : entry.symbol;
    return {
      symbol: entry.symbol,
      label,
      shortName: label,
    };
  });
  if (customStocks.length) {
    groups.push({
      id: 'custom',
      title: '自选追踪美股（Custom Watchlist）',
      stocks: customStocks,
    });
  }
  return groups;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function parseUsWatchlistConfig(raw: unknown): UsWatchlistConfig {
  const parsed = usWatchlistSchema.parse(raw);
  const seen = new Set<string>();
  const customStocks: CustomUsStockEntry[] = [];
  for (const item of parsed.customStocks) {
    if (seen.has(item.symbol) || RESERVED_SYMBOLS.has(item.symbol)) continue;
    seen.add(item.symbol);
    customStocks.push(item);
  }
  const excludedSymbols = [...new Set(
    parsed.excludedSymbols.filter(sym => DEFAULT_US_TECH_STOCK_MAP.has(sym) && !seen.has(sym)),
  )];
  return { customStocks, excludedSymbols };
}

function createUsWatchlistJsonStore(filePath: string): JsonStore<UsWatchlistConfig> {
  return new JsonStore<UsWatchlistConfig>({
    filePath,
    createIfMissing: false,
    emptyValue: { customStocks: [], excludedSymbols: [] },
    invalidFormatMessage: '美股自选池配置文件格式无效',
    parse: parseUsWatchlistConfig,
  });
}

export class UsWatchlistStore {
  private readonly filePath: string;
  private readonly store: JsonStore<UsWatchlistConfig>;
  private readonly legacyFilePath?: string;
  private readonly legacyStore?: JsonStore<UsWatchlistConfig>;
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: string, legacyFilePath?: string) {
    this.filePath = filePath;
    this.store = createUsWatchlistJsonStore(filePath);
    if (legacyFilePath && legacyFilePath !== filePath) {
      this.legacyFilePath = legacyFilePath;
      this.legacyStore = createUsWatchlistJsonStore(legacyFilePath);
    }
  }

  private serialized<R>(operation: () => Promise<R>): Promise<R> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async hasUnmigratedLegacy(): Promise<boolean> {
    if (!this.legacyStore || !this.legacyFilePath) return false;
    return !(await fileExists(this.filePath)) && (await fileExists(this.legacyFilePath));
  }

  private async migrateLegacyBeforeWrite(): Promise<void> {
    if (!(await this.hasUnmigratedLegacy())) return;
    const legacy = await this.legacyStore!.read();
    if (!legacy.customStocks.length && !legacy.excludedSymbols.length) return;
    await this.store.update(() => ({ next: legacy, result: undefined }));
  }

  load(): Promise<UsWatchlistConfig> {
    return this.serialized(async () => {
      if (await this.hasUnmigratedLegacy()) {
        return this.legacyStore!.read();
      }
      return this.store.read();
    });
  }

  addMany(entries: ReadonlyArray<{ symbol: string; name?: string }>): Promise<{
    added: CustomUsStockEntry[];
    restored: string[];
    existing: string[];
    invalid: string[];
    reserved: string[];
    limitExceeded: boolean;
    config: UsWatchlistConfig;
  }> {
    return this.serialized(async () => {
      await this.migrateLegacyBeforeWrite();
      return this.store.update(current => {
      const excluded = new Set(current.excludedSymbols);
      const customMap = new Map(current.customStocks.map(item => [item.symbol, item]));
      const added: CustomUsStockEntry[] = [];
      const restored: string[] = [];
      const existing: string[] = [];
      const invalid: string[] = [];
      const reserved: string[] = [];
      let limitExceeded = false;

      for (const raw of entries) {
        const symbol = raw.symbol.trim().toUpperCase();
        if (RESERVED_SYMBOLS.has(symbol)) {
          reserved.push(symbol);
          continue;
        }
        if (!US_TICKER_PATTERN.test(symbol)) {
          invalid.push(raw.symbol);
          continue;
        }
        if (DEFAULT_US_TECH_STOCK_MAP.has(symbol)) {
          if (excluded.delete(symbol)) {
            restored.push(symbol);
          } else if (!existing.includes(symbol)) {
            existing.push(symbol);
          }
          continue;
        }
        const cleanName = raw.name?.replace(/[\r\n\t\u0000-\u001f]+/gu, ' ').trim().slice(0, 40) || undefined;
        const prev = customMap.get(symbol);
        if (prev) {
          if (cleanName && prev.name !== cleanName) {
            customMap.set(symbol, { symbol, name: cleanName });
            added.push({ symbol, name: cleanName });
          } else if (!existing.includes(symbol)) {
            existing.push(symbol);
          }
          continue;
        }
        if (customMap.size >= MAX_CUSTOM_US_STOCKS) {
          limitExceeded = true;
          continue;
        }
        const entry: CustomUsStockEntry = cleanName ? { symbol, name: cleanName } : { symbol };
        customMap.set(symbol, entry);
        added.push(entry);
      }

      const next: UsWatchlistConfig = {
        customStocks: [...customMap.values()],
        excludedSymbols: [...excluded],
      };
      if (!added.length && !restored.length) {
        return { result: { added, restored, existing, invalid, reserved, limitExceeded, config: current } };
      }
      return {
        next,
        result: { added, restored, existing, invalid, reserved, limitExceeded, config: next },
      };
    });
    });
  }

  removeMany(symbols: readonly string[]): Promise<{
    removedCustom: string[];
    excludedDefaults: string[];
    missing: string[];
    config: UsWatchlistConfig;
  }> {
    return this.serialized(async () => {
      await this.migrateLegacyBeforeWrite();
      return this.store.update(current => {
      const customMap = new Map(current.customStocks.map(item => [item.symbol, item]));
      const excluded = new Set(current.excludedSymbols);
      const removedCustom: string[] = [];
      const excludedDefaults: string[] = [];
      const missing: string[] = [];

      for (const raw of symbols) {
        const symbol = raw.trim().toUpperCase();
        if (!symbol) continue;
        if (customMap.delete(symbol)) {
          removedCustom.push(symbol);
          continue;
        }
        if (DEFAULT_US_TECH_STOCK_MAP.has(symbol)) {
          if (!excluded.has(symbol)) {
            excluded.add(symbol);
            excludedDefaults.push(symbol);
          } else if (!missing.includes(symbol)) {
            missing.push(symbol);
          }
          continue;
        }
        if (!missing.includes(symbol)) {
          missing.push(symbol);
        }
      }

      const next: UsWatchlistConfig = {
        customStocks: [...customMap.values()],
        excludedSymbols: [...excluded],
      };
      if (!removedCustom.length && !excludedDefaults.length) {
        return { result: { removedCustom, excludedDefaults, missing, config: current } };
      }
      return {
        next,
        result: { removedCustom, excludedDefaults, missing, config: next },
      };
    });
    });
  }

  reset(): Promise<UsWatchlistConfig> {
    return this.serialized(() => {
      const empty: UsWatchlistConfig = { customStocks: [], excludedSymbols: [] };
      return this.store.update(() => ({ next: empty, result: empty }));
    });
  }
}
