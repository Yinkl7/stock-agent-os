const SHANGHAI_DATE_FORMAT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' });
const SHANGHAI_MINUTE_FORMAT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const NY_DATE_FORMAT = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });
const NY_TIME_FORMAT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
  hour12: false,
});

const MAX_LOCAL_FORMATTERS = 32;
const localDateTimeCache = new Map<string, Intl.DateTimeFormat>();

function getLocalDateTimeFormatter(zone: string): Intl.DateTimeFormat {
  let formatter = localDateTimeCache.get(zone);
  if (!formatter) {
    if (localDateTimeCache.size >= MAX_LOCAL_FORMATTERS) {
      const oldest = localDateTimeCache.keys().next().value;
      if (oldest !== undefined) localDateTimeCache.delete(oldest);
    }
    formatter = new Intl.DateTimeFormat('sv-SE', {
      timeZone: zone,
      dateStyle: 'short',
      timeStyle: 'medium',
    });
    localDateTimeCache.set(zone, formatter);
  }
  return formatter;
}

/** Format a timestamp or Date as YYYY-MM-DD in Asia/Shanghai. */
export function formatShanghaiDate(value: Date | number): string {
  return SHANGHAI_DATE_FORMAT.format(value);
}

/** Format a timestamp or Date to minute precision in Asia/Shanghai (zh-CN). */
export function formatShanghaiMinute(value: Date | number): string {
  return SHANGHAI_MINUTE_FORMAT.format(value);
}

/** Format a timestamp as YYYY-MM-DD HH:mm:ss in the requested IANA time zone. */
export function formatLocalDateTime(ms: number, zone = 'Asia/Shanghai'): string {
  return getLocalDateTimeFormatter(zone).format(ms);
}

/** Format New York date and weekday timestamp string used by US daily reports. */
export function formatNewYorkDateTime(now: number): { nyDate: string; nyTimeText: string } {
  const date = new Date(now);
  const nyDate = NY_DATE_FORMAT.format(date);
  const parts = new Map(NY_TIME_FORMAT.formatToParts(date).map(part => [part.type, part.value]));
  const hour = parts.get('hour') === '24' ? '00' : (parts.get('hour') ?? '00');
  const minute = parts.get('minute') ?? '00';
  const weekday = parts.get('weekday') ?? '';
  return {
    nyDate,
    nyTimeText: `${nyDate} ${hour}:${minute}（${weekday}）`,
  };
}

/** Format an uptime duration in milliseconds into a concise Chinese label. */
export function formatUptime(uptimeMs: number): string {
  const totalSec = Math.max(0, Math.floor(uptimeMs / 1000));
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3_600);
  const minutes = Math.floor((totalSec % 3_600) / 60);
  const seconds = totalSec % 60;
  if (days > 0) return `${days}天${hours}小时`;
  if (hours > 0) return `${hours}小时${minutes}分`;
  if (minutes > 0) return `${minutes}分${seconds}秒`;
  return `${seconds}秒`;
}
