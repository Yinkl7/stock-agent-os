import type { UsDailyQuote, UsMarketSnapshot } from '../market/types.js';
import {
  US_INDICES,
  US_SECTORS,
  US_SEMICONDUCTOR_ETF,
  US_TECH_GROUPS,
  computeUsTotalTrackedCount,
  type UsNamedSymbol,
  type UsTechGroupSpec,
} from './catalog.js';
import { normalizeUsSymbol, type UsFallbackQuote, type UsQuoteSource } from './schemas.js';

export interface RankedUsItem {
  spec: UsNamedSymbol;
  quote?: UsDailyQuote;
  quoteSource?: UsQuoteSource;
  staleDate?: string;
}

export interface UsTechGroupRanked {
  id: UsTechGroupSpec['id'];
  title: string;
  items: RankedUsItem[];
}

export interface UsReportData {
  nyDate: string;
  nyTimeText: string;
  tradingDate: string;
  isMarketClosedToday: boolean;
  totalTracked: number;
  coveredCount: number;
  aktoolsCoveredCount: number;
  fallbackCoveredCount: number;
  fallbackSymbols: string[];
  missingSymbols: string[];
  staleQuotes: Record<string, UsDailyQuote>;
  indices: RankedUsItem[];
  sox?: UsDailyQuote;
  soxSource?: UsQuoteSource;
  soxStaleDate?: string;
  smh?: UsDailyQuote;
  smhSource?: UsQuoteSource;
  smhStaleDate?: string;
  sectors: RankedUsItem[];
  topSectors: RankedUsItem[];
  bottomSectors: RankedUsItem[];
  xlkSector?: RankedUsItem;
  techGroups: UsTechGroupRanked[];
}

function sortByChangeDesc(items: RankedUsItem[]): RankedUsItem[] {
  return items.slice().sort((a, b) => {
    const aChg = a.quote?.changePct ?? -Infinity;
    const bChg = b.quote?.changePct ?? -Infinity;
    if (aChg !== bChg) return bChg - aChg;
    return a.spec.symbol.localeCompare(b.spec.symbol);
  });
}

function deriveSectorRollup(sectors: RankedUsItem[]): {
  sortedSectors: RankedUsItem[];
  topSectors: RankedUsItem[];
  bottomSectors: RankedUsItem[];
  xlkSector?: RankedUsItem;
} {
  const sortedSectors = sortByChangeDesc(sectors);
  const validSectors = sortedSectors.filter(item => item.quote !== undefined);
  const topSectors = validSectors.slice(0, 3);
  const bottomSectors = validSectors.length > 3 ? validSectors.slice(Math.max(3, validSectors.length - 3)) : [];
  const xlkSector = sortedSectors.find(item => item.spec.symbol === 'XLK');
  return { sortedSectors, topSectors, bottomSectors, xlkSector };
}

function recomputeCoverageStats(
  indices: RankedUsItem[],
  sox: UsDailyQuote | undefined,
  soxSource: UsQuoteSource | undefined,
  smh: UsDailyQuote | undefined,
  smhSource: UsQuoteSource | undefined,
  sectors: RankedUsItem[],
  techGroups: UsTechGroupRanked[],
): {
  coveredCount: number;
  aktoolsCoveredCount: number;
  fallbackCoveredCount: number;
  fallbackSymbols: string[];
  missingSymbols: string[];
} {
  let aktoolsCoveredCount = 0;
  let fallbackCoveredCount = 0;
  const fallbackSymbols: string[] = [];
  const missingSymbols: string[] = [];

  const track = (symbol: string, quote: UsDailyQuote | undefined, source: UsQuoteSource | undefined) => {
    if (!quote) {
      missingSymbols.push(symbol);
      return;
    }
    if (source === 'agy_fallback') {
      fallbackCoveredCount++;
      fallbackSymbols.push(symbol);
    } else {
      aktoolsCoveredCount++;
    }
  };

  for (const item of indices) track(item.spec.symbol, item.quote, item.quoteSource);
  track('SOX', sox, soxSource);
  track(US_SEMICONDUCTOR_ETF.symbol, smh, smhSource);
  for (const item of sectors) track(item.spec.symbol, item.quote, item.quoteSource);
  for (const group of techGroups) {
    for (const item of group.items) track(item.spec.symbol, item.quote, item.quoteSource);
  }

  return {
    coveredCount: aktoolsCoveredCount + fallbackCoveredCount,
    aktoolsCoveredCount,
    fallbackCoveredCount,
    fallbackSymbols: [...new Set(fallbackSymbols)],
    missingSymbols: [...new Set(missingSymbols)],
  };
}

function pickLatestWithMinCount(counts: ReadonlyMap<string, number>, minCount: number): string | undefined {
  let best: string | undefined;
  for (const [date, count] of counts) {
    if (count >= minCount && (!best || date > best)) best = date;
  }
  return best;
}

function resolveConsensusTradingDate(snapshot: UsMarketSnapshot, nyDate: string): string {
  const allQuotes: UsDailyQuote[] = [
    ...Object.values(snapshot.indices).filter((q): q is UsDailyQuote => q !== undefined),
    ...(snapshot.sox ? [snapshot.sox] : []),
    ...Object.values(snapshot.quotes).filter((q): q is UsDailyQuote => q !== undefined),
  ];
  if (!allQuotes.length) return nyDate;

  const notFuture = allQuotes.filter(q => q.date <= nyDate);
  const candidates = notFuture.length ? notFuture : allQuotes;
  const maxAllowed = notFuture.length ? nyDate : undefined;

  const indexDateCounts = new Map<string, number>();
  for (const spec of US_INDICES) {
    const q = snapshot.indices[spec.symbol];
    if (!q || (maxAllowed && q.date > maxAllowed)) continue;
    indexDateCounts.set(q.date, (indexDateCounts.get(q.date) ?? 0) + 1);
  }

  const totalDateCounts = new Map<string, number>();
  for (const q of candidates) {
    totalDateCounts.set(q.date, (totalDateCounts.get(q.date) ?? 0) + 1);
  }

  return pickLatestWithMinCount(indexDateCounts, 2)
    ?? pickLatestWithMinCount(totalDateCounts, 3)
    ?? candidates.map(q => q.date).reduce((latest, cur) => (cur > latest ? cur : latest));
}

export function buildUsReportData(
  snapshot: UsMarketSnapshot,
  nyDate: string,
  nyTimeText: string,
  techGroups: readonly UsTechGroupSpec[] = US_TECH_GROUPS,
): UsReportData {
  const tradingDate = resolveConsensusTradingDate(snapshot, nyDate);
  const staleQuotes: Record<string, UsDailyQuote> = {};

  const buildItem = (spec: UsNamedSymbol, rawQuote: UsDailyQuote | undefined): RankedUsItem => {
    if (!rawQuote) return { spec };
    if (rawQuote.date !== tradingDate) {
      staleQuotes[spec.symbol] = rawQuote;
      return { spec, staleDate: rawQuote.date };
    }
    return { spec, quote: rawQuote, quoteSource: 'aktools' };
  };

  const indices: RankedUsItem[] = US_INDICES.map(spec => buildItem(spec, snapshot.indices[spec.symbol]));

  let sox: UsDailyQuote | undefined;
  let soxSource: UsQuoteSource | undefined;
  let soxStaleDate: string | undefined;
  if (snapshot.sox) {
    if (snapshot.sox.date !== tradingDate) {
      staleQuotes.SOX = snapshot.sox;
      soxStaleDate = snapshot.sox.date;
    } else {
      sox = snapshot.sox;
      soxSource = 'aktools';
    }
  }

  const rawSmh = snapshot.quotes[US_SEMICONDUCTOR_ETF.symbol];
  let smh: UsDailyQuote | undefined;
  let smhSource: UsQuoteSource | undefined;
  let smhStaleDate: string | undefined;
  if (rawSmh) {
    if (rawSmh.date !== tradingDate) {
      staleQuotes[US_SEMICONDUCTOR_ETF.symbol] = rawSmh;
      smhStaleDate = rawSmh.date;
    } else {
      smh = rawSmh;
      smhSource = 'aktools';
    }
  }

  const { sortedSectors, topSectors, bottomSectors, xlkSector } = deriveSectorRollup(
    US_SECTORS.map(spec => buildItem(spec, snapshot.quotes[spec.symbol])),
  );

  const techGroupsRanked: UsTechGroupRanked[] = techGroups.map(group => ({
    id: group.id,
    title: group.title,
    items: sortByChangeDesc(group.stocks.map(spec => buildItem(spec, snapshot.quotes[spec.symbol]))),
  }));

  const stats = recomputeCoverageStats(indices, sox, soxSource, smh, smhSource, sortedSectors, techGroupsRanked);

  return {
    nyDate,
    nyTimeText,
    tradingDate,
    isMarketClosedToday: tradingDate < nyDate,
    totalTracked: computeUsTotalTrackedCount(techGroups),
    ...stats,
    staleQuotes,
    indices,
    ...(sox ? { sox, soxSource } : {}),
    ...(soxStaleDate ? { soxStaleDate } : {}),
    ...(smh ? { smh, smhSource } : {}),
    ...(smhStaleDate ? { smhStaleDate } : {}),
    sectors: sortedSectors,
    topSectors,
    bottomSectors,
    ...(xlkSector ? { xlkSector } : {}),
    techGroups: techGroupsRanked,
  };
}

export function applyFallbackQuotes(
  data: UsReportData,
  fallbackQuotes?: readonly UsFallbackQuote[],
): UsReportData {
  if (!fallbackQuotes?.length || !data.missingSymbols.length) {
    return data;
  }

  const missingSet = new Set(data.missingSymbols);
  const validated = new Map<string, UsDailyQuote>();
  for (const raw of fallbackQuotes) {
    const symbol = normalizeUsSymbol(raw.symbol);
    if (!missingSet.has(symbol) || validated.has(symbol)) continue;
    if (!Number.isFinite(raw.close) || raw.close <= 0) continue;
    if (!Number.isFinite(raw.changePct) || Math.abs(raw.changePct) > 80) continue;

    const rawDate = raw.date.trim();
    let date: string;
    if (!rawDate) {
      date = data.tradingDate;
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      if (rawDate !== data.tradingDate) continue;
      date = rawDate;
    } else {
      continue;
    }

    const denom = 1 + raw.changePct / 100;
    const prevClose = denom > 0 ? raw.close / denom : undefined;
    const change = raw.change !== undefined && Number.isFinite(raw.change)
      ? raw.change
      : (prevClose !== undefined ? raw.close - prevClose : undefined);

    validated.set(symbol, {
      symbol,
      date,
      close: raw.close,
      ...(prevClose !== undefined ? { prevClose } : {}),
      ...(change !== undefined ? { change } : {}),
      changePct: raw.changePct,
    });
  }

  if (!validated.size) return data;

  const fillItem = (item: RankedUsItem): RankedUsItem => {
    if (item.quote) return item;
    const fallback = validated.get(item.spec.symbol);
    if (!fallback) return item;
    return {
      spec: item.spec,
      quote: fallback,
      quoteSource: 'agy_fallback',
      ...(item.staleDate ? { staleDate: item.staleDate } : {}),
    };
  };

  const indices = data.indices.map(fillItem);
  let sox = data.sox;
  let soxSource = data.soxSource;
  if (!sox && validated.has('SOX')) {
    sox = validated.get('SOX');
    soxSource = 'agy_fallback';
  }

  let smh = data.smh;
  let smhSource = data.smhSource;
  if (!smh && validated.has(US_SEMICONDUCTOR_ETF.symbol)) {
    smh = validated.get(US_SEMICONDUCTOR_ETF.symbol);
    smhSource = 'agy_fallback';
  }

  const { sortedSectors, topSectors, bottomSectors, xlkSector } = deriveSectorRollup(data.sectors.map(fillItem));
  const techGroups = data.techGroups.map(group => ({
    id: group.id,
    title: group.title,
    items: sortByChangeDesc(group.items.map(fillItem)),
  }));

  const stats = recomputeCoverageStats(indices, sox, soxSource, smh, smhSource, sortedSectors, techGroups);

  return {
    ...data,
    ...stats,
    indices,
    ...(sox ? { sox, soxSource } : {}),
    ...(smh ? { smh, smhSource } : {}),
    sectors: sortedSectors,
    topSectors,
    bottomSectors,
    ...(xlkSector ? { xlkSector } : {}),
    techGroups,
  };
}
