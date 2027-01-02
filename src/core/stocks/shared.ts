import type { Stock } from '../market/types.js';
import { normalizeStockName } from './directory.js';
import { normalizeAShareCode } from './parsers.js';
import type { StockListStore, WatchlistStock } from './store.js';

export function formatStockTags(items: Stock[]): string {
  return items.map(item => `${item.code} ${item.name}`).join('、');
}

export async function findUniqueWatchlistStock(
  rawTarget: string,
  stocks: StockListStore,
  respond: (text: string) => Promise<void>,
  options?: {
    notFoundMessage?: string;
    ambiguousCodeHint?: string;
  },
): Promise<WatchlistStock | undefined> {
  const current = await stocks.list();
  const target = rawTarget.trim();
  const normalizedCode = normalizeAShareCode(target) ?? target;
  const key = normalizeStockName(target);
  const exact = current.filter(item => item.code === normalizedCode || normalizeStockName(item.name) === key);
  const matches = exact.length ? exact : current.filter(item => normalizeStockName(item.name).includes(key));
  if (!matches.length) {
    await respond(options?.notFoundMessage ?? `清单中未找到「${rawTarget}」，请先用 \`/股票添加\` 加入清单后再试。`);
    return undefined;
  }
  if (matches.length > 1) {
    const hint = options?.ambiguousCodeHint ?? '请指定代码';
    await respond(`${rawTarget} 在清单中匹配到多只股票，${hint}：${formatStockTags(matches)}`);
    return undefined;
  }
  return matches[0]!;
}

export async function checkOwner(
  senderOpenId: string,
  ownerOpenId: string | undefined,
  respond: (text: string) => Promise<void>,
): Promise<boolean> {
  if (!ownerOpenId) {
    await respond('负责人尚未配置 OWNER_OPEN_ID。');
    return false;
  }
  if (senderOpenId !== ownerOpenId) {
    await respond('你的 Open ID 尚未配置为股票负责人，无法访问个人清单。');
    return false;
  }
  return true;
}
