import { z } from 'zod';
import type { Notice } from '../candidates.js';
import { AnnouncementReadError, type AnnouncementArticle } from '../types.js';
import { type get, metadata, responseBytes, responseText, maxMetadataBytes, maxPdfBytes } from '../http.js';
import { pdfArticle } from '../pdf.js';
import { normalizeTitle, issuerTitle } from '../identity.js';

const text = z.string().trim().min(1);

export async function szseArticle(candidate: Notice, code: string, request: typeof get, signal?: AbortSignal): Promise<AnnouncementArticle | undefined> {
  const endpoint = new URL('https://www.szse.cn/api/disc/announcement/annList');
  const response = await request(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', referer: 'https://www.szse.cn/disclosure/listed/notice/index.html' },
    body: JSON.stringify({ seDate: [candidate.公告日期, candidate.公告日期], channelCode: ['listedNotice_disc'], pageSize: 50, pageNum: 1, stock: [code] }),
  });
  const parsed = z.object({ data: z.array(z.object({
    title: text, publishTime: text, attachPath: text, secCode: z.array(z.string()), secName: z.array(text),
  }).passthrough()) }).passthrough().safeParse(await metadata(response));
  if (!parsed.success) throw new AnnouncementReadError('official_source_unavailable');
  const matches = parsed.data.data.filter(item => item.secCode.includes(code)
    && item.publishTime.slice(0, 10) === candidate.公告日期
    && normalizeTitle(issuerTitle(item.title, candidate.名称)) === normalizeTitle(candidate.公告标题));
  if (matches.length !== 1) return;
  const match = matches[0]!;
  const index = match.secCode.indexOf(code);
  if (match.secCode.length !== match.secName.length || index !== match.secCode.lastIndexOf(code)) return;
  const name = match.secName[index];
  if (!name) return;
  const attachment = new URL(match.attachPath, 'https://disc.static.szse.cn/');
  if (
    attachment.protocol !== 'https:'
    || attachment.port
    || attachment.username
    || attachment.password
    || attachment.hostname !== 'disc.static.szse.cn'
    || !attachment.pathname.startsWith('/disc/')
  ) {
    throw new AnnouncementReadError('official_source_unavailable');
  }
  const file = await request(attachment, { headers: { referer: endpoint.href } });
  return pdfArticle(code, name, match.title, candidate.公告日期,
    attachment, await responseBytes(file, maxPdfBytes), signal);
}

export async function sseArticle(candidate: Notice, code: string, request: typeof get, signal?: AbortSignal): Promise<AnnouncementArticle | undefined> {
  const endpoint = new URL('https://query.sse.com.cn/security/stock/queryCompanyBulletinNew.do');
  endpoint.search = new URLSearchParams({
    isPagination: 'true', productId: code, SECURITY_CODE: code, BULLETIN_TYPE: 'ALL',
    START_DATE: candidate.公告日期, END_DATE: candidate.公告日期, securityType: '0001',
    'pageHelp.pageSize': '50', 'pageHelp.pageNo': '1', 'pageHelp.beginPage': '1',
    'pageHelp.cacheSize': '5', 'pageHelp.endPage': '1',
  }).toString();
  const response = await request(endpoint, { headers: { referer: 'https://www.sse.com.cn/' } });
  const raw = await responseText(response, maxMetadataBytes);
  const trimmed = raw.trim();
  let json: unknown;
  try {
    if (trimmed.startsWith('{')) {
      json = JSON.parse(trimmed);
    } else {
      const open = trimmed.indexOf('(');
      const close = trimmed.lastIndexOf(')');
      if (open < 0 || close <= open) {
        throw new AnnouncementReadError('official_source_unavailable');
      }
      json = JSON.parse(trimmed.slice(open + 1, close));
    }
  } catch (error) {
    if (error instanceof AnnouncementReadError) throw error;
    throw new AnnouncementReadError('official_source_unavailable');
  }
  const parsed = z.object({ result: z.array(z.object({ TITLE: text, SECURITY_CODE: z.string(), URL: text }).passthrough()).optional() }).passthrough().safeParse(json);
  if (!parsed.success) throw new AnnouncementReadError('official_source_unavailable');
  const matches = (parsed.data.result ?? []).filter(item => item.SECURITY_CODE === code
    && normalizeTitle(item.TITLE) === normalizeTitle(candidate.公告标题));
  const dated = matches.flatMap(item => {
    try {
      const url = new URL(item.URL, 'https://static.sse.com.cn');
      const match = /^\/disclosure\/listedinfo\/announcement\/c\/new\/(\d{4}-\d{2}-\d{2})\//.exec(url.pathname);
      return url.protocol === 'https:'
        && !url.port
        && !url.username
        && !url.password
        && url.hostname === 'static.sse.com.cn'
        && match?.[1] === candidate.公告日期
        ? [{ item, url }]
        : [];
    } catch { return []; }
  });
  if (dated.length !== 1) return;
  const { item, url } = dated[0]!;
  const file = await request(url, { headers: { referer: endpoint.origin } });
  return pdfArticle(code, candidate.名称, item.TITLE, candidate.公告日期, url, await responseBytes(file, maxPdfBytes), signal);
}
