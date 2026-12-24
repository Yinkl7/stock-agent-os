import type { AkResult } from '../aktools.js';
import type { Notice, NoticeSlot } from './candidates.js';
import { AnnouncementReadError, type AnnouncementArticle, type AnnouncementQuery } from './types.js';

function candidateUrl(value: string, code: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !(url.hostname === 'eastmoney.com' || url.hostname.endsWith('.eastmoney.com'))) return;
    const stock = /^\/notices\/detail\/(\d{6})(?:\/|\.html$)/i.exec(url.pathname);
    if (stock && stock[1] !== code) return;
    return url.href;
  } catch { return; }
}

function failureReason(error: unknown): string {
  if (error instanceof AnnouncementReadError) return {
    official_match_not_found: '未能匹配到唯一的官方原文',
    body_unavailable: '官方 PDF 正文无法提取',
    official_source_unavailable: '巨潮资讯暂不可用，未能获取交易所原文',
    reprint_unavailable: '未获取官方原文，东方财富转载暂不可用',
    reprint_mismatch: '东方财富转载信息与候选不符，未读取正文',
    reprint_unreadable: '东方财富转载 PDF 正文无法提取',
  }[error.reason];
  return '公告正文读取失败';
}

export function candidateFailure(result: AkResult): string {
  if (result.reason === 'timeout') return '查询超时';
  if (result.reason === 'network') return '无法连接本机 AKTools 服务，请检查是否已启动';
  if (result.reason === 'http') {
    const status = result.httpStatus;
    const message = status === 429 ? '接口限流' : '上游服务异常';
    return status ? message + '（HTTP ' + status + '）' : message;
  }
  return result.reason ?? result.status;
}

export function invalidNotice(slot: Extract<NoticeSlot, { kind: 'invalid' }>): string {
  const { row, fields, reason } = slot;
  const detail = reason === 'contract' ? '股票代码不匹配' : '缺失或无效：' + fields.join('、');
  const message = '候选公告字段不完整，无法核实正文。' + detail + '。';
  if (!row.代码 || reason === 'contract') return message;
  const title = [row.公告日期, row.公告标题].filter(Boolean).join('｜');
  const url = row.网址 && candidateUrl(row.网址, row.代码);
  return [title && '### ' + title, message, url && '[东方财富候选来源](' + url + ')'].filter(Boolean).join('\n');
}

export function progressCounts(total: number, completed: number, readFailed: number, summaryFailed: number, invalid: number): string {
  const processed = completed + readFailed + summaryFailed + invalid;
  const parts = [`已处理 ${processed}/${total} 条`, `已完成 ${completed} 条摘要`];
  if (readFailed) parts.push(`${readFailed} 条正文读取失败`);
  if (summaryFailed) parts.push(`${summaryFailed} 条摘要生成失败`);
  if (invalid) parts.push(`${invalid} 条候选字段不完整`);
  return parts.join('，');
}

export function unreadableNotice(candidate: Notice, error: unknown): string {
  const fallback = candidateUrl(candidate.网址, candidate.代码);
  return `### ${candidate.公告日期}｜${candidate.公告标题}\n未核实：${failureReason(error)}${fallback ? `\n[东方财富候选来源](${fallback})` : ''}`;
}

export function articleEntry(article: AnnouncementArticle, message: string): string {
  const title = `### ${article.date}｜${article.title}`;
  const link = article.source === 'eastmoney' ? '正文来源：东方财富转载'
    : '[查看官方原文](' + article.url + ')';
  return [title, message, link].filter(Boolean).join('\n');
}

export function queryHeader(query: AnnouncementQuery, listSize: number | undefined,
  stats: { found: number; empty: number; failed: number; ambiguous: number }, timedOut: boolean): string {
  const { found, empty, failed, ambiguous } = stats;
  const header = [listSize !== undefined ? '股票清单公告查询' : '公告查询'];
  if (query.range) {
    const { from, to } = query.range;
    header.push('公告日期：' + (from === to ? from : from + ' 至 ' + to));
  }
  if (listSize !== undefined) {
    const total = found + empty + failed + ambiguous;
    header.push('查询股票：' + total + ' 只', '有公告：' + found + ' 只', '无公告：' + empty + ' 只', '查询失败：' + failed + ' 只');
    if (ambiguous) header.push('待选择：' + ambiguous + ' 只');
    if (total < listSize) header.push('尚未查询：' + (listSize - total) + ' 只' + (timedOut ? '（查询超时）' : ''));
  }
  return header.join('\n');
}
