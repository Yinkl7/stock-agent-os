import { SingleFlightTtlCache } from '../utils/single-flight-cache.js';
import { AkHttp } from './aktools-http.js';
import { AkError, type DailyStockFlow, type RawRow } from './types.js';

export function parseChineseAmount(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replaceAll(',', '');
  if (!trimmed || trimmed === '--' || trimmed === '-') return undefined;
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([亿万元]?)$/u.exec(trimmed);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return undefined;
  const unit = match[2];
  if (unit === '亿') return Math.round(value * 1e10) / 100;
  if (unit === '万') return Math.round(value * 1e6) / 100;
  return value;
}

export function parsePercentValue(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replaceAll(',', '');
  if (!trimmed || trimmed === '--' || trimmed === '-') return undefined;
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*%?$/.exec(trimmed);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

export function parseThsFlowRow(row: RawRow): DailyStockFlow | undefined {
  const rawCode = row['股票代码'];
  if (typeof rawCode !== 'number' && typeof rawCode !== 'string') return undefined;
  const codeText = typeof rawCode === 'number'
    ? (Number.isInteger(rawCode) && rawCode >= 0 ? String(rawCode) : '')
    : rawCode.trim();
  if (!/^\d{1,6}$/.test(codeText)) return undefined;
  const code = codeText.padStart(6, '0');

  const rawName = row['股票简称'];
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name) return undefined;

  const rawPrice = row['最新价'];
  const price = typeof rawPrice === 'number' ? rawPrice : typeof rawPrice === 'string' ? Number(rawPrice.trim()) : NaN;
  const changePct = parsePercentValue(row['涨跌幅']);
  const turnoverRate = parsePercentValue(row['换手率']);
  const inflowYuan = parseChineseAmount(row['流入资金']);
  const outflowYuan = parseChineseAmount(row['流出资金']);
  const netFlowYuan = parseChineseAmount(row['净额']);
  const amountYuan = parseChineseAmount(row['成交额']);

  if (
    !Number.isFinite(price) || price <= 0
    || changePct === undefined
    || turnoverRate === undefined
    || inflowYuan === undefined
    || outflowYuan === undefined
    || netFlowYuan === undefined
    || amountYuan === undefined
  ) {
    return undefined;
  }

  return {
    code,
    name,
    price,
    changePct,
    turnoverRate,
    inflowYuan,
    outflowYuan,
    netFlowYuan,
    amountYuan,
  };
}

function parseDailyFlows(rows: RawRow[]): DailyStockFlow[] {
  const flows: DailyStockFlow[] = [];
  for (const row of rows) {
    const parsed = parseThsFlowRow(row);
    if (parsed) flows.push(parsed);
  }
  if (rows.length > 0 && flows.length === 0) {
    throw new AkError('contract');
  }
  return flows;
}

export type ReadDailyFlowRows = (
  port: number,
  timeoutMs: number,
  cooldown: Map<string, number>,
  signal?: AbortSignal,
) => Promise<RawRow[]>;

export class AkDailyFlowCache {
  private static readonly FLOW_TTL_MS = 60_000;
  private readonly cache = new SingleFlightTtlCache<DailyStockFlow[]>({
    ttlMs: AkDailyFlowCache.FLOW_TTL_MS,
    maxEntries: 16,
  });

  constructor(
    private readonly readRows: ReadDailyFlowRows = (port, timeoutMs, cooldown, signal) =>
      new AkHttp(port, Math.max(timeoutMs, 30_000), signal, cooldown).read('stock_fund_flow_individual_ths', { symbol: '即时' }),
  ) {}

  async load(
    port: number,
    timeoutMs: number,
    now: () => Date,
    cooldown: Map<string, number>,
    signal?: AbortSignal,
  ): Promise<DailyStockFlow[]> {
    return this.cache.getOrLoad({
      key: String(port),
      nowMs: () => now().getTime(),
      signal,
      fetcher: async fetchSignal => {
        const rows = await this.readRows(port, timeoutMs, cooldown, fetchSignal);
        return parseDailyFlows(rows);
      },
    });
  }
}
