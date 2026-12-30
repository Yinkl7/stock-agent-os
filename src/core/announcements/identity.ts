import { formatShanghaiDate } from '../utils/date.js';

export function dayAtShanghai(ms: number): string {
  return formatShanghaiDate(ms);
}

export function normalizeTitle(value: string): string {
  // 只忽略排版差异。小数点、正负号、百分号和区间符号都可能改变公告含义。
  return value.normalize('NFKC').replace(/[\s《》“”「」]+/gu, '').toLowerCase();
}

export function issuerTitle(title: string, name: string): string {
  const prefix = /^([^:：]+)[:：]\s*(.+)$/u.exec(title);
  return prefix && prefix[1]!.trim() === name ? prefix[2]! : title;
}
