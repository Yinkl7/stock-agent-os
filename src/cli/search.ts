import { z } from 'zod';
import type { Evidence } from '../core/news.js';

const call = z.object({ type: z.literal('tool_use'), name: z.literal('WebSearch'), id: z.string().min(1), input: z.object({ query: z.string() }) });
const result = z.object({ type: z.literal('tool_result'), tool_use_id: z.string(), is_error: z.boolean().optional() });
const group = z.object({ tool_use_id: z.string().min(1), content: z.array(z.unknown()) });
const link = z.object({ title: z.string().trim().min(1).max(400), url: z.httpUrl().max(1400).refine(url => !/[\s<>]/.test(url) && !new URL(url).username) });
const payload = z.object({ query: z.string(), results: z.array(z.union([group, z.string()])) });
const message = z.object({ type: z.enum(['assistant', 'user']), session_id: z.string(), message: z.object({ content: z.array(z.unknown()) }), tool_use_result: z.unknown().optional() });
const readCall = z.object({ type: z.literal('tool_use'), name: z.literal('mcp__deepseek_reader__deepseek_read_url'), id: z.string().min(1), input: z.object({ urls: z.array(z.httpUrl()).min(1).max(10) }) });
const deepSeekSearchCall = z.object({ type: z.literal('tool_use'), name: z.literal('mcp__deepseek_reader__deepseek_web_search'), id: z.string().min(1), input: z.object({ query: z.string().trim().min(1).max(2000) }) });
const deepSeekSearchReport = z.object({ results: z.array(z.object({ title: z.string(), url: z.httpUrl(), publishedAt: z.string(), excerpt: z.string(), siteName: z.string() })) });
const readReport = z.object({ results: z.array(z.object({ url: z.httpUrl(), title: z.string(), publishedAt: z.string(), summary: z.string(), status: z.enum(['success','failed','not_read']) })) });

export function isSearchCall(line: string) {
  const event = message.safeParse(JSON.parse(line));
  return event.success && event.data.type === 'assistant' && event.data.message.content.some(block => call.safeParse(block).success || deepSeekSearchCall.safeParse(block).success);
}

// Claude Code 2.1.61 的外层 tool_use_id 关联 WebSearch，内层 id 属于服务端搜索。
export function collectEvidence(events: unknown[], session: string): Evidence {
  const pending = new Map<string, string>();
  const pendingDeepSeekSearches = new Map<string, string>();
  const pendingReads = new Map<string, string[]>();
  const evidence: Evidence = { called: false, failed: false, incomplete: false, completed: false, links: [], reads: [] };
  for (const event of events) {
    const parsed = message.safeParse(event);
    if (!parsed.success || parsed.data.session_id !== session) continue;
    const { type, message: { content }, tool_use_result } = parsed.data;
    if (type === 'assistant') {
      for (const block of content) {
        const use = call.safeParse(block);
        if (use.success) {
          evidence.called = true;
          pending.set(use.data.id, use.data.input.query);
          continue;
        }
        const deepSeekSearch = deepSeekSearchCall.safeParse(block);
        if (deepSeekSearch.success) {
          evidence.called = true;
          pendingDeepSeekSearches.set(deepSeekSearch.data.id, deepSeekSearch.data.input.query);
          continue;
        }
        const read = readCall.safeParse(block);
        if (read.success) pendingReads.set(read.data.id, read.data.input.urls);
      }
      continue;
    }
    if (content.length !== 1) continue;
    const response = result.safeParse(content[0]);
    if (!response.success) continue;
    const id = response.data.tool_use_id;
    const deepSeekQuery = pendingDeepSeekSearches.get(id);
    if (deepSeekQuery !== undefined) {
      pendingDeepSeekSearches.delete(id);
      if (response.data.is_error) { evidence.failed = true; continue; }
      const payloadText = content.flatMap(block => {
        const parsed = z.object({ type: z.literal('tool_result'), content: z.array(z.unknown()).optional() }).safeParse(block);
        if (!parsed.success) return [];
        return (parsed.data.content ?? []).flatMap(part => {
          const text = z.object({ type: z.literal('text'), text: z.string() }).safeParse(part);
          return text.success ? [text.data.text] : [];
        });
      }).join('\n');
      let report: z.infer<typeof deepSeekSearchReport> | undefined;
      try { report = deepSeekSearchReport.parse(JSON.parse(payloadText)); } catch { evidence.incomplete = true; }
      evidence.completed = true;
      for (const item of report?.results ?? []) {
        evidence.links.push({ title: item.title, url: item.url, excerpts: item.excerpt ? [item.excerpt+' '+item.url] : [] });
      }
      continue;
    }
    const requestedReads = pendingReads.get(id);
    if (requestedReads) {
      pendingReads.delete(id);
      const payloadText = content.flatMap(block => {
        const parsed = z.object({ type: z.literal('tool_result'), content: z.array(z.unknown()).optional(), is_error: z.boolean().optional() }).safeParse(block);
        if (!parsed.success) return [];
        if (parsed.data.is_error) evidence.incomplete = true;
        return (parsed.data.content ?? []).flatMap(part => {
          const text = z.object({ type: z.literal('text'), text: z.string() }).safeParse(part);
          return text.success ? [text.data.text] : [];
        });
      }).join('\n');
      let report: z.infer<typeof readReport> | undefined;
      try { report = readReport.parse(JSON.parse(payloadText)); } catch { evidence.incomplete = true; }
      const returned = new Map<string,z.infer<typeof readReport>['results'][number]>();
      for (const item of report?.results ?? []) {
        if (!requestedReads.includes(item.url) || returned.has(item.url)) { evidence.incomplete = true; continue; }
        returned.set(item.url,item);
      }
      for (const url of requestedReads) {
        const item = returned.get(url);
        if (!item || item.status !== 'success' || !item.title || !item.summary.trim()) evidence.incomplete = true;
        evidence.reads.push({ url, title: item?.title ?? '', publishedAt: item?.publishedAt ?? '', summary: item?.summary ?? '', status: item?.status ?? 'failed' });
      }
      continue;
    }
    const query = pending.get(id);
    if (query === undefined) continue;
    pending.delete(id);
    if (response.data.is_error) { evidence.failed = true; continue; }
    const data = payload.safeParse(tool_use_result);
    if (!data.success || data.data.query !== query) { evidence.incomplete = true; continue; }
    const { results } = data.data;
    const lines = results.filter(part => typeof part === 'string').flatMap(part => part.split('\n'));
    if (lines.some(line => line.startsWith('Web search error:'))) evidence.failed = true;
    for (const part of results) {
      if (typeof part === 'string') continue;
      evidence.completed = true;
      for (const value of part.content) {
        const source = link.safeParse(value);
        if (!source.success) { evidence.incomplete = true; continue; }
        const { title, url } = source.data;
        // 只关联唯一链接所在行，避免将另一篇报道的时间或摘要挪到此来源。
        const excerpts = lines.filter(line => {
          const urls = line.match(/https?:\/\/[^\s)\]<>]+/g);
          return urls?.length === 1 && urls[0] === url;
        });
        evidence.links.push({ title, url, excerpts });
      }
    }
  }
  if (pending.size) evidence.incomplete = true;
  if (pendingDeepSeekSearches.size) evidence.incomplete = true;
  if (pendingReads.size) evidence.incomplete = true;
  return evidence;
}
