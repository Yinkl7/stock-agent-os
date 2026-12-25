import { z } from 'zod';
import { code, text } from './aktools-fields.js';
import { onLimit, pivot, requireFields, stockSchema, type Read } from './aktools-shared.js';
import { AkError, type AkQuery, type AkRow } from './types.js';

export type BoardQuery = Extract<AkQuery, { kind: 'board' }>;

async function thsBoard(read: Read, { category, symbol }: BoardQuery): Promise<AkRow[]> {
  const rows = await read(`stock_board_${category}_info_ths`, { symbol });
  if (!rows.length) return [];
  const values = pivot(rows.map(row => ({ item: row.项目, value: row.值 })));
  const info = requireFields(z.object({
    板块涨幅: text.regex(/^[+-]?\d+(?:\.\d+)?%$/),
    涨跌家数: text.regex(/^\d+\/\d+$/),
    '成交额(亿)': text.regex(/^\d+(?:\.\d+)?$/),
  }), values);
  const [up, down] = info.涨跌家数.split('/');
  return [{
    板块名称: symbol, 涨跌幅: Number(info.板块涨幅.slice(0, -1)),
    上涨家数: Number(up), 下跌家数: Number(down), 成交额: Math.round(Number(info['成交额(亿)']) * 1e8),
  }];
}

async function board(read: Read, query: BoardQuery): Promise<AkRow[]> {
  const { category, view, symbol } = query;
  if (view === 'members') {
    const rows = await read(`stock_board_${category}_cons_em`, { symbol });
    return requireFields(z.array(z.object({ 代码: code, 名称: text })), rows);
  }
  if (view === 'spot') {
    const rows = await read(`stock_board_${category}_spot_em`, { symbol });
    const spot = z.object({ 最新: z.number(), 涨跌幅: z.number(), 成交额: z.number() });
    return rows.length ? [requireFields(spot, pivot(rows))] : [];
  }
  const rows = await read(`stock_board_${category}_name_em`);
  const identity = z.object({ 板块名称: text, 板块代码: text });
  const overview = identity.extend({ 最新价: z.number(), 涨跌幅: z.number(), 上涨家数: z.number(), 下跌家数: z.number() });
  const key = /^BK\d+$/.test(symbol) ? '板块代码' : '板块名称';
  return rows.filter(row => requireFields(identity, row)[key] === symbol).map(row => requireFields(overview, row));
}

async function sinaMembers(read: Read, { category, symbol }: BoardQuery) {
  const sectors = await read('stock_sector_spot', { indicator: category === 'industry' ? '行业' : '概念' });
  const matches = sectors.filter(row => row.板块 === symbol);
  // 不同平台分类并不相同；找不到对应板块时仍报告原来的限流。
  if (matches.length !== 1) throw new AkError('http', 429);
  const sector = requireFields(z.object({ label: text, 公司家数: z.int().nonnegative() }), matches[0]);
  const members = await read('stock_sector_detail', { sector: sector.label });
  const rows = requireFields(z.array(stockSchema), members).map(row => ({ 代码: row.code, 名称: row.name }));
  return { rows, truncated: new Set(rows.map(row => row.代码)).size !== sector.公司家数 };
}

export async function boardResult(read: Read, query: BoardQuery): Promise<{ rows: AkRow[]; truncated: boolean }> {
  const primary = async () => ({ rows: await board(read, query), truncated: false });
  if (/^BK\d+$/i.test(query.symbol)) return primary();
  return onLimit(primary, async () => query.view === 'members'
    ? sinaMembers(read, query) : { rows: await thsBoard(read, query), truncated: false });
}
