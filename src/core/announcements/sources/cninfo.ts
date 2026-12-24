import { z } from 'zod';
import type { Notice } from '../candidates.js';
import { AnnouncementReadError, type AnnouncementArticle } from '../types.js';
import { type get, metadata, responseBytes, maxPdfBytes } from '../http.js';
import { pdfArticle } from '../pdf.js';
import { dayAtShanghai, normalizeTitle } from '../identity.js';

const text = z.string().trim().min(1);

const companySchema = z.array(z.object({ code: z.string(), orgId: text, type: text.optional() }).passthrough());
const announcementSchema = z.object({
  announcements: z.array(z.object({
    secCode: z.string(), secName: text, orgId: text, announcementId: text,
    announcementTitle: text, announcementTime: z.number(), adjunctUrl: text.optional(), adjunctType: text.optional(),
  }).passthrough()).nullable(),
}).passthrough();

function exchange(code: string): { column: string; plate: string } {
  if (code.startsWith('6')) return { column: 'sse', plate: 'sh' };
  if (/^(?:4|8|92)/.test(code)) return { column: 'bse', plate: 'bj' };
  return { column: 'szse', plate: 'sz' };
}

export async function cninfoArticle(candidate: Notice, expectedCode: string, request: typeof get, signal?: AbortSignal): Promise<AnnouncementArticle> {
  const { column, plate } = exchange(expectedCode);
  const search = new URL('https://www.cninfo.com.cn/new/information/topSearch/query');
  const companyResponse = await request(search, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8', referer: 'https://www.cninfo.com.cn/' },
    body: new URLSearchParams({ keyWord: expectedCode, maxNum: '10' }),
  });
  const companies = companySchema.safeParse(await metadata(companyResponse));
  const company = companies.success ? companies.data.find(item => item.code === expectedCode) : undefined;
  if (!company) throw new AnnouncementReadError('official_source_unavailable');

  const query = new URL('https://www.cninfo.com.cn/new/hisAnnouncement/query');
  const params = new URLSearchParams({
    pageNum: '1', pageSize: '30', column, tabName: 'fulltext', plate,
    stock: `${expectedCode},${company.orgId}`, searchkey: candidate.公告标题,
    secid: '', category: '', trade: '', seDate: `${candidate.公告日期}~${candidate.公告日期}`,
    sortName: '', sortType: '', isHLtitle: 'false',
  });
  const result = await request(query, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8', referer: 'https://www.cninfo.com.cn/' },
    body: params,
  });
  const parsed = announcementSchema.safeParse(await metadata(result));
  if (!parsed.success) throw new AnnouncementReadError('official_source_unavailable');
  const matches = (parsed.data.announcements ?? []).filter(item => item.secCode === expectedCode
    && item.orgId === company.orgId && dayAtShanghai(item.announcementTime) === candidate.公告日期
    && normalizeTitle(item.announcementTitle) === normalizeTitle(candidate.公告标题));
  if (matches.length !== 1) throw new AnnouncementReadError('official_match_not_found');

  const match = matches[0]!;
  const detail = new URL('https://www.cninfo.com.cn/new/disclosure/detail');
  detail.search = new URLSearchParams({ plate, orgId: match.orgId, stockCode: expectedCode,
    announcementId: match.announcementId, announcementTime: String(match.announcementTime) }).toString();
  if (match.adjunctUrl && (match.adjunctType?.toUpperCase() === 'PDF' || /\.pdf(?:$|\?)/i.test(match.adjunctUrl))) {
    const attachment = new URL(match.adjunctUrl, 'https://static.cninfo.com.cn/');
    if (attachment.hostname !== 'static.cninfo.com.cn' || !attachment.pathname.startsWith('/finalpage/')) {
      throw new AnnouncementReadError('official_source_unavailable');
    }
    const pdfResponse = await request(attachment, { headers: { referer: detail.href } });
    return pdfArticle(expectedCode, match.secName, match.announcementTitle, candidate.公告日期,
      attachment, await responseBytes(pdfResponse, maxPdfBytes), signal);
  }
  throw new AnnouncementReadError('body_unavailable');
}
