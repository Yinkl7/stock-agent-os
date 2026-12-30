import {
  collectAnnouncements,
  runWatchlistAnnouncements,
  summarizeAnnouncement,
  type AnnouncementCollectionResult,
} from '../announcements/index.js';
import { announcementOptions, parseStockDataRequest } from '../market/stock-data.js';
import type { AkQuery, AkResult, Stock } from '../market/types.js';
import { renderNews, type SearchReport } from '../news.js';
import { buildPrompt, type EvidenceItem, type MemberExecutionResult } from '../protocol.js';
import { isWatchlistNoticeScope, sanitizeNoticeQuery, stripAnalysisWrappers } from '../task-router.js';
import { formatShanghaiDate } from '../utils/date.js';
import {
  buildPayload,
  clipSummary,
  extractValidStockCodes,
  formatBeijingTime,
  mergeQuickAddStocks,
  nextTempId,
  uniqueStrings,
  type MemberExecutionInput,
} from './shared.js';

const DATA_DOMAIN_HINT = /财报|年报|季报|半年报|中报|利润表|资产负债表|现金流量表|现金流|营业收入|营收|归母净利润|净利润|基本每股收益|每股净资产|加权净资产收益率|板块|成分股|所属行业|属于哪个|行业板块/u;
const NEWS_DOMAIN_HINT = /新闻|资讯|政策|动态|行业概况|公司简介|行业背景|主营业务|最新消息|近期动态|海外|美股|联网|搜索/u;

export function buildCleanDataSubQuery(text: string): string {
  const cleaned = stripAnalysisWrappers(text)
    .replace(/(?:(?:以及|和|与|及|还有|加上|配合)\s*)?(?:近期|最近|最新|昨天|昨日|今天|今日)?(?:的)?公告(?:\s*(?:和|与|及|以及|情况|消息))*/gu, ' ')
    .replace(/(?:(?:以及|和|与|及|还有|加上|配合)\s*)?(?:近期|最近|最新)?(?:行业)?(?:新闻|资讯|动态|政策|背景)(?:\s*(?:和|与|及|以及|情况))*/gu, ' ')
    .replace(/[，,、。；;]+/gu, ' ')
    .replace(/(?:查询一下|查询|查一下|查看|查|获取|列出)/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const needsReportKeyword = /(?:年报|季报|半年报|中报)/u.test(cleaned)
    && !/财报|利润表|资产负债表|现金流|营业收入|营收|净利润|每股收益|净资产|净资产收益率/u.test(cleaned);
  return `查 ${cleaned}${needsReportKeyword ? ' 财报' : ''}`;
}

export function buildCleanNoticeSubQuery(text: string): string {
  return sanitizeNoticeQuery(text);
}

function resolveDataSubQuery(input: MemberExecutionInput): string {
  for (const candidate of [input.goal, input.taskText, `${input.goal} ${input.taskText}`]) {
    const clean = buildCleanDataSubQuery(candidate);
    if (!clean) continue;
    const parsed = parseStockDataRequest(clean);
    if (parsed && parsed.kind !== 'notices' && (parsed.kind === 'board' || parsed.targets.length > 0)) {
      return clean;
    }
  }
  return buildCleanDataSubQuery(`${input.goal} ${input.taskText}`);
}

function resolveNoticeContext(input: MemberExecutionInput): { combinedGoal: string; subGoal: string } {
  for (const candidate of [input.goal, input.taskText, `${input.goal} ${input.taskText}`.trim()]) {
    if (!candidate.trim()) continue;
    if (isWatchlistNoticeScope(candidate)) {
      return { combinedGoal: candidate, subGoal: buildCleanNoticeSubQuery(candidate) };
    }
    const clean = buildCleanNoticeSubQuery(candidate);
    const parsed = clean ? parseStockDataRequest(clean) : undefined;
    if ((parsed?.kind === 'notices' && parsed.targets.length > 0) || (candidate.includes('公告') && extractValidStockCodes(candidate).length > 0)) {
      return { combinedGoal: candidate, subGoal: clean };
    }
  }
  const combinedGoal = `${input.goal} ${input.taskText}`.trim();
  return { combinedGoal, subGoal: buildCleanNoticeSubQuery(combinedGoal) };
}

function formatSingleAkResult(result: AkResult): string {
  const lines: string[] = [];
  if (result.code) lines.push(`代码：${result.code}`);
  if (result.name) lines.push(`名称：${result.name}`);
  if (result.sources.length) lines.push(`来源：${result.sources.join('、')}`);
  lines.push(`查询时间：${result.fetchedAt}`);
  if (result.unavailableFields?.length) lines.push(`缺失字段：${result.unavailableFields.join('、')}`);
  if (result.rows.length) {
    lines.push(`数据：${result.rows.map(row => JSON.stringify(row)).join('\n')}`);
  }
  return clipSummary(lines.join('\n'));
}

function dataTopicTitle(query: AkQuery, result: AkResult, fallbackDate: string): string {
  const targetLabel = [result.code, result.name].filter(Boolean).join(' ') || result.target;
  const reportDates = [...new Set(result.rows.map(row => row.REPORT_DATE).filter((v): v is string => typeof v === 'string' && v.length > 0))];
  const dateLabel = reportDates.join('/') || (query.kind === 'report' ? query.period : undefined) || fallbackDate;
  switch (query.kind) {
    case 'report': {
      const sheetName = { profit: '利润表', balance: '资产负债表', cashflow: '现金流量表', metrics: '财务指标' }[query.sheet];
      return `${targetLabel} ${dateLabel} ${sheetName}`;
    }
    case 'industry':
      return `${targetLabel} 所属行业（${fallbackDate}）`;
    case 'board':
      return `${result.target} 板块${query.view === 'members' ? '成分股' : '概况'}（${fallbackDate}）`;
    case 'quote':
      return `${targetLabel} 行情数据（${dateLabel}）`;
    case 'flow':
      return `${targetLabel} 资金流向（${dateLabel}）`;
    case 'notices':
      return `${targetLabel} 公告候选（${fallbackDate}）`;
  }
}

async function runWebSearchCapability(input: MemberExecutionInput, existingItems: EvidenceItem[] = input.evidence.items): Promise<MemberExecutionResult> {
  if (input.targetBot.defaultCli !== 'claude') {
    return {
      status: 'failed',
      text: '资讯助手不可用，请检查是否启用及 Claude 配置。',
      evidenceItems: [],
      gaps: ['资讯助手未配置 Claude CLI，无法执行联网检索'],
      degradedReason: 'news_cli_unavailable',
    };
  }
  input.onProgress?.('资讯助手正在联网查证公开资料…');
  const payload = buildPayload(input, existingItems);
  const prompt = buildPrompt(input.targetBot, false, input.bots, input.goal, [], 0, input.now, payload);
  const response = await input.runAi(input.targetBot, prompt, input.signal, input.now, input.goal, { mode: 'news_search' });
  input.signal.throwIfAborted();
  if (response.action !== 'reply') {
    return {
      status: 'failed',
      text: '成员禁止派发任务，任务处理失败。',
      evidenceItems: [],
      gaps: ['资讯助手返回了非法的派发动作'],
      degradedReason: 'invalid_member_action',
    };
  }
  const search = response.search;
  if (!search) {
    return {
      status: 'failed',
      text: '资讯助手未返回可核实的检索证据，无法核实本次资讯。',
      evidenceItems: [],
      gaps: ['未返回可核实的联网检索证据'],
      degradedReason: 'missing_search_evidence',
    };
  }

  const evidenceItems: EvidenceItem[] = [];
  for (const source of search.sources) {
    evidenceItems.push({
      id: nextTempId('S', existingItems, evidenceItems),
      kind: 'web_search',
      title: source.title,
      summary: clipSummary(source.summary),
      url: source.url,
      publishedAt: source.publishedAt === '未知' ? undefined : source.publishedAt,
      fetchedAt: search.searchedAt || formatBeijingTime(input.now),
      sourceLabel: '联网公开检索',
    });
  }

  const gaps = [...(search.gap ? [search.gap] : [])];
  if (search.supplement.length) {
    gaps.push(`另有 ${search.supplement.length} 条补充资料因发布时间无法确认未计入可引用证据。`);
  }
  const uniqueGaps = uniqueStrings(gaps);
  const rendered = renderNews(search);

  if (search.status === 'failed' || search.status === 'missing' || search.status === 'unverified') {
    return {
      status: 'failed',
      text: rendered || '联网检索失败或结果未能核实。',
      search,
      evidenceItems: [],
      gaps: uniqueGaps.length ? uniqueGaps : ['联网检索未通过可信校验'],
      degradedReason: `search_${search.status}`,
    };
  }
  if (search.status === 'empty' || !evidenceItems.length) {
    return {
      status: 'empty',
      text: rendered || '本次检索未找到匹配资料，无法据此判断事件是否发生。',
      search,
      evidenceItems: [],
      gaps: uniqueGaps,
    };
  }
  return {
    status: search.status === 'partial' || uniqueGaps.length > 0 ? 'partial' : 'success',
    text: rendered,
    search,
    evidenceItems,
    gaps: uniqueGaps,
    ...(search.status === 'partial' ? { degradedReason: 'search_partial' } : {}),
  };
}

async function runAShareDataCapability(
  input: MemberExecutionInput,
  subGoal: string,
  existingItems: EvidenceItem[] = input.evidence.items,
): Promise<MemberExecutionResult> {
  input.onProgress?.('资讯助手正在查询 AKTools 结构化数据…');
  const query = parseStockDataRequest(subGoal);
  if (!query || query.kind === 'notices' || (query.kind !== 'board' && !query.targets.length)) {
    return {
      status: 'failed',
      text: '未从请求中解析出可查询的 A 股财报、板块或行业条件。',
      evidenceItems: [],
      gaps: ['未能解析有效的 A 股结构化数据查询条件'],
      degradedReason: 'unparsed_data_query',
    };
  }

  let results: AkResult[];
  try {
    results = await input.stockData.query(query, input.signal);
  } catch (error) {
    input.signal.throwIfAborted();
    return {
      status: 'failed',
      text: 'AKTools 数据查询失败，请检查本地 AKTools 服务或稍后重试。',
      evidenceItems: [],
      gaps: [`AKTools 数据查询异常（${error instanceof Error ? error.name : 'unknown'}）`],
      degradedReason: 'aktools_error',
    };
  }

  const fetchedAt = formatBeijingTime(input.now);
  const dateLabel = formatShanghaiDate(input.now);
  const evidenceItems: EvidenceItem[] = [];
  const gaps: string[] = [];
  const resolvedStocks: Stock[] = [];
  let emptyCount = 0;
  let errorCount = 0;

  for (const result of results) {
    const label = [result.code, result.name].filter(Boolean).join(' ') || result.target;
    if (result.status === 'success' || result.status === 'truncated') {
      const code = result.code?.trim();
      const rowName = typeof result.rows[0]?.股票简称 === 'string'
        ? result.rows[0].股票简称.trim()
        : typeof result.rows[0]?.名称 === 'string' ? result.rows[0].名称.trim() : '';
      const name = result.name?.trim() || rowName;
      if (code && /^\d{6}$/.test(code) && query.kind !== 'board') {
        resolvedStocks.push({ code, name });
      }
      if (result.status === 'truncated') {
        gaps.push(`${label} 数据返回已截断，仅保留接口返回前序记录。`);
      }
      if (result.unavailableFields?.length) {
        gaps.push(`${label} 部分字段缺失：${result.unavailableFields.join('、')}`);
      }
      evidenceItems.push({
        id: nextTempId('D', existingItems, evidenceItems),
        kind: 'aktools_data',
        ...(code && /^\d{6}$/.test(code) ? { code } : {}),
        title: dataTopicTitle(query, result, dateLabel),
        summary: formatSingleAkResult(result),
        fetchedAt,
        sourceLabel: 'AKTools',
      });
      continue;
    }

    if (result.status === 'empty') {
      emptyCount++;
      gaps.push(`${label} 未查到匹配的公开结构化数据。`);
    } else if (result.status === 'ambiguous') {
      errorCount++;
      gaps.push(`${label} 匹配到多只股票，未能唯一确定。`);
    } else if (result.status === 'unmatched') {
      errorCount++;
      gaps.push(`${label} 未匹配到有效的 A 股标的。`);
    } else {
      errorCount++;
      gaps.push(`${label} 数据查询失败（${result.reason ?? result.status}${result.httpStatus ? ` HTTP ${result.httpStatus}` : ''}）。`);
    }
  }

  const uniqueGaps = uniqueStrings(gaps);
  const quickAddStocks = mergeQuickAddStocks(resolvedStocks);
  const summaryText = evidenceItems.map(item => `【${item.id}】${item.title}\n${item.summary}`).join('\n\n')
    || (uniqueGaps.length ? uniqueGaps.join('\n') : '未查到匹配的 AKTools 数据。');

  if (!evidenceItems.length) {
    if (errorCount > 0 || results.length === 0) {
      return {
        status: 'failed',
        text: summaryText,
        evidenceItems: [],
        gaps: uniqueGaps.length ? uniqueGaps : ['AKTools 数据查询未返回可用记录'],
        degradedReason: 'aktools_no_valid_results',
      };
    }
    return {
      status: 'empty',
      text: summaryText,
      evidenceItems: [],
      gaps: uniqueGaps,
    };
  }

  const hasPartial = uniqueGaps.length > 0 || emptyCount > 0 || errorCount > 0;
  return {
    status: hasPartial ? 'partial' : 'success',
    text: summaryText,
    evidenceItems,
    gaps: uniqueGaps,
    ...(hasPartial ? { degradedReason: 'a_share_data_partial' } : {}),
    ...(quickAddStocks ? { quickAddStocks } : {}),
  };
}

async function runAShareNoticesCapability(
  input: MemberExecutionInput,
  combinedGoal: string,
  subGoal: string,
  existingItems: EvidenceItem[] = input.evidence.items,
): Promise<MemberExecutionResult> {
  const watchlistScope = isWatchlistNoticeScope(input.goal) || isWatchlistNoticeScope(combinedGoal);
  if (watchlistScope && input.enforceOwner && (!input.botOwnerOpenId || input.requesterOpenId !== input.botOwnerOpenId)) {
    return {
      status: 'failed',
      text: '你的 Open ID 尚未配置为股票负责人，无法查询个人股票清单公告。',
      evidenceItems: [],
      gaps: ['非负责人无权查询个人股票清单公告'],
      degradedReason: 'unauthorized',
    };
  }

  input.onProgress?.('资讯助手正在检索并核对公司公告原文…');
  const summarize = (article: Parameters<typeof summarizeAnnouncement>[1]) => summarizeAnnouncement(
    input.targetBot,
    article,
    input.goal,
    input.runAi,
    input.signal,
  );
  const fetchedAt = formatBeijingTime(input.now);
  let collected: AnnouncementCollectionResult | undefined;

  if (watchlistScope) {
    const watchlistText = await runWatchlistAnnouncements(
      subGoal,
      input.stockStore,
      async (query, list) => {
        collected = await collectAnnouncements(
          query,
          input.stockData,
          input.announcementReader,
          summarize,
          input.signal,
          input.onProgress,
          input.announcementConcurrency,
          list,
        );
        return collected.renderedText;
      },
    );
    input.signal.throwIfAborted();
    if (!collected) {
      const empty = watchlistText.includes('股票清单为空');
      return {
        status: empty ? 'empty' : 'failed',
        text: watchlistText,
        evidenceItems: [],
        gaps: empty ? [] : [watchlistText],
        ...(empty ? {} : { degradedReason: 'watchlist_notice_unavailable' }),
      };
    }
  } else {
    let query = parseStockDataRequest(subGoal);
    if (!query || query.kind !== 'notices') {
      if (/最近\s*-?0\s*条|最近\s*-\d+\s*条/u.test(subGoal) || /最近\s*-?0\s*条|最近\s*-\d+\s*条/u.test(input.goal)) {
        return {
          status: 'failed',
          text: '请检查公告日期或条数。',
          evidenceItems: [],
          gaps: ['公告查询条数无效'],
          degradedReason: 'invalid_notice_options',
        };
      }
      const codes = extractValidStockCodes(subGoal);
      const opts = announcementOptions(subGoal) ?? announcementOptions(input.goal);
      const explicitLimitMatch = /最近\s*([1-9]\d*)\s*条/u.exec(subGoal) ?? /最近\s*([1-9]\d*)\s*条/u.exec(input.goal);
      const fallbackLimit = explicitLimitMatch ? Math.min(10, Number(explicitLimitMatch[1])) : undefined;
      if (codes.length) {
        query = opts
          ? {
            kind: 'notices',
            targets: codes,
            ...(opts.range ? { range: opts.range } : { limit: opts.limit ?? fallbackLimit ?? 10 }),
          }
          : { kind: 'notices', targets: codes, limit: fallbackLimit ?? 10 };
      }
    }
    if (!query || query.kind !== 'notices' || !query.targets.length) {
      return {
        status: 'failed',
        text: '请提供股票代码或名称后再查询公告。',
        evidenceItems: [],
        gaps: ['缺少公告查询标的'],
        degradedReason: 'missing_notice_target',
      };
    }
    try {
      collected = await collectAnnouncements(
        query,
        input.stockData,
        input.announcementReader,
        summarize,
        input.signal,
        input.onProgress,
        input.announcementConcurrency,
      );
    } catch (error) {
      input.signal.throwIfAborted();
      return {
        status: 'failed',
        text: '公告查询失败，请检查 AKTools 服务或稍后重试。',
        evidenceItems: [],
        gaps: [`公告查询异常（${error instanceof Error ? error.name : 'unknown'}）`],
        degradedReason: 'notice_query_error',
      };
    }
  }

  const summarized = collected.items
    .filter(item => item.status === 'summarized' && item.article && item.summary)
    .sort((a, b) =>
      (b.article!.date || '').localeCompare(a.article!.date || '')
      || a.stockCode.localeCompare(b.stockCode)
      || a.candidateIndex - b.candidateIndex);

  const gaps: string[] = [];
  for (const issue of collected.stockIssues) {
    gaps.push(issue.reason);
  }
  for (const item of collected.items) {
    if (item.status !== 'summarized' && item.failureReason) {
      gaps.push(item.failureReason);
    }
  }
  if (collected.truncated) {
    gaps.push('符合条件的公告较多，已按数量上限截取最新公告。');
  }
  if (collected.timedOut) {
    gaps.push('公告核实过程超时，仅保留已完成核实与摘要的条目。');
  }
  if (collected.authenticationFailed) {
    gaps.push('Claude 认证失败，部分公告未完成正文摘要。');
  }

  let hasEastmoneyReprint = false;
  const evidenceItems: EvidenceItem[] = [];
  for (const item of summarized) {
    const article = item.article!;
    const eastmoney = article.source === 'eastmoney';
    if (eastmoney) hasEastmoneyReprint = true;
    const code = article.code || item.stockCode;
    evidenceItems.push({
      id: nextTempId('N', existingItems, evidenceItems),
      kind: 'announcement',
      ...(code && /^\d{6}$/.test(code) ? { code } : {}),
      title: article.title,
      summary: clipSummary(`${article.code} ${article.name}：${item.summary}`),
      ...(eastmoney ? {} : { url: article.url }),
      ...(article.date ? { publishedAt: article.date } : {}),
      fetchedAt,
      sourceLabel: eastmoney ? '东方财富转载（待官方核实）' : '交易所官方原文',
    });
  }

  if (hasEastmoneyReprint) {
    gaps.push('部分公告基于东方财富转载 PDF 提取，未经交易所官方 PDF 核实，按规定不展示外部链接。');
  }
  const uniqueGaps = uniqueStrings(gaps);
  const quickAddStocks = mergeQuickAddStocks(collected.resolvedStocks);

  if (!evidenceItems.length) {
    const hasFailures = collected.stockIssues.some(issue => issue.kind !== 'empty')
      || collected.items.length > 0
      || collected.authenticationFailed
      || collected.timedOut;
    return {
      status: hasFailures ? 'failed' : 'empty',
      text: collected.renderedText,
      evidenceItems: [],
      gaps: uniqueGaps,
      ...(hasFailures ? { degradedReason: 'notices_unavailable' } : {}),
      ...(quickAddStocks ? { quickAddStocks } : {}),
    };
  }

  return {
    status: uniqueGaps.length ? 'partial' : 'success',
    text: collected.renderedText,
    evidenceItems,
    gaps: uniqueGaps,
    ...(uniqueGaps.length ? { degradedReason: 'notices_partial' } : {}),
    ...(quickAddStocks ? { quickAddStocks } : {}),
  };
}

async function runNewsAutoCapability(input: MemberExecutionInput): Promise<MemberExecutionResult> {
  const combined = `${input.goal} ${input.taskText}`.trim();
  const cleanDataQuery = resolveDataSubQuery(input);
  const parsedData = cleanDataQuery ? parseStockDataRequest(cleanDataQuery) : undefined;
  const runData = DATA_DOMAIN_HINT.test(combined) && parsedData && parsedData.kind !== 'notices';

  const noticeText = input.goal.includes('公告') ? input.goal : combined;
  const cleanNoticeQuery = buildCleanNoticeSubQuery(noticeText);
  const parsedNotices = /公告/u.test(combined) && cleanNoticeQuery ? parseStockDataRequest(cleanNoticeQuery) : undefined;
  const hasDirectNoticeCodes = /公告/u.test(combined) && extractValidStockCodes(noticeText).length > 0;
  const watchlistNotices = isWatchlistNoticeScope(input.goal)
    || (input.taskText.includes('清单') && /公告/u.test(combined));
  const runNotices = watchlistNotices
    || (parsedNotices?.kind === 'notices' && parsedNotices.targets.length > 0)
    || hasDirectNoticeCodes;

  const explicitNews = NEWS_DOMAIN_HINT.test(input.goal);
  const runSearch = explicitNews || (!runData && !runNotices);

  const accumulatedItems: EvidenceItem[] = [...input.evidence.items];
  const addedItems: EvidenceItem[] = [];
  const allGaps: string[] = [];
  const texts: string[] = [];
  const quickAddGroups: Array<readonly Stock[] | undefined> = [];
  let searchReport: SearchReport | undefined;
  let failureCount = 0;
  let nonSuccessCount = 0;

  if (!runData && !runNotices && parsedData === undefined && DATA_DOMAIN_HINT.test(combined)) {
    allGaps.push('部分结构化数据条件未能自动解析，已转由联网检索补充公开信息。');
  }

  const mergeStep = (step: MemberExecutionResult) => {
    if (step.status === 'failed') failureCount++;
    if (step.status !== 'success') nonSuccessCount++;
    addedItems.push(...step.evidenceItems);
    accumulatedItems.push(...step.evidenceItems);
    allGaps.push(...step.gaps);
    if (step.text) texts.push(step.text);
    if (step.search) searchReport = step.search;
    if (step.quickAddStocks) quickAddGroups.push(step.quickAddStocks);
  };

  if (runData) {
    mergeStep(await runAShareDataCapability(input, cleanDataQuery, accumulatedItems));
  }
  if (runNotices) {
    mergeStep(await runAShareNoticesCapability(input, noticeText, cleanNoticeQuery, accumulatedItems));
  }
  if (runSearch) {
    mergeStep(await runWebSearchCapability(input, accumulatedItems));
  }

  const uniqueGaps = uniqueStrings(allGaps);
  const quickAddStocks = mergeQuickAddStocks(...quickAddGroups);
  if (addedItems.length > 0) {
    const partial = nonSuccessCount > 0 || uniqueGaps.length > 0;
    return {
      status: partial ? 'partial' : 'success',
      text: texts.join('\n\n---\n\n'),
      ...(searchReport ? { search: searchReport } : {}),
      evidenceItems: addedItems,
      gaps: uniqueGaps,
      ...(partial ? { degradedReason: 'multi_domain_partial' } : {}),
      ...(quickAddStocks ? { quickAddStocks } : {}),
    };
  }

  if (failureCount > 0) {
    return {
      status: 'failed',
      text: texts.join('\n\n') || '未获取到有效数据或公开资料。',
      ...(searchReport ? { search: searchReport } : {}),
      evidenceItems: [],
      gaps: uniqueGaps.length ? uniqueGaps : ['未获取到有效资料'],
      degradedReason: 'multi_domain_failed',
      ...(quickAddStocks ? { quickAddStocks } : {}),
    };
  }

  return {
    status: 'empty',
    text: texts.join('\n\n') || '未找到匹配的公开资料、公告或结构化数据。',
    ...(searchReport ? { search: searchReport } : {}),
    evidenceItems: [],
    gaps: uniqueGaps,
  };
}

export async function executeNewsCapability(input: MemberExecutionInput): Promise<MemberExecutionResult> {
  switch (input.capability) {
    case 'auto':
      return runNewsAutoCapability(input);
    case 'web_search':
      return runWebSearchCapability(input);
    case 'a_share_data':
      return runAShareDataCapability(input, resolveDataSubQuery(input));
    case 'a_share_notices': {
      const { combinedGoal, subGoal } = resolveNoticeContext(input);
      return runAShareNoticesCapability(input, combinedGoal, subGoal);
    }
    default:
      return {
        status: 'failed',
        text: `资讯助手不支持能力 ${input.capability}`,
        evidenceItems: [],
        gaps: [`资讯助手不支持能力 ${input.capability}`],
        degradedReason: 'unsupported_capability',
      };
  }
}
