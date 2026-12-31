import type { AkResult, Notice, Stock, StockDataClient } from '../market/types.js';
import { selectNotices } from './candidates.js';
import { stockChoices } from '../market/stock-data.js';
import type { AnnouncementReaderPort, AnnouncementReadResult } from './reader.js';
import { AnnouncementReadError, type AnnouncementArticle, type AnnouncementQuery } from './types.js';
import { articleEntry, candidateFailure, invalidNotice, progressCounts, queryHeader, unreadableNotice } from './render.js';

export type AnnouncementSummarizer = (article: AnnouncementArticle) => Promise<string>;

export interface StructuredAnnouncementItem {
  stockCode: string;
  stockName: string;
  candidateIndex: number;
  status: 'summarized' | 'read_failed' | 'summary_failed' | 'invalid';
  article?: AnnouncementArticle;
  summary?: string;
  failureReason?: string;
}

export interface AnnouncementStockIssue {
  target: string;
  label: string;
  kind: 'ambiguous' | 'unmatched' | 'empty' | 'failed';
  reason: string;
}

export interface AnnouncementCollectionResult {
  renderedText: string;
  items: StructuredAnnouncementItem[];
  resolvedStocks: Stock[];
  stockIssues: AnnouncementStockIssue[];
  stats: { found: number; empty: number; failed: number; ambiguous: number };
  truncated: boolean;
  timedOut: boolean;
  authenticationFailed: boolean;
}

function readFailureSummary(error: unknown): string {
  if (error instanceof AnnouncementReadError) {
    return {
      official_match_not_found: '未能匹配到唯一的官方原文',
      body_unavailable: '官方 PDF 正文无法提取',
      official_source_unavailable: '巨潮资讯暂不可用，未能获取交易所原文',
      reprint_unavailable: '未获取官方原文，东方财富转载暂不可用',
      reprint_mismatch: '东方财富转载信息与候选不符，未读取正文',
      reprint_unreadable: '东方财富转载 PDF 正文无法提取',
    }[error.reason];
  }
  return '公告正文读取失败';
}

export async function collectAnnouncements(
  query: AnnouncementQuery,
  client: StockDataClient,
  reader: AnnouncementReaderPort,
  summarize: AnnouncementSummarizer,
  signal?: AbortSignal,
  progress?: (detail: string) => void,
  concurrency = 2,
  list?: ReadonlyMap<string, string>,
  onResolved?: (stock: Stock) => void,
  onNoticesObserved?: (code: string, notices: Notice[]) => void,
): Promise<AnnouncementCollectionResult> {
  const requestedCount = Math.min(10, Math.max(1, query.limit ?? 10));
  const input = query.range ? query : { ...query, limit: requestedCount };
  const blocks: string[] = [];
  const collectedItems: StructuredAnnouncementItem[] = [];
  const resolvedMap = new Map<string, Stock>();
  const stockIssues: AnnouncementStockIssue[] = [];
  let found = 0, empty = 0, failed = 0, ambiguous = 0;
  let anyTruncated = false;
  let authenticationFailed = false;

  // 清单逐只查询，单只请求异常不影响下一只。按候选状态计数，正文读取失败仍算有公告。
  async function* results(): AsyncGenerator<AkResult> {
    if (!list) {
      yield* await client.query(input, signal);
      return;
    }
    for (const target of input.targets) {
      if (signal?.aborted) return;
      try {
        const [stock] = await client.query({ ...input, targets: [target] }, signal);
        if (stock) { yield stock; continue; }
      } catch {
        if (signal?.aborted) return;
      }
      failed++;
      const label = `${target} ${list.get(target) ?? ''}`.trim();
      blocks.push('## ' + target + ' ' + list.get(target) + '\n查询失败。');
      stockIssues.push({ target, label, kind: 'failed', reason: `${label} 公告查询失败` });
    }
  }

  for await (const result of results()) {
    const rowName = typeof result.rows[0]?.名称 === 'string' ? result.rows[0].名称.trim() : undefined;
    const name = result.name ?? list?.get(result.target) ?? (rowName || undefined);
    if (result.status !== 'ambiguous' && result.status !== 'unmatched' && result.code && /^\d{6}$/.test(result.code)) {
      const resolvedStock = { code: result.code, name: name ?? '' };
      resolvedMap.set(resolvedStock.code, resolvedStock);
      onResolved?.(resolvedStock);
    }
    const label = [result.code ?? result.target, name].filter(Boolean).join(' ');
    const stockCode = result.code ?? (/^\d{6}$/.test(result.target) ? result.target : '');
    const stockName = name ?? result.target;
    const entries: string[] = [];
    if (result.status === 'ambiguous') {
      ambiguous++;
      const choices = stockChoices(result.candidates);
      blocks.push('## ' + label + '\n' + choices);
      stockIssues.push({ target: result.target, label, kind: 'ambiguous', reason: `${label} 匹配到多只股票` });
      continue;
    }
    if (result.status === 'unmatched') {
      failed++;
      blocks.push('## ' + label + '\n未匹配到股票，请检查名称或使用股票代码查询。');
      stockIssues.push({ target: result.target, label, kind: 'unmatched', reason: `${label} 未匹配到股票` });
      continue;
    }
    if (result.status === 'empty') {
      if (/^\d{6}$/.test(stockCode)) {
        onNoticesObserved?.(stockCode, []);
      }
      empty++;
      blocks.push(`## ${label}\n未找到符合条件的公告。`);
      stockIssues.push({ target: result.target, label, kind: 'empty', reason: `${label} 未找到符合条件的公告` });
      continue;
    }
    const { selected, truncated } = selectNotices(result, query.range, requestedCount);
    if (truncated) anyTruncated = true;
    if (result.status !== 'success' && result.status !== 'truncated') {
      failed++;
      const details = selected.flatMap(slot => slot.kind === 'invalid' ? [invalidNotice(slot)] : []);
      const reason = details.length ? '\n\n' + details.join('\n\n') : candidateFailure(result);
      blocks.push(`## ${label}\n候选查询失败：${reason}`);
      stockIssues.push({ target: result.target, label, kind: 'failed', reason: `${label} 候选查询失败：${candidateFailure(result)}` });
      continue;
    }
    if (!selected.length) {
      if (/^\d{6}$/.test(stockCode)) {
        onNoticesObserved?.(stockCode, []);
      }
      empty++;
      blocks.push(`## ${label}\n未找到符合条件的公告，共核实 0 条公告。`);
      stockIssues.push({ target: result.target, label, kind: 'empty', reason: `${label} 未找到符合条件的公告` });
      continue;
    }
    if (/^\d{6}$/.test(stockCode)) {
      onNoticesObserved?.(stockCode, selected.flatMap(slot => (slot.kind === 'valid' ? [slot.row] : [])));
    }
    found++;
    let completed = 0, readFailed = 0, summaryFailed = 0, invalid = 0;
    const stockItems: StructuredAnnouncementItem[] = [];
    const rows = selected.entries();
    const counts = () => progressCounts(selected.length, completed, readFailed, summaryFailed, invalid);
    const report = () => {
      if (!progress || signal?.aborted) return;
      const detail = `正在核对 ${label} 公告原文\n${counts()}`;
      const preview = entries.filter(Boolean).join('\n\n');
      progress(preview ? detail + '\n\n' + preview : detail);
    };
    const worker = async () => {
      while (!signal?.aborted && !authenticationFailed) {
        const row = rows.next();
        if (row.done) return;
        const [index, slot] = row.value;
        if (slot.kind === 'invalid') {
          invalid++;
          entries[index] = invalidNotice(slot);
          stockItems[index] = {
            stockCode,
            stockName,
            candidateIndex: index,
            status: 'invalid',
            failureReason: `${label} 候选公告字段不完整`,
          };
          report();
          continue;
        }
        const candidate = slot.row;
        let article: AnnouncementReadResult;
        try {
          article = await reader.read(candidate, candidate.代码, signal);
        } catch (error) {
          if (signal?.aborted) return;
          readFailed++;
          entries[index] = unreadableNotice(candidate, error);
          stockItems[index] = {
            stockCode: candidate.代码 || stockCode,
            stockName: candidate.名称 || stockName,
            candidateIndex: index,
            status: 'read_failed',
            failureReason: `${candidate.公告标题}：${readFailureSummary(error)}`,
          };
          report();
          continue;
        }
        if (signal?.aborted || authenticationFailed) return;
        let message: string;
        let summarized = false;
        try {
          message = (await summarize(article)).trim();
          if (!message) throw new Error('empty summary');
          summarized = true;
        } catch (error) {
          const auth = error instanceof Error && /(?:stderr|output)_category=authentication|output_detail=login_required/.test(error.message);
          authenticationFailed ||= auth;
          message = signal?.aborted || auth ? '' : 'Claude 摘要生成失败，请稍后重试。';
        }
        entries[index] = articleEntry(article, message);
        if (summarized) {
          completed++;
          stockItems[index] = {
            stockCode: article.code || stockCode,
            stockName: article.name || stockName,
            candidateIndex: index,
            status: 'summarized',
            article,
            summary: message,
          };
        } else if (!signal?.aborted) {
          summaryFailed++;
          stockItems[index] = {
            stockCode: article.code || stockCode,
            stockName: article.name || stockName,
            candidateIndex: index,
            status: 'summary_failed',
            article,
            failureReason: authenticationFailed
              ? `${article.title}：Claude 认证失败`
              : `${article.title}：Claude 摘要生成失败`,
          };
        }
        report();
      }
    };
    report();
    await Promise.all(Array.from({ length: Math.min(concurrency, 3, selected.length) }, worker));
    collectedItems.push(...stockItems.filter((item): item is StructuredAnnouncementItem => Boolean(item)));
    if (signal?.aborted || authenticationFailed) {
      const reason = signal?.aborted ? '公告查询超时。' : 'Claude 认证失败，请检查本机登录状态或请求源配置。';
      entries.push(`${reason}未完成全部查询。`);
    } else if (truncated) {
      entries.push('仅展示最近 ' + selected.length + ' 条公告。');
    }
    blocks.push(`## ${label}\n${counts()}\n\n${entries.filter(Boolean).join('\n\n')}`);
    if (signal?.aborted || authenticationFailed) break;
  }
  const timedOut = Boolean(signal?.aborted);
  const header = queryHeader(query, list?.size, { found, empty, failed, ambiguous }, timedOut);
  return {
    renderedText: header + '\n\n' + blocks.join('\n\n'),
    items: collectedItems,
    resolvedStocks: [...resolvedMap.values()],
    stockIssues,
    stats: { found, empty, failed, ambiguous },
    truncated: anyTruncated,
    timedOut,
    authenticationFailed,
  };
}

export async function answerAnnouncements(
  query: AnnouncementQuery,
  client: StockDataClient,
  reader: AnnouncementReaderPort,
  summarize: AnnouncementSummarizer,
  signal?: AbortSignal,
  progress?: (detail: string) => void,
  concurrency = 2,
  list?: ReadonlyMap<string, string>,
  onResolved?: (stock: Stock) => void,
  onNoticesObserved?: (code: string, notices: Notice[]) => void,
): Promise<string> {
  const result = await collectAnnouncements(query, client, reader, summarize, signal, progress, concurrency, list, onResolved, onNoticesObserved);
  return result.renderedText;
}
