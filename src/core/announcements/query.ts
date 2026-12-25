import type { AkResult, Stock, StockDataClient } from '../market/types.js';
import { selectNotices } from './candidates.js';
import { stockChoices } from '../market/stock-data.js';
import type { AnnouncementReader, AnnouncementReadResult } from './reader.js';
import type { AnnouncementArticle, AnnouncementQuery } from './types.js';
import { articleEntry, candidateFailure, invalidNotice, progressCounts, queryHeader, unreadableNotice } from './render.js';

export type AnnouncementSummarizer = (article: AnnouncementArticle) => Promise<string>;

export async function answerAnnouncements(query: AnnouncementQuery, client: StockDataClient,
  reader: AnnouncementReader, summarize: AnnouncementSummarizer, signal?: AbortSignal,
  progress?: (detail: string) => void, concurrency = 2, list?: ReadonlyMap<string, string>,
  onResolved?: (stock: Stock) => void): Promise<string> {
  const requestedCount = Math.min(10, Math.max(1, query.limit ?? 10));
  const input = query.range ? query : { ...query, limit: requestedCount };
  const blocks: string[] = [];
  let found = 0, empty = 0, failed = 0, ambiguous = 0;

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
      blocks.push('## ' + target + ' ' + list.get(target) + '\n查询失败。');
    }
  }

  for await (const result of results()) {
    const rowName = typeof result.rows[0]?.名称 === 'string' ? result.rows[0].名称.trim() : undefined;
    const name = result.name ?? list?.get(result.target) ?? (rowName || undefined);
    if (result.status !== 'ambiguous' && result.status !== 'unmatched' && result.code && /^\d{6}$/.test(result.code)) {
      onResolved?.({ code: result.code, name: name ?? '' });
    }
    const label = [result.code ?? result.target, name].filter(Boolean).join(' ');
    const entries: string[] = [];
    if (result.status === 'ambiguous') {
      ambiguous++;
      blocks.push('## ' + label + '\n' + stockChoices(result.candidates));
      continue;
    }
    if (result.status === 'unmatched') {
      failed++;
      blocks.push('## ' + label + '\n未匹配到股票，请检查名称或使用股票代码查询。');
      continue;
    }
    if (result.status === 'empty') {
      empty++;
      blocks.push(`## ${label}\n未找到符合条件的公告。`);
      continue;
    }
    const { selected, truncated } = selectNotices(result, query.range, requestedCount);
    if (result.status !== 'success' && result.status !== 'truncated') {
      failed++;
      const details = selected.flatMap(slot => slot.kind === 'invalid' ? [invalidNotice(slot)] : []);
      const reason = details.length ? '\n\n' + details.join('\n\n') : candidateFailure(result);
      blocks.push(`## ${label}\n候选查询失败：${reason}`);
      continue;
    }
    if (!selected.length) {
      empty++;
      blocks.push(`## ${label}\n未找到符合条件的公告，共核实 0 条公告。`);
      continue;
    }
    found++;
    let completed = 0, readFailed = 0, summaryFailed = 0, invalid = 0;
    let authenticationFailed = false;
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
        if (summarized) completed++;
        else if (!signal?.aborted) summaryFailed++;
        report();
      }
    };
    report();
    await Promise.all(Array.from({ length: Math.min(concurrency, 3, selected.length) }, worker));
    if (signal?.aborted || authenticationFailed) {
      const reason = signal?.aborted ? '公告查询超时。' : 'Claude 认证失败，请检查本机登录状态或请求源配置。';
      entries.push(`${reason}未完成全部查询。`);
    } else if (truncated) {
      entries.push('仅展示最近 ' + selected.length + ' 条公告。');
    }
    blocks.push(`## ${label}\n${counts()}\n\n${entries.filter(Boolean).join('\n\n')}`);
    if (signal?.aborted || authenticationFailed) break;
  }
  const header = queryHeader(query, list?.size, { found, empty, failed, ambiguous }, !!signal?.aborted);
  return header + '\n\n' + blocks.join('\n\n');
}
