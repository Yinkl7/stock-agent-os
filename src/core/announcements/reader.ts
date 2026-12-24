import { noticeSchema } from './candidates.js';
import { get } from './http.js';
import { issuerTitle } from './identity.js';
import { AnnouncementReadError, type AnnouncementArticle } from './types.js';
import { cninfoArticle } from './sources/cninfo.js';
import { sseArticle, szseArticle } from './sources/exchange.js';
import { eastmoneyArticle } from './sources/eastmoney.js';

export class AnnouncementReader {
  async read(input: unknown, expectedCode: string, signal?: AbortSignal): Promise<AnnouncementArticle> {
    const request: typeof get = (url, init) => get(url, { ...init, signal });
    const candidate = noticeSchema.parse(input);
    if (candidate.代码 !== expectedCode) throw new AnnouncementReadError('official_match_not_found');
    // 东方财富会在原公告标题前附加“证券简称:”，只移除本证券的前缀。
    candidate.公告标题 = issuerTitle(candidate.公告标题, candidate.名称);
    signal?.throwIfAborted();
    let primaryFailure: unknown;
    try {
      return await cninfoArticle(candidate, expectedCode, request, signal);
    } catch (error) {
      signal?.throwIfAborted();
      primaryFailure = error;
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
    const url = new URL(candidate.网址);
    const match = /^\/notices\/detail\/(\d{6})\/(AN\d+)\.html$/.exec(url.pathname);
    if (url.origin !== 'https://data.eastmoney.com' || !match || match[1] !== expectedCode) throw primaryFailure;
    return eastmoneyArticle(candidate, match[2]!, signal);
  }
}
