import { SingleFlightTtlCache } from '../utils/single-flight-cache.js';
import { AkHttp } from './aktools-http.js';
import { AkError, type AShareSpotQuote, type RawRow } from './types.js';

function parseFiniteNum(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replaceAll(',', '');
  if (!trimmed || trimmed === '--' || trimmed === '-') return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Parse a single row from AKTools `stock_zh_a_spot_tx` (Tencent all-A-share real-time spot).
 * Note: `turnover` and `zljlr` are in 万元 (10,000 RMB) and converted to 元 here.
 */
export function parseTencentSpotRow(row: RawRow): AShareSpotQuote | undefined {
  const rawCode = row.code;
  if (typeof rawCode !== 'string' && typeof rawCode !== 'number') return undefined;
  const codeText = String(rawCode).trim();
  const codeMatch = /^(?:sh|sz|bj)?(\d{6})$/i.exec(codeText);
  if (!codeMatch) return undefined;
  const code = codeMatch[1]!;

  const name = typeof row.name === 'string' ? row.name.trim() : '';
  if (!name) return undefined;

  const price = parseFiniteNum(row.zxj);
  const changePct = parseFiniteNum(row.zdf);
  if (price === undefined || price <= 0 || changePct === undefined) {
    return undefined;
  }

  const changeAmt = parseFiniteNum(row.zd);
  const amplitudePct = parseFiniteNum(row.zf);
  const turnoverRate = parseFiniteNum(row.hsl);
  const rawVolumeRatio = parseFiniteNum(row.lb);
  const volumeRatio = rawVolumeRatio !== undefined && rawVolumeRatio >= 0 ? rawVolumeRatio : undefined;
  const speed = parseFiniteNum(row.speed);
  const rawTurnoverWan = parseFiniteNum(row.turnover);
  const amountYuan = rawTurnoverWan !== undefined && rawTurnoverWan >= 0 ? Math.round(rawTurnoverWan * 10_000) : undefined;
  const rawNetFlowWan = parseFiniteNum(row.zljlr);
  const netFlowYuan = rawNetFlowWan !== undefined ? Math.round(rawNetFlowWan * 10_000) : undefined;
  const change5dPct = parseFiniteNum(row.zdf_d5);
  const change20dPct = parseFiniteNum(row.zdf_d20);
  const state = typeof row.state === 'string' && row.state.trim() ? row.state.trim() : undefined;

  return {
    code,
    name,
    price,
    changePct,
    ...(changeAmt !== undefined ? { changeAmt } : {}),
    ...(amplitudePct !== undefined ? { amplitudePct } : {}),
    ...(turnoverRate !== undefined ? { turnoverRate } : {}),
    ...(volumeRatio !== undefined ? { volumeRatio } : {}),
    ...(speed !== undefined ? { speed } : {}),
    ...(amountYuan !== undefined ? { amountYuan } : {}),
    ...(netFlowYuan !== undefined ? { netFlowYuan } : {}),
    ...(change5dPct !== undefined ? { change5dPct } : {}),
    ...(change20dPct !== undefined ? { change20dPct } : {}),
    ...(state ? { state } : {}),
  };
}

export function parseTencentSpotRows(rows: RawRow[]): AShareSpotQuote[] {
  const quotes: AShareSpotQuote[] = [];
  for (const row of rows) {
    const parsed = parseTencentSpotRow(row);
    if (parsed) quotes.push(parsed);
  }
  if (rows.length > 0 && quotes.length === 0) {
    throw new AkError('contract');
  }
  return quotes;
}

export type ReadSpotRows = (
  port: number,
  timeoutMs: number,
  cooldown: Map<string, number>,
  signal?: AbortSignal,
) => Promise<RawRow[]>;

export class AkSpotCache {
  private static readonly SPOT_TTL_MS = 60_000;
  private readonly cache = new SingleFlightTtlCache<AShareSpotQuote[]>({
    ttlMs: AkSpotCache.SPOT_TTL_MS,
    maxEntries: 16,
  });

  constructor(
    private readonly readRows: ReadSpotRows = (port, timeoutMs, cooldown, signal) =>
      new AkHttp(port, Math.max(timeoutMs, 25_000), signal, cooldown).read('stock_zh_a_spot_tx'),
  ) {}

  async load(
    port: number,
    timeoutMs: number,
    now: () => Date,
    cooldown: Map<string, number>,
    signal?: AbortSignal,
  ): Promise<AShareSpotQuote[]> {
    return this.cache.getOrLoad({
      key: String(port),
      nowMs: () => now().getTime(),
      signal,
      fetcher: async fetchSignal => {
        const rows = await this.readRows(port, timeoutMs, cooldown, fetchSignal);
        return parseTencentSpotRows(rows);
      },
    });
  }
}
