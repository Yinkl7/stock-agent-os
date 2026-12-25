import { z } from 'zod';

export interface DeepSeekReadResult {
  url: string;
  title: string;
  publishedAt: string;
  summary: string;
  status: 'success' | 'failed' | 'not_read';
}
export interface DeepSeekReadReport { results: DeepSeekReadResult[]; summary: string }
export interface DeepSeekReadOptions { apiKey: string; baseUrl: string; fetcher?: typeof fetch }
export interface DeepSeekSearchResult { title: string; url: string; publishedAt: string; excerpt: string; siteName: string }
export interface DeepSeekSearchReport { results: DeepSeekSearchResult[] }

const responseSchema = z.object({ content: z.array(z.unknown()) });
const serverCall = z.object({ type: z.literal('server_tool_use'), id: z.string().min(1), name: z.literal('deepseek_read_url'), input: z.object({ action: z.literal('read_link'), url: z.httpUrl() }) });
const serverResult = z.object({ type: z.literal('web_fetch_tool_result'), tool_use_id: z.string().min(1), kind: z.literal('read_link'), content: z.object({ url: z.httpUrl(), title: z.string().optional(), published_at: z.string().nullable().optional(), content: z.object({ error_code: z.string().optional() }).passthrough().optional() }) });
const summariesSchema = z.object({ items: z.array(z.object({ url: z.httpUrl(), title: z.string(), publishedAt: z.string(), summary: z.string() })) });
const searchBlock = z.object({ type: z.literal('web_search_tool_result'), content: z.array(z.unknown()) });
const searchResult = z.object({
  title: z.string().trim().min(1).max(500),
  url: z.httpUrl().max(2000),
  page_age: z.string().nullable().optional(),
  snippet: z.string().optional(),
  site_name: z.string().nullable().optional(),
});

function normalizeUrl(value: string): string {
  const url = new URL(value);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) throw new Error('仅支持不包含凭据的 HTTP(S) 链接');
  return url.toString();
}

function validateDeepSeekEndpoint(options: DeepSeekReadOptions, label: string): URL {
  if (!options.apiKey || !options.baseUrl) throw new Error(`DeepSeek ${label}配置不可用`);
  const base = new URL(options.baseUrl);
  if (base.protocol !== 'https:' || base.hostname !== 'api.deepseek.com' || base.username || base.password) {
    throw new Error('DeepSeek API 地址无效');
  }
  return new URL('v1/messages', options.baseUrl.replace(/\/$/, '') + '/');
}

export async function searchDeepSeekWeb(query: string, options: DeepSeekReadOptions): Promise<DeepSeekSearchReport> {
  const normalizedQuery = query.trim();
  if (!normalizedQuery || normalizedQuery.length > 2000) throw new Error('搜索内容长度无效');
  const endpoint = validateDeepSeekEndpoint(options, '搜索');

  const response = await (options.fetcher ?? fetch)(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': options.apiKey },
    body: JSON.stringify({
      model: 'deepseek-flash',
      max_tokens: 4096,
      thinking: { type: 'disabled' },
      tools: [{ type: 'deepseek_web_search', name: 'deepseek_web_search' }],
      messages: [{ role: 'user', content: '请使用联网搜索工具搜索以下内容，优先公司、交易所及监管机构原始来源。返回搜索结果，不要补充搜索结果中没有的事实。查询内容：'+normalizedQuery }],
    }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`DeepSeek 搜索请求失败（HTTP ${response.status}）`);
  }
  const body = responseSchema.parse(await response.json());
  const unique = new Map<string, DeepSeekSearchResult>();
  for (const block of body.content) {
    const parsedBlock = searchBlock.safeParse(block);
    if (!parsedBlock.success) continue;
    for (const raw of parsedBlock.data.content) {
      const parsed = searchResult.safeParse(raw);
      if (!parsed.success) continue;
      const item = parsed.data;
      if (!unique.has(item.url)) unique.set(item.url, {
        title: item.title,
        url: item.url,
        publishedAt: item.page_age ?? '',
        excerpt: item.snippet ?? '',
        siteName: item.site_name ?? '',
      });
    }
  }
  return { results: [...unique.values()] };
}

export async function readDeepSeekUrls(urls: string[], options: DeepSeekReadOptions): Promise<DeepSeekReadReport> {
  const requested = [...new Set(urls.map(normalizeUrl))];
  if (requested.length < 1 || requested.length > 10) throw new Error('一次需提供 1 到 10 个不同的 HTTP(S) 链接');
  const endpoint = validateDeepSeekEndpoint(options, '阅读');

  const response = await (options.fetcher ?? fetch)(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': options.apiKey },
    body: JSON.stringify({
      model: 'deepseek-flash',
      max_tokens: 8192,
      thinking: { type: 'disabled' },
      tools: [{ type: 'deepseek_read_url', name: 'deepseek_read_url' }],
      messages: [{ role: 'user', content: '请逐一读取以下链接。仅依据每个页面已读取的正文，分别生成约 600 个中文字符的事实摘要，包含公告事项、关键数据和安排，不作关注评级或投资建议。只返回 JSON 对象，格式为 {"items":[{"url":"原始链接","title":"页面标题","publishedAt":"页面发布日期或空字符串","summary":"事实摘要"}]}。每个成功读取的链接必须恰好有一项，链接必须原样复制。无法读取的链接仍返回一项且 summary 为空。不得推测页面未提供的信息。链接如下\n'+requested.join('\n') }],
    }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`DeepSeek 阅读请求失败（HTTP ${response.status}）`);
  }
  const body = responseSchema.parse(await response.json());
  const calls = new Map<string, string>();
  const results = new Map<string, z.infer<typeof serverResult>>();
  const summaries: string[] = [];
  for (const block of body.content) {
    const call = serverCall.safeParse(block);
    if (call.success) {
      if (calls.has(call.data.id) || !requested.includes(call.data.input.url)) throw new Error('DeepSeek 阅读调用与请求链接无法匹配');
      calls.set(call.data.id, call.data.input.url);
      continue;
    }
    const result = serverResult.safeParse(block);
    if (result.success) {
      const calledUrl = calls.get(result.data.tool_use_id);
      if (!calledUrl || calledUrl !== result.data.content.url || results.has(result.data.tool_use_id)) throw new Error('DeepSeek 阅读结果与工具调用无法匹配');
      results.set(result.data.tool_use_id, result.data);
      continue;
    }
    const text = z.object({ type: z.literal('text'), text: z.string() }).safeParse(block);
    if (text.success && text.data.text.trim()) summaries.push(text.data.text.trim());
  }

  const text = summaries.join('\n').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let summaryItems: ReturnType<typeof summariesSchema.safeParse> | undefined;
  try { summaryItems = summariesSchema.safeParse(JSON.parse(text)); } catch { summaryItems = undefined; }
  const summaryByUrl = new Map<string, z.infer<typeof summariesSchema>['items'][number]>();
  if (summaryItems?.success) {
    for (const item of summaryItems.data.items) {
      if (!requested.includes(item.url) || summaryByUrl.has(item.url)) throw new Error('DeepSeek 摘要与请求链接无法匹配');
      summaryByUrl.set(item.url, item);
    }
  }
  const readResults = requested.map(url => {
    const matchingCalls = [...calls].filter(([, calledUrl]) => calledUrl === url);
    if (matchingCalls.length > 1) throw new Error('DeepSeek 为同一链接返回了重复读取调用');
    if (!matchingCalls.length) return { url, title: '', publishedAt: '', summary: '', status: 'not_read' as const };
    const result = results.get(matchingCalls[0]![0]);
    if (!result) return { url, title: '', publishedAt: '', summary: '', status: 'failed' as const };
    const failed = !!result.content.content?.error_code;
    const summary = summaryByUrl.get(url);
    const verifiedSummary = summary?.summary.trim() ?? '';
    const metadataDate = result.content.published_at ?? '';
    const hasMetadataTitle = !!result.content.title;
    const readable = !failed && !!summary && (!hasMetadataTitle || summary.title === result.content.title) && (!metadataDate || summary.publishedAt === metadataDate) && !!summary.title.trim() && !!verifiedSummary;
    return { url, title: summary?.title ?? '', publishedAt: summary?.publishedAt ?? '', summary: readable ? verifiedSummary : '', status: readable ? 'success' as const : 'failed' as const };
  });
  return { results: readResults, summary: summaries.join('\n\n') };
}
