import { z } from 'zod';
import { code, day, text } from '../aktools-fields.js';
import type { RawRow } from '../aktools-http.js';
import type { AkResult } from '../aktools.js';
import type { AnnouncementQuery } from './types.js';

type Range = NonNullable<AnnouncementQuery['range']>;

export const noticeSchema = z.object({
  代码: code, 名称: text, 公告标题: text, 公告类型: text, 公告日期: day, 网址: z.httpUrl(),
});

const noticeFields = noticeSchema.keyof().options;
export type Notice = z.infer<typeof noticeSchema>;
export type NoticeSlot =
  | { kind: 'valid'; row: Notice }
  | { kind: 'invalid'; row: Partial<Notice>; reason: 'missing_fields' | 'contract'; fields: string[] };

function noticeSlot(raw: RawRow, symbol: string | undefined): NoticeSlot {
  const parsed = noticeSchema.safeParse(raw);
  if (parsed.success && parsed.data.代码 === symbol) return { kind: 'valid', row: parsed.data };
  const stock = code.safeParse(raw.代码).data;
  if (stock && stock !== symbol) {
    const row: Partial<Notice> = { 代码: stock };
    const date = day.safeParse(raw.公告日期).data;
    if (date) row.公告日期 = date;
    return { kind: 'invalid', row, reason: 'contract', fields: ['代码'] };
  }
  const row: Partial<Notice> = {};
  const fields: string[] = [];
  for (const key of noticeFields) {
    const field = noticeSchema.shape[key].safeParse(raw[key]);
    if (field.success) row[key] = field.data;
    else fields.push(key);
  }
  return { kind: 'invalid', row, reason: 'missing_fields', fields };
}

// 同一网址先比较完整性和证券归属，同等条件下保留日期较新的记录。
function preferNotice(next: NoticeSlot, previous: NoticeSlot, symbol: string | undefined): boolean {
  if (next.kind !== previous.kind) return next.kind === 'valid';
  const matches = next.row.代码 === symbol;
  if (matches !== (previous.row.代码 === symbol)) return matches;
  const date = next.row.公告日期;
  return !!date && (!previous.row.公告日期 || date > previous.row.公告日期);
}

export function addNotices(slots: Map<string | number, NoticeSlot>, rows: RawRow[], symbol: string | undefined, range?: Range) {
  for (const raw of rows) {
    const slot = noticeSlot(raw, symbol);
    const date = slot.row.公告日期;
    if (range && date && (date < range.from || date > range.to)) continue;
    // 代码不符时仅用原网址去重，不向下游传递该链接。
    const mismatch = slot.kind === 'invalid' && slot.reason === 'contract';
    const url = mismatch ? noticeSchema.shape.网址.safeParse(raw.网址).data : slot.row.网址;
    const key = url ?? slots.size;
    const existing = slots.get(key);
    if (!existing || preferNotice(slot, existing, symbol)) slots.set(key, slot);
  }
}

export function orderedNotices(slots: Map<string | number, NoticeSlot>) {
  // 用去重后保留的日期排序，仍然没有日期的记录留在原位。
  const unique = [...slots.values()];
  const sorted = unique.filter(slot => slot.row.公告日期)
    .sort((a, b) => b.row.公告日期!.localeCompare(a.row.公告日期!));
  let next = 0;
  return unique.map(slot => slot.row.公告日期 ? sorted[next++]! : slot);
}

export function collectNotices(rows: RawRow[], symbol: string | undefined, range?: Range) {
  const slots = new Map<string | number, NoticeSlot>();
  addNotices(slots, rows, symbol, range);
  return orderedNotices(slots);
}

// 先确定本轮实际要处理的条目。字段不全的候选仍占原位，避免用更早的公告补齐。
export function selectNotices(result: AkResult, range: AnnouncementQuery['range'], limit: number) {
  // AKTools 已在查询窗口内完成筛选和排序；仅对只提供原始行的客户端执行转换。
  const slots = result.noticeSlots ?? collectNotices(result.rows, result.code, range);
  return { selected: slots.slice(0, limit), truncated: slots.length > limit || result.status === 'truncated' };
}
