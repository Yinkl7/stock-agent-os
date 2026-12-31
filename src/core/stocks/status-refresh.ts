import { selectNotices } from '../announcements/candidates.js';
import type { Notice, StockDataClient } from '../market/types.js';
import { runWithConcurrency } from '../utils/concurrency.js';
import { classifyNotices, formatStockStatusText, getActiveStockEvents, type StockEventStatus } from './events.js';
import type { StockListStore, WatchlistStock } from './store.js';

export interface WatchlistStatusRefreshResult {
  status: 'success' | 'failed';
  emptyWatchlist?: boolean;
  stocks: WatchlistStock[];
  summaryNotice: string;
  fallbackText: string;
  total: number;
  succeeded: number;
  failed: number;
  withEvents: number;
}

export async function recordWatchlistEventsFromNotices(
  stocks: StockListStore,
  noticesByCode: ReadonlyMap<string, readonly Notice[]>,
  now: number,
  markRefreshedCodes?: Iterable<string>,
): Promise<void> {
  const marked = markRefreshedCodes ? [...markRefreshedCodes] : [];
  if (!noticesByCode.size && !marked.length) return;
  const updatedAt = new Date(now).toISOString();
  const eventsByCode = new Map<string, StockEventStatus[]>();
  for (const [code, notices] of noticesByCode) {
    eventsByCode.set(code, classifyNotices(notices, updatedAt));
  }
  try {
    await stocks.mergeEvents(eventsByCode, now, { markRefreshedCodes: marked });
  } catch (error) {
    console.warn(`[股票状态] 写入近期公告事件失败：${error instanceof Error ? error.name : 'unknown'}`);
  }
}

export async function runWatchlistStatusRefresh(params: {
  stockStore: StockListStore;
  stockData: StockDataClient;
  now: number;
  signal: AbortSignal;
  concurrency?: number;
  onProgress?: (detail: string) => void;
}): Promise<WatchlistStatusRefreshResult> {
  const { stockStore, stockData, now, signal, concurrency = 2, onProgress } = params;
  signal.throwIfAborted();

  let stocks: WatchlistStock[];
  try {
    stocks = await stockStore.list();
  } catch {
    return {
      status: 'failed',
      stocks: [],
      summaryNotice: '股票清单读取失败，请检查清单文件。',
      fallbackText: '股票清单读取失败，请检查清单文件。',
      total: 0,
      succeeded: 0,
      failed: 0,
      withEvents: 0,
    };
  }

  if (!stocks.length) {
    return {
      status: 'success',
      emptyWatchlist: true,
      stocks: [],
      summaryNotice: '股票清单为空，无需刷新状态。',
      fallbackText: '股票清单为空，可用 `/股票添加 <代码> <名称>` 添加股票。',
      total: 0,
      succeeded: 0,
      failed: 0,
      withEvents: 0,
    };
  }

  const boundedConcurrency = Math.max(1, Math.min(concurrency, 2));
  const updatedAt = new Date(now).toISOString();
  const eventsByCode = new Map<string, StockEventStatus[]>();
  const succeededCodes: string[] = [];
  let succeeded = 0;
  let failed = 0;
  let done = 0;

  onProgress?.(`正在刷新自选股近期状态（0/${stocks.length} 只）…`);
  await runWithConcurrency(
    stocks.map(stock => async () => {
      signal.throwIfAborted();
      try {
        const [result] = await stockData.query({ kind: 'notices', targets: [stock.code], limit: 10 }, signal);
        if (result?.status === 'success' || result?.status === 'truncated') {
          const { selected } = selectNotices(result, undefined, 10);
          const validNotices = selected.flatMap(slot => (slot.kind === 'valid' ? [slot.row] : []));
          eventsByCode.set(stock.code, classifyNotices(validNotices, updatedAt));
          succeededCodes.push(stock.code);
          succeeded++;
        } else if (result?.status === 'empty') {
          eventsByCode.set(stock.code, []);
          succeededCodes.push(stock.code);
          succeeded++;
        } else {
          failed++;
        }
      } catch (error) {
        if (signal.aborted || error === signal.reason) throw error;
        failed++;
      } finally {
        done++;
        if (!signal.aborted) {
          onProgress?.(`正在刷新自选股近期状态（已处理 ${done}/${stocks.length} 只）…`);
        }
      }
    }),
    boundedConcurrency,
    { signal },
  );
  signal.throwIfAborted();

  if (succeeded === 0 && failed > 0) {
    return {
      status: 'failed',
      stocks,
      summaryNotice: '自选股状态刷新失败，请检查 AKTools 服务是否已启动。',
      fallbackText: '自选股状态刷新失败，请检查 AKTools 服务是否已启动。',
      total: stocks.length,
      succeeded,
      failed,
      withEvents: stocks.filter(item => getActiveStockEvents(item.events, now).length > 0).length,
    };
  }

  let merged: Awaited<ReturnType<StockListStore['mergeEvents']>>;
  try {
    merged = await stockStore.mergeEvents(eventsByCode, now, {
      markRefreshedCodes: succeededCodes,
      pruneAll: true,
    });
  } catch (error) {
    console.error(`[股票状态] 刷新结果保存失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
    return {
      status: 'failed',
      stocks,
      summaryNotice: '股票清单保存失败，请检查清单文件。',
      fallbackText: '股票清单保存失败，请检查清单文件。',
      total: stocks.length,
      succeeded,
      failed,
      withEvents: stocks.filter(item => getActiveStockEvents(item.events, now).length > 0).length,
    };
  }
  const withEvents = merged.stocks.filter(item => getActiveStockEvents(item.events, now).length > 0).length;
  const summaryNotice = `状态刷新完成：成功 ${succeeded}/${stocks.length} 只${failed ? `（失败 ${failed} 只）` : ''}，当前 ${withEvents} 只存在近期事件状态`;

  const lines = [summaryNotice];
  for (const item of merged.stocks) {
    const statusText = formatStockStatusText(item, now);
    lines.push(statusText ? `- ${item.code} ${item.name}｜${statusText}` : `- ${item.code} ${item.name}`);
  }
  return {
    status: 'success',
    stocks: merged.stocks,
    summaryNotice,
    fallbackText: lines.join('\n'),
    total: stocks.length,
    succeeded,
    failed,
    withEvents,
  };
}
