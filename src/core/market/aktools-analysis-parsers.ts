import { formatShanghaiDate } from '../utils/date.js';
import type {
  BusinessComposition,
  BusinessSegmentItem,
  DailyFlowPoint,
  FinancialPeriodMetrics,
  RawRow,
  ResearchReportItem,
  ShareholderCountPoint,
  ShareholderEntry,
  StockCompanyProfile,
  StockValuationSnapshot,
  TopShareholdersSnapshot,
} from './types.js';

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

export function recentQuarterEndDates(now: Date, count = 4): string[] {
  const quarters = ['-12-31', '-09-30', '-06-30', '-03-31'];
  const today = formatShanghaiDate(now);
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
