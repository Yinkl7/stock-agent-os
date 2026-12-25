import { z } from 'zod';
import { AkHttp } from './aktools-http.js';
import { code, day, text } from './aktools-fields.js';
import { AkError, type AkQuery, type AkResult, type AkRow, type DateRange, type NoticeSlot, type RawRow, type Stock } from './types.js';
import { addNotices, orderedNotices } from '../announcements/candidates.js';
export { collectNotices, noticeSchema } from '../announcements/candidates.js';
export type { AkQuery, AkResult, NoticeSlot } from './types.js';

const targets = z.array(text.refine(s => code.safeParse(s).success || /^[*A-Za-z\p{Script=Han}][*A-Za-z0-9\p{Script=Han} -]*$/u.test(s) && /\p{Script=Han}/u.test(s))).min(1);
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
]);

function requireFields<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new AkError('missing_fields');
  return result.data;
}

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

type Read = AkHttp['read'];
async function onLimit<T>(primary: () => Promise<T>, alternate: () => Promise<T>): Promise<T> {
  try { return await primary(); }
  catch (error) {
    if (!(error instanceof AkError && error.httpStatus === 429)) throw error;
    return alternate();
  }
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

const item = z.object({ item: text, value: z.unknown() });
function pivot(rows: RawRow[]) {
  const entries = requireFields(z.array(item), rows);
  if (new Set(entries.map(r => r.item)).size !== entries.length) throw new AkError('contract');
  return Object.fromEntries(entries.map(r => [r.item, r.value]));
}

type BoardQuery = Extract<AkQuery, { kind: 'board' }>;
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
  const rows = requireFields(z.array(stock), members).map(row => ({ 代码: row.code, 名称: row.name }));
  return { rows, truncated: new Set(rows.map(row => row.代码)).size !== sector.公司家数 };
}

async function boardResult(read: Read, query: BoardQuery) {
  const primary = async () => ({ rows: await board(read, query), truncated: false });
  if (/^BK\d+$/i.test(query.symbol)) return primary();
  return onLimit(primary, async () => query.view === 'members'
    ? sinaMembers(read, query) : { rows: await thsBoard(read, query), truncated: false });
}

function market(symbol: string) {
  if (symbol.startsWith('6')) return 'sh';
  if (/^(?:4|8|92)/.test(symbol)) return 'bj';
  return 'sz';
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

async function lookup(read: Read, query: Exclude<AkQuery, { kind: 'flow' | 'board' | 'notices' }>, symbol: string, today: string): Promise<AkRow[]> {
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

const stock = z.object({ code, name: text });
interface DirectorySnapshot {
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
    const parsed = stock.safeParse({
      code: typeof row.code === 'string' ? row.code.trim() : row.code,
      name: typeof row.name === 'string' ? row.name.trim() : row.name,
    });
    if (parsed.success) stocks.push(parsed.data);
  }
  return { named, incomplete: named.length !== rows.length, stocks };
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function resolveName(index: Pick<DirectorySnapshot, 'named' | 'incomplete'>, target: string): Stock[] {
  // 先匹配名称，再校验入选行；无关代码异常不应导致整份目录失效。
  const matches = index.named.filter(row => String(row.name).trim().includes(target));
  const exact = matches.filter(row => String(row.name).trim() === target);
  if (!exact.length && index.incomplete) throw new AkError('missing_fields');
  return requireFields(z.array(stock), exact.length ? exact : matches);
}

type Options = { port?: number; timeoutMs?: number; now?: () => Date };
export class AkTools {
  private static readonly DIRECTORY_TTL_MS = 24 * 60 * 60 * 1000;
  private readonly cooldown = new Map<string, number>();
  private directoryCache?: DirectorySnapshot;
  private directoryInFlight?: { port: number; promise: Promise<Omit<DirectorySnapshot, 'port' | 'fetchedAt'>> };
  constructor(private readonly options: Options = {}) {}

  private async loadDirectory(
    port: number,
    timeoutMs: number,
    now: () => Date,
    signal?: AbortSignal,
  ): Promise<DirectorySnapshot> {
    signal?.throwIfAborted();
    const nowMs = now().getTime();
    if (this.directoryCache
      && this.directoryCache.port === port
      && nowMs - this.directoryCache.fetchedAt < AkTools.DIRECTORY_TTL_MS) {
      return this.directoryCache;
    }
    if (!this.directoryInFlight || this.directoryInFlight.port !== port) {
      const http = new AkHttp(port, timeoutMs, undefined, this.cooldown);
      const promise = fetchDirectory(http).then(data => {
        this.directoryCache = { port, fetchedAt: now().getTime(), ...data };
        return data;
      }).finally(() => {
        if (this.directoryInFlight?.promise === promise) {
          this.directoryInFlight = undefined;
        }
      });
      // 防止所有调用方提前取消后，共享请求拒绝产生 UnhandledPromiseRejection。
      promise.catch(() => {});
      this.directoryInFlight = { port, promise };
    }
    const data = await raceWithAbort(this.directoryInFlight.promise, signal);
    return { port, fetchedAt: now().getTime(), ...data };
  }

  async listStocks(signal?: AbortSignal): Promise<Stock[]> {
    const { port = Number(process.env.AKTOOLS_PORT ?? 8080), timeoutMs = 15000, now = () => new Date() } = this.options;
    const snapshot = await this.loadDirectory(port, timeoutMs, now, signal);
    return snapshot.stocks;
  }

  async query(input: AkQuery, signal?: AbortSignal): Promise<AkResult[]> {
    const query = querySchema.parse(input);
    const { port = Number(process.env.AKTOOLS_PORT ?? 8080), timeoutMs = 15000, now = () => new Date() } = this.options;
    const http = new AkHttp(port, timeoutMs, signal, this.cooldown);
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(now());
    let names: Promise<DirectorySnapshot> | undefined;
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
        let symbol = target;
        if (query.kind !== 'board' && !code.safeParse(target).success) {
          result.sources.push('stock_info_a_code_name');
          names ??= this.loadDirectory(port, timeoutMs, now, signal);
          const candidates = resolveName(await names, target);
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
