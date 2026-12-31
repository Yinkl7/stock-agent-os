import type { WatchlistGroup, WatchlistStock } from './store.js';

export type StockGroupCommandParseResult =
  | { kind: 'invalid'; message: string }
  | { kind: 'query'; target: string }
  | { kind: 'clear'; target: string }
  | { kind: 'set'; target: string; group: WatchlistGroup };

export type StockCostCommandParseResult =
  | { kind: 'invalid'; message: string }
  | { kind: 'query'; target: string }
  | { kind: 'clear'; target: string }
  | { kind: 'set'; target: string; costPrice: number };

export type StockNoteCommandParseResult =
  | { kind: 'invalid'; message: string }
  | { kind: 'query'; target: string }
  | { kind: 'clear'; target: string }
  | { kind: 'set'; target: string; note: string };

export const MAX_WATCHLIST_COST_PRICE = 100_000;
export const MAX_WATCHLIST_NOTE_LENGTH = 80;

export function formatWatchlistGroupLabel(group?: WatchlistGroup): string | undefined {
  if (group === 'holding') return '持仓';
  if (group === 'watch') return '观察';
  return undefined;
}

export function sanitizeWatchlistNote(raw: string): string {
  return raw
    .replace(/[\r\n\t\u0000-\u001f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function roundCostPrice(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function formatStockMetaText(
  stock: Pick<WatchlistStock, 'group' | 'costPrice' | 'note'>,
): string {
  const parts: string[] = [];
  const groupLabel = formatWatchlistGroupLabel(stock.group);
  if (groupLabel) parts.push(`[${groupLabel}]`);
  if (stock.costPrice !== undefined) parts.push(`成本 ${stock.costPrice.toFixed(2)}`);
  if (stock.note) parts.push(`备注：${stock.note}`);
  return parts.join(' · ');
}

export function parseStockGroupCommandArgs(rawArgs: string): StockGroupCommandParseResult {
  const tokens = rawArgs.trim().split(/\s+/u).filter(Boolean);
  if (!tokens.length) {
    return {
      kind: 'invalid',
      message: '命令用法：`/股票分组 <代码或名称> 持仓|观察|清空`（仅传代码可查看当前分组）。',
    };
  }
  const target = tokens[0]!;
  if (tokens.length === 1) return { kind: 'query', target };
  if (tokens.length > 2) {
    return {
      kind: 'invalid',
      message: '参数过多，请使用 `/股票分组 <代码或名称> 持仓|观察|清空`。',
    };
  }
  const value = tokens[1]!;
  if (/^(?:清空|清除|无|取消)$/u.test(value)) return { kind: 'clear', target };
  if (/^(?:持仓|核心|核心持仓|重仓|holding)$/iu.test(value)) return { kind: 'set', target, group: 'holding' };
  if (/^(?:观察|自选|关注|watch)$/iu.test(value)) return { kind: 'set', target, group: 'watch' };
  return {
    kind: 'invalid',
    message: `无法识别分组「${value}」，仅支持 \`持仓\`、\`观察\` 或 \`清空\`。`,
  };
}

export function parseStockCostCommandArgs(rawArgs: string): StockCostCommandParseResult {
  const tokens = rawArgs.trim().split(/\s+/u).filter(Boolean);
  if (!tokens.length) {
    return {
      kind: 'invalid',
      message: '命令用法：`/股票成本 <代码或名称> <成本价|清空>`（如 `/股票成本 600519 1480.5`，仅传代码可查看当前成本）。',
    };
  }
  const target = tokens[0]!;
  if (tokens.length === 1) return { kind: 'query', target };
  if (tokens.length > 2) {
    return {
      kind: 'invalid',
      message: '参数过多，请使用 `/股票成本 <代码或名称> <成本价|清空>`。',
    };
  }
  const rawPrice = tokens[1]!;
  if (/^(?:清空|清除|无|取消)$/u.test(rawPrice)) return { kind: 'clear', target };
  const cleaned = rawPrice.replace(/^[¥￥]+|元$/gu, '').replaceAll(',', '').trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(cleaned)) {
    return {
      kind: 'invalid',
      message: `成本价「${rawPrice}」格式无效，请输入大于 0 的数字（例如：1480.5）。`,
    };
  }
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_WATCHLIST_COST_PRICE) {
    return {
      kind: 'invalid',
      message: `成本价须大于 0 且不超过 ${MAX_WATCHLIST_COST_PRICE} 元。`,
    };
  }
  return { kind: 'set', target, costPrice: roundCostPrice(parsed) };
}

export function parseStockNoteCommandArgs(rawArgs: string): StockNoteCommandParseResult {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return {
      kind: 'invalid',
      message: '命令用法：`/股票备注 <代码或名称> <备注内容|清空>`（如 `/股票备注 600519 高股息底仓`，仅传代码可查看当前备注）。',
    };
  }
  const firstSpace = trimmed.search(/\s/u);
  if (firstSpace < 0) {
    return { kind: 'query', target: trimmed };
  }
  const target = trimmed.slice(0, firstSpace).trim();
  const rest = sanitizeWatchlistNote(trimmed.slice(firstSpace + 1));
  if (!rest) return { kind: 'query', target };
  if (/^(?:清空|清除)$/u.test(rest)) return { kind: 'clear', target };
  if (rest.length > MAX_WATCHLIST_NOTE_LENGTH) {
    return {
      kind: 'invalid',
      message: `备注过长（当前 ${rest.length} 字），请控制在 ${MAX_WATCHLIST_NOTE_LENGTH} 字以内。`,
    };
  }
  return { kind: 'set', target, note: rest };
}
