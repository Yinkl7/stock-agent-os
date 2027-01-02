import { SingleFlightTtlCache } from '../utils/single-flight-cache.js';
import { day } from './aktools-fields.js';
import { AkHttp } from './aktools-http.js';
import { AkError, type AShareTradingCalendar, type RawRow } from './types.js';

export type { AShareTradingCalendar };

export interface AShareTradingDayStatus {
  date: string;
  isTradingDay: boolean | undefined;
  previousTradingDay?: string;
  nextTradingDay?: string;
  source: 'calendar' | 'weekend' | 'benchmark' | 'unknown';
}

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

export function parseTradingCalendarRows(rows: RawRow[]): AShareTradingCalendar {
  const uniqueDates = new Set<string>();
  for (const row of rows) {
    const parsed = day.safeParse(row.trade_date ?? row['日期'] ?? row.date);
    if (parsed.success) {
      uniqueDates.add(parsed.data);
    }
  }
  if (!uniqueDates.size) {
    throw new AkError('contract');
  }
  const sortedDates = [...uniqueDates].sort();
  return {
    dates: new Set(sortedDates),
    sortedDates,
    minDate: sortedDates[0]!,
    maxDate: sortedDates.at(-1)!,
  };
}

function findAdjacentTradingDays(
  sortedDates: readonly string[],
  targetDate: string,
): { previousTradingDay?: string; nextTradingDay?: string } {
  let lo = 0;
  let hi = sortedDates.length - 1;
  let prev: string | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = sortedDates[mid]!;
    if (candidate < targetDate) {
      prev = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  lo = 0;
  hi = sortedDates.length - 1;
  let next: string | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = sortedDates[mid]!;
    if (candidate > targetDate) {
      next = candidate;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  return {
    ...(prev ? { previousTradingDay: prev } : {}),
    ...(next ? { nextTradingDay: next } : {}),
  };
}

export function evaluateAShareTradingDay(calendar: AShareTradingCalendar, date: string): AShareTradingDayStatus {
  if (date >= calendar.minDate && date <= calendar.maxDate) {
    const isTradingDay = calendar.dates.has(date);
    const adjacent = findAdjacentTradingDays(calendar.sortedDates, date);
    return {
      date,
      isTradingDay,
      ...adjacent,
      source: 'calendar',
    };
  }
  return {
    date,
    isTradingDay: undefined,
    ...(date > calendar.maxDate ? { previousTradingDay: calendar.maxDate } : {}),
    source: 'unknown',
  };
}

function parseIsoDayOfWeek(dateIso: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateIso.trim());
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const dayOfMonth = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, dayOfMonth));
  if (
    utc.getUTCFullYear() !== year
    || utc.getUTCMonth() !== month - 1
    || utc.getUTCDate() !== dayOfMonth
  ) {
    return undefined;
  }
  return utc.getUTCDay();
}

export function isShanghaiWeekend(dateIso: string): boolean {
  const dow = parseIsoDayOfWeek(dateIso);
  return dow === 0 || dow === 6;
}

export function shanghaiWeekdayLabel(dateIso: string): string {
  const dow = parseIsoDayOfWeek(dateIso);
  return dow !== undefined ? WEEKDAY_LABELS[dow]! : '';
}

export type ReadCalendarRows = (
  port: number,
  timeoutMs: number,
  cooldown: Map<string, number>,
  signal?: AbortSignal,
) => Promise<RawRow[]>;

async function defaultReadCalendarRows(
  port: number,
  timeoutMs: number,
  cooldown: Map<string, number>,
  signal?: AbortSignal,
): Promise<RawRow[]> {
  const http = new AkHttp(port, Math.max(timeoutMs, 20_000), signal, cooldown);
  try {
    return await http.read('calendar_trade_date_hist_sina', {});
  } catch (error) {
    if (error instanceof AkError && error.reason === 'http' && error.httpStatus === 404) {
      return http.read('tool_trade_date_hist_sina', {});
    }
    throw error;
  }
}

export class AkTradingCalendarCache {
  private static readonly CALENDAR_TTL_MS = 24 * 60 * 60_000;
  private readonly cache = new SingleFlightTtlCache<AShareTradingCalendar>({
    ttlMs: AkTradingCalendarCache.CALENDAR_TTL_MS,
    maxEntries: 8,
  });

  constructor(private readonly readRows: ReadCalendarRows = defaultReadCalendarRows) {}

  load(
    port: number,
    timeoutMs: number,
    now: () => Date,
    cooldown: Map<string, number>,
    signal?: AbortSignal,
  ): Promise<AShareTradingCalendar> {
    return this.cache.getOrLoad({
      key: String(port),
      nowMs: () => now().getTime(),
      signal,
      fetcher: async fetchSignal => {
        const rows = await this.readRows(port, timeoutMs, cooldown, fetchSignal);
        return parseTradingCalendarRows(rows);
      },
    });
  }
}
