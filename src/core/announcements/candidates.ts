import { collectNotices } from '../market/notice-slots.js';
import type { AkResult } from '../market/types.js';
import type { AnnouncementQuery } from './types.js';

export { addNotices, collectNotices, noticeSchema, orderedNotices } from '../market/notice-slots.js';
export type { Notice, NoticeSlot } from '../market/types.js';

// 先确定本轮实际要处理的条目。字段不全的候选仍占原位，避免用更早的公告补齐。
export function selectNotices(result: AkResult, range: AnnouncementQuery['range'], limit: number) {
  // AKTools 已在查询窗口内完成筛选和排序；仅对只提供原始行的客户端执行转换。
  const slots = result.noticeSlots ?? collectNotices(result.rows, result.code, range);
  return { selected: slots.slice(0, limit), truncated: slots.length > limit || result.status === 'truncated' };
}
