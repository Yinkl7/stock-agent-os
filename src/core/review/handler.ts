import { relative } from 'node:path';
import type { BotConfig } from '../../app/config.js';
import {
  evaluateAShareTradingDay,
  isShanghaiWeekend,
  shanghaiWeekdayLabel,
} from '../market/aktools-calendar.js';
import type { AkResult, DailyStockFlow, Stock, StockDataClient } from '../market/types.js';
import type { RunAi } from '../protocol.js';
import type { StockListStore } from '../stocks/store.js';
import { formatShanghaiDate } from '../utils/date.js';
import { writeWatchlistReviewArchive } from './archive.js';
import {
  buildStockReview,
  extractQuoteBars,
  renderWatchlistReviewData,
  summarizeWatchlistReview,
  type BenchmarkIndexQuote,
  type WatchlistReviewSummary,
} from './metrics.js';

const EXCLUDED_PREFIX = /^\/(?:帮助|help|功能|定时|股票|状态|status|报告|历史报告|归档|美股周报|预警)/i;
const COMMAND_PATTERN = /^\/(?:盘后|收盘|清单|自选股?)?复盘(?:\s+(?:一下|今日|今天))?$/u;
const COLLOQUIAL_PATTERN = /^(?:(?:请|帮我|麻烦|给我)\s*)*(?:(?:做个|来个|来一份|来份|搞个)\s*)?(?:今日|今天)?\s*(?:盘后|收盘|自选股?|清单)?复盘(?:\s*(?:一下|吧|呀|吗))?[。！？!?]*$/u;
const NATURAL_PATTERN = /(?:盘后复盘|收盘复盘|(?:自选股?|清单|持仓).{0,8}(?:复盘|收盘|盘后|涨跌|表现|资金流?)|(?:复盘|看看).{0,8}(?:自选股?|清单|持仓)(?:.{0,8}(?:今天|今日|盘后|收盘|涨跌|表现|资金|走势))?)/u;
const PROMPT_ITEM_LIMIT = 40;

export function isWatchlistReviewCommand(text: string): boolean {
  return COMMAND_PATTERN.test(text.trim());
}

export function isWatchlistReviewRequest(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || EXCLUDED_PREFIX.test(trimmed)) return false;
  if (trimmed.includes('公告')) return false;
  if (/(?<!\d)\d{6}(?!\d)/.test(trimmed)) return false;
  if (trimmed.startsWith('/')) return isWatchlistReviewCommand(trimmed);
  return COLLOQUIAL_PATTERN.test(trimmed) || NATURAL_PATTERN.test(trimmed);
}

function selectPromptItems(summary: WatchlistReviewSummary, limit = PROMPT_ITEM_LIMIT) {
  const eligible = summary.items.filter(item => item.source !== 'unavailable' && !item.stale);
  if (eligible.length <= limit) {
    return { items: eligible, omittedCount: 0 };
  }
  const pickedCodes = new Set<string>();
  const pick = (list: typeof eligible) => {
    for (const item of list) {
      if (pickedCodes.size >= limit) break;
      pickedCodes.add(item.code);
    }
  };
  pick(eligible.slice(0, 15));
  pick(eligible.slice(-15));
  pick(eligible.filter(item => item.flags.length > 0));
  pick(eligible);
  return {
    items: eligible.filter(item => pickedCodes.has(item.code)),
    omittedCount: eligible.length - pickedCodes.size,
  };
}

export function buildReviewPrompt(bot: Pick<BotConfig, 'id' | 'role'>, summary: WatchlistReviewSummary, now: number): string {
  const { items: selectedItems, omittedCount } = selectPromptItems(summary, PROMPT_ITEM_LIMIT);
  const compactItems = selectedItems.map(item => ({
    code: item.code,
    name: item.name,
    source: item.source,
    dataDate: item.dataDate,
    price: item.price,
    changePct: item.changePct !== undefined ? Number(item.changePct.toFixed(2)) : undefined,
    change5dPct: item.change5dPct !== undefined ? Number(item.change5dPct.toFixed(2)) : undefined,
    change20dPct: item.change20dPct !== undefined ? Number(item.change20dPct.toFixed(2)) : undefined,
    turnoverRate: item.turnoverRate !== undefined ? Number(item.turnoverRate.toFixed(2)) : undefined,
    volumeRatio5d: item.volumeRatio5d !== undefined ? Number(item.volumeRatio5d.toFixed(2)) : undefined,
    netFlowYuan: item.netFlowYuan,
    amountYuan: item.amountYuan,
    flags: item.flags,
    ...(item.group ? { group: item.group } : {}),
    ...(item.costPrice !== undefined ? { costPrice: item.costPrice } : {}),
    ...(item.costReturnPct !== undefined ? { costReturnPct: Number(item.costReturnPct.toFixed(2)) } : {}),
    ...(item.note ? { note: item.note } : {}),
    ...(item.recentEvents?.length ? { recentEvents: item.recentEvents } : {}),
    ...(item.manualTags?.length ? { manualTags: item.manualTags } : {}),
  }));

  const payload = {
    reportDate: summary.reportDate,
    thsAvailable: summary.thsAvailable,
    quoteAvailable: summary.quoteAvailable,
    total: summary.total,
    covered: summary.covered,
    staleCount: summary.staleItems.length,
    omittedCount,
    upCount: summary.upCount,
    downCount: summary.downCount,
    flatCount: summary.flatCount,
    avgChangePct: summary.avgChangePct !== undefined ? Number(summary.avgChangePct.toFixed(2)) : undefined,
    medianChangePct: summary.medianChangePct !== undefined ? Number(summary.medianChangePct.toFixed(2)) : undefined,
    totalAmountYuan: summary.totalAmountYuan,
    totalNetFlowYuan: summary.totalNetFlowYuan,
    ...(summary.benchmarks?.length ? { benchmarks: summary.benchmarks } : {}),
    ...(summary.excessVsShPct !== undefined ? { excessVsShPct: Number(summary.excessVsShPct.toFixed(2)) } : {}),
    ...(summary.excessVsCsi300Pct !== undefined ? { excessVsCsi300Pct: Number(summary.excessVsCsi300Pct.toFixed(2)) } : {}),
    ...(summary.holdingCount ? { holdingCount: summary.holdingCount } : {}),
    ...(summary.holdingAvgChangePct !== undefined ? { holdingAvgChangePct: Number(summary.holdingAvgChangePct.toFixed(2)) } : {}),
    items: compactItems,
  };

  return [
    '你运行在飞书问答服务中。不读取文件、不执行命令、不调用外部工具，也不依赖额外的外部检索报告。',
    `你的身份是 ${bot.id}（${bot.role}），本次负责基于程序传入的确定性盘后指标写自选股复盘点评。`,
    '以下 JSON 数据为本次从真实行情接口核对提取的唯一事实依据。请仅围绕这些量化事实分析，严禁编造任何未提供的新闻、公告、财报数字、价格预测或买卖指令，不作收益承诺。',
    '请直接撰写 200～350 个中文字符的「盘后复盘点评」，结构清晰、克制客观：',
    '1. 整体强弱、涨跌结构、与大盘基准（如上证/沪深300）的相对强弱及资金流向特征；',
    '2. 点评 2～3 只重点领涨、领跌、核心持仓（若存在）或异动股（结合当日涨跌幅、5日/20日累计强弱、量比及资金流向分析量价配合或背离）；',
    '3. 给出下一交易日可跟踪的观察要点（量能、关键波动或需核查事项，不提供买卖建议）。',
    '输出严格遵循 JSON schema，包含 action、text、targetBotId、instruction、capability 五个字段。必须输出 action="reply"，targetBotId=""，instruction=""，capability=""，并将点评正文放入 text。',
    `生成时刻：${formatShanghaiDate(now)}（北京时间）。`,
    JSON.stringify(payload),
  ].join('\n\n');
}

const BENCHMARK_SYMBOLS = ['sh000001', 'sz399001', 'sz399006', 'sh000300'] as const;

function formatMarketClosedNotice(
  date: string,
  options?: { previousTradingDay?: string; nextTradingDay?: string; reasonHint?: string },
): string {
  const weekday = shanghaiWeekdayLabel(date);
  const dayLabel = weekday ? `${date}，${weekday}` : date;
  const headline = options?.reasonHint
    ? `今日（${dayLabel}）${options.reasonHint}，无需生成今日复盘。`
    : `今日（${dayLabel}）A 股休市未开盘，无需生成今日复盘。`;
  const lines = [headline];
  if (options?.previousTradingDay) lines.push(`- 最近交易日：${options.previousTradingDay}`);
  if (options?.nextTradingDay) lines.push(`- 下一交易日：${options.nextTradingDay}`);
  lines.push('- 如需回顾近期复盘，可发送 `/报告 复盘`');
  return lines.join('\n');
}

function parseBenchmarkResults(results: AkResult[]): BenchmarkIndexQuote[] {
  const out: BenchmarkIndexQuote[] = [];
  for (const res of results) {
    if ((res.status !== 'success' && res.status !== 'truncated') || !res.rows.length) continue;
    const row = res.rows[0]!;
    const close = typeof row['最新价'] === 'number' && Number.isFinite(row['最新价']) ? row['最新价'] : undefined;
    const changePct = typeof row['涨跌幅'] === 'number' && Number.isFinite(row['涨跌幅']) ? row['涨跌幅'] : undefined;
    const date = typeof row['日期'] === 'string' && row['日期'].trim() ? row['日期'].trim() : undefined;
    const code = res.code || (typeof row['指数代码'] === 'string' ? row['指数代码'] : res.target);
    const name = res.name || (typeof row['名称'] === 'string' ? row['名称'] : res.target);
    if (close === undefined && changePct === undefined) continue;
    out.push({ code, name, ...(close !== undefined ? { close } : {}), ...(changePct !== undefined ? { changePct } : {}), ...(date ? { date } : {}) });
  }
  return out;
}

export async function runWatchlistReview(params: {
  bot: BotConfig;
  goal: string;
  now: number;
  reportDir?: string;
  stockStore: StockListStore;
  stockData: StockDataClient;
  runAi: RunAi;
  signal: AbortSignal;
  onProgress?: (detail: string) => void;
}): Promise<{
  status: 'success' | 'failed';
  answer: string;
  dataText?: string;
  commentaryText?: string;
  candidates?: Stock[];
  emptyWatchlist?: boolean;
  marketClosed?: boolean;
  summary?: string;
  archiveRelPath?: string;
}> {
  const { bot, goal, now, reportDir, stockStore, stockData, runAi, signal, onProgress } = params;
  signal.throwIfAborted();

  const stocks = await stockStore.list().catch(() => undefined);
  if (!stocks) {
    return { status: 'failed', answer: '股票清单读取失败，请检查清单文件。' };
  }
  if (!stocks.length) {
    return {
      status: 'success',
      emptyWatchlist: true,
      answer: '当前个人股票清单为空，无法生成盘后复盘。请先向资讯助手发送 `/股票添加 贵州茅台 宁德时代` 或自选股截图导入后再试。',
    };
  }

  const today = formatShanghaiDate(now);
  const fromDate = formatShanghaiDate(now - 45 * 86_400_000);

  let calendarFallback = false;
  let fallbackPrevDay: string | undefined;
  if (typeof stockData.getAShareTradingCalendar === 'function') {
    onProgress?.('正在确认今日 A 股交易日状态…');
    try {
      const calendar = await stockData.getAShareTradingCalendar(signal);
      const dayStatus = evaluateAShareTradingDay(calendar, today);
      if (dayStatus.isTradingDay === false) {
        return {
          status: 'success',
          marketClosed: true,
          summary: `今日 A 股休市（${today}），未生成复盘`,
          answer: formatMarketClosedNotice(today, {
            previousTradingDay: dayStatus.previousTradingDay,
            nextTradingDay: dayStatus.nextTradingDay,
          }),
        };
      }
      if (dayStatus.isTradingDay === undefined) {
        calendarFallback = true;
        fallbackPrevDay = dayStatus.previousTradingDay;
      }
    } catch (error) {
      if (signal.aborted || error === signal.reason) throw error;
      console.warn(`[盘后复盘] 交易日历获取失败，降级使用周末与大盘日期校验：${error instanceof Error ? error.name : 'unknown'}`);
      calendarFallback = true;
    }

    if (calendarFallback && isShanghaiWeekend(today)) {
      return {
        status: 'success',
        marketClosed: true,
        summary: `今日 A 股休市（${today}），未生成复盘`,
        answer: formatMarketClosedNotice(today, { previousTradingDay: fallbackPrevDay }),
      };
    }
  }
  signal.throwIfAborted();

  let flowMap = new Map<string, DailyStockFlow>();
  let thsAvailable = false;
  if (stockData.listDailyFlows) {
    onProgress?.('正在拉取全市场当日资金流与收盘快照…');
    try {
      const flows = await stockData.listDailyFlows(signal);
      flowMap = new Map(flows.map(flow => [flow.code, flow]));
      thsAvailable = true;
    } catch (error) {
      if (signal.aborted) throw error;
      console.warn(`[盘后复盘] 同花顺资金流拉取失败，将降级使用历史日线：${error instanceof Error ? error.name : 'unknown'}`);
    }
  }
  signal.throwIfAborted();

  onProgress?.(`正在拉取清单内 ${stocks.length} 只股票近 20 个交易日量价走势与大盘基准…`);
  const benchmarkPromise = stockData.query(
    { kind: 'index', targets: [...BENCHMARK_SYMBOLS] },
    signal,
  ).catch(error => {
    if (signal.aborted) return [] as AkResult[];
    console.warn(`[盘后复盘] 大盘基准拉取失败，跳过超额对照：${error instanceof Error ? error.name : 'unknown'}`);
    return [] as AkResult[];
  });

  let quoteResults: AkResult[];
  try {
    quoteResults = await stockData.query({
      kind: 'quote',
      targets: stocks.map(stock => stock.code),
      range: { from: fromDate, to: today },
      adjust: 'qfq',
    }, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    console.warn(`[盘后复盘] 历史日线查询失败：${error instanceof Error ? error.name : 'unknown'}`);
    if (!thsAvailable) {
      return { status: 'failed', answer: '自选股行情与资金数据获取失败，请检查 AKTools 服务是否已启动或稍后重试。' };
    }
    quoteResults = [];
  }
  const benchmarkResults = await benchmarkPromise;
  signal.throwIfAborted();

  const benchmarks = parseBenchmarkResults(benchmarkResults);
  const barsByCode = new Map(quoteResults.map(result => [result.code ?? result.target, extractQuoteBars(result)]));
  const quoteAvailable = [...barsByCode.values()].some(bars => bars.length > 0);

  if (calendarFallback) {
    const allBarDates = [...barsByCode.values()].flatMap(bars => bars.map(bar => bar.date));
    const hasTodayBar = allBarDates.includes(today);
    const allBenchmarksStale = benchmarks.length > 0 && benchmarks.every(item => Boolean(item.date && item.date < today));
    if (!hasTodayBar && (quoteAvailable || allBenchmarksStale)) {
      const latestObservedDate = [
        ...allBarDates.filter(d => d < today),
        ...benchmarks.map(item => item.date).filter((d): d is string => Boolean(d && d < today)),
      ].sort().at(-1);
      return {
        status: 'success',
        marketClosed: true,
        summary: `今日 A 股未开盘（${today}），未生成复盘`,
        answer: formatMarketClosedNotice(today, {
          previousTradingDay: latestObservedDate ?? fallbackPrevDay,
          reasonHint: '暂未检测到 A 股开盘行情（休市或尚未开盘）',
        }),
      };
    }
  }

  const reviews = stocks.map(stock => buildStockReview(stock, flowMap.get(stock.code), barsByCode.get(stock.code) ?? [], today, now));
  const summary = summarizeWatchlistReview(reviews, today, thsAvailable, quoteAvailable, benchmarks);

  if (summary.covered === 0 && summary.staleItems.length === 0) {
    return { status: 'failed', answer: '未能获取到清单内任何股票的行情数据，请检查 AKTools 服务状态或清单股票代码。' };
  }

  const dataSection = renderWatchlistReviewData(summary);
  const sortedCandidates = summary.items
    .filter(item => item.source !== 'unavailable' && !item.stale)
    .sort((a, b) => Math.abs(b.changePct ?? 0) - Math.abs(a.changePct ?? 0))
    .slice(0, 3)
    .map(item => ({ code: item.code, name: item.name }));
  const candidates = sortedCandidates.length
    ? sortedCandidates
    : stocks.slice(0, 3).map(stock => ({ code: stock.code, name: stock.name }));
  onProgress?.('正在生成股票助手复盘点评…');
  let commentaryText: string | undefined;
  let answer = `${dataSection}\n\n> 注：AI 复盘点评暂未生成，以上盘后数据已完整核对。`;
  try {
    const aiResult = await runAi(bot, buildReviewPrompt(bot, summary, now), signal, now, goal);
    signal.throwIfAborted();
    if (aiResult.action === 'reply' && aiResult.text.trim()) {
      commentaryText = aiResult.text.trim();
      answer = `${dataSection}\n\n---\n\n**股票助手复盘点评**\n${commentaryText}`;
    }
  } catch (error) {
    if (signal.aborted) throw error;
    console.warn(`[盘后复盘] AI 点评生成失败，已降级保留数据表：${error instanceof Error ? error.name : 'unknown'}`);
  }

  let archiveRelPath: string | undefined;
  if (reportDir) {
    try {
      const archived = await writeWatchlistReviewArchive(reportDir, summary.reportDate, answer);
      const rel = relative(process.cwd(), archived.reportPath);
      archiveRelPath = rel && !rel.startsWith('..') ? rel : archived.reportPath;
      answer = `${answer}\n\n- 本地归档：\`${archiveRelPath}\``;
    } catch (error) {
      console.warn(`[盘后复盘] 本地归档写入失败 date=${summary.reportDate} error=${error instanceof Error ? error.name : 'unknown'}`);
    }
  }

  return {
    status: 'success',
    answer,
    dataText: dataSection,
    ...(commentaryText ? { commentaryText } : {}),
    candidates,
    ...(archiveRelPath ? { archiveRelPath } : {}),
  };
}
