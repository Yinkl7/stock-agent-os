import { selectNotices } from '../announcements/candidates.js';
import { resolveASharePriceLimit } from '../market/a-share-rules.js';
import { evaluateAShareTradingDay } from '../market/aktools-calendar.js';
import type { AShareSpotQuote, Notice, Stock, StockDataClient } from '../market/types.js';
import { extractQuoteBars, formatSignedPct, formatYuan } from '../review/metrics.js';
import { classifyNoticeEvents, recordWatchlistEventsFromNotices } from '../stocks/index.js';
import type { StockListStore, WatchlistStock } from '../stocks/store.js';
import { runWithConcurrency } from '../utils/concurrency.js';
import { formatShanghaiDate } from '../utils/date.js';
import {
  countTriggeredRecords,
  resolveEffectiveMoveThresholds,
  type AlertRulesStore,
  type AlertStateStore,
} from './store.js';
import type { AlertHit, AlertKind, AlertRulesConfig, AlertScanResult } from './types.js';

export const NOTICE_SCHEDULED_COOLDOWN_MS = 60 * 60_000;
export const FUND_FLOW_MIN_YUAN = 1e7;
export const FUND_FLOW_MIN_RATIO = 0.15;

const KIND_ORDER: Record<AlertKind, number> = {
  limit_up: 1,
  limit_down: 2,
  notice: 3,
  price_high: 4,
  price_low: 5,
  move_up: 6,
  move_down: 7,
  volume_surge: 8,
  flow_in: 9,
  flow_out: 10,
};

function makeSpotFingerprint(spot: AShareSpotQuote): string {
  return `${spot.price}:${spot.changePct}:${spot.amountYuan ?? 0}`;
}

export function isHolidayUnchangedSnapshot(
  currentSpots: ReadonlyMap<string, AShareSpotQuote>,
  previousSnapshots: Readonly<Record<string, string>> | undefined,
): boolean {
  if (!previousSnapshots) return false;
  let compared = 0;
  for (const [code, spot] of currentSpots) {
    if ((spot.amountYuan ?? 0) <= 0) continue;
    const prev = previousSnapshots[code];
    if (!prev) continue;
    compared++;
    if (prev !== makeSpotFingerprint(spot)) {
      return false;
    }
  }
  return compared > 0;
}

export function evaluateSpotAlerts(
  stock: WatchlistStock,
  spot: AShareSpotQuote,
  rules: AlertRulesConfig,
): AlertHit[] {
  if (spot.amountYuan === 0) return [];
  if (spot.state !== undefined && /(?:停|退|^[SD]$)/iu.test(spot.state.trim())) return [];

  const hits: AlertHit[] = [];
  const name = stock.name || spot.name;
  const boardRule = resolveASharePriceLimit(stock.code, name);
  const boardLabel = `${boardRule.label} ${boardRule.limitPct}%`;
  const thresholds = resolveEffectiveMoveThresholds(boardRule, rules);
  const priceText = spot.price.toFixed(2);
  const pctText = formatSignedPct(spot.changePct);
  const amountText = spot.amountYuan !== undefined ? `，成交 ${formatYuan(spot.amountYuan)}` : '';

  if (spot.changePct >= thresholds.nearLimitUpPct) {
    const isBeyondNormal = spot.changePct > boardRule.limitPct + 0.5;
    hits.push({
      dedupeKey: `${stock.code}:limit_up`,
      alsoSuppressKeys: [`${stock.code}:move_up`],
      code: stock.code,
      name,
      boardLabel,
      kind: 'limit_up',
      severity: 'high',
      title: isBeyondNormal ? `大幅异动 (${pctText})` : `涨停/逼近涨停 (${pctText})`,
      detail: `现价 ${priceText} (${pctText})${amountText}`,
      price: spot.price,
      changePct: spot.changePct,
    });
  } else if (spot.changePct >= thresholds.upPct) {
    hits.push({
      dedupeKey: `${stock.code}:move_up`,
      code: stock.code,
      name,
      boardLabel,
      kind: 'move_up',
      severity: 'medium',
      title: `涨幅触发阈值 ${pctText} (≥ +${thresholds.upPct}%)`,
      detail: `现价 ${priceText} (${pctText})${amountText}`,
      price: spot.price,
      changePct: spot.changePct,
    });
  }

  if (spot.changePct <= thresholds.nearLimitDownPct) {
    const isBeyondNormal = spot.changePct < -(boardRule.limitPct + 0.5);
    hits.push({
      dedupeKey: `${stock.code}:limit_down`,
      alsoSuppressKeys: [`${stock.code}:move_down`],
      code: stock.code,
      name,
      boardLabel,
      kind: 'limit_down',
      severity: 'high',
      title: isBeyondNormal ? `大幅下挫 (${pctText})` : `跌停/逼近跌停 (${pctText})`,
      detail: `现价 ${priceText} (${pctText})${amountText}`,
      price: spot.price,
      changePct: spot.changePct,
    });
  } else if (spot.changePct <= thresholds.downPct) {
    hits.push({
      dedupeKey: `${stock.code}:move_down`,
      code: stock.code,
      name,
      boardLabel,
      kind: 'move_down',
      severity: 'medium',
      title: `跌幅触发阈值 ${pctText} (≤ ${thresholds.downPct}%)`,
      detail: `现价 ${priceText} (${pctText})${amountText}`,
      price: spot.price,
      changePct: spot.changePct,
    });
  }

  const target = rules.priceTargets[stock.code];
  if (target?.high !== undefined && spot.price >= target.high) {
    hits.push({
      dedupeKey: `${stock.code}:price_high:${target.high}`,
      code: stock.code,
      name,
      boardLabel,
      kind: 'price_high',
      severity: 'high',
      title: `突破目标上限 (${priceText} ≥ ${target.high.toFixed(2)})`,
      detail: `当前涨跌 ${pctText}${amountText}`,
      price: spot.price,
      changePct: spot.changePct,
    });
  }
  if (target?.low !== undefined && spot.price <= target.low) {
    hits.push({
      dedupeKey: `${stock.code}:price_low:${target.low}`,
      code: stock.code,
      name,
      boardLabel,
      kind: 'price_low',
      severity: 'high',
      title: `跌破目标下限 (${priceText} ≤ ${target.low.toFixed(2)})`,
      detail: `当前涨跌 ${pctText}${amountText}`,
      price: spot.price,
      changePct: spot.changePct,
    });
  }

  if (
    rules.volumeRatioMin !== null
    && rules.volumeRatioMin !== undefined
    && spot.volumeRatio !== undefined
    && spot.volumeRatio >= rules.volumeRatioMin
    && (spot.amountYuan ?? 1) > 0
  ) {
    hits.push({
      dedupeKey: `${stock.code}:volume_surge`,
      code: stock.code,
      name,
      boardLabel,
      kind: 'volume_surge',
      severity: 'medium',
      title: `盘中放量 (${spot.volumeRatio.toFixed(2)}倍 ≥ ${rules.volumeRatioMin.toFixed(1)}倍)`,
      detail: `现价 ${priceText} (${pctText})${amountText}`,
      price: spot.price,
      changePct: spot.changePct,
    });
  }

  if (
    rules.fundFlowEnabled
    && spot.netFlowYuan !== undefined
    && spot.amountYuan !== undefined
    && spot.amountYuan > 0
    && Math.abs(spot.netFlowYuan) >= FUND_FLOW_MIN_YUAN
    && Math.abs(spot.netFlowYuan) / spot.amountYuan >= FUND_FLOW_MIN_RATIO
  ) {
    const isInflow = spot.netFlowYuan > 0;
    const ratioPct = ((Math.abs(spot.netFlowYuan) / spot.amountYuan) * 100).toFixed(1);
    hits.push({
      dedupeKey: `${stock.code}:${isInflow ? 'flow_in' : 'flow_out'}`,
      code: stock.code,
      name,
      boardLabel,
      kind: isInflow ? 'flow_in' : 'flow_out',
      severity: 'medium',
      title: `${isInflow ? '主力大幅净流入' : '主力大幅净流出'} ${formatYuan(spot.netFlowYuan, true)} (占比 ${ratioPct}%)`,
      detail: `现价 ${priceText} (${pctText})${amountText}`,
      price: spot.price,
      changePct: spot.changePct,
    });
  }

  return hits;
}

function isHighRiskNoticeEvent(event: { type: string; label: string }): boolean {
  return (
    event.type === 'risk'
    || event.type === 'reduction'
    || event.type === 'restructuring'
    || (event.type === 'earnings' && event.label === '业绩·预减')
  );
}

export function evaluateNoticeAlerts(
  stock: WatchlistStock,
  notices: readonly Notice[],
  rules: AlertRulesConfig,
  today: string,
  updatedAt: string,
): AlertHit[] {
  if (rules.noticeMode === 'off') return [];
  const todayMs = Date.parse(`${today}T00:00:00.000Z`);
  const minDate = Number.isFinite(todayMs) ? new Date(todayMs - 86_400_000).toISOString().slice(0, 10) : today;
  const maxDate = Number.isFinite(todayMs) ? new Date(todayMs + 2 * 86_400_000).toISOString().slice(0, 10) : today;
  const boardRule = resolveASharePriceLimit(stock.code, stock.name);
  const boardLabel = `${boardRule.label} ${boardRule.limitPct}%`;

  const hits: AlertHit[] = [];
  for (const notice of notices) {
    const noticeDate = notice.公告日期.trim();
    if (!noticeDate || noticeDate < minDate || noticeDate > maxDate) continue;

    const events = classifyNoticeEvents({
      title: notice.公告标题,
      date: noticeDate,
      category: notice.公告类型,
    }, updatedAt);
    const matched = rules.noticeMode === 'all'
      ? events
      : events.filter(isHighRiskNoticeEvent);
    if (!matched.length) continue;

    const primary = matched[0]!;
    const url = notice.网址.trim();
    const dedupeTail = url || `${noticeDate}:${notice.公告标题.trim()}`;
    const isHigh = primary.type === 'risk' || primary.type === 'reduction' || primary.type === 'restructuring';
    hits.push({
      dedupeKey: `${stock.code}:notice:${dedupeTail}`,
      code: stock.code,
      name: stock.name,
      boardLabel,
      kind: 'notice',
      severity: isHigh ? 'high' : 'medium',
      title: `新公告 · ${primary.label}`,
      detail: notice.公告标题.trim(),
      noticeDate,
      ...(url ? { noticeUrl: url } : {}),
    });
  }
  return hits;
}

function sortAlertHits(hits: readonly AlertHit[]): AlertHit[] {
  return [...hits].sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'high' ? -1 : 1;
    const kindDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (kindDiff !== 0) return kindDiff;
    return a.code.localeCompare(b.code);
  });
}

function formatAlertFallbackText(hits: readonly AlertHit[], source: AlertScanResult['source'], checkedCount: number): string {
  if (!hits.length) {
    return `自选股异动扫描完成（检查 ${checkedCount} 只），暂未发现达到阈值的新增异动。`;
  }
  const byStock = new Map<string, AlertHit[]>();
  for (const hit of hits) {
    const list = byStock.get(hit.code) ?? [];
    list.push(hit);
    byStock.set(hit.code, list);
  }
  const sourceLabel = source === 'tencent_spot' ? '腾讯全市场实时行情' : source === 'quote_fallback' ? '腾讯日线兜底' : '仅公告（行情源不可用）';
  const lines: string[] = [
    `⚠️ 自选股异动预警（命中 ${byStock.size} 只 · ${hits.length} 条｜数据源：${sourceLabel}）：`,
  ];
  for (const [code, stockHits] of byStock) {
    const first = stockHits[0]!;
    lines.push(`\n${code} ${first.name} [${first.boardLabel}]`);
    for (const item of stockHits) {
      const link = item.noticeUrl ? `（${item.noticeUrl}）` : '';
      lines.push(`- ${item.title}｜${item.detail}${link}`);
    }
  }
  return lines.join('\n');
}

async function fetchFallbackSpotMap(
  stocks: readonly WatchlistStock[],
  stockData: StockDataClient,
  today: string,
  now: number,
  signal: AbortSignal,
): Promise<Map<string, AShareSpotQuote>> {
  const from = formatShanghaiDate(now - 14 * 86_400_000);
  const results = await stockData.query({
    kind: 'quote',
    targets: stocks.map(stock => stock.code),
    range: { from, to: today },
    adjust: '',
  }, signal);

  const byCode = new Map<string, AShareSpotQuote>();
  const stockByCode = new Map(stocks.map(s => [s.code, s]));
  for (const result of results) {
    const code = result.code ?? result.target;
    const stock = stockByCode.get(code);
    if (!stock) continue;
    const bars = extractQuoteBars(result);
    const latest = bars[0];
    if (!latest || latest.date !== today) continue;
    const prior = bars[1];
    let changePct: number | undefined;
    if (prior && prior.close > 0) {
      changePct = ((latest.close - prior.close) / prior.close) * 100;
    } else {
      const todayRaw = result.rows.find(row => row['日期'] === today);
      const rawPct = todayRaw?.['涨跌幅'];
      if (typeof rawPct === 'number' && Number.isFinite(rawPct)) {
        changePct = rawPct;
      }
    }
    if (changePct === undefined) continue;
    byCode.set(code, {
      code,
      name: stock.name,
      price: latest.close,
      changePct,
      turnoverRate: latest.turnoverRate,
      amountYuan: latest.amount,
    });
  }
  return byCode;
}

export async function runWatchlistAlertScan(params: {
  stockStore: StockListStore;
  rulesStore: AlertRulesStore;
  stateStore: AlertStateStore;
  stockData: StockDataClient;
  now: number;
  scheduled: boolean;
  signal: AbortSignal;
  concurrency?: number;
  onProgress?: (detail: string) => void;
}): Promise<AlertScanResult> {
  const {
    stockStore,
    rulesStore,
    stateStore,
    stockData,
    now,
    scheduled,
    signal,
    concurrency = 2,
    onProgress,
  } = params;
  signal.throwIfAborted();

  let watchlist: WatchlistStock[];
  try {
    watchlist = await stockStore.list();
  } catch {
    return {
      status: 'failed',
      alerts: [],
      checkedCount: 0,
      totalWatchlist: 0,
      source: 'none',
      noticeChecked: false,
      todayTriggeredCount: 0,
      summary: '股票清单读取失败',
      fallbackText: '股票清单读取失败，请检查清单文件。',
      candidates: [],
    };
  }

  const rules = await rulesStore.get();
  const prevState = await stateStore.get();
  const today = formatShanghaiDate(now);
  const scoped = rules.scope === 'holding'
    ? watchlist.filter(item => item.group === 'holding')
    : watchlist;

  if (!scoped.length) {
    const emptyText = watchlist.length > 0 && rules.scope === 'holding'
      ? '当前监控范围设为「仅核心持仓」，但自选清单中暂无持仓分组标的。可用 `/股票分组 <代码> 持仓` 或 `/预警设置 范围 全部` 调整。'
      : '个人股票清单为空，无法执行异动检测。请先使用 `/股票添加 <代码>` 添加自选股。';
    return {
      status: 'empty_watchlist',
      alerts: [],
      checkedCount: 0,
      totalWatchlist: watchlist.length,
      source: 'none',
      noticeChecked: false,
      todayTriggeredCount: prevState.date === today ? countTriggeredRecords(prevState.triggeredKeys) : 0,
      summary: watchlist.length ? '持仓分组为空' : '股票清单为空',
      fallbackText: emptyText,
      candidates: [],
    };
  }

  let calendarClosed = false;
  if (scheduled && typeof stockData.getAShareTradingCalendar === 'function') {
    try {
      const calendar = await stockData.getAShareTradingCalendar(signal);
      if (evaluateAShareTradingDay(calendar, today).isTradingDay === false) {
        calendarClosed = true;
      }
    } catch (error) {
      if (signal.aborted || error === signal.reason) throw error;
    }
  }

  let source: AlertScanResult['source'] = 'none';
  const spotMap = new Map<string, AShareSpotQuote>();
  let spotError = false;

  if (!calendarClosed) {
    onProgress?.(`正在拉取全市场实时行情（检查 ${scoped.length} 只自选股）…`);
    if (typeof stockData.listAShareSpots === 'function') {
      try {
        const allSpots = await stockData.listAShareSpots(signal);
        for (const spot of allSpots) {
          spotMap.set(spot.code, spot);
        }
        source = 'tencent_spot';
      } catch (error) {
        if (signal.aborted || error === signal.reason) throw error;
        spotError = true;
      }
    } else {
      spotError = true;
    }

    if (source === 'none') {
      try {
        const fallbackMap = await fetchFallbackSpotMap(scoped, stockData, today, now, signal);
        for (const [code, spot] of fallbackMap) {
          spotMap.set(code, spot);
        }
        if (fallbackMap.size > 0) {
          source = 'quote_fallback';
          spotError = false;
        }
      } catch (error) {
        if (signal.aborted || error === signal.reason) throw error;
        spotError = true;
      }
    }
  }
  signal.throwIfAborted();

  const watchedSpots = new Map<string, AShareSpotQuote>();
  const spotSnapshots: Record<string, string> = {};
  for (const stock of scoped) {
    const spot = spotMap.get(stock.code);
    if (!spot) continue;
    watchedSpots.set(stock.code, spot);
    spotSnapshots[stock.code] = makeSpotFingerprint(spot);
  }

  const prevSpotDate = prevState.lastSpotDate ?? prevState.date;
  const holidayUnchanged = calendarClosed || Boolean(
    scheduled
    && source === 'tencent_spot'
    && prevSpotDate !== ''
    && prevSpotDate !== today
    && isHolidayUnchangedSnapshot(watchedSpots, prevState.lastSpotSnapshots),
  );

  const rawSpotHits: AlertHit[] = [];
  if (!holidayUnchanged) {
    for (const stock of scoped) {
      const spot = watchedSpots.get(stock.code);
      if (!spot) continue;
      rawSpotHits.push(...evaluateSpotAlerts(stock, spot, rules));
    }
  }

  const shouldCheckNotices = rules.noticeMode !== 'off'
    && (!scheduled || !prevState.lastNoticeCheckAt || now - prevState.lastNoticeCheckAt >= NOTICE_SCHEDULED_COOLDOWN_MS);
  const rawNoticeHits: AlertHit[] = [];
  let noticeSucceeded = 0;

  if (shouldCheckNotices) {
    onProgress?.(`正在检查自选股最新公告（0/${scoped.length} 只）…`);
    const updatedAt = new Date(now).toISOString();
    const observedNotices = new Map<string, Notice[]>();
    const boundedConcurrency = Math.max(1, Math.min(concurrency, 2));
    let done = 0;
    await runWithConcurrency(
      scoped.map(stock => async () => {
        signal.throwIfAborted();
        try {
          const [result] = await stockData.query({ kind: 'notices', targets: [stock.code], limit: 5 }, signal);
          if (result?.status === 'success' || result?.status === 'truncated') {
            const { selected } = selectNotices(result, undefined, 5);
            const validNotices = selected.flatMap(slot => (slot.kind === 'valid' ? [slot.row] : []));
            observedNotices.set(stock.code, validNotices);
            rawNoticeHits.push(...evaluateNoticeAlerts(stock, validNotices, rules, today, updatedAt));
            noticeSucceeded++;
          } else if (result?.status === 'empty') {
            observedNotices.set(stock.code, []);
            noticeSucceeded++;
          }
        } catch (error) {
          if (signal.aborted || error === signal.reason) throw error;
        } finally {
          done++;
          if (!signal.aborted) {
            onProgress?.(`正在检查自选股最新公告（${done}/${scoped.length} 只）…`);
          }
        }
      }),
      boundedConcurrency,
      { signal },
    );
    signal.throwIfAborted();
    if (observedNotices.size > 0) {
      await recordWatchlistEventsFromNotices(stockStore, observedNotices, now);
    }
  }

  if (spotError && watchedSpots.size === 0 && (!shouldCheckNotices || noticeSucceeded === 0)) {
    return {
      status: 'failed',
      alerts: [],
      checkedCount: 0,
      totalWatchlist: scoped.length,
      source: 'none',
      noticeChecked: shouldCheckNotices,
      todayTriggeredCount: prevState.date === today ? countTriggeredRecords(prevState.triggeredKeys) : 0,
      summary: '行情与公告数据源均不可用',
      fallbackText: '异动检测失败：未能连接 AKTools 获取行情或公告数据，请检查服务是否已启动。',
      candidates: [],
    };
  }

  const { newHits, todayTriggeredCount } = await stateStore.commitScan({
    today,
    now,
    hits: [...rawSpotHits, ...rawNoticeHits],
    spotSnapshots: source === 'tencent_spot' ? spotSnapshots : undefined,
    noticeChecked: shouldCheckNotices,
    holidayUnchanged,
  });

  const sortedHits = sortAlertHits(newHits);
  const candidates: Stock[] = [];
  const seenCodes = new Set<string>();
  for (const hit of sortedHits) {
    if (seenCodes.has(hit.code)) continue;
    seenCodes.add(hit.code);
    candidates.push({ code: hit.code, name: hit.name });
  }

  if (spotError && watchedSpots.size === 0) {
    if (sortedHits.length > 0) {
      return {
        status: 'triggered',
        alerts: sortedHits,
        checkedCount: 0,
        totalWatchlist: scoped.length,
        source: 'none',
        noticeChecked: shouldCheckNotices,
        todayTriggeredCount,
        summary: `行情源不可用；公告触发 ${seenCodes.size} 只共 ${sortedHits.length} 条`,
        fallbackText: formatAlertFallbackText(sortedHits, 'none', 0),
        candidates,
      };
    }
    return {
      status: 'failed',
      alerts: [],
      checkedCount: 0,
      totalWatchlist: scoped.length,
      source: 'none',
      noticeChecked: shouldCheckNotices,
      todayTriggeredCount,
      summary: '行情源不可用（仅完成公告检查，无新增公告）',
      fallbackText: '⚠️ 行情源暂不可用（本次仅完成公告检查，暂未发现新增公告），请检查 AKTools 服务状态。',
      candidates: [],
    };
  }

  if (sortedHits.length > 0) {
    return {
      status: 'triggered',
      alerts: sortedHits,
      checkedCount: watchedSpots.size,
      totalWatchlist: scoped.length,
      source,
      noticeChecked: shouldCheckNotices,
      todayTriggeredCount,
      summary: `触发 ${seenCodes.size} 只共 ${sortedHits.length} 条异动`,
      fallbackText: formatAlertFallbackText(sortedHits, source, watchedSpots.size),
      candidates,
    };
  }

  if (holidayUnchanged) {
    return {
      status: 'holiday_skipped',
      alerts: [],
      checkedCount: watchedSpots.size,
      totalWatchlist: scoped.length,
      source,
      noticeChecked: shouldCheckNotices,
      todayTriggeredCount,
      summary: '休市未开盘，无新增异动',
      fallbackText: '今日行情尚未更新（疑似休市或尚未开盘），无新增异动。',
      candidates: [],
    };
  }

  return {
    status: 'clean',
    alerts: [],
    checkedCount: watchedSpots.size,
    totalWatchlist: scoped.length,
    source,
    noticeChecked: shouldCheckNotices,
    todayTriggeredCount,
    summary: '无新增异动',
    fallbackText: `自选股异动扫描完成（检查 ${watchedSpots.size} 只），暂未发现达到阈值的新增异动。`,
    candidates: [],
  };
}
