export interface Stock { code: string; name: string }
export interface StockTarget { code?: string; name: string }
export type RawRow = Record<string, unknown>;

export interface DailyStockFlow {
  code: string;
  name: string;
  price: number;
  changePct: number;
  turnoverRate: number;
  inflowYuan: number;
  outflowYuan: number;
  netFlowYuan: number;
  amountYuan: number;
}

export interface AShareSpotQuote {
  code: string;
  name: string;
  price: number;
  changePct: number;
  changeAmt?: number;
  amplitudePct?: number;
  turnoverRate?: number;
  volumeRatio?: number;
  speed?: number;
  amountYuan?: number;
  netFlowYuan?: number;
  change5dPct?: number;
  change20dPct?: number;
  state?: string;
}

export interface UsDailyQuote {
  symbol: string;
  date: string;
  close: number;
  prevClose?: number;
  change?: number;
  changePct?: number;
  volume?: number;
}

export interface UsMarketSnapshot {
  fetchedAt: string;
  indices: Record<string, UsDailyQuote | undefined>;
  sox?: UsDailyQuote;
  quotes: Record<string, UsDailyQuote | undefined>;
}

export type StockSectionState<T> =
  | { status: 'ok'; data: T; source: string }
  | { status: 'empty'; source?: string }
  | { status: 'error'; reason: string; source?: string };

export interface StockCompanyProfile {
  companyName: string;
  englishName?: string;
  formerName?: string;
  code: string;
  name: string;
  market?: string;
  industry?: string;
  indices?: string;
  legalRep?: string;
  registeredCapital?: string;
  foundedDate?: string;
  listedDate?: string;
  website?: string;
  registeredAddress?: string;
  officeAddress?: string;
  mainBusiness?: string;
  businessScope?: string;
  introduction?: string;
}

export interface BusinessSegmentItem {
  category: string;
  name: string;
  revenueYuan?: number;
  revenueRatioPct?: number;
  grossMarginPct?: number;
}

export interface BusinessComposition {
  reportDate?: string;
  items: BusinessSegmentItem[];
  thsMainBusiness?: string;
  thsProductTypes?: string;
  thsProductNames?: string;
}

export interface StockValuationSnapshot {
  date?: string;
  close?: number;
  changePct?: number;
  totalMarketCapYuan?: number;
  floatMarketCapYuan?: number;
  peTtm?: number;
  peStatic?: number;
  pb?: number;
  ps?: number;
  peg?: number;
  dividendPeriod?: string;
  dividendPlan?: string;
  dividendYieldPct?: number;
  exDividendDate?: string;
}

export interface FinancialPeriodMetrics {
  reportDate: string;
  reportType?: string;
  revenueYuan?: number;
  revenueYoyPct?: number;
  netProfitYuan?: number;
  netProfitYoyPct?: number;
  roePct?: number;
  grossMarginPct?: number;
  netMarginPct?: number;
  debtRatioPct?: number;
  eps?: number;
  bps?: number;
  ocfPerShare?: number;
}

export interface ShareholderEntry {
  rank: number;
  name: string;
  shareType?: string;
  shares?: number;
  ratioPct?: number;
  changeText?: string;
  changeRatioPct?: number;
}

export interface TopShareholdersSnapshot {
  reportDate: string;
  announceDate?: string;
  totalRatioPct?: number;
  shareholderCount?: number;
  avgShares?: number;
  items: ShareholderEntry[];
}

export interface ShareholderCountPoint {
  date: string;
  count: number;
  prevCount?: number;
  change?: number;
  changePct?: number;
  avgHoldingValueYuan?: number;
  avgHoldingShares?: number;
}

export interface DailyFlowPoint {
  date: string;
  close?: number;
  changePct?: number;
  mainNetYuan: number;
  mainNetPct?: number;
}

export interface ResearchReportItem {
  date: string;
  institution: string;
  rating?: string;
  title: string;
  forecasts: { year: string; eps?: number; pe?: number }[];
}

export interface StockAnalysisSnapshot {
  code: string;
  name: string;
  fetchedAt: string;
  sources: string[];
  profile: StockSectionState<StockCompanyProfile>;
  business: StockSectionState<BusinessComposition>;
  valuation: StockSectionState<StockValuationSnapshot>;
  financials: StockSectionState<FinancialPeriodMetrics[]>;
  shareholders: StockSectionState<TopShareholdersSnapshot>;
  holderCounts: StockSectionState<ShareholderCountPoint[]>;
  fundFlows: StockSectionState<DailyFlowPoint[]>;
  researchReports: StockSectionState<ResearchReportItem[]>;
}

export function hasAnySnapshotData(snapshot: StockAnalysisSnapshot): boolean {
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

export class AkError extends Error {
  constructor(
    readonly reason: 'http' | 'timeout' | 'network' | 'invalid_json' | 'contract' | 'missing_fields',
    readonly httpStatus?: number,
  ) { super(reason); }
}

export type Notice = {
  代码: string;
  名称: string;
  公告标题: string;
  公告类型: string;
  公告日期: string;
  网址: string;
};

export type NoticeSlot =
  | { kind: 'valid'; row: Notice }
  | { kind: 'invalid'; row: Partial<Notice>; reason: 'missing_fields' | 'contract'; fields: string[] };

export interface DateRange {
  from: string;
  to: string;
}

export type AkQuery =
  | { kind: 'industry'; targets: string[] }
  | { kind: 'notices'; targets: string[]; range?: DateRange; limit?: number }
  | { kind: 'flow'; targets: string[]; range?: DateRange; measure?: 'net' | 'turnover' | 'both' }
  | { kind: 'board'; category: 'industry' | 'concept'; symbol: string; view: 'spot' | 'overview' | 'members' }
  | { kind: 'report'; targets: string[]; sheet: 'balance' | 'profit' | 'cashflow' | 'metrics'; period?: string; fields?: string[] }
  | { kind: 'quote'; targets: string[]; range?: DateRange; adjust?: '' | 'qfq' | 'hfq' }
  | { kind: 'index'; targets: string[]; range?: DateRange };

export type AkRow = Record<string, number | string>;

export interface AkResult {
  target: string;
  code?: string;
  name?: string;
  candidates?: Stock[];
  fetchedAt: string;
  sources: string[];
  unavailableFields?: string[];
  rows: AkRow[];
  noticeSlots?: NoticeSlot[];
  status: 'success' | 'empty' | 'ambiguous' | 'unmatched' | 'missing_fields' | 'upstream_error' | 'truncated';
  reason?: AkError['reason'];
  httpStatus?: number;
}

export interface AkToolsHealthSnapshot {
  ok: boolean;
  port: number;
  latencyMs: number;
  error?: string;
  activeCooldowns: Array<{ group: string; remainingSec: number }>;
}

export interface AShareTradingCalendar {
  readonly dates: ReadonlySet<string>;
  readonly sortedDates: readonly string[];
  readonly minDate: string;
  readonly maxDate: string;
}

export interface StockDataClient {
  query(query: AkQuery, signal?: AbortSignal): Promise<AkResult[]>;
  listStocks?(signal?: AbortSignal): Promise<Stock[]>;
  listDailyFlows?(signal?: AbortSignal): Promise<DailyStockFlow[]>;
  listAShareSpots?(signal?: AbortSignal): Promise<AShareSpotQuote[]>;
  getAShareTradingCalendar?(signal?: AbortSignal): Promise<AShareTradingCalendar>;
  fetchUsMarketSnapshot?(
    symbols: readonly string[],
    signal?: AbortSignal,
    onProgress?: (done: number, total: number) => void,
  ): Promise<UsMarketSnapshot>;
  fetchStockAnalysisSnapshot?(
    code: string,
    name?: string,
    signal?: AbortSignal,
  ): Promise<StockAnalysisSnapshot>;
  checkHealth?(signal?: AbortSignal): Promise<AkToolsHealthSnapshot>;
}
