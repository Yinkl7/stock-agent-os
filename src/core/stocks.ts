import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';

export interface Stock { code: string; name: string }
export interface StockTarget { code?: string; name: string }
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
  private queue = Promise.resolve();

  constructor(private readonly filePath: string) {}

  private async serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async read(): Promise<Stock[]> {
    let text: string;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') throw error;
      await mkdir(dirname(this.filePath), { recursive: true });
      try { await writeFile(this.filePath, '[]\n', { flag: 'wx' }); }
      catch (createError) {
        if (typeof createError !== 'object' || createError === null || !('code' in createError) || createError.code !== 'EEXIST') throw createError;
      }
      text = await readFile(this.filePath, 'utf8');
    }
    let value: unknown;
    try { value = JSON.parse(text); }
    catch { throw new Error('股票清单文件格式无效'); }
    const parsed = listSchema.safeParse(value);
    if (!parsed.success || new Set(parsed.data?.map(stock => stock.code)).size !== parsed.data?.length) {
      throw new Error('股票清单文件格式无效');
    }
    return parsed.data;
  }

  private async write(stocks: Stock[]): Promise<void> {
    await writeFile(this.filePath, JSON.stringify(stocks, null, 2) + '\n', 'utf8');
  }

  list(): Promise<Stock[]> {
    return this.serialized(() => this.read());
  }

  add(input: Stock): Promise<'added' | 'exists'> {
    return this.serialized(async () => {
      const stocks = await this.read();
      const stock = stockSchema.parse({ code: input.code.trim(), name: input.name.trim() });
      if (stocks.some(item => item.code === stock.code)) return 'exists';
      await this.write([...stocks, stock]);
      return 'added';
    });
  }

  remove(code: string): Promise<'removed' | 'missing'> {
    return this.serialized(async () => {
      const stocks = await this.read();
      const index = stocks.findIndex(stock => stock.code === code.trim());
      if (index < 0) return 'missing';
      await this.write(stocks.filter((_, itemIndex) => itemIndex !== index));
      return 'removed';
    });
  }
}
