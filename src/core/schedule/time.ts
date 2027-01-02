export type ScheduleTimezone = 'Asia/Shanghai' | 'America/New_York';

interface CronFieldSpec {
  min: number;
  max: number;
  normalizeDow?: boolean;
}

interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

export interface ParsedSchedule {
  expression: string;
  crons: string[];
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const TIMEZONE_ALIASES: Record<string, ScheduleTimezone> = {
  '北京': 'Asia/Shanghai',
  '北京时间': 'Asia/Shanghai',
  'a股': 'Asia/Shanghai',
  'cn': 'Asia/Shanghai',
  'cst': 'Asia/Shanghai',
  'asia/shanghai': 'Asia/Shanghai',
  '美东': 'America/New_York',
  '美东时间': 'America/New_York',
  '美股': 'America/New_York',
  'et': 'America/New_York',
  'est': 'America/New_York',
  'edt': 'America/New_York',
  'us': 'America/New_York',
  'america/new_york': 'America/New_York',
};

const formatterCache = new Map<ScheduleTimezone, Intl.DateTimeFormat>();

function getFormatter(timezone: ScheduleTimezone): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    formatterCache.set(timezone, formatter);
  }
  return formatter;
}

export function parseTimezoneToken(token: string): ScheduleTimezone | undefined {
  return TIMEZONE_ALIASES[token.trim().toLowerCase()];
}

export function timezoneLabel(timezone: ScheduleTimezone): string {
  return timezone === 'America/New_York' ? '美东时间' : '北京时间';
}

function parseIntStrict(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  return Number(value);
}

function parseCronField(raw: string, spec: CronFieldSpec): { values: Set<number>; wildcard: boolean } {
  const field = raw.trim();
  if (!field) throw new Error('Cron 字段不能为空');
  const values = new Set<number>();
  const normalize = (value: number) => (spec.normalizeDow && value === 7 ? 0 : value);

  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`无效的 Cron 字段: ${raw}`);
    const stepParts = trimmed.split('/');
    if (stepParts.length > 2) throw new Error(`无效的 Cron 步长: ${raw}`);
    const rangeExpr = stepParts[0]!;
    const step = stepParts[1] !== undefined ? parseIntStrict(stepParts[1]) : 1;
    if (step === undefined || step < 1) throw new Error(`无效的 Cron 步长: ${raw}`);

    let start: number;
    let end: number;
    const upperBound = spec.normalizeDow ? 7 : spec.max;
    if (rangeExpr === '*') {
      start = spec.min;
      end = spec.max;
    } else if (rangeExpr.includes('-')) {
      const bounds = rangeExpr.split('-');
      if (bounds.length !== 2) throw new Error(`无效的 Cron 区间: ${raw}`);
      const a = parseIntStrict(bounds[0]!);
      const b = parseIntStrict(bounds[1]!);
      if (a === undefined || b === undefined) throw new Error(`无效的 Cron 区间: ${raw}`);
      if (a < spec.min || b > upperBound || a > b) throw new Error(`Cron 区间越界: ${raw}`);
      start = a;
      end = b;
    } else {
      const single = parseIntStrict(rangeExpr);
      if (single === undefined) throw new Error(`无效的 Cron 数值: ${raw}`);
      if (single < spec.min || single > upperBound) throw new Error(`Cron 数值越界: ${raw}`);
      start = stepParts[1] !== undefined ? normalize(single) : single;
      end = stepParts[1] !== undefined ? spec.max : single;
    }

    for (let current = start; current <= end; current += step) {
      values.add(normalize(current));
    }
  }

  if (values.size === 0) throw new Error(`Cron 字段未匹配任何值: ${raw}`);
  return { values, wildcard: field === '*' };
}

const MAX_DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function hasValidCalendarDay(months: Set<number>, days: Set<number>): boolean {
  for (const month of months) {
    const maxDay = MAX_DAYS_IN_MONTH[month] ?? 0;
    for (const day of days) {
      if (day <= maxDay) return true;
    }
  }
  return false;
}

function parseCron(expression: string): ParsedCron {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('标准 Cron 表达式必须包含 5 个字段（分 时 日 月 周）');
  const min = parseCronField(parts[0]!, { min: 0, max: 59 });
  const hour = parseCronField(parts[1]!, { min: 0, max: 23 });
  const dom = parseCronField(parts[2]!, { min: 1, max: 31 });
  const month = parseCronField(parts[3]!, { min: 1, max: 12 });
  const dow = parseCronField(parts[4]!, { min: 0, max: 6, normalizeDow: true });
  if (!dom.wildcard && dow.wildcard && !hasValidCalendarDay(month.values, dom.values)) {
    throw new Error('Cron 日期与月份组合无效（例如 2 月不存在 30/31 日）');
  }
  return {
    minutes: min.values,
    hours: hour.values,
    days: dom.values,
    months: month.values,
    weekdays: dow.values,
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard,
  };
}

function ensureMinimumInterval(parsedList: ParsedCron[]): void {
  const dayMinutes: number[] = [];
  for (const parsed of parsedList) {
    for (const hour of parsed.hours) {
      for (const minute of parsed.minutes) {
        dayMinutes.push(hour * 60 + minute);
      }
    }
  }
  const unique = [...new Set(dayMinutes)].sort((a, b) => a - b);
  if (unique.length <= 1) return;
  for (let index = 0; index < unique.length; index++) {
    const current = unique[index]!;
    const next = index + 1 < unique.length ? unique[index + 1]! : unique[0]! + 1440;
    if (next - current < 5) {
      throw new Error('定时周期最短为每 5 分钟一次');
    }
  }
}

function parseTimesList(rawTimes: string): Array<{ hour: number; minute: number; text: string }> {
  const tokens = rawTimes.split(/[,，、]+/).map(item => item.trim()).filter(Boolean);
  if (!tokens.length) throw new Error('请提供至少一个 HH:mm 时间点');
  const seen = new Set<string>();
  const result: Array<{ hour: number; minute: number; text: string }> = [];
  for (const token of tokens) {
    const match = /^(\d{1,2})[:：﹕](\d{2})$/.exec(token);
    if (!match) throw new Error(`无效的时间格式 "${token}"，请使用 HH:mm（例如 20:00）`);
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      throw new Error(`时间 "${token}" 超出范围（00:00–23:59）`);
    }
    const text = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    if (!seen.has(text)) {
      seen.add(text);
      result.push({ hour, minute, text });
    }
  }
  return result;
}

function expandIntradayTradingCrons(step: number): string[] {
  if (!Number.isInteger(step) || step < 5) {
    throw new Error('定时周期最短为每 5 分钟一次');
  }
  if (step > 60) {
    throw new Error('“盘中每 N 分钟”的 N 须为 5–60 的整数');
  }
  const minutesByHour = new Map<number, number[]>();
  const recordMinutes = (startMin: number, endMin: number) => {
    for (let m = startMin; m <= endMin; m += step) {
      const hour = Math.floor(m / 60);
      const min = m % 60;
      const list = minutesByHour.get(hour) ?? [];
      if (!list.includes(min)) list.push(min);
      minutesByHour.set(hour, list);
    }
  };
  recordMinutes(9 * 60 + 30, 11 * 60 + 30);
  recordMinutes(13 * 60, 15 * 60);

  const sortedHours = [...minutesByHour.keys()].sort((a, b) => a - b);
  const groups: Array<{ startHour: number; endHour: number; minExpr: string }> = [];
  for (const hour of sortedHours) {
    const mins = minutesByHour.get(hour)!.slice().sort((a, b) => a - b);
    const minExpr = mins.join(',');
    const prev = groups.at(-1);
    if (prev && prev.endHour + 1 === hour && prev.minExpr === minExpr) {
      prev.endHour = hour;
    } else {
      groups.push({ startHour: hour, endHour: hour, minExpr });
    }
  }
  return groups.map(g => {
    const hourExpr = g.startHour === g.endHour ? String(g.startHour) : `${g.startHour}-${g.endHour}`;
    return `${g.minExpr} ${hourExpr} * * 1-5`;
  });
}

export function parseScheduleExpression(raw: string): ParsedSchedule {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) throw new Error('请提供定时规则，例如“每天 20:00”或“0 20 * * 1-5”');

  const intradayEveryMinutes = /^盘中\s*每\s*(\d+)\s*分钟$/.exec(trimmed);
  if (intradayEveryMinutes) {
    const step = Number(intradayEveryMinutes[1]);
    const crons = expandIntradayTradingCrons(step);
    ensureMinimumInterval(crons.map(parseCron));
    return { expression: `盘中 每 ${step} 分钟`, crons };
  }

  const daily = /^(?:每天|每日)\s*(.+)$/.exec(trimmed);
  if (daily) {
    const times = parseTimesList(daily[1]!);
    const crons = times.map(time => `${time.minute} ${time.hour} * * *`);
    ensureMinimumInterval(crons.map(parseCron));
    return { expression: `每天 ${times.map(time => time.text).join(',')}`, crons };
  }

  const weekday = /^工作日\s*(.+)$/.exec(trimmed);
  if (weekday) {
    const times = parseTimesList(weekday[1]!);
    const crons = times.map(time => `${time.minute} ${time.hour} * * 1-5`);
    ensureMinimumInterval(crons.map(parseCron));
    return { expression: `工作日 ${times.map(time => time.text).join(',')}`, crons };
  }

  const everyHours = /^每\s*(\d+)\s*小时$/.exec(trimmed);
  if (everyHours) {
    const step = Number(everyHours[1]);
    if (!Number.isInteger(step) || step < 1 || step > 23) {
      throw new Error('“每 N 小时”的 N 须为 1–23 的整数');
    }
    const cron = step === 1 ? '0 * * * *' : `0 */${step} * * *`;
    return { expression: `每 ${step} 小时`, crons: [cron] };
  }

  const everyMinutes = /^每\s*(\d+)\s*分钟$/.exec(trimmed);
  if (everyMinutes) {
    const step = Number(everyMinutes[1]);
    if (!Number.isInteger(step) || step < 5) {
      throw new Error('定时周期最短为每 5 分钟一次');
    }
    if (step > 59) throw new Error('“每 N 分钟”的 N 须为 5–59 的整数');
    return { expression: `每 ${step} 分钟`, crons: [`*/${step} * * * *`] };
  }

  const cron = parseCron(trimmed);
  ensureMinimumInterval([cron]);
  return { expression: trimmed, crons: [trimmed] };
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

export function zonedParts(date: Date, timezone: ScheduleTimezone): ZonedParts {
  const parts = getFormatter(timezone).formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let weekday = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') {
      const parsedHour = Number(part.value);
      hour = parsedHour === 24 ? 0 : parsedHour;
    } else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'weekday') weekday = WEEKDAY_MAP[part.value] ?? 0;
  }
  return { year, month, day, hour, minute, weekday };
}

function matchesDay(parsed: ParsedCron, day: number, weekday: number): boolean {
  const domMatch = parsed.days.has(day);
  const dowMatch = parsed.weekdays.has(weekday);
  if (!parsed.domWildcard && !parsed.dowWildcard) return domMatch || dowMatch;
  return domMatch && dowMatch;
}

function nextCronRun(parsed: ParsedCron, timezone: ScheduleTimezone, startTs: number, maxTs: number): Date | undefined {
  let ts = startTs;
  while (ts <= maxTs) {
    const parts = zonedParts(new Date(ts), timezone);
    if (!parsed.months.has(parts.month) || !matchesDay(parsed, parts.day, parts.weekday) || !parsed.hours.has(parts.hour)) {
      ts += (60 - parts.minute) * 60_000;
      continue;
    }
    if (parsed.minutes.has(parts.minute)) {
      return new Date(ts);
    }
    ts += 60_000;
  }
  return undefined;
}

export function nextRunAt(crons: readonly string[], timezone: ScheduleTimezone, after: Date): Date | undefined {
  const parsedList = crons.map(parseCron);
  const startTs = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  const maxTs = startTs + 366 * 86_400_000;
  let earliest: Date | undefined;
  for (const parsed of parsedList) {
    const candidate = nextCronRun(parsed, timezone, startTs, maxTs);
    if (candidate && (!earliest || candidate.getTime() < earliest.getTime())) {
      earliest = candidate;
    }
  }
  return earliest;
}

export function formatDateTimeInZone(date: Date, timezone: ScheduleTimezone): string {
  const parts = zonedParts(date, timezone);
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')} ${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}

export function formatNextRunDisplay(date: Date | undefined, timezone: ScheduleTimezone): string {
  if (!date) return '无后续触发';
  if (timezone === 'Asia/Shanghai') {
    return `北京 ${formatDateTimeInZone(date, 'Asia/Shanghai')}`;
  }
  return `美东 ${formatDateTimeInZone(date, 'America/New_York')}（北京 ${formatDateTimeInZone(date, 'Asia/Shanghai')}）`;
}
