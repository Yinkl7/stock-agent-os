import { parseStockDataRequest, queryWithFlowFallback } from '../market/stock-data.js';
import type { AkQuery, AkResult, Stock } from '../market/types.js';
import type { EvidenceItem, MemberExecutionResult } from '../protocol.js';
import { stripAnalysisWrappers } from '../task-router.js';
import { formatShanghaiDate } from '../utils/date.js';
import {
  clipSummary,
  formatBeijingTime,
  mergeQuickAddStocks,
  nextTempId,
  uniqueStrings,
  type MemberExecutionInput,
} from './shared.js';

export const DATA_DOMAIN_HINT = /财报|年报|季报|半年报|中报|利润表|资产负债表|现金流量表|现金流|营业收入|营收|归母净利润|净利润|基本每股收益|每股净资产|加权净资产收益率|板块|成分股|所属行业|属于哪个|行业板块|行情|股价|最新价|现价|收盘价|涨跌幅|成交额|成交量|换手率|[Kk]\s*线|日线|区间涨跌|资金流向|资金流|主力资金|主力净流入|大盘|上证指数|深证成指|创业板指|科创50|沪深300|中证500|中证1000|北证50/u;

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

export function resolveDataSubQuery(input: MemberExecutionInput): string {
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
    case 'index':
      return `${targetLabel} 指数行情（${dateLabel}）`;
    case 'notices':
      return `${targetLabel} 公告候选（${fallbackDate}）`;
  }
}

export async function runAShareDataCapability(
  input: MemberExecutionInput,
  subGoal: string,
  existingItems: EvidenceItem[] = input.evidence.items,
): Promise<MemberExecutionResult> {
  input.onProgress?.('资讯助手正在查询 AKTools 结构化数据…');
  const query = parseStockDataRequest(subGoal);
  if (!query || query.kind === 'notices' || (query.kind !== 'board' && !query.targets.length)) {
    return {
      status: 'failed',
      text: '未从请求中解析出可查询的 A 股行情、资金、指数、财报、板块或行业条件。',
      evidenceItems: [],
      gaps: ['未能解析有效的 A 股结构化数据查询条件'],
      degradedReason: 'unparsed_data_query',
    };
  }

  let results: AkResult[];
  try {
    results = await queryWithFlowFallback(query, input.stockData, input.signal, input.now);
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
      if (code && /^\d{6}$/.test(code) && query.kind !== 'board' && query.kind !== 'index') {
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
