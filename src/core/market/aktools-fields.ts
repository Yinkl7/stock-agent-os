import { z } from 'zod';

export const code = z.string().regex(/^(?:60\d{4}|68[89]\d{3}|00[0-3]\d{3}|30[012]\d{3}|[48]\d{5}|92\d{4})$/);
export const text = z.string().trim().min(1);
// AKTools 的日历日期可带午夜时间，保留交易日，不按本机时区换算。
export const day = z.string().regex(/^\d{4}-\d{2}-\d{2}(?:[T ]00:00:00(?:\.0+)?Z?)?$/)
  .transform(s => s.slice(0, 10)).pipe(z.iso.date());
