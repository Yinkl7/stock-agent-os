import { SingleFlightTtlCache } from '../utils/single-flight-cache.js';
import { noticeSchema, type Notice } from './candidates.js';
import { get } from './http.js';
import { issuerTitle } from './identity.js';
import { AnnouncementReadError, type AnnouncementArticle } from './types.js';
import { cninfoArticle, cninfoAttachment } from './sources/cninfo.js';
import { sseArticle, szseArticle } from './sources/exchange.js';
import { eastmoneyArticle } from './sources/eastmoney.js';

export type AnnouncementReadResult = AnnouncementArticle;

export interface AnnouncementReaderPort {
  read(input: unknown, expectedCode: string, signal?: AbortSignal): Promise<AnnouncementReadResult>;
}

export interface AnnouncementReaderOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_CACHE_ENTRIES = 100;

async function fetchAnnouncementArticle(
  candidate: Notice,
  expectedCode: string,
  signal?: AbortSignal,
): Promise<AnnouncementReadResult> {
  signal?.throwIfAborted();
  const lookup = new AbortController();
  const lookupSignal = signal ? AbortSignal.any([signal, lookup.signal]) : lookup.signal;
  const listing = cninfoAttachment(candidate, (url, init) => get(url, { ...init, signal: lookupSignal }))
    .then(attachment => ({ attachment }), (error: unknown) => ({ error }));
  const url = new URL(candidate.网址);
  const match = /^\/notices\/detail\/(\d{6})\/(AN\d+)\.html$/.exec(url.pathname);
  let reprintFailure: unknown;
  if (url.origin === 'https://data.eastmoney.com' && match && match[1] === expectedCode) {
    try {
      const article = await eastmoneyArticle(candidate, match[2]!, signal);
      // 东财正文已就绪，链接不对外展示，无需继续查询巨潮元数据。
      lookup.abort();
      return article;
    } catch (error) {
      signal?.throwIfAborted();
      reprintFailure = error;
    }
  }

  const request: typeof get = (url, init) => get(url, { ...init, signal });
  const result = await listing;
  signal?.throwIfAborted();
  let failure: unknown;
  try {
    if ('error' in result) throw result.error;
    return await cninfoArticle(result.attachment, request, signal);
  } catch (error) {
    signal?.throwIfAborted();
    failure = reprintFailure ?? error;
  }
  const exchangeReader = expectedCode.startsWith('6') ? sseArticle : /^(?:0|3)/.test(expectedCode) ? szseArticle : undefined;
  if (exchangeReader) {
    try {
      const article = await exchangeReader(candidate, expectedCode, request, signal);
      if (article) return article;
    } catch {
      signal?.throwIfAborted();
    }
  }
  throw failure;
}

export class AnnouncementReader implements AnnouncementReaderPort {
  private readonly cache: SingleFlightTtlCache<AnnouncementReadResult>;
  private readonly now: () => number;

  constructor(options: AnnouncementReaderOptions = {}) {
    this.now = options.now ?? Date.now;
    this.cache = new SingleFlightTtlCache<AnnouncementReadResult>({
      ttlMs: options.ttlMs ?? DEFAULT_CACHE_TTL_MS,
      maxEntries: options.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES,
    });
  }

  clearCache(): void {
    this.cache.clear();
  }

  async read(input: unknown, expectedCode: string, signal?: AbortSignal): Promise<AnnouncementReadResult> {
    const candidate = noticeSchema.parse(input);
    if (candidate.代码 !== expectedCode) throw new AnnouncementReadError('official_match_not_found');
    // 东方财富会在原公告标题前附加“证券简称:”，只移除本证券的前缀。
    candidate.公告标题 = issuerTitle(candidate.公告标题, candidate.名称);
    signal?.throwIfAborted();

    const cacheKey = `${expectedCode}:${candidate.网址}:${candidate.公告日期}:${candidate.公告标题}`;
    const article = await this.cache.getOrLoad({
      key: cacheKey,
      nowMs: this.now,
      signal,
      fetcher: fetchSignal => fetchAnnouncementArticle(candidate, expectedCode, fetchSignal),
    });
    return { ...article };
  }
}
