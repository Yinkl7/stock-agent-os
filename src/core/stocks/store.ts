import { z } from 'zod';
import type { Stock } from '../market/types.js';
import { JsonStore } from '../storage/json-store.js';
import { mergeStockEvents, STOCK_EVENT_TYPES, type StockEventStatus } from './events.js';

export type { Stock, StockTarget } from '../market/types.js';

export interface WatchlistStock extends Stock {
  tags?: string[];
  events?: StockEventStatus[];
  eventsRefreshedAt?: string;
}

const MAX_MANUAL_TAGS_PER_STOCK = 10;

const eventStatusSchema = z.strictObject({
  type: z.enum(STOCK_EVENT_TYPES),
  label: z.string().trim().min(1),
  stage: z.enum(['planned', 'progress', 'completed', 'terminated', 'alert']),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  title: z.string().trim().min(1),
  updatedAt: z.string().trim().min(1),
});

const stockSchema = z.strictObject({
  code: z.string().trim().min(1),
  name: z.string().trim().min(1),
  tags: z.array(z.string().trim().min(1)).optional(),
  events: z.array(eventStatusSchema).optional(),
  eventsRefreshedAt: z.string().trim().min(1).optional(),
});
const listSchema = z.array(stockSchema);

export class StockListStore {
  private readonly store: JsonStore<WatchlistStock[]>;

  constructor(filePath: string) {
    this.store = new JsonStore<WatchlistStock[]>({
      filePath,
      createIfMissing: true,
      emptyValue: [],
      invalidFormatMessage: '股票清单文件格式无效',
      parse(value) {
        const parsed = listSchema.parse(value);
        if (new Set(parsed.map(stock => stock.code)).size !== parsed.length) {
          throw new Error('duplicate stock code');
        }
        return parsed;
      },
    });
  }

  list(): Promise<WatchlistStock[]> {
    return this.store.read();
  }

  add(input: Stock): Promise<'added' | 'exists'> {
    return this.store.update(stocks => {
      const code = input.code.trim();
      const name = input.name.trim();
      if (!code || !name) throw new Error('invalid stock');
      const stock: WatchlistStock = { code, name };
      if (stocks.some(item => item.code === stock.code)) {
        return { result: 'exists' as const };
      }
      return { next: [...stocks, stock], result: 'added' as const };
    });
  }

  addMany(inputs: Stock[]): Promise<{ added: Stock[]; existing: Stock[] }> {
    return this.store.update(stocks => {
      const existingByCode = new Map(stocks.map(item => [item.code, item]));
      const seenInputCodes = new Set<string>();
      const added: WatchlistStock[] = [];
      const existing: Stock[] = [];
      for (const input of inputs) {
        const code = input.code.trim();
        const name = input.name.trim();
        if (!code || !name) throw new Error('invalid stock');
        const stock: WatchlistStock = { code, name };
        if (seenInputCodes.has(stock.code)) continue;
        seenInputCodes.add(stock.code);
        const current = existingByCode.get(stock.code);
        if (current) {
          existing.push({ code: current.code, name: current.name });
        } else {
          existingByCode.set(stock.code, stock);
          added.push(stock);
        }
      }
      if (!added.length) {
        return { result: { added, existing } };
      }
      return {
        next: [...stocks, ...added],
        result: { added: added.map(({ code, name }) => ({ code, name })), existing },
      };
    });
  }

  remove(code: string): Promise<'removed' | 'missing'> {
    return this.store.update(stocks => {
      const index = stocks.findIndex(stock => stock.code === code.trim());
      if (index < 0) return { result: 'missing' as const };
      return {
        next: stocks.filter((_, itemIndex) => itemIndex !== index),
        result: 'removed' as const,
      };
    });
  }

  removeMany(codes: string[]): Promise<{ removed: Stock[]; missing: string[] }> {
    return this.store.update(stocks => {
      const targetCodes: string[] = [];
      const seenTargets = new Set<string>();
      for (const raw of codes) {
        const clean = raw.trim();
        if (!clean || seenTargets.has(clean)) continue;
        seenTargets.add(clean);
        targetCodes.push(clean);
      }
      const removeSet = new Set(targetCodes);
      const removed = stocks.filter(stock => removeSet.has(stock.code));
      const removedCodes = new Set(removed.map(stock => stock.code));
      const missing = targetCodes.filter(code => !removedCodes.has(code));
      if (!removed.length) {
        return { result: { removed: [], missing } };
      }
      return {
        next: stocks.filter(stock => !removedCodes.has(stock.code)),
        result: { removed: removed.map(({ code, name }) => ({ code, name })), missing },
      };
    });
  }

  updateTags(
    code: string,
    changes: { add?: readonly string[]; remove?: readonly string[]; clear?: boolean },
  ): Promise<{
    status: 'updated' | 'missing' | 'limit_exceeded';
    stock?: WatchlistStock;
    added: string[];
    removed: string[];
  }> {
    return this.store.update<{
      status: 'updated' | 'missing' | 'limit_exceeded';
      stock?: WatchlistStock;
      added: string[];
      removed: string[];
    }>(stocks => {
      const targetCode = code.trim();
      const index = stocks.findIndex(item => item.code === targetCode);
      if (index < 0) {
        return { result: { status: 'missing' as const, added: [], removed: [] } };
      }
      const current = stocks[index]!;
      const existingTags = current.tags ? [...current.tags] : [];
      let nextTags: string[];
      const added: string[] = [];
      const removed: string[] = [];

      if (changes.clear) {
        nextTags = [];
        removed.push(...existingTags);
      } else {
        const removeSet = new Set((changes.remove ?? []).map(tag => tag.trim()).filter(Boolean));
        nextTags = existingTags.filter(tag => {
          if (removeSet.has(tag)) {
            removed.push(tag);
            return false;
          }
          return true;
        });
        for (const raw of changes.add ?? []) {
          const clean = raw.trim();
          if (!clean || clean.length > 20 || nextTags.includes(clean)) continue;
          nextTags.push(clean);
          added.push(clean);
        }
        if (nextTags.length > MAX_MANUAL_TAGS_PER_STOCK) {
          return {
            result: {
              status: 'limit_exceeded' as const,
              stock: current,
              added: [],
              removed: [],
            },
          };
        }
      }

      const nextStock: WatchlistStock = {
        code: current.code,
        name: current.name,
        ...(nextTags.length ? { tags: nextTags } : {}),
        ...(current.events?.length ? { events: current.events } : {}),
        ...(current.eventsRefreshedAt ? { eventsRefreshedAt: current.eventsRefreshedAt } : {}),
      };
      if (JSON.stringify(current) === JSON.stringify(nextStock)) {
        return { result: { status: 'updated' as const, stock: nextStock, added, removed } };
      }
      const nextStocks = stocks.map((item, itemIdx) => (itemIdx === index ? nextStock : item));
      return {
        next: nextStocks,
        result: { status: 'updated' as const, stock: nextStock, added, removed },
      };
    });
  }

  mergeEvents(
    updates: ReadonlyMap<string, readonly StockEventStatus[]>,
    now: number,
    options?: { markRefreshedCodes?: Iterable<string>; pruneAll?: boolean },
  ): Promise<{ updatedCodes: string[]; totalActiveEvents: number; stocks: WatchlistStock[] }> {
    return this.store.update(stocks => {
      const markSet = new Set(options?.markRefreshedCodes ?? []);
      const pruneAll = Boolean(options?.pruneAll);
      const refreshedAt = new Date(now).toISOString();
      const updatedCodes: string[] = [];
      let totalActiveEvents = 0;
      let changed = false;

      const nextStocks = stocks.map(stock => {
        const incoming = updates.get(stock.code);
        const touched = incoming !== undefined || markSet.has(stock.code) || pruneAll;
        if (!touched) {
          totalActiveEvents += stock.events?.length ?? 0;
          return stock;
        }
        const mergedEvents = mergeStockEvents(stock.events, incoming ?? [], now);
        totalActiveEvents += mergedEvents.length;
        const nextRefreshedAt = markSet.has(stock.code) ? refreshedAt : stock.eventsRefreshedAt;
        const nextStock: WatchlistStock = {
          code: stock.code,
          name: stock.name,
          ...(stock.tags?.length ? { tags: stock.tags } : {}),
          ...(mergedEvents.length ? { events: mergedEvents } : {}),
          ...(nextRefreshedAt ? { eventsRefreshedAt: nextRefreshedAt } : {}),
        };
        if (JSON.stringify(stock.events ?? []) !== JSON.stringify(mergedEvents)) {
          updatedCodes.push(stock.code);
        }
        if (JSON.stringify(stock) !== JSON.stringify(nextStock)) {
          changed = true;
        }
        return nextStock;
      });

      if (!changed) {
        return { result: { updatedCodes, totalActiveEvents, stocks } };
      }
      return {
        next: nextStocks,
        result: { updatedCodes, totalActiveEvents, stocks: nextStocks },
      };
    });
  }
}
