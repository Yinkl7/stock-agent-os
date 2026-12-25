import { z } from 'zod';
import type { Stock, StockTarget } from '../market/types.js';
import { JsonStore } from '../storage/json-store.js';

export type { Stock, StockTarget } from '../market/types.js';

const stockSchema = z.strictObject({ code: z.string().trim().min(1), name: z.string().trim().min(1) });
const listSchema = z.array(stockSchema);

export function resolveStockTargets(goal: string, stocks: Stock[]): StockTarget[] | undefined {
  const listed = stocks.filter(stock => goal.includes(stock.code) || goal.includes(stock.name));
  if (listed.length) return listed;
  const codes = [...new Set([...goal.matchAll(/(?<!\d)\d{6}(?!\d)/g)].map(match => match[0]))];
  if (codes.length) return codes.map(code => ({ code, name: code }));
  const normalized = goal.trim()
    .replace(/^(?:(?:帮我|请|麻烦|查询一下|查找|搜索一下|搜索|查一下|查|总结|分析|看看|了解|介绍|想知道|一下)\s*)+/u, '')
    .replace(/^(?:最近|最新|当天|今天|今日|股票|公告|新闻|资讯)+/u, '');
  const name = normalized.match(/^([\p{Script=Han}]{2,10}?)(?=\s*(?:今天|今日|最近|最新|公告|新闻|资讯))/u)?.[1];
  if (!name || /清单|列表|所有|全部|每只|持仓|最近|最新|今天|今日|公告|新闻|资讯/u.test(name)) return undefined;
  return [{ name }];
}

export class StockListStore {
  private readonly store: JsonStore<Stock[]>;

  constructor(filePath: string) {
    this.store = new JsonStore<Stock[]>({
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

  list(): Promise<Stock[]> {
    return this.store.read();
  }

  add(input: Stock): Promise<'added' | 'exists'> {
    return this.store.update(stocks => {
      const stock = stockSchema.parse({ code: input.code.trim(), name: input.name.trim() });
      if (stocks.some(item => item.code === stock.code)) {
        return { result: 'exists' as const };
      }
      return { next: [...stocks, stock], result: 'added' as const };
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
}
