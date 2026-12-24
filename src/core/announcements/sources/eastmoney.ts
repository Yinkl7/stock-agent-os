import { z } from 'zod';
import type { Notice } from '../candidates.js';
import { AnnouncementReadError, type AnnouncementArticle } from '../types.js';
import { metadata, responseBytes, maxPdfBytes } from '../http.js';
import { pdfArticle } from '../pdf.js';
import { normalizeTitle, issuerTitle } from '../identity.js';

const text = z.string().trim().min(1);

const reprintSchema = z.object({
  data: z.object({
    art_code: text, notice_title: text, notice_date: text, notice_content: z.string().nullish(),
    security: z.array(z.object({ stock: text, short_name: text })),
    attach_type: z.literal('0'), attach_url_web: z.httpUrl(),
  }),
});

// 转载源不共用官方域名白名单。仅请求固定详情接口和该公告的附件，拒绝重定向。
export async function eastmoneyArticle(candidate: Notice, id: string, signal?: AbortSignal): Promise<AnnouncementArticle> {
  const endpoint = new URL('https://np-cnotice-wap.eastmoney.com/api/content/ann/rich');
  endpoint.search = new URLSearchParams({
    client_source: 'wap', page_index: '1', is_rich: '1', art_code: id, business: 'WapGonggao',
  }).toString();
  const request = (url: URL) => {
    const timeout = AbortSignal.timeout(15_000);
    return fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  };
  try {
    const parsed = reprintSchema.safeParse(await metadata(await request(endpoint)));
    if (!parsed.success) throw new AnnouncementReadError('reprint_unavailable');
    const { data } = parsed.data;
    const url = new URL(data.attach_url_web);
    if (data.art_code !== id || data.notice_date.slice(0, 10) !== candidate.公告日期
      || !data.security.some(stock => stock.stock === candidate.代码 && stock.short_name === candidate.名称)
      || normalizeTitle(issuerTitle(data.notice_title, candidate.名称)) !== normalizeTitle(candidate.公告标题)
      || url.origin !== 'https://pdf.dfcfw.com' || url.username || url.password
      || url.pathname !== '/pdf/H2_' + id + '_1.pdf') {
      throw new AnnouncementReadError('reprint_mismatch');
    }
    const bytes = await responseBytes(await request(url), maxPdfBytes);
    // 监管批复的列表标题可能缩写。只用已核对的详情提取文号与完整标题，不作摘要正文。
    const approval = candidate.公告标题.endsWith('批复') && typeof data.notice_content === 'string'
      ? normalizeTitle(data.notice_content.slice(0, 300)).match(/证监许可〔\d{4}〕\d+号关于[^。]{1,160}?的批复/u)?.[0]
      : undefined;
    const article = await pdfArticle(candidate.代码, candidate.名称, candidate.公告标题, candidate.公告日期, url, bytes, signal, approval);
    return { ...article, source: 'eastmoney' };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof AnnouncementReadError) {
      if (error.reason === 'body_unavailable') throw new AnnouncementReadError('reprint_unreadable');
      if (error.reason.startsWith('reprint_')) throw error;
    }
    throw new AnnouncementReadError('reprint_unavailable');
  }
}
