import { z } from 'zod';
import { boardResult } from './aktools-board.js';
import { AkTradingCalendarCache } from './aktools-calendar.js';
import { AkDirectoryCache, resolveDirectoryName, type DirectorySnapshot } from './aktools-directory.js';
import { formatShanghaiDate } from '../utils/date.js';
import { AkDailyFlowCache } from './aktools-flows.js';
import { AkIndexSpotCache, queryIndexRows, resolveIndexSpec } from './aktools-index.js';
import { AkSpotCache } from './aktools-spot.js';
import { AkStockAnalysisCache } from './aktools-analysis.js';
import { AkUsMarketCache } from './aktools-us.js';
import { code, day, text } from './aktools-fields.js';
import { AkHttp } from './aktools-http.js';
import { onLimit, pivot, requireFields, type Read } from './aktools-shared.js';
import { addNotices, orderedNotices } from './notice-slots.js';
import { AkError, type AkQuery, type AkResult, type AkRow, type AkToolsHealthSnapshot, type AShareSpotQuote, type AShareTradingCalendar, type DailyStockFlow, type DateRange, type NoticeSlot, type RawRow, type Stock, type StockAnalysisSnapshot, type UsMarketSnapshot } from './types.js';

export { collectNotices, noticeSchema } from './notice-slots.js';
export type { AkQuery, AkResult, NoticeSlot } from './types.js';

const targets = z.array(text.refine(s => code.safeParse(s).success || /^[*A-Za-z\p{Script=Han}][*A-Za-z0-9\p{Script=Han} -]*$/u.test(s) && /\p{Script=Han}/u.test(s))).min(1);
const indexTargets = z.array(text.refine(s =>
  /^(?:(?:sh|sz|bj)\d{6}|\d{6})$/i.test(s)
  || (/^[*A-Za-z\p{Script=Han}][*A-Za-z0-9\p{Script=Han} -]*$/u.test(s) && /\p{Script=Han}/u.test(s)))).min(1);
const dates = z.strictObject({ from: z.iso.date(), to: z.iso.date() }).refine(d => d.from <= d.to);
const maxRows = 500;
const sheets = {
  profit: { endpoint: 'stock_profit_sheet_by_report_em', fields: ['OPERATE_INCOME', 'NETPROFIT', 'PARENT_NETPROFIT'] },
  balance: { endpoint: 'stock_balance_sheet_by_report_em', fields: ['TOTAL_ASSETS', 'TOTAL_LIABILITIES', 'TOTAL_EQUITY'] },
  cashflow: { endpoint: 'stock_cash_flow_sheet_by_report_em', fields: ['NETCASH_OPERATE', 'NETCASH_INVEST', 'NETCASH_FINANCE'] },
  metrics: { endpoint: 'stock_financial_analysis_indicator_em', fields: ['EPSJB', 'BPS', 'ROEJQ', 'TOTALOPERATEREVE', 'PARENTNETPROFIT'] },
} as const;

const querySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('industry'), targets }),
  z.strictObject({ kind: z.literal('notices'), targets, range: dates.optional(), limit: z.int().positive().optional() }),
  z.strictObject({ kind: z.literal('flow'), targets, range: dates.optional(), measure: z.enum(['net', 'turnover', 'both']).optional() }),
  z.strictObject({
    kind: z.literal('board'), category: z.enum(['industry', 'concept']), symbol: text,
    view: z.enum(['spot', 'overview', 'members']),
  }),
  z.strictObject({
    kind: z.literal('report'), targets, sheet: z.enum(['balance', 'profit', 'cashflow', 'metrics']),
    period: z.string().regex(/^\d{4}(?:-Q[1-4])?$/).optional(), fields: z.array(text).min(1).optional(),
  }).refine(q => !q.fields || q.fields.every(key => sheets[q.sheet].fields.some(field => key === field))),
  z.strictObject({ kind: z.literal('quote'), targets, range: dates.optional(), adjust: z.enum(['', 'qfq', 'hfq']).optional() }),
  z.strictObject({ kind: z.literal('index'), targets: indexTargets, range: dates.optional() }),
]);

function dated(rows: RawRow[], key: string, range: DateRange) {
  return rows.map(row => ({ row, date: requireFields(day, row[key]) }))
    .filter(({ date }) => date >= range.from && date <= range.to)
    .sort((a, b) => b.date.localeCompare(a.date));
}
function bounds(range: DateRange) {
  return { start_date: range.from.replaceAll('-', ''), end_date: range.to.replaceAll('-', '') };
}

// 最新数据按不重叠的日期窗口向前补取；显式日期区间只请求一次。
function* windows(range: DateRange | undefined, today: string, days: number): Generator<DateRange> {
  if (range) {
    yield range;
    return;
  }
  const earliest = Date.parse('1990-01-01');
  const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const oneDay = 86_400_000;
  let end = Date.parse(today);
  while (end >= earliest) {
    const start = Math.max(earliest, end - (days - 1) * oneDay);
    yield { from: date(start), to: date(end) };
    end = start - oneDay;
    days *= 4;
  }
}

const basicBar = z.object({
  开盘: z.number(), 最高: z.number(), 最低: z.number(), 收盘: z.number(), 成交量: z.number(), 成交额: z.number(),
  换手率: z.number(),
});
const bar = basicBar.extend({ 涨跌幅: z.number(), 涨跌额: z.number(), 振幅: z.number() });

function market(symbol: string) {
  if (symbol.startsWith('6')) return 'sh';
  if (/^(?:4|8|92)/.test(symbol)) return 'bj';
  return 'sz';
}

async function daily(read: Read, symbol: string, range: DateRange, adjust = '') {
  const params = { adjust, ...bounds(range) };
  return onLimit<{ schema: typeof basicBar | typeof bar; rows: { date: string; row: RawRow }[] }>(
    async () => {
      const raw = await read('stock_zh_a_hist_em', { symbol, period: 'daily', ...params });
      const rows = dated(raw, '日期', range);
      for (const { row } of rows) {
        if (requireFields(code, row.股票代码) !== symbol) throw new AkError('contract');
      }
      return { schema: bar, rows };
    },
    async () => {
      const raw = await read('stock_zh_a_hist_tx', { symbol: market(symbol) + symbol, ...params });
      const rows = dated(raw, 'date', range).map(({ date, row }) => ({
        date, row: {
          开盘: row.open, 最高: row.high, 最低: row.low, 收盘: row.close, 成交额: row.amount,
          成交量: typeof row.volume === 'number' ? row.volume / 100 : undefined,
          换手率: typeof row.turnover === 'number' ? row.turnover * 100 : undefined,
        },
      }));
      return { schema: basicBar, rows };
    },
  );
}

async function report(read: Read, query: Extract<AkQuery, { kind: 'report' }>, symbol: string, today: string): Promise<AkRow[]> {
  const { sheet, period } = query;
  const exchange = market(symbol).toUpperCase();
  const params: Record<string, string> = sheet === 'metrics' ? { symbol: symbol + '.' + exchange, indicator: '按报告期' } : { symbol: exchange + symbol };
  const rows = await read(sheets[sheet].endpoint, params);
  // 年份指年报，季度指截至该季末的报告期，非单季度差额。
  const [year, quarter = '4'] = period?.split('-Q') ?? [];
  const end = year ? year + ['','-03-31','-06-30','-09-30','-12-31'][Number(quarter)] : undefined;
  for (const { row, date } of dated(rows, 'REPORT_DATE', { from: '1990-01-01', to: today })) {
    if (end && end !== date) continue;
    if (requireFields(code, row.SECURITY_CODE) !== symbol) throw new AkError('contract');
    const selected: AkRow = { REPORT_DATE: date };
    if (sheet !== 'metrics') {
      const notice = requireFields(day, row.NOTICE_DATE);
      if (notice > today) continue;
      selected.NOTICE_DATE = notice;
      selected.CURRENCY = requireFields(text, row.CURRENCY);
    }
    for (const key of query.fields ?? sheets[sheet].fields) selected[key] = requireFields(z.number(), row[key]);
    return [selected];
  }
  return [];
}

async function notices(read: Read, query: Extract<AkQuery, { kind: 'notices' }>, symbol: string, today: string) {
  const limit = query.limit ?? (query.range ? Infinity : 10);
  const slots = new Map<string | number, NoticeSlot>();
  const tomorrow = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);
  for (const range of windows(query.range, tomorrow, 90)) {
    const rows = await read('stock_individual_notice_report', { symbol, indicator: '全部', ...bounds(range) });
    addNotices(slots, rows, symbol, range);
    if (slots.size >= limit) break;
  }
  return orderedNotices(slots).slice(0, limit);
}

const netFlow = z.object({ '主力净流入-净额': z.number(), '主力净流入-净占比': z.number() });
async function funds(read: Read, query: Extract<AkQuery, { kind: 'flow' }>, symbol: string, today: string) {
  const range = query.range ?? { from: today, to: today };
  const rows: AkRow[] = [];
  let truncated = false;
  if (query.measure !== 'turnover') {
    const raw = await read('stock_fund_flow_individual_hist_em', { symbol, market: market(symbol) });
    const history = dated(raw, '日期', { from: '1990-01-01', to: today });
    // 该接口不接受日期参数；满 100 个交易日时，更早的区间可能不完整。
    truncated = history.length >= 100 && range.from < history.at(-1)!.date;
    for (const { row, date } of history) {
      if (date >= range.from && date <= range.to) rows.push({ 日期: date, ...requireFields(netFlow, row) });
    }
  }
  if (query.measure === 'turnover' || (query.measure !== 'net' && rows.length)) {
    const bars = await daily(read, symbol, range);
    const amounts = new Map(bars.rows.map(({ date, row }) => [date, requireFields(z.number(), row.成交额)]));
    if (query.measure === 'turnover') {
      for (const [日期, 成交额] of amounts) rows.push({ 日期, 成交额 });
    } else {
      for (const row of rows) row.成交额 = requireFields(z.number(), amounts.get(String(row.日期)));
    }
  }
  return { rows, truncated };
}

async function lookup(read: Read, query: Exclude<AkQuery, { kind: 'flow' | 'board' | 'notices' | 'index' }>, symbol: string, today: string): Promise<AkRow[]> {
  if (query.kind === 'industry') {
    const info = await onLimit(async () => {
      const rows = await read('stock_individual_info_em', { symbol });
      return rows.length ? requireFields(z.object({ 股票代码: code, 股票简称: text, 行业: text }), pivot(rows)) : undefined;
    }, async () => {
      const rows = await read('stock_profile_cninfo', { symbol });
      if (!rows.length) return;
      const profile = requireFields(z.object({ A股代码: code, A股简称: text, 所属行业: text }), rows[0]);
      return { 股票代码: profile.A股代码, 股票简称: profile.A股简称, 行业: profile.所属行业 };
    });
    if (!info) return [];
    if (info.股票代码 !== symbol) throw new AkError('contract');
    return [info];
  }
  if (query.kind === 'report') return report(read, query, symbol, today);
  for (const range of windows(query.range, today, 30)) {
    const { rows: bars, schema } = await daily(read, symbol, range, query.adjust);
    if (!bars.length) continue;
    const selected = query.range ? bars : bars.slice(0, 1);
    return selected.map(({ date, row }) => ({ 股票代码: symbol, 日期: date, ...requireFields(schema, row) }));
  }
  return [];
}

type Options = { port?: number; timeoutMs?: number; now?: () => Date };
export class AkTools {
  private readonly cooldown = new Map<string, number>();
  private readonly directoryCache = new AkDirectoryCache();
  private readonly flowCache = new AkDailyFlowCache();
  private readonly spotCache = new AkSpotCache();
  private readonly calendarCache = new AkTradingCalendarCache();
  private readonly indexSpotCache = new AkIndexSpotCache();
  private readonly usCache = new AkUsMarketCache();
  private readonly analysisCache = new AkStockAnalysisCache();
  constructor(private readonly options: Options = {}) {}

  async listStocks(signal?: AbortSignal): Promise<Stock[]> {
    const { port = Number(process.env.AKTOOLS_PORT ?? 8080), timeoutMs = 15000, now = () => new Date() } = this.options;
    const snapshot = await this.directoryCache.load(port, timeoutMs, now, this.cooldown, signal);
    return snapshot.stocks;
  }

  async listDailyFlows(signal?: AbortSignal): Promise<DailyStockFlow[]> {
    const { port = Number(process.env.AKTOOLS_PORT ?? 8080), timeoutMs = 15000, now = () => new Date() } = this.options;
    return this.flowCache.load(port, timeoutMs, now, this.cooldown, signal);
  }

  async listAShareSpots(signal?: AbortSignal): Promise<AShareSpotQuote[]> {
    const { port = Number(process.env.AKTOOLS_PORT ?? 8080), timeoutMs = 15000, now = () => new Date() } = this.options;
    return this.spotCache.load(port, timeoutMs, now, this.cooldown, signal);
  }

  async getAShareTradingCalendar(signal?: AbortSignal): Promise<AShareTradingCalendar> {
    const { port = Number(process.env.AKTOOLS_PORT ?? 8080), timeoutMs = 15000, now = () => new Date() } = this.options;
    return this.calendarCache.load(port, timeoutMs, now, this.cooldown, signal);
  }

  async fetchUsMarketSnapshot(
    symbols: readonly string[],
    signal?: AbortSignal,
    onProgress?: (done: number, total: number) => void,
  ): Promise<UsMarketSnapshot> {
    const { port = Number(process.env.AKTOOLS_PORT ?? 8080), timeoutMs = 15000, now = () => new Date() } = this.options;
    return this.usCache.load(symbols, port, timeoutMs, now, this.cooldown, signal, onProgress);
  }

  async fetchStockAnalysisSnapshot(
    symbolCode: string,
    fallbackName = symbolCode,
    signal?: AbortSignal,
  ): Promise<StockAnalysisSnapshot> {
    const { port = Number(process.env.AKTOOLS_PORT ?? 8080), timeoutMs = 15000, now = () => new Date() } = this.options;
    return this.analysisCache.load(symbolCode, fallbackName, port, timeoutMs, now, this.cooldown, signal);
  }

  async checkHealth(signal?: AbortSignal): Promise<AkToolsHealthSnapshot> {
    const { port = Number(process.env.AKTOOLS_PORT ?? 8080), now = () => new Date() } = this.options;
    const nowMs = now().getTime();
    const activeCooldowns: Array<{ group: string; remainingSec: number }> = [];
    for (const [key, expiresAt] of this.cooldown.entries()) {
      if (expiresAt > nowMs) {
        activeCooldowns.push({
          group: key.replace(/^https?:\/\/[^/]+\/api\//, ''),
          remainingSec: Math.ceil((expiresAt - nowMs) / 1000),
        });
      } else {
        this.cooldown.delete(key);
      }
    }

    const start = Date.now();
    try {
      await new AkHttp(port, 3_000, signal, this.cooldown).probeInterface('stock_zh_a_hist_tx', 2_500);
      return {
        ok: true,
        port,
        latencyMs: Date.now() - start,
        activeCooldowns,
      };
    } catch (error) {
      if (signal?.aborted) throw error;
      const reason = error instanceof AkError
        ? `${error.reason}${error.httpStatus ? ` (HTTP ${error.httpStatus})` : ''}`
        : error instanceof Error
          ? error.name
          : 'unknown';
      return {
        ok: false,
        port,
        latencyMs: Date.now() - start,
        error: reason,
        activeCooldowns,
      };
    }
  }

  async query(input: AkQuery, signal?: AbortSignal): Promise<AkResult[]> {
    const query = querySchema.parse(input);
    const { port = Number(process.env.AKTOOLS_PORT ?? 8080), timeoutMs = 15000, now = () => new Date() } = this.options;
    const http = new AkHttp(port, timeoutMs, signal, this.cooldown);
    const today = formatShanghaiDate(now());
    let names: Promise<DirectorySnapshot> | undefined;
    let indexSpot: Promise<RawRow[]> | undefined;
    const loadIndexSpot = () => {
      if (!indexSpot) {
        indexSpot = this.indexSpotCache.load(port, timeoutMs, now, this.cooldown, signal);
        indexSpot.catch(() => {});
      }
      return indexSpot;
    };
    const limited = new Set<string>();
    const results: AkResult[] = [];
    for (const target of query.kind === 'board' ? [query.symbol] : query.targets) {
      signal?.throwIfAborted();
      const result: AkResult = { target, fetchedAt: now().toISOString(), sources: [], status: 'empty', rows: [] };
      results.push(result);
      const read: Read = async (name, params) => {
        if (limited.has(name)) throw new AkError('http', 429);
        try {
          return await http.read(name, params, () => {
            if (!result.sources.includes(name)) result.sources.push(name);
          });
        }
        catch (error) {
          if (error instanceof AkError && error.httpStatus === 429) limited.add(name);
          throw error;
        }
      };
      try {
        if (query.kind === 'index') {
          const spec = resolveIndexSpec(target);
          if (!spec) {
            result.status = 'unmatched';
            continue;
          }
          result.code = spec.prefixedCode;
          result.name = spec.name;
          const rows = await queryIndexRows({
            spec,
            range: query.range,
            today,
            read,
            loadSpot: loadIndexSpot,
            addSource: name => {
              if (!result.sources.includes(name)) result.sources.push(name);
            },
          });
          result.rows = rows.slice(0, maxRows);
          result.status = rows.length > maxRows ? 'truncated' : rows.length ? 'success' : 'empty';
          continue;
        }
        let symbol = target;
        if (query.kind !== 'board' && !code.safeParse(target).success) {
          result.sources.push('stock_info_a_code_name');
          names ??= this.directoryCache.load(port, timeoutMs, now, this.cooldown, signal);
          const candidates = resolveDirectoryName(await names, target);
          if (!candidates.length) {
            if (query.kind === 'notices') result.status = 'unmatched';
            continue;
          }
          if (candidates.length > 1) {
            result.status = 'ambiguous';
            result.candidates = candidates;
            continue;
          }
          symbol = candidates[0]!.code;
          result.name = candidates[0]!.name;
        }
        if (query.kind !== 'board') result.code = symbol;
        if (query.kind === 'notices') {
          const slots = await notices(read, query, symbol, today);
          result.noticeSlots = slots.slice(0, maxRows);
          result.rows = result.noticeSlots.map(slot => slot.row);
          if (slots.length && slots.every(slot => slot.kind === 'invalid')) {
            result.reason = slots[0]!.reason;
            result.status = result.reason === 'missing_fields' ? 'missing_fields' : 'upstream_error';
          } else {
            result.status = slots.length > maxRows ? 'truncated' : slots.length ? 'success' : 'empty';
          }
          continue;
        }
        const { rows, truncated } = query.kind === 'flow'
          ? await funds(read, query, symbol, today)
          : query.kind === 'board' ? await boardResult(read, query)
          : { rows: await lookup(read, query, symbol, today), truncated: false };
        result.rows = rows.slice(0, maxRows);
        if (query.kind === 'quote' && rows.length && result.sources.includes('stock_zh_a_hist_tx')) {
          result.unavailableFields = ['涨跌幅', '涨跌额', '振幅'];
        }
        if (query.kind === 'board' && rows.length && result.sources.at(-1)?.endsWith('_info_ths')) {
          result.unavailableFields = query.view === 'spot' ? ['最新'] : ['板块代码', '最新价'];
        }
        result.status = truncated || rows.length > maxRows ? 'truncated' : rows.length ? 'success' : 'empty';
      } catch (error) {
        if (!(error instanceof AkError)) throw error;
        result.status = error.reason === 'missing_fields' ? 'missing_fields' : 'upstream_error';
        result.reason = error.reason;
        result.httpStatus = error.httpStatus;
      }
    }
    return results;
  }
}
