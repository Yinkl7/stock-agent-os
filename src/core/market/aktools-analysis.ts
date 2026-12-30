import { delayAbortable, raceWithAbort } from '../utils/abort.js';
import { runWithConcurrency } from '../utils/concurrency.js';
import { AkHttp } from './aktools-http.js';
import {
  marketPrefix,
  parseBusinessComposition,
  parseCompanyProfile,
  parseFinancialMetrics,
  parseFundFlows,
  parseGdfxTop10,
  parseMainStockHolderPeriod,
  parseResearchReports,
  parseShareholderCounts,
  parseValuationSnapshot,
  recentQuarterEndDates,
} from './aktools-analysis-parsers.js';
import {
  AkError,
  type BusinessComposition,
  type DailyFlowPoint,
  type FinancialPeriodMetrics,
  type RawRow,
  type ResearchReportItem,
  type ShareholderCountPoint,
  type StockAnalysisSnapshot,
  type StockCompanyProfile,
  type StockSectionState,
  type StockValuationSnapshot,
  type TopShareholdersSnapshot,
} from './types.js';

export {
  marketPrefix,
  normalizeDateStr,
  parseBusinessComposition,
  parseCompanyProfile,
  parseFinancialMetrics,
  parseFundFlows,
  parseGdfxTop10,
  parseMainStockHolderPeriod,
  parseResearchReports,
  parseShareholderCounts,
  parseValuationSnapshot,
} from './aktools-analysis-parsers.js';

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
    ], ANALYSIS_FETCH_CONCURRENCY, { signal });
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
