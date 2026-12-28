import { delayAbortable, raceWithAbort } from '../utils/abort.js';
import { AkHttp } from './aktools-http.js';
import {
  AkError,
  type BusinessComposition,
  type BusinessSegmentItem,
  type DailyFlowPoint,
  type FinancialPeriodMetrics,
  type RawRow,
  type ResearchReportItem,
  type ShareholderCountPoint,
  type ShareholderEntry,
  type StockAnalysisSnapshot,
  type StockCompanyProfile,
  type StockSectionState,
  type StockValuationSnapshot,
  type TopShareholdersSnapshot,
} from './types.js';

export type ReadAnalysisEndpoint = (
  name:
    | 'stock_profile_cninfo'
    | 'stock_zygc_em'
    | 'stock_zyjs_ths'
    | 'stock_value_em'
    | 'stock_fhps_detail_em'
    | 'stock_financial_analysis_indicator_em'
    | 'stock_main_stock_holder'
    | 'stock_gdfx_top_10_em'
    | 'stock_zh_a_gdhs_detail_em'
    | 'stock_fund_flow_individual_hist_em'
    | 'stock_research_report_em',
  params: Record<string, string>,
  port: number,
  timeoutMs: number,
  cooldown: Map<string, number>,
  signal?: AbortSignal,
) => Promise<RawRow[]>;

export function marketPrefix(code: string): 'sh' | 'sz' | 'bj' {
  if (code.startsWith('6')) return 'sh';
  if (/^(?:4|8|92)/.test(code)) return 'bj';
  return 'sz';
}

export function normalizeDateStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d{8}$/.test(trimmed)) {
    return `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  return match?.[1];
}

function asText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const cleaned = value.trim().replaceAll(',', '');
    if (!cleaned) return undefined;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function formatErrorReason(error: unknown): string {
  if (error instanceof AkError) {
    if (error.reason === 'http') return `接口返回 HTTP ${error.httpStatus ?? '错误'}`;
    if (error.reason === 'timeout') return '请求超时';
    if (error.reason === 'network') return '网络连接失败';
    if (error.reason === 'invalid_json') return '返回数据格式异常';
    return '上游数据结构不兼容';
  }
  return error instanceof Error ? error.message : '未知错误';
}

export function parseCompanyProfile(rows: RawRow[], code: string, fallbackName: string): StockCompanyProfile | undefined {
  const row = rows[0];
  if (!row) return undefined;
  const resolvedCode = asText(row['A股代码']) ?? code;
  const resolvedName = asText(row['A股简称']) ?? fallbackName;
  const companyName = asText(row['公司名称']) ?? resolvedName;
  return {
    companyName,
    englishName: asText(row['英文名称']),
    formerName: asText(row['曾用简称']),
    code: resolvedCode,
    name: resolvedName,
    market: asText(row['所属市场']),
    industry: asText(row['所属行业']),
    indices: asText(row['入选指数']),
    legalRep: asText(row['法人代表']),
    registeredCapital: asText(row['注册资金']) ?? (asNumber(row['注册资金']) !== undefined ? String(row['注册资金']) : undefined),
    foundedDate: normalizeDateStr(row['成立日期']) ?? asText(row['成立日期']),
    listedDate: normalizeDateStr(row['上市日期']) ?? asText(row['上市日期']),
    website: asText(row['官方网站']),
    registeredAddress: asText(row['注册地址']),
    officeAddress: asText(row['办公地址']),
    mainBusiness: asText(row['主营业务']),
    businessScope: asText(row['经营范围']),
    introduction: asText(row['机构简介']),
  };
}

const ALLOWED_ZYGC_CATEGORIES = ['按产品分类', '按行业分类', '按地区分类'];

export function parseBusinessComposition(zygcRows: RawRow[], thsRows: RawRow[]): BusinessComposition | undefined {
  const parsedRows = zygcRows
    .map(row => ({
      reportDate: normalizeDateStr(row['报告日期']),
      category: asText(row['分类类型']),
      name: asText(row['主营构成']),
      revenueYuan: asNumber(row['主营收入']),
      ratioDecimal: asNumber(row['收入比例']),
      grossMarginDecimal: asNumber(row['毛利率']),
    }))
    .filter(item => item.reportDate && item.category && item.name);

  let latestDate: string | undefined;
  for (const row of parsedRows) {
    if (!latestDate || row.reportDate! > latestDate) latestDate = row.reportDate;
  }

  const items: BusinessSegmentItem[] = [];
  if (latestDate) {
    const latestRows = parsedRows.filter(row => row.reportDate === latestDate);
    const categories = ALLOWED_ZYGC_CATEGORIES.filter(cat => latestRows.some(row => row.category === cat));
    for (const cat of categories) {
      const catRows = latestRows
        .filter(row => row.category === cat)
        .sort((a, b) => (b.revenueYuan ?? -1) - (a.revenueYuan ?? -1))
        .slice(0, 6);
      for (const row of catRows) {
        items.push({
          category: cat,
          name: row.name!,
          revenueYuan: row.revenueYuan,
          revenueRatioPct: row.ratioDecimal !== undefined ? row.ratioDecimal * 100 : undefined,
          grossMarginPct: row.grossMarginDecimal !== undefined ? row.grossMarginDecimal * 100 : undefined,
        });
      }
    }
  }

  const ths = thsRows[0];
  const thsMainBusiness = ths ? asText(ths['主营业务']) : undefined;
  const thsProductTypes = ths ? asText(ths['产品类型']) : undefined;
  const thsProductNames = ths ? asText(ths['产品名称']) : undefined;

  if (!items.length && !thsMainBusiness && !thsProductTypes && !thsProductNames) {
    return undefined;
  }
  return {
    reportDate: latestDate,
    items,
    thsMainBusiness,
    thsProductTypes,
    thsProductNames,
  };
}

export function parseValuationSnapshot(valueRows: RawRow[], dividendRows: RawRow[]): StockValuationSnapshot | undefined {
  const sortedValues = valueRows
    .map(row => ({ row, date: normalizeDateStr(row['数据日期']) ?? '' }))
    .filter(item => item.date)
    .sort((a, b) => b.date.localeCompare(a.date));
  const latestVal = sortedValues[0];

  const sortedDividends = dividendRows
    .map(row => ({
      row,
      period: normalizeDateStr(row['报告期']) ?? normalizeDateStr(row['预案公告日']) ?? '',
      plan: asText(row['现金分红-现金分红比例描述']),
    }))
    .filter(item => item.period)
    .sort((a, b) => b.period.localeCompare(a.period));
  const latestDiv = sortedDividends.find(item => item.plan) ?? sortedDividends[0];

  if (!latestVal && !latestDiv) return undefined;

  const dividendYieldDecimal = latestDiv ? asNumber(latestDiv.row['现金分红-股息率']) : undefined;
  return {
    date: latestVal?.date,
    close: latestVal ? asNumber(latestVal.row['当日收盘价']) : undefined,
    changePct: latestVal ? asNumber(latestVal.row['当日涨跌幅']) : undefined,
    totalMarketCapYuan: latestVal ? asNumber(latestVal.row['总市值']) : undefined,
    floatMarketCapYuan: latestVal ? asNumber(latestVal.row['流通市值']) : undefined,
    peTtm: latestVal ? asNumber(latestVal.row['PE(TTM)']) : undefined,
    peStatic: latestVal ? asNumber(latestVal.row['PE(静)']) : undefined,
    pb: latestVal ? asNumber(latestVal.row['市净率']) : undefined,
    ps: latestVal ? asNumber(latestVal.row['市销率']) : undefined,
    peg: latestVal ? asNumber(latestVal.row['PEG值']) : undefined,
    dividendPeriod: latestDiv?.period || undefined,
    dividendPlan: latestDiv?.plan,
    dividendYieldPct: dividendYieldDecimal !== undefined ? dividendYieldDecimal * 100 : undefined,
    exDividendDate: latestDiv ? normalizeDateStr(latestDiv.row['除权除息日']) : undefined,
  };
}

export function parseFinancialMetrics(rows: RawRow[], limit = 4): FinancialPeriodMetrics[] {
  return rows
    .map(row => ({ row, reportDate: normalizeDateStr(row['REPORT_DATE']) }))
    .filter((item): item is { row: RawRow; reportDate: string } => Boolean(item.reportDate))
    .sort((a, b) => b.reportDate.localeCompare(a.reportDate))
    .slice(0, limit)
    .map(({ row, reportDate }) => ({
      reportDate,
      reportType: asText(row['REPORT_TYPE']) ?? asText(row['REPORT_DATE_NAME']),
      revenueYuan: asNumber(row['TOTALOPERATEREVE']),
      revenueYoyPct: asNumber(row['TOTALOPERATEREVETZ']),
      netProfitYuan: asNumber(row['PARENTNETPROFIT']),
      netProfitYoyPct: asNumber(row['PARENTNETPROFITTZ']),
      roePct: asNumber(row['ROEJQ']),
      grossMarginPct: asNumber(row['XSMLL']),
      netMarginPct: asNumber(row['XSJLL']),
      debtRatioPct: asNumber(row['ZCFZL']),
      eps: asNumber(row['EPSJB']),
      bps: asNumber(row['BPS']),
      ocfPerShare: asNumber(row['MGJYXJJE']),
    }));
}

function recentQuarterEndDates(now: Date, count = 4): string[] {
  const quarters = ['-12-31', '-09-30', '-06-30', '-03-31'];
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(now);
  const currentYear = Number(today.slice(0, 4));
  const dates: string[] = [];
  for (let year = currentYear; year >= currentYear - 2 && dates.length < count; year--) {
    for (const suffix of quarters) {
      const candidate = `${year}${suffix}`;
      if (candidate <= today) dates.push(candidate);
      if (dates.length >= count) break;
    }
  }
  return dates;
}

export function parseGdfxTop10(
  rows: RawRow[],
  reportDate: string,
  meta?: { announceDate?: string; shareholderCount?: number; avgShares?: number },
): TopShareholdersSnapshot | undefined {
  const items: ShareholderEntry[] = [];
  for (const row of rows) {
    const name = asText(row['股东名称']);
    if (!name) continue;
    const rank = asNumber(row['名次']) ?? items.length + 1;
    items.push({
      rank,
      name,
      shareType: asText(row['股份类型']),
      shares: asNumber(row['持股数']),
      ratioPct: asNumber(row['占总股本持股比例']),
      changeText: asText(row['增减']),
      changeRatioPct: asNumber(row['变动比率']),
    });
  }
  if (!items.length) return undefined;
  items.sort((a, b) => a.rank - b.rank);
  const top10 = items.slice(0, 10);
  const ratioSum = top10.reduce((sum, item) => sum + (item.ratioPct ?? 0), 0);
  const hasAnyRatio = top10.some(item => item.ratioPct !== undefined);
  return {
    reportDate,
    announceDate: meta?.announceDate,
    totalRatioPct: hasAnyRatio ? Number(ratioSum.toFixed(2)) : undefined,
    shareholderCount: meta?.shareholderCount,
    avgShares: meta?.avgShares,
    items: top10,
  };
}

export function parseMainStockHolderPeriod(rows: RawRow[]): {
  latestDate?: string;
  announceDate?: string;
  shareholderCount?: number;
  avgShares?: number;
  snapshot?: TopShareholdersSnapshot;
} {
  const grouped = new Map<string, RawRow[]>();
  for (const row of rows) {
    const date = normalizeDateStr(row['截至日期']);
    if (!date) continue;
    const bucket = grouped.get(date);
    if (bucket) bucket.push(row);
    else grouped.set(date, [row]);
  }
  const dates = [...grouped.keys()].sort((a, b) => b.localeCompare(a));
  const latestDate = dates[0];
  if (!latestDate) return {};
  const latestRows = grouped.get(latestDate)!;
  const prevRows = dates[1] ? grouped.get(dates[1])! : [];
  const prevSharesByName = new Map<string, number>();
  for (const row of prevRows) {
    const name = asText(row['股东名称']);
    const shares = asNumber(row['持股数量']);
    if (name && shares !== undefined) prevSharesByName.set(name, shares);
  }

  let announceDate: string | undefined;
  let shareholderCount: number | undefined;
  let avgShares: number | undefined;
  const items: ShareholderEntry[] = [];
  for (const row of latestRows) {
    announceDate ??= normalizeDateStr(row['公告日期']);
    shareholderCount ??= asNumber(row['股东总数']);
    avgShares ??= asNumber(row['平均持股数']);
    const name = asText(row['股东名称']);
    if (!name) continue;
    const rank = asNumber(row['编号']) ?? items.length + 1;
    const shares = asNumber(row['持股数量']);
    let changeText: string | undefined;
    let changeRatioPct: number | undefined;
    if (prevRows.length > 0 && shares !== undefined) {
      const prevShares = prevSharesByName.get(name);
      if (prevShares === undefined) {
        changeText = '新进';
      } else {
        const diff = shares - prevShares;
        if (diff === 0) {
          changeText = '不变';
        } else {
          changeText = `${diff > 0 ? '+' : ''}${diff}`;
          if (prevShares > 0) changeRatioPct = (diff / prevShares) * 100;
        }
      }
    }
    items.push({
      rank,
      name,
      shareType: asText(row['股本性质']),
      shares,
      ratioPct: asNumber(row['持股比例']),
      changeText,
      changeRatioPct,
    });
  }
  items.sort((a, b) => a.rank - b.rank);
  const top10 = items.slice(0, 10);
  if (!top10.length) {
    return { latestDate, announceDate, shareholderCount, avgShares };
  }
  const hasAnyRatio = top10.some(item => item.ratioPct !== undefined);
  const ratioSum = top10.reduce((sum, item) => sum + (item.ratioPct ?? 0), 0);
  return {
    latestDate,
    announceDate,
    shareholderCount,
    avgShares,
    snapshot: {
      reportDate: latestDate,
      announceDate,
      totalRatioPct: hasAnyRatio ? Number(ratioSum.toFixed(2)) : undefined,
      shareholderCount,
      avgShares,
      items: top10,
    },
  };
}

export function parseShareholderCounts(rows: RawRow[], limit = 4): ShareholderCountPoint[] {
  const items: ShareholderCountPoint[] = [];
  for (const row of rows) {
    const date = normalizeDateStr(row['股东户数统计截止日']);
    const count = asNumber(row['股东户数-本次']);
    if (!date || count === undefined) continue;
    items.push({
      date,
      count,
      prevCount: asNumber(row['股东户数-上次']),
      change: asNumber(row['股东户数-增减']),
      changePct: asNumber(row['股东户数-增减比例']),
      avgHoldingValueYuan: asNumber(row['户均持股市值']),
      avgHoldingShares: asNumber(row['户均持股数量']),
    });
  }
  return items.sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit);
}

export function parseFundFlows(rows: RawRow[], limit = 10): DailyFlowPoint[] {
  const items: DailyFlowPoint[] = [];
  for (const row of rows) {
    const date = normalizeDateStr(row['日期']);
    const mainNetYuan = asNumber(row['主力净流入-净额']);
    if (!date || mainNetYuan === undefined) continue;
    items.push({
      date,
      close: asNumber(row['收盘价']),
      changePct: asNumber(row['涨跌幅']),
      mainNetYuan,
      mainNetPct: asNumber(row['主力净流入-净占比']),
    });
  }
  return items.sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit);
}

export function parseResearchReports(rows: RawRow[], limit = 10): ResearchReportItem[] {
  const items: ResearchReportItem[] = [];
  for (const row of rows) {
    const date = normalizeDateStr(row['日期']);
    const institution = asText(row['机构']);
    const title = asText(row['报告名称']);
    if (!date || !institution || !title) continue;
    const forecastByYear = new Map<string, { year: string; eps?: number; pe?: number }>();
    for (const [key, rawVal] of Object.entries(row)) {
      const epsMatch = /^(\d{4})-盈利预测-收益$/.exec(key);
      const peMatch = /^(\d{4})-盈利预测-市盈率$/.exec(key);
      const year = epsMatch?.[1] ?? peMatch?.[1];
      if (!year) continue;
      const val = asNumber(rawVal);
      if (val === undefined) continue;
      const entry = forecastByYear.get(year) ?? { year };
      if (epsMatch) entry.eps = val;
      if (peMatch) entry.pe = val;
      forecastByYear.set(year, entry);
    }
    const forecasts = [...forecastByYear.values()].sort((a, b) => a.year.localeCompare(b.year));
    items.push({
      date,
      institution,
      rating: asText(row['东财评级']),
      title,
      forecasts,
    });
  }
  return items.sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit);
}

interface AnalysisCacheEntry {
  fetchedAtMs: number;
  snapshot: StockAnalysisSnapshot;
}

interface InFlightAnalysisEntry {
  key: string;
  promise: Promise<StockAnalysisSnapshot>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

const ANALYSIS_FETCH_CONCURRENCY = 3;

function isTransientAnalysisError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (!(error instanceof AkError)) return false;
  return error.reason === 'timeout' || error.reason === 'network';
}

function hasCacheableSection(snapshot: StockAnalysisSnapshot): boolean {
  return [
    snapshot.profile,
    snapshot.business,
    snapshot.valuation,
    snapshot.financials,
    snapshot.shareholders,
    snapshot.holderCounts,
    snapshot.fundFlows,
    snapshot.researchReports,
  ].some(section => section.status === 'ok');
}

async function readWithRetry(fn: () => Promise<RawRow[]>, signal?: AbortSignal): Promise<RawRow[]> {
  try {
    return await fn();
  } catch (error) {
    if (!isTransientAnalysisError(error, signal)) throw error;
    await delayAbortable(400, signal);
    return await fn();
  }
}

async function runWithConcurrency(
  tasks: Array<() => Promise<void>>,
  concurrency: number,
  signal?: AbortSignal,
): Promise<void> {
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, tasks.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < tasks.length) {
      signal?.throwIfAborted();
      const idx = cursor++;
      await tasks[idx]!();
    }
  });
  await Promise.all(workers);
}

export class AkStockAnalysisCache {
  private static readonly CACHE_TTL_MS = 5 * 60_000;
  private static readonly MAX_CACHE_ENTRIES = 50;
  private readonly cache = new Map<string, AnalysisCacheEntry>();
  private readonly inFlight = new Map<string, InFlightAnalysisEntry>();

  constructor(private readonly readEndpoint?: ReadAnalysisEndpoint) {}

  async load(
    code: string,
    fallbackName: string,
    port: number,
    timeoutMs: number,
    now: () => Date,
    cooldown: Map<string, number>,
    signal?: AbortSignal,
  ): Promise<StockAnalysisSnapshot> {
    signal?.throwIfAborted();
    const key = `${port}:${code}`;
    const nowMs = now().getTime();
    const cached = this.cache.get(key);
    if (cached && nowMs - cached.fetchedAtMs < AkStockAnalysisCache.CACHE_TTL_MS) {
      return cached.snapshot;
    }
    if (cached) this.cache.delete(key);

    let entry = this.inFlight.get(key);
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      const newEntry: InFlightAnalysisEntry = {
        key,
        promise: undefined as unknown as Promise<StockAnalysisSnapshot>,
        controller,
        waiters: 0,
        settled: false,
      };
      const promise = this.fetchSnapshot(code, fallbackName, port, timeoutMs, now, cooldown, controller.signal)
        .then(snapshot => {
          if (hasCacheableSection(snapshot)) {
            this.storeCache(key, now().getTime(), snapshot);
          }
          return snapshot;
        })
        .finally(() => {
          newEntry.settled = true;
          if (this.inFlight.get(key) === newEntry) {
            this.inFlight.delete(key);
          }
        });
      promise.catch(() => {});
      newEntry.promise = promise;
      this.inFlight.set(key, newEntry);
      entry = newEntry;
    }

    entry.waiters++;
    try {
      return await raceWithAbort(entry.promise, signal);
    } finally {
      entry.waiters--;
      if (entry.waiters === 0 && !entry.settled) {
        entry.controller.abort();
        if (this.inFlight.get(key) === entry) {
          this.inFlight.delete(key);
        }
      }
    }
  }

  private storeCache(key: string, fetchedAtMs: number, snapshot: StockAnalysisSnapshot): void {
    if (this.cache.has(key)) this.cache.delete(key);
    while (this.cache.size >= AkStockAnalysisCache.MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    this.cache.set(key, { fetchedAtMs, snapshot });
  }

  private async fetchSnapshot(
    code: string,
    fallbackName: string,
    port: number,
    timeoutMs: number,
    now: () => Date,
    cooldown: Map<string, number>,
    signal: AbortSignal,
  ): Promise<StockAnalysisSnapshot> {
    const prefix = marketPrefix(code);
    const upperPrefix = prefix.toUpperCase();
    const sources: string[] = [];
    const recordSource = (name: string) => {
      if (!sources.includes(name)) sources.push(name);
    };
    const sharedHttp = this.readEndpoint
      ? undefined
      : new AkHttp(port, Math.max(timeoutMs, 25_000), signal, cooldown);
    const read = async (
      name: Parameters<ReadAnalysisEndpoint>[0],
      params: Record<string, string>,
    ): Promise<RawRow[]> => {
      const rows = await readWithRetry(
        () => this.readEndpoint
          ? this.readEndpoint(name, params, port, timeoutMs, cooldown, signal)
          : sharedHttp!.read(name, params),
        signal,
      );
      recordSource(name);
      return rows;
    };

    const loadProfile = async (): Promise<StockSectionState<StockCompanyProfile>> => {
      try {
        const rows = await read('stock_profile_cninfo', { symbol: code });
        const data = parseCompanyProfile(rows, code, fallbackName);
        return data ? { status: 'ok', data, source: 'stock_profile_cninfo' } : { status: 'empty', source: 'stock_profile_cninfo' };
      } catch (error) {
        signal.throwIfAborted();
        return { status: 'error', reason: formatErrorReason(error), source: 'stock_profile_cninfo' };
      }
    };

    const loadBusiness = async (): Promise<StockSectionState<BusinessComposition>> => {
      let zygcRows: RawRow[] = [];
      let thsRows: RawRow[] = [];
      let zygcErr: unknown;
      let thsErr: unknown;
      const usedSources: string[] = [];
      try {
        zygcRows = await read('stock_zygc_em', { symbol: `${upperPrefix}${code}` });
        usedSources.push('stock_zygc_em');
      } catch (error) {
        signal.throwIfAborted();
        zygcErr = error;
      }
      try {
        thsRows = await read('stock_zyjs_ths', { symbol: code });
        usedSources.push('stock_zyjs_ths');
      } catch (error) {
        signal.throwIfAborted();
        thsErr = error;
      }
      if (zygcErr && thsErr) {
        return { status: 'error', reason: formatErrorReason(zygcErr), source: 'stock_zygc_em' };
      }
      const data = parseBusinessComposition(zygcRows, thsRows);
      const source = usedSources.join('、') || 'stock_zygc_em';
      return data ? { status: 'ok', data, source } : { status: 'empty', source };
    };

    const loadValuation = async (): Promise<StockSectionState<StockValuationSnapshot>> => {
      let valueRows: RawRow[] = [];
      let divRows: RawRow[] = [];
      let valErr: unknown;
      let divErr: unknown;
      const usedSources: string[] = [];
      try {
        valueRows = await read('stock_value_em', { symbol: code });
        usedSources.push('stock_value_em');
      } catch (error) {
        signal.throwIfAborted();
        valErr = error;
      }
      try {
        divRows = await read('stock_fhps_detail_em', { symbol: code });
        usedSources.push('stock_fhps_detail_em');
      } catch (error) {
        signal.throwIfAborted();
        divErr = error;
      }
      if (valErr && divErr) {
        return { status: 'error', reason: formatErrorReason(valErr), source: 'stock_value_em' };
      }
      const data = parseValuationSnapshot(valueRows, divRows);
      const source = usedSources.join('、') || 'stock_value_em';
      return data ? { status: 'ok', data, source } : { status: 'empty', source };
    };

    const loadFinancials = async (): Promise<StockSectionState<FinancialPeriodMetrics[]>> => {
      try {
        const rows = await read('stock_financial_analysis_indicator_em', {
          symbol: `${code}.${upperPrefix}`,
          indicator: '按报告期',
        });
        const data = parseFinancialMetrics(rows, 4);
        return data.length
          ? { status: 'ok', data, source: 'stock_financial_analysis_indicator_em' }
          : { status: 'empty', source: 'stock_financial_analysis_indicator_em' };
      } catch (error) {
        signal.throwIfAborted();
        return { status: 'error', reason: formatErrorReason(error), source: 'stock_financial_analysis_indicator_em' };
      }
    };

    const loadShareholders = async (): Promise<StockSectionState<TopShareholdersSnapshot>> => {
      let mainError: unknown;
      let mainInfo: ReturnType<typeof parseMainStockHolderPeriod> = {};
      try {
        const rows = await read('stock_main_stock_holder', { symbol: code });
        mainInfo = parseMainStockHolderPeriod(rows);
      } catch (error) {
        signal.throwIfAborted();
        mainError = error;
      }

      const datesToTry = mainInfo.latestDate ? [mainInfo.latestDate] : recentQuarterEndDates(now(), 2);
      let gdfxError: unknown;
      for (const date of datesToTry) {
        try {
          const gdfxRows = await read('stock_gdfx_top_10_em', {
            symbol: `${prefix}${code}`,
            date: date.replaceAll('-', ''),
          });
          const gdfxSnapshot = parseGdfxTop10(gdfxRows, date, {
            announceDate: mainInfo.announceDate,
            shareholderCount: mainInfo.shareholderCount,
            avgShares: mainInfo.avgShares,
          });
          if (gdfxSnapshot) {
            return { status: 'ok', data: gdfxSnapshot, source: 'stock_gdfx_top_10_em' };
          }
        } catch (error) {
          signal.throwIfAborted();
          gdfxError = error;
        }
      }

      if (mainInfo.snapshot) {
        return { status: 'ok', data: mainInfo.snapshot, source: 'stock_main_stock_holder' };
      }
      if (mainError || gdfxError) {
        return {
          status: 'error',
          reason: formatErrorReason(mainError ?? gdfxError),
          source: mainError ? 'stock_main_stock_holder' : 'stock_gdfx_top_10_em',
        };
      }
      return { status: 'empty', source: 'stock_gdfx_top_10_em' };
    };

    const loadHolderCounts = async (): Promise<StockSectionState<ShareholderCountPoint[]>> => {
      try {
        const rows = await read('stock_zh_a_gdhs_detail_em', { symbol: code });
        const data = parseShareholderCounts(rows, 4);
        return data.length
          ? { status: 'ok', data, source: 'stock_zh_a_gdhs_detail_em' }
          : { status: 'empty', source: 'stock_zh_a_gdhs_detail_em' };
      } catch (error) {
        signal.throwIfAborted();
        return { status: 'error', reason: formatErrorReason(error), source: 'stock_zh_a_gdhs_detail_em' };
      }
    };

    const loadFundFlows = async (): Promise<StockSectionState<DailyFlowPoint[]>> => {
      try {
        const rows = await read('stock_fund_flow_individual_hist_em', { symbol: code, market: prefix });
        const data = parseFundFlows(rows, 10);
        return data.length
          ? { status: 'ok', data, source: 'stock_fund_flow_individual_hist_em' }
          : { status: 'empty', source: 'stock_fund_flow_individual_hist_em' };
      } catch (error) {
        signal.throwIfAborted();
        return { status: 'error', reason: formatErrorReason(error), source: 'stock_fund_flow_individual_hist_em' };
      }
    };

    const loadResearchReports = async (): Promise<StockSectionState<ResearchReportItem[]>> => {
      try {
        const rows = await read('stock_research_report_em', { symbol: code });
        const data = parseResearchReports(rows, 10);
        return data.length
          ? { status: 'ok', data, source: 'stock_research_report_em' }
          : { status: 'empty', source: 'stock_research_report_em' };
      } catch (error) {
        signal.throwIfAborted();
        return { status: 'error', reason: formatErrorReason(error), source: 'stock_research_report_em' };
      }
    };

    let profile!: StockSectionState<StockCompanyProfile>;
    let business!: StockSectionState<BusinessComposition>;
    let valuation!: StockSectionState<StockValuationSnapshot>;
    let financials!: StockSectionState<FinancialPeriodMetrics[]>;
    let shareholders!: StockSectionState<TopShareholdersSnapshot>;
    let holderCounts!: StockSectionState<ShareholderCountPoint[]>;
    let fundFlows!: StockSectionState<DailyFlowPoint[]>;
    let researchReports!: StockSectionState<ResearchReportItem[]>;

    await runWithConcurrency([
      async () => { profile = await loadProfile(); },
      async () => { valuation = await loadValuation(); },
      async () => { business = await loadBusiness(); },
      async () => { financials = await loadFinancials(); },
      async () => { shareholders = await loadShareholders(); },
      async () => { holderCounts = await loadHolderCounts(); },
      async () => { researchReports = await loadResearchReports(); },
      async () => { fundFlows = await loadFundFlows(); },
    ], ANALYSIS_FETCH_CONCURRENCY, signal);
    signal.throwIfAborted();

    const resolvedName = profile.status === 'ok' ? profile.data.name : fallbackName;
    return {
      code,
      name: resolvedName,
      fetchedAt: now().toISOString(),
      sources,
      profile,
      business,
      valuation,
      financials,
      shareholders,
      holderCounts,
      fundFlows,
      researchReports,
    };
  }
}
