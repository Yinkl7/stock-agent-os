import { z } from 'zod';
import { SingleFlightTtlCache } from '../utils/single-flight-cache.js';
import { day } from './aktools-fields.js';
import { AkHttp } from './aktools-http.js';
import { requireFields, type Read } from './aktools-shared.js';
import { AkError, type AkRow, type DateRange, type RawRow } from './types.js';

export interface IndexSpec {
  code: string;
  prefixedCode: string;
  name: string;
  aliases: string[];
}

export const A_SHARE_INDICES: readonly IndexSpec[] = [
  {
    code: '000001',
    prefixedCode: 'sh000001',
    name: '上证指数',
    aliases: ['上证指数', '上证综指', '沪指', '上证', 'sh000001'],
  },
  {
    code: '399001',
    prefixedCode: 'sz399001',
    name: '深证成指',
    aliases: ['深证成指', '深成指', '深指', 'sz399001', '399001'],
  },
  {
    code: '399006',
    prefixedCode: 'sz399006',
    name: '创业板指',
    aliases: ['创业板指', '创业板指数', '创指', 'sz399006', '399006'],
  },
  {
    code: '000688',
    prefixedCode: 'sh000688',
    name: '科创50',
    aliases: ['科创50指数', '科创板50', '科创50', 'sh000688', '000688'],
  },
  {
    code: '000300',
    prefixedCode: 'sh000300',
    name: '沪深300',
    aliases: ['沪深300指数', '沪深300', 'sh000300', '000300'],
  },
  {
    code: '000905',
    prefixedCode: 'sh000905',
    name: '中证500',
    aliases: ['中证500指数', '中证500', 'sh000905', '000905'],
  },
  {
    code: '000852',
    prefixedCode: 'sh000852',
    name: '中证1000',
    aliases: ['中证1000指数', '中证1000', 'sh000852', '000852'],
  },
  {
    code: '899050',
    prefixedCode: 'bj899050',
    name: '北证50',
    aliases: ['北证50指数', '北证50', 'bj899050', '899050'],
  },
];

export const DEFAULT_MARKET_INDEX_SYMBOLS = [
  'sh000001',
  'sz399001',
  'sz399006',
  'sh000688',
  'sh000300',
] as const;

export function resolveIndexSpec(target: string): IndexSpec | undefined {
  const normalized = target.trim().toLowerCase();
  if (!normalized) return undefined;
  return A_SHARE_INDICES.find(spec =>
    spec.prefixedCode === normalized
    || spec.code === normalized
    || spec.name.toLowerCase() === normalized
    || spec.aliases.some(alias => alias.toLowerCase() === normalized));
}

export function resolveIndexTargetsFromText(text: string): string[] {
  const lower = text.toLowerCase();
  const matched: string[] = [];
  for (const spec of A_SHARE_INDICES) {
    const hit = spec.aliases.some(alias => {
      const candidate = alias.toLowerCase();
      if (/^[a-z]*\d+$/.test(candidate)) {
        const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(lower);
      }
      return lower.includes(candidate);
    });
    if (hit && !matched.includes(spec.prefixedCode)) {
      matched.push(spec.prefixedCode);
    }
  }
  if (!matched.length && /(?:大盘|三大指数|主要指数|大盘指数|A股指数|沪深股市)/i.test(text)) {
    return [...DEFAULT_MARKET_INDEX_SYMBOLS];
  }
  return matched;
}

export type ReadIndexSpotRows = (
  port: number,
  timeoutMs: number,
  cooldown: Map<string, number>,
  signal?: AbortSignal,
) => Promise<RawRow[]>;

export class AkIndexSpotCache {
  private static readonly SPOT_TTL_MS = 60_000;
  private readonly cache = new SingleFlightTtlCache<RawRow[]>({
    ttlMs: AkIndexSpotCache.SPOT_TTL_MS,
    maxEntries: 16,
  });

  constructor(
    private readonly readRows: ReadIndexSpotRows = (port, timeoutMs, cooldown, signal) =>
      new AkHttp(port, Math.max(timeoutMs, 30_000), signal, cooldown).read('stock_zh_index_spot_sina', {}),
  ) {}

  async load(
    port: number,
    timeoutMs: number,
    now: () => Date,
    cooldown: Map<string, number>,
    signal?: AbortSignal,
  ): Promise<RawRow[]> {
    return this.cache.getOrLoad({
      key: String(port),
      nowMs: () => now().getTime(),
      signal,
      fetcher: fetchSignal => this.readRows(port, timeoutMs, cooldown, fetchSignal),
    });
  }
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().replaceAll(',', '');
  if (!trimmed || trimmed === '--' || trimmed === '-') return undefined;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : undefined;
}

function mapSpotRow(row: RawRow, spec: IndexSpec, today: string): AkRow | undefined {
  const latest = finiteNumber(row['最新价'] ?? row['收盘'] ?? row['close']);
  if (latest === undefined || latest <= 0) return undefined;
  const changeAmt = finiteNumber(row['涨跌额']);
  const changePct = finiteNumber(row['涨跌幅']);
  const prevClose = finiteNumber(row['昨收']);
  const computedChange = changeAmt ?? (prevClose && prevClose > 0 ? Math.round((latest - prevClose) * 100) / 100 : undefined);
  const computedPct = changePct ?? (computedChange !== undefined && prevClose && prevClose > 0
    ? Math.round((computedChange / prevClose) * 10_000) / 100
    : undefined);

  const out: AkRow = {
    指数代码: spec.prefixedCode,
    名称: typeof row['名称'] === 'string' && row['名称'].trim() ? row['名称'].trim() : spec.name,
    日期: day.safeParse(row['日期']).success ? day.parse(row['日期']) : today,
    最新价: latest,
  };
  if (computedChange !== undefined) out['涨跌额'] = computedChange;
  if (computedPct !== undefined) out['涨跌幅'] = computedPct;
  const open = finiteNumber(row['今开'] ?? row['开盘'] ?? row['open']);
  const high = finiteNumber(row['最高'] ?? row['high']);
  const low = finiteNumber(row['最低'] ?? row['low']);
  const volume = finiteNumber(row['成交量'] ?? row['volume']);
  const amount = finiteNumber(row['成交额'] ?? row['amount']);
  if (open !== undefined) out['开盘'] = open;
  if (high !== undefined) out['最高'] = high;
  if (low !== undefined) out['最低'] = low;
  if (volume !== undefined) out['成交量'] = volume;
  if (amount !== undefined) out['成交额'] = amount;
  return out;
}

function parseDailyBars(raw: RawRow[], maxDate: string): Array<{ date: string; row: RawRow }> {
  return raw
    .map(row => ({ row, date: requireFields(day, row['date'] ?? row['日期']) }))
    .filter(({ date }) => date <= maxDate)
    .sort((a, b) => b.date.localeCompare(a.date));
}

function mapDailyBars(
  bars: Array<{ date: string; row: RawRow }>,
  spec: IndexSpec,
  range?: DateRange,
  options: { includeAmount?: boolean } = {},
): AkRow[] {
  const from = range?.from;
  const selectedLimit = range ? bars.length : 1;
  const rows: AkRow[] = [];
  for (let i = 0; i < bars.length; i++) {
    const { date, row } = bars[i]!;
    if (from && date < from) break;
    if (!range && rows.length >= selectedLimit) break;
    const close = requireFields(z.number(), finiteNumber(row['close'] ?? row['收盘']));
    const prev = bars[i + 1];
    const prevClose = prev ? finiteNumber(prev.row['close'] ?? prev.row['收盘']) : undefined;
    const changeAmt = prevClose && prevClose > 0 ? Math.round((close - prevClose) * 100) / 100 : undefined;
    const changePct = changeAmt !== undefined && prevClose && prevClose > 0
      ? Math.round((changeAmt / prevClose) * 10_000) / 100
      : undefined;

    const mapped: AkRow = {
      指数代码: spec.prefixedCode,
      名称: spec.name,
      日期: date,
      最新价: close,
    };
    if (changeAmt !== undefined) mapped['涨跌额'] = changeAmt;
    if (changePct !== undefined) mapped['涨跌幅'] = changePct;
    const open = finiteNumber(row['open'] ?? row['开盘']);
    const high = finiteNumber(row['high'] ?? row['最高']);
    const low = finiteNumber(row['low'] ?? row['最低']);
    const volume = finiteNumber(row['volume'] ?? row['成交量']);
    const amount = options.includeAmount
      ? finiteNumber(row['amount'] ?? row['成交额'])
      : finiteNumber(row['成交额']);
    if (open !== undefined) mapped['开盘'] = open;
    if (high !== undefined) mapped['最高'] = high;
    if (low !== undefined) mapped['最低'] = low;
    if (volume !== undefined) mapped['成交量'] = volume;
    if (amount !== undefined) mapped['成交额'] = amount;
    rows.push(mapped);
  }
  return rows;
}

export async function queryIndexRows(params: {
  spec: IndexSpec;
  range?: DateRange;
  today: string;
  read: Read;
  loadSpot: () => Promise<RawRow[]>;
  addSource: (name: string) => void;
}): Promise<AkRow[]> {
  const { spec, range, today, read, loadSpot, addSource } = params;

  if (!range) {
    try {
      const spotRows = await loadSpot();
      const hit = spotRows.find(row => {
        const codeText = String(row['代码'] ?? '').trim().toLowerCase();
        const nameText = String(row['名称'] ?? '').trim().toLowerCase();
        return codeText === spec.prefixedCode || codeText === spec.code || nameText === spec.name.toLowerCase();
      });
      if (hit) {
        const mapped = mapSpotRow(hit, spec, today);
        if (mapped) {
          addSource('stock_zh_index_spot_sina');
          return [mapped];
        }
      }
    } catch (error) {
      if (!(error instanceof AkError)) throw error;
      // 新浪实时指数快照不可用时回退至日线接口，避免单源故障导致大盘查询失败。
    }
  }

  const maxDate = range?.to ?? today;
  let lastError: AkError | undefined;
  try {
    const rawTx = await read('stock_zh_index_daily_tx', { symbol: spec.prefixedCode });
    const rowsTx = mapDailyBars(parseDailyBars(rawTx, maxDate), spec, range, { includeAmount: false });
    if (rowsTx.length > 0) return rowsTx;
  } catch (error) {
    if (!(error instanceof AkError)) throw error;
    lastError = error;
  }

  try {
    const rawEm = await read('stock_zh_index_daily_em', { symbol: spec.prefixedCode });
    return mapDailyBars(parseDailyBars(rawEm, maxDate), spec, range, { includeAmount: true });
  } catch (error) {
    if (error instanceof AkError) throw lastError ?? error;
    throw error;
  }
}
