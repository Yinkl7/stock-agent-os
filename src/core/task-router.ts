import {
  A_SHARE_CODE_PATTERN,
  extractStockAnalysisTargets,
  findMentionedStocksInText,
  hasNaturalStockAnalysisIntent,
  isStockAnalysisCommand,
  resolveAnalysisStock,
} from './analysis/index.js';
import { isAlertCommand, isAlertScanCommand } from './alerts/index.js';
import type { AnnouncementQuery } from './announcements/index.js';
import {
  hasNaturalStockCompareIntent,
  hasStockCompareArgs,
  isStockCompareCommand,
  resolveCompareStocksFromText,
  STOCK_COMPARE_USAGE_HINT,
} from './compare/index.js';
import { announcementOptions, isMarketDataSlashCommand, isStockDataRequest, parseStockDataRequest } from './market/stock-data.js';
import type { Stock, StockDataClient } from './market/types.js';
import { isWatchlistReviewCommand, isWatchlistReviewRequest } from './review/index.js';
import type { ScheduleItem } from './schedule/store.js';
import { isStockStatusRefreshCommand } from './stocks/events.js';
import { isUsDailyReportCommand, isUsDailyReportRequest, isUsWatchlistCommand } from './us-report/index.js';

export type ForcedTaskKind =
  | 'stock_lookup'
  | 'list_announcements'
  | 'watchlist_review'
  | 'us_daily_report'
  | 'stock_analysis'
  | 'stock_compare'
  | 'direct_notice'
  | 'stock_status_refresh'
  | 'watchlist_alert';

export type ResolvedTask =
  | { kind: 'rejected'; message: string; summary: string }
  | { kind: 'stock_lookup' }
  | { kind: 'direct_notice'; query: AnnouncementQuery; normalizedGoal?: string }
  | { kind: 'list_notice'; namedTargets?: string[]; normalizedGoal?: string }
  | { kind: 'watchlist_review' }
  | { kind: 'us_daily_report' }
  | { kind: 'stock_analysis'; preResolvedStock?: Stock }
  | { kind: 'stock_compare'; preResolvedStocks?: Stock[] }
  | { kind: 'stock_status_refresh' }
  | { kind: 'watchlist_alert' }
  | { kind: 'dispatch' };

export type RunnableTask = Exclude<ResolvedTask, { kind: 'rejected' }>;

const WATCHLIST_NOTICE_KEYWORDS = /(?:我的?)?(?:股票)?(?:清单|关注列表|列表|自选股?|持仓)(?:里|中)?/u;
const LIST_SCOPE_KEYWORD_PATTERN = /(?:我的?)?(?:股票)?(?:清单|关注列表|列表|自选股?|持仓)(?:里|中)?/gu;
const HAS_LIST_SCOPE_KEYWORD_PATTERN = /(?:我的?)?(?:股票)?(?:清单|关注列表|列表|自选股?|持仓)/u;
const WATCHLIST_NOTICE_LOOKUP = /(?:查询一下|查询|查一下|查看|查|看看|今天|今日|昨天|昨日|有哪些|有什么)/u;
const ANNOUNCEMENT_SLASH_PATTERN = /^\/(?:清单)?公告(?:\s+([\s\S]*))?$/u;
const STOCK_SLASH_PATTERN = /^\/股票/u;
const MARKET_DATA_SLASH_USAGE_HINT = '请提供股票代码或名称，例如：`/行情 600519`、`/资金 贵州茅台`、`/大盘` 或 `/大盘 创业板指`。';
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

export function isAnnouncementSlashCommand(text: string): boolean {
  return ANNOUNCEMENT_SLASH_PATTERN.test(text.trim());
}

export { isStockStatusRefreshCommand };

export type AnnouncementSlashParseResult =
  | { kind: 'list_announcements'; goal: string }
  | { kind: 'direct_notice'; goal: string; query: AnnouncementQuery }
  | { kind: 'invalid'; message: string };

export function parseAnnouncementSlashCommand(text: string): AnnouncementSlashParseResult {
  const trimmed = text.trim();
  const match = ANNOUNCEMENT_SLASH_PATTERN.exec(trimmed);
  if (!match) {
    return { kind: 'invalid', message: '未识别公告命令。' };
  }
  const rawArgs = (match[1] ?? '').trim();
  const normalizedArgs = rawArgs.replace(/(?:最近\s*)?(?<!\d)(-?\d+)\s*条/gu, '最近$1条').trim();
  const isExplicitListScope = /^\/清单公告/u.test(trimmed) || HAS_LIST_SCOPE_KEYWORD_PATTERN.test(normalizedArgs);
  const strippedListScope = normalizedArgs
    .replace(LIST_SCOPE_KEYWORD_PATTERN, ' ')
    .replace(/(?<!\d)(?:\d{4}-\d{1,2}-\d{1,2}(?!\d)|(?:\d{4}年)?\d{1,2}月\d{1,2}日?)/gu, ' ')
    .replace(/最近(?:\s*-?\d+\s*条)?|最新|今天|今日|昨天|昨日/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (isExplicitListScope || !normalizedArgs || !strippedListScope) {
    const periodAndDate = normalizedArgs
      .replace(LIST_SCOPE_KEYWORD_PATTERN, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const listGoal = periodAndDate ? `查清单里的 ${periodAndDate} 公告` : '查清单里的公告';
    if (!announcementOptions(listGoal, true)) {
      return { kind: 'invalid', message: '请检查公告日期或条数。' };
    }
    if (isExplicitListScope && strippedListScope) {
      return { kind: 'list_announcements', goal: `查清单里 ${periodAndDate} 的公告` };
    }
    return { kind: 'list_announcements', goal: listGoal };
  }

  const candidateGoal = `查 ${normalizedArgs} 公告`;
  const parsed = parseStockDataRequest(candidateGoal);
  if (parsed?.kind === 'notices' && parsed.targets.length > 0) {
    return { kind: 'direct_notice', goal: candidateGoal, query: parsed };
  }
  return {
    kind: 'invalid',
    message: '请检查公告查询格式，例如：`/公告`（查自选股清单）、`/公告 600519`、`/公告 贵州茅台 5条` 或 `/公告 600519 2026-12-23`。',
  };
}

export type LeaderSlashForward =
  | {
    kind: 'forward';
    targetBotId: 'stock-assistant' | 'news-assistant';
    forceKind: ForcedTaskKind;
    goal: string;
    label: string;
    directNoticeQuery?: AnnouncementQuery;
    fallbackToSelf?: boolean;
  }
  | {
    kind: 'invalid';
    message: string;
  };

export function resolveLeaderSlashForward(text: string): LeaderSlashForward | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return undefined;
  if (isStockCompareCommand(trimmed)) {
    if (!hasStockCompareArgs(trimmed)) {
      return {
        kind: 'invalid',
        message: STOCK_COMPARE_USAGE_HINT,
      };
    }
    return {
      kind: 'forward',
      targetBotId: 'stock-assistant',
      forceKind: 'stock_compare',
      goal: trimmed,
      label: '多股横向对比',
      fallbackToSelf: true,
    };
  }
  if (isStockAnalysisCommand(trimmed)) {
    return {
      kind: 'forward',
      targetBotId: 'stock-assistant',
      forceKind: 'stock_analysis',
      goal: trimmed,
      label: '个股深度分析',
    };
  }
  if (isWatchlistReviewCommand(trimmed)) {
    return {
      kind: 'forward',
      targetBotId: 'stock-assistant',
      forceKind: 'watchlist_review',
      goal: trimmed,
      label: '自选股盘后复盘',
    };
  }
  if (isUsDailyReportCommand(trimmed)) {
    return {
      kind: 'forward',
      targetBotId: 'news-assistant',
      forceKind: 'us_daily_report',
      goal: trimmed,
      label: '美股每日简报',
    };
  }
  if (isAnnouncementSlashCommand(trimmed)) {
    const parsed = parseAnnouncementSlashCommand(trimmed);
    if (parsed.kind === 'invalid') return parsed;
    return {
      kind: 'forward',
      targetBotId: 'news-assistant',
      forceKind: parsed.kind,
      goal: parsed.goal,
      label: parsed.kind === 'list_announcements' ? '清单公告' : '个股公告',
      ...(parsed.kind === 'direct_notice' ? { directNoticeQuery: parsed.query } : {}),
    };
  }
  if (isStockStatusRefreshCommand(trimmed)) {
    return {
      kind: 'forward',
      targetBotId: 'news-assistant',
      forceKind: 'stock_status_refresh',
      goal: trimmed,
      label: '自选股状态刷新',
      fallbackToSelf: true,
    };
  }
  if (isAlertScanCommand(trimmed)) {
    return {
      kind: 'forward',
      targetBotId: 'news-assistant',
      forceKind: 'watchlist_alert',
      goal: trimmed,
      label: '自选股异动预警检测',
      fallbackToSelf: true,
    };
  }
  if (isMarketDataSlashCommand(trimmed)) {
    const parsed = parseStockDataRequest(trimmed);
    if (!parsed || (parsed.kind !== 'board' && !parsed.targets.length)) {
      return {
        kind: 'invalid',
        message: MARKET_DATA_SLASH_USAGE_HINT,
      };
    }
    return {
      kind: 'forward',
      targetBotId: 'news-assistant',
      forceKind: 'stock_lookup',
      goal: trimmed,
      label: parsed.kind === 'index' ? '大盘指数' : parsed.kind === 'flow' ? '资金流向' : '个股行情',
      fallbackToSelf: true,
    };
  }
  return undefined;
}

export function crossBotCommandRedirect(
  botId: string,
  text: string,
  teamLeader = 'ceo-assistant',
): string | undefined {
  if (botId === teamLeader) return undefined;
  const leaderLabel = teamLeader === 'ceo-assistant' ? 'CEO 助理' : teamLeader;
  if (botId !== 'stock-assistant' && isWatchlistReviewCommand(text)) {
    return `自选股盘后复盘由股票助手负责，请向股票助手或 ${leaderLabel} 发送 \`/复盘\`（或“复盘”），也可使用 \`/定时添加 工作日 15:30 复盘\`。`;
  }
  if (botId !== 'news-assistant' && isUsDailyReportCommand(text)) {
    return `美股每日简报由资讯助手负责，请向资讯助手或 ${leaderLabel} 发送 \`/美股日报\`，也可使用 \`/定时添加 美东 工作日 20:00 私聊 美股日报\`。`;
  }
  if (botId !== 'stock-assistant' && isStockCompareCommand(text)) {
    return `多股横向对比分析由股票助手负责，请向股票助手或 ${leaderLabel} 发送 \`/对比 贵州茅台 五粮液\` 或 \`/对比 600519 000858\`。`;
  }
  if (botId !== 'stock-assistant' && isStockAnalysisCommand(text)) {
    return `个股深度分析由股票助手负责，请向股票助手或 ${leaderLabel} 发送 \`/分析 600519\` 或 \`/分析 贵州茅台\`。`;
  }
  if (botId !== 'news-assistant' && isAnnouncementSlashCommand(text)) {
    return `公告查询由资讯助手负责，请向资讯助手或 ${leaderLabel} 发送 \`/公告\` 或 \`/公告 600519\`。`;
  }
  if (botId !== 'news-assistant' && STOCK_SLASH_PATTERN.test(text.trim())) {
    return `个人股票清单管理由资讯助手负责，请向资讯助手或 ${leaderLabel} 发送 \`/股票列表\` 或 \`/股票添加 <代码>\`。`;
  }
  if (botId !== 'news-assistant' && isUsWatchlistCommand(text)) {
    return `自定义美股追踪池由资讯助手负责，请向资讯助手或 ${leaderLabel} 发送 \`/美股池\`、\`/美股池添加 <代码>\` 或 \`/美股池删除 <代码>\`。`;
  }
  if (botId !== 'news-assistant' && isMarketDataSlashCommand(text)) {
    return `A 股行情、资金流向与大盘指数查询由资讯助手负责，请向资讯助手或 ${leaderLabel} 发送 \`/行情 600519\`、\`/资金 贵州茅台\` 或 \`/大盘\`。`;
  }
  if (botId !== 'news-assistant' && isAlertCommand(text)) {
    return `自选股异动预警由资讯助手负责，请向资讯助手或 ${leaderLabel} 发送 \`/预警\`、\`/预警检测\`、\`/预警频率 10分钟\` 或 \`/预警价格 600519 上限 1650\`。`;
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
    case 'watchlist_alert':
      return { goal: '/预警检测', forceKind: 'watchlist_alert' };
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
  directNoticeQuery?: AnnouncementQuery;
  stockData: StockDataClient;
}): Promise<ResolvedTask> {
  const { botId, goal, requesterOpenId, botOwnerOpenId, enforceOwner, forceKind, directNoticeQuery, stockData } = params;
  const news = botId === 'news-assistant';
  if (forceKind === 'stock_analysis') return { kind: 'stock_analysis' };
  if (forceKind === 'stock_compare') return { kind: 'stock_compare' };
  if (forceKind === 'stock_lookup') return { kind: 'stock_lookup' };
  const statusRefresh = forceKind === 'stock_status_refresh' || (news && isStockStatusRefreshCommand(goal));
  if (statusRefresh) {
    if (enforceOwner && (!botOwnerOpenId || requesterOpenId !== botOwnerOpenId)) {
      return { kind: 'rejected', message: '你的 Open ID 尚未配置为股票负责人，无法刷新个人股票清单状态。', summary: '无权限' };
    }
    return { kind: 'stock_status_refresh' };
  }
  const alertScan = forceKind === 'watchlist_alert' || (news && isAlertScanCommand(goal));
  if (alertScan) {
    if (enforceOwner && (!botOwnerOpenId || requesterOpenId !== botOwnerOpenId)) {
      return { kind: 'rejected', message: '你的 Open ID 尚未配置为股票负责人，无法执行自选股异动预警检测。', summary: '无权限' };
    }
    return { kind: 'watchlist_alert' };
  }
  if (forceKind === 'direct_notice') {
    const resolvedDirect = directNoticeQuery ?? parseStockDataRequest(goal);
    if (resolvedDirect?.kind === 'notices' && resolvedDirect.targets.length) {
      return { kind: 'direct_notice', query: resolvedDirect };
    }
  }
  const slashAnnouncement = news && !forceKind && isAnnouncementSlashCommand(goal)
    ? parseAnnouncementSlashCommand(goal)
    : undefined;
  if (slashAnnouncement?.kind === 'invalid') {
    return { kind: 'rejected', message: slashAnnouncement.message, summary: slashAnnouncement.message };
  }
  if (slashAnnouncement?.kind === 'direct_notice') {
    return { kind: 'direct_notice', query: slashAnnouncement.query, normalizedGoal: slashAnnouncement.goal };
  }
  const effectiveGoal = slashAnnouncement?.kind === 'list_announcements' ? slashAnnouncement.goal : goal;
  const forceListNotice = forceKind === 'list_announcements' || slashAnnouncement?.kind === 'list_announcements';
  const forceWatchlistReview = forceKind === 'watchlist_review';
  const forceUsDailyReport = forceKind === 'us_daily_report';

  const dataQuery = parseStockDataRequest(effectiveGoal);
  const usDailyReport = forceUsDailyReport || (news && isUsDailyReportRequest(effectiveGoal));
  const stockLookup = !forceListNotice && !usDailyReport && news && dataQuery && dataQuery.kind !== 'notices';
  const directNotice = !forceListNotice && !usDailyReport && news && dataQuery?.kind === 'notices'
    && (!botOwnerOpenId || !/清单|列表/.test(effectiveGoal))
    ? dataQuery
    : undefined;
  const listNotice = forceListNotice
    || (!usDailyReport && news && !stockLookup && !directNotice && isWatchlistNoticeScope(effectiveGoal) && !!botOwnerOpenId);
  const watchlistReview = forceWatchlistReview
    || (botId === 'stock-assistant' && !listNotice && !usDailyReport && isWatchlistReviewRequest(effectiveGoal));

  if (news && !forceKind && isMarketDataSlashCommand(effectiveGoal) && (!dataQuery || (dataQuery.kind !== 'board' && !dataQuery.targets.length))) {
    return { kind: 'rejected', message: MARKET_DATA_SLASH_USAGE_HINT, summary: '请提供股票代码或名称' };
  }
  if (news && !usDailyReport && !dataQuery && !listNotice && effectiveGoal.includes('公告') && isStockDataRequest(effectiveGoal)) {
    const hint = announcementOptions(effectiveGoal) ? '请提供股票代码或名称后再查询公告。' : '请检查公告日期或条数。';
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
      ...(effectiveGoal !== goal ? { normalizedGoal: effectiveGoal } : {}),
    };
  }
  if (watchlistReview) return { kind: 'watchlist_review' };

  if (botId === 'stock-assistant') {
    if (isStockCompareCommand(goal)) {
      if (!hasStockCompareArgs(goal)) {
        return { kind: 'rejected', message: STOCK_COMPARE_USAGE_HINT, summary: '请提供 2 至 4 只股票' };
      }
      return { kind: 'stock_compare' };
    }
    if (hasNaturalStockCompareIntent(goal)) {
      const directory = stockData.listStocks
        ? await stockData.listStocks(AbortSignal.timeout(3_000)).catch(() => undefined)
        : undefined;
      if (directory?.length) {
        const resolved = resolveCompareStocksFromText(goal, directory);
        if (resolved.kind === 'resolved') {
          return { kind: 'stock_compare', preResolvedStocks: resolved.stocks };
        }
      } else {
        const validCodes = [...new Set(
          [...goal.matchAll(/(?<!\d)\d{6}(?!\d)/g)]
            .map(match => match[0])
            .filter(code => A_SHARE_CODE_PATTERN.test(code)),
        )];
        if (validCodes.length >= 2 && validCodes.length <= 4) {
          return { kind: 'stock_compare', preResolvedStocks: validCodes.map(code => ({ code, name: code })) };
        }
      }
    }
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
        initialDetail: '正在通过 AKTools 拉取美股指数、板块与重点个股收盘行情，随后联网检索 10 件大事与板块个股驱动，完成后将归档并推送简报。',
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
    case 'stock_compare':
      return {
        initialDetail: '正在并发拉取多只标的的估值、财务、量价与主力资金数据...',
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
    case 'stock_status_refresh':
      return {
        initialDetail: '正在并发拉取自选股近期公告并更新事件状态…',
        fallbackOnCardError: true,
        allowCard: true,
        sendTextAckWhenNoCard: false,
      };
    case 'watchlist_alert':
      return {
        initialDetail: scheduled ? '正在执行盘中异动检测…' : '正在拉取自选股实时行情与公告，检测条件异动…',
        fallbackOnCardError: true,
        allowCard: !scheduled,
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
