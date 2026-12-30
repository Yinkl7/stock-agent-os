import {
  A_SHARE_CODE_PATTERN,
  extractStockAnalysisTargets,
  findMentionedStocksInText,
  hasNaturalStockAnalysisIntent,
  isStockAnalysisCommand,
  resolveAnalysisStock,
} from './analysis/index.js';
import type { AnnouncementQuery } from './announcements/index.js';
import { announcementOptions, isStockDataRequest, parseStockDataRequest } from './market/stock-data.js';
import type { Stock, StockDataClient } from './market/types.js';
import { isWatchlistReviewCommand, isWatchlistReviewRequest } from './review/index.js';
import type { ScheduleItem } from './schedule/store.js';
import { isUsDailyReportCommand, isUsDailyReportRequest } from './us-report/index.js';

export type ForcedTaskKind = 'list_announcements' | 'watchlist_review' | 'us_daily_report' | 'stock_analysis' | 'direct_notice';

export type ResolvedTask =
  | { kind: 'rejected'; message: string; summary: string }
  | { kind: 'stock_lookup' }
  | { kind: 'direct_notice'; query: AnnouncementQuery }
  | { kind: 'list_notice'; namedTargets?: string[] }
  | { kind: 'watchlist_review' }
  | { kind: 'us_daily_report' }
  | { kind: 'stock_analysis'; preResolvedStock?: Stock }
  | { kind: 'dispatch' };

export type RunnableTask = Exclude<ResolvedTask, { kind: 'rejected' }>;

const WATCHLIST_NOTICE_KEYWORDS = /(?:我的?)?(?:股票)?(?:清单|自选股?|持仓|关注列表|列表)(?:里|中)?/u;
const WATCHLIST_NOTICE_LOOKUP = /(?:查询一下|查询|查一下|查看|查|看看|今天|今日|昨天|昨日|有哪些|有什么)/u;
const LEADING_ANALYSIS_PREFIX = /^(?:(?:请|帮我|麻烦|试着|深入)?(?:分析一下|分析下|分析|研判一下|研判下|研判|点评一下|点评|解读一下|解读|评估一下|评估|看看|了解)\s*)+/u;
const TRAILING_ANALYSIS_SUFFIX = /(?:[，,、]?\s*(?:并|并且|再|然后|以及)?\s*(?:结合.*?)?(?:请|帮我|麻烦)?(?:进行|做|给出|撰写)?\s*(?:深入)?(?:分析|影响|研判|风险|解读|点评|怎么看|怎么样|看看|了解一下|前景|机会|展望)[\s\S]*)$/u;

export function stripAnalysisWrappers(text: string): string {
  return text
    .trim()
    .replace(LEADING_ANALYSIS_PREFIX, '')
    .replace(TRAILING_ANALYSIS_SUFFIX, '')
    .trim();
}

export function sanitizeNoticeQuery(text: string): string {
  return stripAnalysisWrappers(text)
    .replace(/(?:(?:以及|和|与|及|还有|加上|配合)\s*)?(?:近期|最近|最新)?(?<!\d)\d{4}\s*(?:年\s*)?(?:[一二三四1-4]季(?:度)?报|半年报|中报|年报)/gu, ' ')
    .replace(/(?:(?:以及|和|与|及|还有|加上|配合)\s*)?(?:近期|最近|最新)?(?:行业)?(?:财报|年报|季报|利润表|资产负债表|现金流|营业收入|营收|净利润|板块|成分股|所属行业|新闻|资讯|动态|政策|背景)(?:\s*(?:和|与|及|以及|情况|表现|数据))*/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isWatchlistNoticeScope(text: string): boolean {
  if (!text.includes('公告')) return false;
  if (WATCHLIST_NOTICE_KEYWORDS.test(text)) return true;
  if (!WATCHLIST_NOTICE_LOOKUP.test(text)) return false;
  if (/(?<!\d)\d{6}(?!\d)/.test(text)) return false;
  const cleaned = sanitizeNoticeQuery(text);
  const parsed = parseStockDataRequest(cleaned);
  return !(parsed?.kind === 'notices' && parsed.targets.length > 0);
}

export function crossBotCommandRedirect(botId: string, text: string): string | undefined {
  if (botId !== 'stock-assistant' && isWatchlistReviewCommand(text)) {
    return '自选股盘后复盘由股票助手负责，请直接向股票助手发送 `/复盘`（或“复盘”），也可使用 `/定时添加 工作日 15:30 复盘`。';
  }
  if (botId !== 'news-assistant' && isUsDailyReportCommand(text)) {
    return '美股每日简报由资讯助手负责，请直接向资讯助手发送 `/美股日报`，也可使用 `/定时添加 美东 工作日 20:00 私聊 美股日报`。';
  }
  if (botId !== 'stock-assistant' && isStockAnalysisCommand(text)) {
    return '个股深度分析由股票助手负责，请直接向股票助手发送 `/分析 600519` 或 `/分析 贵州茅台`。';
  }
  return undefined;
}

export function resolveScheduledTaskInput(item: ScheduleItem): { goal: string; forceKind?: ForcedTaskKind } {
  switch (item.taskType) {
    case 'list_announcements':
      return { goal: '查清单里的公告', forceKind: 'list_announcements' };
    case 'watchlist_review':
      return { goal: '盘后复盘', forceKind: 'watchlist_review' };
    case 'us_daily_report':
      return { goal: '美股日报', forceKind: 'us_daily_report' };
    case 'prompt':
      return { goal: item.prompt ?? '' };
  }
}

async function resolveNaturalStockAnalysis(
  goal: string,
  stockData: StockDataClient,
): Promise<{ matched: true; preResolvedStock?: Stock } | { matched: false }> {
  const validSixDigitCodes = [...new Set(
    [...goal.matchAll(/(?<!\d)\d{6}(?!\d)/g)]
      .map(match => match[0])
      .filter(code => A_SHARE_CODE_PATTERN.test(code)),
  )];
  const directory = stockData.listStocks
    ? await stockData.listStocks(AbortSignal.timeout(3_000)).catch(() => undefined)
    : undefined;
  if (directory?.length) {
    const mentioned = findMentionedStocksInText(goal, directory);
    if (mentioned.length === 1) {
      return {
        matched: true,
        ...(validSixDigitCodes.length <= 1 ? { preResolvedStock: mentioned[0] } : {}),
      };
    }
    if (mentioned.length > 1) return { matched: true };

    const targets = extractStockAnalysisTargets(goal);
    const matchedTargets = targets.filter(target => {
      const res = resolveAnalysisStock([target], directory);
      return res.kind === 'resolved' || res.kind === 'ambiguous';
    });
    if (matchedTargets.length > 0) {
      const single = targets.length === 1 ? resolveAnalysisStock(targets, directory) : undefined;
      return {
        matched: true,
        ...(single?.kind === 'resolved' ? { preResolvedStock: single.stock } : {}),
      };
    }
    return { matched: false };
  }
  return validSixDigitCodes.length > 0 ? { matched: true } : { matched: false };
}

export async function resolveTaskRoute(params: {
  botId: string;
  goal: string;
  requesterOpenId: string;
  botOwnerOpenId: string | undefined;
  enforceOwner: boolean;
  forceKind?: ForcedTaskKind;
  stockData: StockDataClient;
}): Promise<ResolvedTask> {
  const { botId, goal, requesterOpenId, botOwnerOpenId, enforceOwner, forceKind, stockData } = params;
  const news = botId === 'news-assistant';
  if (forceKind === 'stock_analysis') return { kind: 'stock_analysis' };
  if (forceKind === 'direct_notice') {
    const directQuery = parseStockDataRequest(goal);
    if (directQuery?.kind === 'notices' && directQuery.targets.length) {
      return { kind: 'direct_notice', query: directQuery };
    }
  }
  const forceListNotice = forceKind === 'list_announcements';
  const forceWatchlistReview = forceKind === 'watchlist_review';
  const forceUsDailyReport = forceKind === 'us_daily_report';

  const dataQuery = parseStockDataRequest(goal);
  const usDailyReport = forceUsDailyReport || (news && isUsDailyReportRequest(goal));
  const stockLookup = !forceListNotice && !usDailyReport && news && dataQuery && dataQuery.kind !== 'notices';
  const directNotice = !forceListNotice && !usDailyReport && news && dataQuery?.kind === 'notices'
    && (!botOwnerOpenId || !/清单|列表/.test(goal))
    ? dataQuery
    : undefined;
  const listNotice = forceListNotice
    || (!usDailyReport && news && !stockLookup && !directNotice && isWatchlistNoticeScope(goal) && !!botOwnerOpenId);
  const watchlistReview = forceWatchlistReview
    || (botId === 'stock-assistant' && !listNotice && !usDailyReport && isWatchlistReviewRequest(goal));

  if (news && !usDailyReport && !dataQuery && !listNotice && goal.includes('公告') && isStockDataRequest(goal)) {
    const hint = announcementOptions(goal) ? '请提供股票代码或名称后再查询公告。' : '请检查公告日期或条数。';
    return { kind: 'rejected', message: hint, summary: hint };
  }
  if (enforceOwner && listNotice && requesterOpenId !== botOwnerOpenId) {
    return { kind: 'rejected', message: '你的 Open ID 尚未配置为股票负责人，无法查询个人股票清单。', summary: '无权限' };
  }
  if (enforceOwner && watchlistReview && (!botOwnerOpenId || requesterOpenId !== botOwnerOpenId)) {
    return { kind: 'rejected', message: '你的 Open ID 尚未配置为股票负责人，无法查看个人股票清单盘后复盘。', summary: '无权限' };
  }
  if (enforceOwner && usDailyReport && (!botOwnerOpenId || requesterOpenId !== botOwnerOpenId)) {
    return { kind: 'rejected', message: '你的 Open ID 尚未配置为股票负责人，无法生成或推送美股日报。', summary: '无权限' };
  }

  if (usDailyReport) return { kind: 'us_daily_report' };
  if (stockLookup) return { kind: 'stock_lookup' };
  if (directNotice) return { kind: 'direct_notice', query: directNotice };
  if (listNotice) {
    return {
      kind: 'list_notice',
      ...(dataQuery?.kind === 'notices' ? { namedTargets: dataQuery.targets } : {}),
    };
  }
  if (watchlistReview) return { kind: 'watchlist_review' };

  if (botId === 'stock-assistant') {
    if (isStockAnalysisCommand(goal)) {
      return { kind: 'stock_analysis' };
    }
    if (hasNaturalStockAnalysisIntent(goal)) {
      const natural = await resolveNaturalStockAnalysis(goal, stockData);
      if (natural.matched) {
        return { kind: 'stock_analysis', preResolvedStock: natural.preResolvedStock };
      }
    }
  }

  return { kind: 'dispatch' };
}

export function taskPresentation(task: RunnableTask, scheduled: boolean): {
  initialDetail: string;
  fallbackOnCardError: boolean;
  allowCard: boolean;
  sendTextAckWhenNoCard: boolean;
} {
  switch (task.kind) {
    case 'stock_lookup':
      return {
        initialDetail: '正在处理',
        fallbackOnCardError: scheduled,
        allowCard: false,
        sendTextAckWhenNoCard: false,
      };
    case 'watchlist_review':
      return {
        initialDetail: '正在汇总自选股盘后行情与资金流，稍后将生成复盘日报。',
        fallbackOnCardError: true,
        allowCard: true,
        sendTextAckWhenNoCard: false,
      };
    case 'us_daily_report':
      return {
        initialDetail: '正在通过 AKTools 拉取 39 项美股收盘行情，随后联网检索 10 件大事与板块个股驱动，完成后将归档并推送简报。',
        fallbackOnCardError: true,
        allowCard: true,
        sendTextAckWhenNoCard: false,
      };
    case 'stock_analysis':
      return {
        initialDetail: '正在拉取公司档案、主营业务、估值财务、十大股东与最近公告目录...',
        fallbackOnCardError: true,
        allowCard: true,
        sendTextAckWhenNoCard: false,
      };
    case 'direct_notice':
    case 'list_notice':
      return {
        initialDetail: '正在查询公告，稍后将核对官方原文并生成摘要。',
        fallbackOnCardError: true,
        allowCard: true,
        sendTextAckWhenNoCard: false,
      };
    case 'dispatch':
      return {
        initialDetail: '正在由 CEO 助理拆解任务并调度成员执行...',
        fallbackOnCardError: scheduled,
        allowCard: true,
        sendTextAckWhenNoCard: true,
      };
  }
}
