import {
  collectAnnouncements,
  runWatchlistAnnouncements,
  summarizeAnnouncement,
  type AnnouncementCollectionResult,
} from '../announcements/index.js';
import { announcementOptions, parseStockDataRequest } from '../market/stock-data.js';
import type { Notice } from '../market/types.js';
import type { EvidenceItem, MemberExecutionResult } from '../protocol.js';
import { recordWatchlistEventsFromNotices } from '../stocks/status-refresh.js';
import { isWatchlistNoticeScope, sanitizeNoticeQuery } from '../task-router.js';
import {
  clipSummary,
  extractValidStockCodes,
  formatBeijingTime,
  mergeQuickAddStocks,
  nextTempId,
  uniqueStrings,
  type MemberExecutionInput,
} from './shared.js';

export function buildCleanNoticeSubQuery(text: string): string {
  return sanitizeNoticeQuery(text);
}

export function resolveNoticeContext(input: MemberExecutionInput): { combinedGoal: string; subGoal: string } {
  for (const candidate of [input.goal, input.taskText, `${input.goal} ${input.taskText}`.trim()]) {
    if (!candidate.trim()) continue;
    if (isWatchlistNoticeScope(candidate)) {
      return { combinedGoal: candidate, subGoal: buildCleanNoticeSubQuery(candidate) };
    }
    const clean = buildCleanNoticeSubQuery(candidate);
    const parsed = clean ? parseStockDataRequest(clean) : undefined;
    const codesInClean = clean ? extractValidStockCodes(clean) : [];
    if ((parsed?.kind === 'notices' && parsed.targets.length > 0) || (candidate.includes('公告') && codesInClean.length > 0)) {
      return { combinedGoal: candidate, subGoal: clean };
    }
  }
  const combinedGoal = `${input.goal} ${input.taskText}`.trim();
  return { combinedGoal, subGoal: buildCleanNoticeSubQuery(combinedGoal) || combinedGoal };
}

export async function runAShareNoticesCapability(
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
  const observedNotices = new Map<string, Notice[]>();
  const observeNotices = (code: string, notices: Notice[]) => {
    const existing = observedNotices.get(code) ?? [];
    observedNotices.set(code, [...existing, ...notices]);
  };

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
          undefined,
          observeNotices,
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
      const subGoalCodes = extractValidStockCodes(subGoal);
      const codes = subGoalCodes.length ? subGoalCodes : extractValidStockCodes(combinedGoal);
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
        undefined,
        undefined,
        observeNotices,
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
  const canWriteWatchlist = !input.enforceOwner
    || Boolean(input.botOwnerOpenId && input.requesterOpenId === input.botOwnerOpenId);
  if (canWriteWatchlist) {
    await recordWatchlistEventsFromNotices(input.stockStore, observedNotices, input.now);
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
