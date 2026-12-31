import type { AkResult, Stock, StockAnalysisSnapshot } from '../market/types.js';
import { extractQuoteBars } from '../review/metrics.js';

export interface CompareStockMetrics {
  code: string;
  name: string;
  industry?: string;
  inWatchlist: boolean;
  sources: string[];
  hasAnyData: boolean;
  missingSections: string[];
  valuationDate?: string;
  close?: number;
  changePct?: number;
  totalMarketCapYuan?: number;
  peTtm?: number;
  peStatic?: number;
  pb?: number;
  ps?: number;
  dividendYieldPct?: number;
  reportDate?: string;
  revenueYuan?: number;
  revenueYoyPct?: number;
  netProfitYuan?: number;
  netProfitYoyPct?: number;
  roePct?: number;
  grossMarginPct?: number;
  netMarginPct?: number;
  debtRatioPct?: number;
  change5dPct?: number;
  change20dPct?: number;
  avgTurnover20dPct?: number;
  avgAmount20dYuan?: number;
  flow5dNetYuan?: number;
  flow5dDays: number;
  flow10dNetYuan?: number;
  flow10dDays: number;
  flowDays: number;
  mainBusiness?: string;
  researchReportCount: number;
  latestRating?: string;
}

function pctChange(current: number | undefined, base: number | undefined): number | undefined {
  if (current === undefined || base === undefined || base <= 0) return undefined;
  return ((current - base) / base) * 100;
}

function sumValues(values: number[]): number | undefined {
  if (!values.length) return undefined;
  return values.reduce((acc, value) => acc + value, 0);
}

export function buildCompareStockMetrics(params: {
  stock: Stock;
  snapshot?: StockAnalysisSnapshot;
  quoteResult?: AkResult;
  inWatchlist: boolean;
}): CompareStockMetrics {
  const { stock, snapshot, quoteResult, inWatchlist } = params;
  const profile = snapshot?.profile.status === 'ok' ? snapshot.profile.data : undefined;
  const valuation = snapshot?.valuation.status === 'ok' ? snapshot.valuation.data : undefined;
  const financials = snapshot?.financials.status === 'ok' ? snapshot.financials.data[0] : undefined;
  const flowPoints = snapshot?.fundFlows.status === 'ok'
    ? [...snapshot.fundFlows.data].sort((a, b) => b.date.localeCompare(a.date))
    : [];
  const reports = snapshot?.researchReports.status === 'ok' ? snapshot.researchReports.data : [];
  const business = snapshot?.business.status === 'ok' ? snapshot.business.data : undefined;

  const bars = extractQuoteBars(quoteResult);
  const latestBar = bars[0];
  const priorBars = bars.slice(1);
  const bars20d = bars.slice(0, 20);
  const change5dPct = pctChange(latestBar?.close, priorBars[4]?.close);
  const change20dPct = pctChange(latestBar?.close, priorBars[19]?.close);
  const avgAmount20dYuan = bars20d.length
    ? bars20d.reduce((sum, bar) => sum + bar.amount, 0) / bars20d.length
    : undefined;
  const avgTurnover20dPct = bars20d.length
    ? bars20d.reduce((sum, bar) => sum + bar.turnoverRate, 0) / bars20d.length
    : undefined;

  const flow5dSample = flowPoints.slice(0, 5);
  const flow5dNetYuan = sumValues(flow5dSample.map(point => point.mainNetYuan));
  const flow5dDays = flow5dSample.length;
  const flow10dSample = flowPoints.length >= 6 ? flowPoints.slice(0, 10) : [];
  const flow10dNetYuan = sumValues(flow10dSample.map(point => point.mainNetYuan));
  const flow10dDays = flow10dSample.length;

  const hasValuationClose = valuation?.close !== undefined;
  const valuationDate = hasValuationClose ? valuation.date : latestBar?.date;
  const close = hasValuationClose ? valuation.close : latestBar?.close;
  const changePct = hasValuationClose
    ? valuation.changePct
    : pctChange(latestBar?.close, priorBars[0]?.close);

  const missingSections: string[] = [];
  if (!valuation) missingSections.push(latestBar ? '估值' : '估值与最新价');
  if (!financials) missingSections.push('财务指标');
  if (!flowPoints.length) missingSections.push('主力资金');
  if (!bars.length) missingSections.push('20日量价');

  const hasAnyData = Boolean(
    snapshot && [
      snapshot.profile,
      snapshot.business,
      snapshot.valuation,
      snapshot.financials,
      snapshot.shareholders,
      snapshot.holderCounts,
      snapshot.fundFlows,
      snapshot.researchReports,
    ].some(section => section.status === 'ok'),
  ) || bars.length > 0;

  const sources = [...new Set([
    ...(snapshot?.sources ?? []),
    ...(quoteResult?.sources ?? []),
  ])];

  return {
    code: stock.code,
    name: profile?.name || snapshot?.name || stock.name || stock.code,
    industry: profile?.industry,
    inWatchlist,
    sources,
    hasAnyData,
    missingSections,
    valuationDate,
    close,
    changePct,
    totalMarketCapYuan: valuation?.totalMarketCapYuan,
    peTtm: valuation?.peTtm,
    peStatic: valuation?.peStatic,
    pb: valuation?.pb,
    ps: valuation?.ps,
    dividendYieldPct: valuation?.dividendYieldPct,
    reportDate: financials?.reportDate,
    revenueYuan: financials?.revenueYuan,
    revenueYoyPct: financials?.revenueYoyPct,
    netProfitYuan: financials?.netProfitYuan,
    netProfitYoyPct: financials?.netProfitYoyPct,
    roePct: financials?.roePct,
    grossMarginPct: financials?.grossMarginPct,
    netMarginPct: financials?.netMarginPct,
    debtRatioPct: financials?.debtRatioPct,
    change5dPct,
    change20dPct,
    avgTurnover20dPct,
    avgAmount20dYuan,
    flow5dNetYuan,
    flow5dDays,
    flow10dNetYuan,
    flow10dDays,
    flowDays: flowPoints.length,
    mainBusiness: business?.thsMainBusiness || profile?.mainBusiness,
    researchReportCount: reports.length,
    latestRating: reports[0]?.rating,
  };
}
