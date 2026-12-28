import type { AnnouncementArticle } from '../announcements/types.js';
import type { Notice } from '../market/types.js';
import { raceWithAbort } from '../utils/abort.js';

export interface NoticeBodyReader {
  read(input: unknown, expectedCode: string, signal?: AbortSignal): Promise<AnnouncementArticle>;
}

export interface AnalyzedNoticeInput {
  index: number;
  date: string;
  type: string;
  title: string;
  url: string;
  important: boolean;
  readMode: 'full_text' | 'title_only' | 'read_failed';
  excerpt?: string;
  readError?: string;
}

const HIGH_VALUE_HIGH = /(?:年度报告|半年度报告|一季度报告|三季度报告|季度报告|业绩预告|业绩快报|财务报告|权益分派|分红|派息|回购|增持|减持|重大合同|战略合作|中标|并购|重组|收购|出售资产|定增|向特定对象发行|可转债|股权激励|员工持股|问询函|监管函|警示函|立案|处罚|控制权|实控人|停牌|复牌|重大诉讼|仲裁|获批|临床)/u;
const HIGH_VALUE_MED = /(?:提供担保|对外担保|重大担保|对外投资|关联交易|募集资金|变更经营|业绩说明会|投资者关系|股份质押|解禁)/u;
const STRONG_PROCEDURAL = /(?:法律意见书|独立董事.{0,8}意见|核查意见|鉴证报告|专项说明|述职报告|网络投票|投票结果)/u;
const MILD_PROCEDURAL = /(?:监事会决议|召开.{0,8}股东大会|股东大会.{0,4}通知|会议通知|章程修正|管理制度|工作细则|自查报告|提示性公告|取消.*议案)/u;

const BODY_CACHE_TTL_MS = 5 * 60_000;
const MAX_BODY_CACHE_ENTRIES = 100;
const MAX_EXCERPT_CHARS = 2_400;

interface CachedNoticeBody {
  fetchedAtMs: number;
  body: string;
}

interface InFlightBodyEntry {
  promise: Promise<string>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

export class NoticeBodyCache {
  private readonly cache = new Map<string, CachedNoticeBody>();
  private readonly inFlight = new Map<string, InFlightBodyEntry>();

  clear(): void {
    this.cache.clear();
  }

  private store(key: string, fetchedAtMs: number, body: string): void {
    if (this.cache.has(key)) this.cache.delete(key);
    while (this.cache.size >= MAX_BODY_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    this.cache.set(key, { fetchedAtMs, body });
  }

  async getOrFetch(
    code: string,
    notice: Notice,
    reader: NoticeBodyReader,
    perNoticeTimeoutMs: number,
    now: () => number,
    signal: AbortSignal,
  ): Promise<string> {
    signal.throwIfAborted();
    const cacheKey = `${code}:${notice.网址}`;
    const cached = this.cache.get(cacheKey);
    if (cached && now() - cached.fetchedAtMs < BODY_CACHE_TTL_MS) {
      return cached.body;
    }
    if (cached) this.cache.delete(cacheKey);

    let entry = this.inFlight.get(cacheKey);
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      const newEntry: InFlightBodyEntry = {
        promise: undefined as unknown as Promise<string>,
        controller,
        waiters: 0,
        settled: false,
      };
      const readSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(perNoticeTimeoutMs)]);
      const promise = reader.read(notice, code, readSignal)
        .then(article => {
          this.store(cacheKey, now(), article.body);
          return article.body;
        })
        .finally(() => {
          newEntry.settled = true;
          if (this.inFlight.get(cacheKey) === newEntry) {
            this.inFlight.delete(cacheKey);
          }
        });
      promise.catch(() => {});
      newEntry.promise = promise;
      this.inFlight.set(cacheKey, newEntry);
      entry = newEntry;
    }

    entry.waiters++;
    try {
      return await raceWithAbort(entry.promise, signal);
    } finally {
      entry.waiters--;
      if (entry.waiters === 0 && !entry.settled) {
        entry.controller.abort();
        if (this.inFlight.get(cacheKey) === entry) {
          this.inFlight.delete(cacheKey);
        }
      }
    }
  }
}

const defaultNoticeBodyCache = new NoticeBodyCache();

export function clearNoticeBodyCache(): void {
  defaultNoticeBodyCache.clear();
}

export function scoreNoticeImportance(notice: Pick<Notice, '公告标题' | '公告类型'>): number {
  const combined = `${notice.公告类型} ${notice.公告标题}`;
  let score = 0;
  if (HIGH_VALUE_HIGH.test(combined)) score += 3;
  else if (HIGH_VALUE_MED.test(combined)) score += 1;
  if (STRONG_PROCEDURAL.test(combined)) score -= 4;
  else if (MILD_PROCEDURAL.test(combined)) score -= 2;
  return score;
}

export function selectImportantNotices(notices: readonly Notice[], maxDeepRead = 5): Set<string> {
  if (!notices.length || maxDeepRead <= 0) return new Set();
  const scored = notices.map((notice, originalIndex) => ({
    notice,
    originalIndex,
    score: scoreNoticeImportance(notice),
  }));
  const positiveOrNeutral = scored
    .filter(item => item.score >= 0)
    .sort((a, b) => b.score - a.score || a.originalIndex - b.originalIndex)
    .slice(0, maxDeepRead);

  if (positiveOrNeutral.length > 0) {
    return new Set(positiveOrNeutral.map(item => item.notice.网址));
  }
  return new Set(scored.slice(0, Math.min(2, maxDeepRead)).map(item => item.notice.网址));
}

function compactBodyExcerpt(body: string, maxChars = MAX_EXCERPT_CHARS): string {
  const normalized = body.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars).trimEnd()}…（正文已截断）`;
}

function formatReadError(error: unknown): string {
  if (error instanceof DOMException && error.name === 'AbortError') return '读取超时';
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || /timeout|aborted/i.test(error.message)) return '读取超时';
    if (error.message === 'official_source_unavailable') return '官方来源不可用';
    if (error.message === 'official_match_not_found') return '未匹配到官方原文';
    if (error.message === 'body_unavailable') return '正文解析失败';
    return error.message;
  }
  return '原文读取失败';
}

export async function deepReadNotices(params: {
  code: string;
  notices: readonly Notice[];
  reader: NoticeBodyReader;
  signal: AbortSignal;
  maxDeepRead?: number;
  concurrency?: number;
  perNoticeTimeoutMs?: number;
  now?: () => number;
  cache?: NoticeBodyCache;
  onProgress?: (done: number, total: number) => void;
}): Promise<AnalyzedNoticeInput[]> {
  const {
    code,
    notices,
    reader,
    signal,
    maxDeepRead = 5,
    concurrency = 2,
    perNoticeTimeoutMs = 15_000,
    now = () => Date.now(),
    cache = defaultNoticeBodyCache,
    onProgress,
  } = params;
  signal.throwIfAborted();

  const selectedUrls = selectImportantNotices(notices, maxDeepRead);
  const results: AnalyzedNoticeInput[] = notices.map((notice, idx) => ({
    index: idx + 1,
    date: notice.公告日期,
    type: notice.公告类型,
    title: notice.公告标题,
    url: notice.网址,
    important: selectedUrls.has(notice.网址),
    readMode: 'title_only',
  }));

  const indicesToRead = results.filter(item => item.important).map(item => item.index - 1);
  if (!indicesToRead.length) return results;

  let cursor = 0;
  let done = 0;
  const total = indicesToRead.length;
  onProgress?.(0, total);
  const workerCount = Math.max(1, Math.min(concurrency, total));
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < indicesToRead.length) {
      signal.throwIfAborted();
      const targetIdx = indicesToRead[cursor++]!;
      const notice = notices[targetIdx]!;
      const item = results[targetIdx]!;
      try {
        const body = await cache.getOrFetch(code, notice, reader, perNoticeTimeoutMs, now, signal);
        item.readMode = 'full_text';
        item.excerpt = compactBodyExcerpt(body);
      } catch (error) {
        signal.throwIfAborted();
        item.readMode = 'read_failed';
        item.readError = formatReadError(error);
      }
      done++;
      onProgress?.(done, total);
    }
  });

  await Promise.all(workers);
  return results;
}
