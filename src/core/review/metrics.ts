import type { AkResult, DailyStockFlow } from '../market/types.js';
import { getActiveStockEvents } from '../stocks/events.js';
import type { WatchlistStock } from '../stocks/store.js';

export interface QuoteBar {
  date: string;
  open?: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
  amount: number;
  turnoverRate: number;
}

export interface WatchlistStockReview {
  code: string;
  name: string;
  source: 'ths_flow' | 'quote_fallback' | 'unavailable';
  dataDate: string;
  stale?: boolean;
  price?: number;
  changePct?: number;
  change5dPct?: number;
  change20dPct?: number;
  turnoverRate?: number;
  amountYuan?: number;
  volumeRatio5d?: number;
  inflowYuan?: number;
  outflowYuan?: number;
  netFlowYuan?: number;
  position20d?: 'high' | 'low' | 'normal';
  flags: string[];
  recentEvents?: string[];
  manualTags?: string[];
}

export interface WatchlistReviewSummary {
  reportDate: string;
  thsAvailable: boolean;
  quoteAvailable: boolean;
  total: number;
  covered: number;
  upCount: number;
  downCount: number;
  flatCount: number;
  avgChangePct?: number;
  medianChangePct?: number;
  totalAmountYuan: number;
  totalNetFlowYuan?: number;
  items: WatchlistStockReview[];
  staleItems: WatchlistStockReview[];
  topGainers: WatchlistStockReview[];
  topLosers: WatchlistStockReview[];
  flagged: WatchlistStockReview[];
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function extractQuoteBars(result: AkResult | undefined): QuoteBar[] {
  if (!result) return [];
  const bars: QuoteBar[] = [];
  for (const row of result.rows) {
    const date = typeof row['日期'] === 'string' ? row['日期'].trim() : '';
    const high = finiteNumber(row['最高']);
    const low = finiteNumber(row['最低']);
    const close = finiteNumber(row['收盘']);
    const amount = finiteNumber(row['成交额']);
    const turnoverRate = finiteNumber(row['换手率']);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || high === undefined || low === undefined || close === undefined || amount === undefined || turnoverRate === undefined) {
      continue;
    }
    const open = finiteNumber(row['开盘']);
    const volume = finiteNumber(row['成交量']);
    bars.push({
      date,
      ...(open !== undefined ? { open } : {}),
      high,
      low,
      close,
      ...(volume !== undefined ? { volume } : {}),
      amount,
      turnoverRate,
    });
  }
  return bars.sort((a, b) => b.date.localeCompare(a.date));
}

export function isSameTradingDay(bar: QuoteBar, ths: DailyStockFlow, today: string): boolean {
  if (bar.date === today) return true;
  const priceRel = Math.abs(bar.close - ths.price) / Math.max(ths.price, 1e-6);
  const amountRel = ths.amountYuan > 0 ? Math.abs(bar.amount - ths.amountYuan) / ths.amountYuan : Infinity;
  const turnoverDiff = Math.abs(bar.turnoverRate - ths.turnoverRate);
  return priceRel < 0.001 && (amountRel < 0.03 || turnoverDiff <= 0.02);
}

function pctChange(current: number, base: number | undefined): number | undefined {
  if (base === undefined || base <= 0) return undefined;
  return ((current - base) / base) * 100;
}

export function buildStockReview(
  stock: WatchlistStock,
  ths: DailyStockFlow | undefined,
  bars: QuoteBar[],
  today: string,
  now = Date.now(),
): WatchlistStockReview {
  const recentEvents = getActiveStockEvents(stock.events, now, 2).map(event => `${event.label}(${event.date.slice(5)})`);
  const manualTags = stock.tags?.length ? [...stock.tags] : [];
  if (!ths && !bars.length) {
    return {
      code: stock.code,
      name: stock.name,
      source: 'unavailable',
      dataDate: today,
      flags: [],
      ...(recentEvents.length ? { recentEvents } : {}),
      ...(manualTags.length ? { manualTags } : {}),
    };
  }

  let source: 'ths_flow' | 'quote_fallback';
  let dataDate: string;
  let price: number;
  let changePct: number | undefined;
  let turnoverRate: number;
  let amountYuan: number;
  let inflowYuan: number | undefined;
  let outflowYuan: number | undefined;
  let netFlowYuan: number | undefined;
  let priorBars: QuoteBar[];

  if (ths) {
    source = 'ths_flow';
    const sameDay = bars[0] ? isSameTradingDay(bars[0], ths, today) : false;
    priorBars = sameDay ? bars.slice(1) : bars;
    dataDate = sameDay ? bars[0]!.date : today;
    price = ths.price;
    changePct = ths.changePct;
    turnoverRate = ths.turnoverRate;
    amountYuan = ths.amountYuan;
    inflowYuan = ths.inflowYuan;
    outflowYuan = ths.outflowYuan;
    netFlowYuan = ths.netFlowYuan;
  } else {
    const latest = bars[0]!;
    source = 'quote_fallback';
    dataDate = latest.date;
    priorBars = bars.slice(1);
    price = latest.close;
    changePct = pctChange(latest.close, priorBars[0]?.close);
    turnoverRate = latest.turnoverRate;
    amountYuan = latest.amount;
  }

  const change5dPct = pctChange(price, priorBars[4]?.close);
  const change20dPct = pctChange(price, priorBars[19]?.close);

  const volSample = priorBars.slice(0, 5).filter(bar => bar.amount > 0);
  let volumeRatio5d: number | undefined;
  if (volSample.length >= 3) {
    const avgAmount = volSample.reduce((sum, bar) => sum + bar.amount, 0) / volSample.length;
    if (avgAmount > 0) volumeRatio5d = amountYuan / avgAmount;
  }

  let position20d: 'high' | 'low' | 'normal' | undefined;
  const rangeSample = priorBars.slice(0, 20);
  if (rangeSample.length >= 10) {
    const maxHigh = Math.max(...rangeSample.map(bar => bar.high));
    const minLow = Math.min(...rangeSample.map(bar => bar.low));
    position20d = price >= maxHigh ? 'high' : price <= minLow ? 'low' : 'normal';
  }

  const flags: string[] = [];
  if (changePct !== undefined) {
    if (changePct >= 9.5) flags.push('涨停/逼近涨停');
    else if (changePct >= 5) flags.push('大涨');
    else if (changePct <= -9.5) flags.push('跌停/逼近跌停');
    else if (changePct <= -5) flags.push('大跌');
  }
  if (volumeRatio5d !== undefined) {
    if (volumeRatio5d >= 1.8) flags.push(`明显放量(${volumeRatio5d.toFixed(2)}倍)`);
    else if (volumeRatio5d <= 0.55) flags.push(`明显缩量(${volumeRatio5d.toFixed(2)}倍)`);
  }
  if (position20d === 'high') flags.push('近20日新高');
  else if (position20d === 'low') flags.push('近20日新低');

  if (netFlowYuan !== undefined && amountYuan > 0 && Math.abs(netFlowYuan) >= 1e7 && Math.abs(netFlowYuan) / amountYuan >= 0.15) {
    flags.push(netFlowYuan > 0 ? '资金大幅净流入' : '资金大幅净流出');
  }

  return {
    code: stock.code,
    name: stock.name,
    source,
    dataDate,
    price,
    ...(changePct !== undefined ? { changePct } : {}),
    ...(change5dPct !== undefined ? { change5dPct } : {}),
    ...(change20dPct !== undefined ? { change20dPct } : {}),
    turnoverRate,
    amountYuan,
    ...(volumeRatio5d !== undefined ? { volumeRatio5d } : {}),
    ...(inflowYuan !== undefined ? { inflowYuan } : {}),
    ...(outflowYuan !== undefined ? { outflowYuan } : {}),
    ...(netFlowYuan !== undefined ? { netFlowYuan } : {}),
    ...(position20d !== undefined ? { position20d } : {}),
    flags,
    ...(recentEvents.length ? { recentEvents } : {}),
    ...(manualTags.length ? { manualTags } : {}),
  };
}

export function summarizeWatchlistReview(
  items: WatchlistStockReview[],
  today: string,
  thsAvailable: boolean,
  quoteAvailable = items.some(item => item.source === 'quote_fallback' || item.change5dPct !== undefined),
): WatchlistReviewSummary {
  const thsDates = items.filter(item => item.source === 'ths_flow').map(item => item.dataDate);
  const coveredDates = items.filter(item => item.source !== 'unavailable').map(item => item.dataDate);
  const datePool = thsDates.length ? thsDates : coveredDates;
  const reportDate = datePool.length ? datePool.reduce((latest, cur) => (cur > latest ? cur : latest)) : today;

  const normalized = items.map(item => (
    item.source === 'quote_fallback' && item.dataDate < reportDate
      ? { ...item, stale: true }
      : item
  ));

  const activeCovered = normalized
    .filter(item => item.source !== 'unavailable' && !item.stale)
    .sort((a, b) => {
      const aChg = a.changePct ?? -Infinity;
      const bChg = b.changePct ?? -Infinity;
      if (aChg !== bChg) return bChg - aChg;
      return a.code.localeCompare(b.code);
    });
  const staleItems = normalized
    .filter(item => item.stale === true)
    .sort((a, b) => b.dataDate.localeCompare(a.dataDate) || a.code.localeCompare(b.code));
  const unavailableItems = normalized
    .filter(item => item.source === 'unavailable')
    .sort((a, b) => a.code.localeCompare(b.code));
  const sorted = [...activeCovered, ...staleItems, ...unavailableItems];

  const withChange = activeCovered.filter((item): item is WatchlistStockReview & { changePct: number } => item.changePct !== undefined);
  const upCount = withChange.filter(item => item.changePct > 0).length;
  const downCount = withChange.filter(item => item.changePct < 0).length;
  const flatCount = withChange.filter(item => item.changePct === 0).length;

  let avgChangePct: number | undefined;
  let medianChangePct: number | undefined;
  if (withChange.length) {
    avgChangePct = withChange.reduce((sum, item) => sum + item.changePct, 0) / withChange.length;
    const values = withChange.map(item => item.changePct).sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    medianChangePct = values.length % 2 === 1 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
  }

  const totalAmountYuan = activeCovered.reduce((sum, item) => sum + (item.amountYuan ?? 0), 0);
  const flowItems = activeCovered.filter((item): item is WatchlistStockReview & { netFlowYuan: number } => item.netFlowYuan !== undefined);
  const totalNetFlowYuan = flowItems.length ? flowItems.reduce((sum, item) => sum + item.netFlowYuan, 0) : undefined;

  const topGainers = withChange.filter(item => item.changePct > 0).slice(0, 3);
  const topLosers = withChange.filter(item => item.changePct < 0).slice(-3).reverse();
  const flagged = activeCovered.filter(item => item.flags.length > 0);

  return {
    reportDate,
    thsAvailable,
    quoteAvailable,
    total: items.length,
    covered: activeCovered.length,
    upCount,
    downCount,
    flatCount,
    ...(avgChangePct !== undefined ? { avgChangePct } : {}),
    ...(medianChangePct !== undefined ? { medianChangePct } : {}),
    totalAmountYuan,
    ...(totalNetFlowYuan !== undefined ? { totalNetFlowYuan } : {}),
    items: sorted,
    staleItems,
    topGainers,
    topLosers,
    flagged,
  };
}

export function formatYuan(yuan: number, signed = false): string {
  const abs = Math.abs(yuan);
  const sign = yuan < 0 ? '-' : signed && yuan > 0 ? '+' : '';
  if (abs >= 1e8) return `${sign}${(abs / 1e8).toFixed(2)}亿`;
  if (abs >= 1e4) return `${sign}${(abs / 1e4).toFixed(0)}万`;
  return `${sign}${abs.toFixed(0)}元`;
}

export function formatSignedPct(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
}

function escapeMarkdownName(name: string): string {
  return name.replaceAll('*', '\\*');
}

function sourceNote(summary: WatchlistReviewSummary): string {
  if (summary.thsAvailable && summary.quoteAvailable) return '同花顺当日资金流 + 腾讯历史日线';
  if (summary.thsAvailable) return '同花顺当日资金流（历史日线暂缺）';
  if (summary.quoteAvailable) return '腾讯日线行情（同花顺资金流已降级，部分为 T-1 日线）';
  return '无可用行情';
}

export function renderWatchlistReviewData(summary: WatchlistReviewSummary): string {
  const lines: string[] = [
    `**自选股盘后复盘（${summary.reportDate}）**`,
    `数据源：${sourceNote(summary)} ｜ 覆盖 ${summary.covered}/${summary.total} 只`,
    '',
    '**1. 整体表现**',
    `- 涨跌分布：上涨 ${summary.upCount} 只 · 平盘 ${summary.flatCount} 只 · 下跌 ${summary.downCount} 只`,
    `- 等权均值：${formatSignedPct(summary.avgChangePct)} ｜ 中位数：${formatSignedPct(summary.medianChangePct)}`,
    `- 合计成交额：${formatYuan(summary.totalAmountYuan)}${summary.totalNetFlowYuan !== undefined ? ` ｜ 合计资金净流入：${formatYuan(summary.totalNetFlowYuan, true)}` : ''}`,
  ];

  if (summary.topGainers.length || summary.topLosers.length || summary.flagged.length) {
    lines.push('', '**2. 领涨领跌与异动聚焦**');
    if (summary.topGainers.length) {
      lines.push(`- 领涨前${summary.topGainers.length}：${summary.topGainers.map(item => `${escapeMarkdownName(item.name)}(${formatSignedPct(item.changePct)})`).join('、')}`);
    }
    if (summary.topLosers.length) {
      lines.push(`- 领跌前${summary.topLosers.length}：${summary.topLosers.map(item => `${escapeMarkdownName(item.name)}(${formatSignedPct(item.changePct)})`).join('、')}`);
    }
    for (const item of summary.flagged.slice(0, 8)) {
      const statusParts = [
        ...(item.recentEvents ?? []),
        ...(item.manualTags ?? []).map(tag => `#${tag}`),
      ];
      const statusTag = statusParts.length ? ` ｜ 近期状态：${statusParts.join('、')}` : '';
      lines.push(`- 异动 **${escapeMarkdownName(item.name)}** \`${item.code}\`：${item.flags.join('、')}（当日 ${formatSignedPct(item.changePct)}）${statusTag}`);
    }
  }

  const covered = summary.items.filter(item => item.source !== 'unavailable' && !item.stale);
  if (covered.length) {
    lines.push('', '**3. 个股明细（按当日涨跌幅排序）**');
    for (const item of covered) {
      const parts = [
        `${item.price!.toFixed(2)}（**${formatSignedPct(item.changePct)}**）`,
        `换手 ${item.turnoverRate!.toFixed(2)}%`,
        `成交 ${formatYuan(item.amountYuan!)}`,
      ];
      if (item.netFlowYuan !== undefined) parts.push(`净流 ${formatYuan(item.netFlowYuan, true)}`);
      if (item.volumeRatio5d !== undefined) parts.push(`量比 ${item.volumeRatio5d.toFixed(2)}x`);
      if (item.change5dPct !== undefined) parts.push(`5日 ${formatSignedPct(item.change5dPct)}`);
      if (item.change20dPct !== undefined) parts.push(`20日 ${formatSignedPct(item.change20dPct)}`);
      const fallbackTag = item.source === 'quote_fallback' ? ` [${item.dataDate} 日线]` : '';
      const flagTag = item.flags.length ? ` ｜ ${item.flags.join('、')}` : '';
      const statusParts = [
        ...(item.recentEvents ?? []),
        ...(item.manualTags ?? []).map(tag => `#${tag}`),
      ];
      const statusTag = statusParts.length ? ` ｜ 状态：${statusParts.join('、')}` : '';
      lines.push(`- **${escapeMarkdownName(item.name)}** \`${item.code}\`${fallbackTag}：${parts.join('｜')}${flagTag}${statusTag}`);
    }
  }

  if (summary.staleItems.length) {
    lines.push('', `> 非当日数据（${summary.staleItems.length} 只，疑似停牌或日线延迟，未计入今日涨跌统计）：${summary.staleItems.map(item => `${escapeMarkdownName(item.name)}(${item.code}, ${item.dataDate} ${formatSignedPct(item.changePct)})`).join('、')}`);
  }

  const missing = summary.items.filter(item => item.source === 'unavailable');
  if (missing.length) {
    lines.push('', `> 暂无行情数据（${missing.length} 只，可能停牌或接口异常）：${missing.map(item => `${escapeMarkdownName(item.name)}(${item.code})`).join('、')}`);
  }

  return lines.join('\n');
}
