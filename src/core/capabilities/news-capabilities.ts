import { parseStockDataRequest } from '../market/stock-data.js';
import type { Stock } from '../market/types.js';
import type { SearchReport } from '../news.js';
import type { EvidenceItem, MemberExecutionResult } from '../protocol.js';
import { isWatchlistNoticeScope } from '../task-router.js';
import {
  buildCleanDataSubQuery,
  DATA_DOMAIN_HINT,
  resolveDataSubQuery,
  runAShareDataCapability,
} from './news-a-share-data.js';
import {
  buildCleanNoticeSubQuery,
  resolveNoticeContext,
  runAShareNoticesCapability,
} from './news-a-share-notices.js';
import { runWebSearchCapability } from './news-web-search.js';
import {
  extractValidStockCodes,
  mergeQuickAddStocks,
  uniqueStrings,
  type MemberExecutionInput,
} from './shared.js';

export { buildCleanDataSubQuery, buildCleanNoticeSubQuery };

const NEWS_DOMAIN_HINT = /新闻|资讯|政策|动态|行业概况|公司简介|行业背景|主营业务|最新消息|近期动态|海外|美股|联网|搜索/u;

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
