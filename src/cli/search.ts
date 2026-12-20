import { z } from 'zod';
import type { Evidence } from '../core/news.js';

const call = z.object({ type: z.literal('tool_use'), name: z.literal('WebSearch'), id: z.string().min(1), input: z.object({ query: z.string() }) });
const result = z.object({ type: z.literal('tool_result'), tool_use_id: z.string(), is_error: z.boolean().optional() });
const group = z.object({ tool_use_id: z.string().min(1), content: z.array(z.unknown()) });
const link = z.object({ title: z.string().trim().min(1).max(400), url: z.httpUrl().max(1400).refine(url => !/[\s<>]/.test(url) && !new URL(url).username) });
const payload = z.object({ query: z.string(), results: z.array(z.union([group, z.string()])) });
const message = z.object({ type: z.enum(['assistant', 'user']), session_id: z.string(), message: z.object({ content: z.array(z.unknown()) }), tool_use_result: z.unknown().optional() });

export function isSearchCall(line: string) {
  const event = message.safeParse(JSON.parse(line));
  return event.success && event.data.type === 'assistant' && event.data.message.content.some(block => call.safeParse(block).success);
}

// Claude Code 2.1.61 的外层 tool_use_id 关联 WebSearch，内层 id 属于服务端搜索。
export function collectEvidence(events: unknown[], session: string): Evidence {
  const pending = new Map<string, string>();
  const evidence: Evidence = { called: false, failed: false, incomplete: false, completed: false, links: [] };
  for (const event of events) {
    const parsed = message.safeParse(event);
    if (!parsed.success || parsed.data.session_id !== session) continue;
    const { type, message: { content }, tool_use_result } = parsed.data;
    if (type === 'assistant') {
      for (const block of content) {
        const use = call.safeParse(block);
        if (!use.success) continue;
        evidence.called = true;
        pending.set(use.data.id, use.data.input.query);
      }
      continue;
    }
    if (content.length !== 1) continue;
    const response = result.safeParse(content[0]);
    if (!response.success) continue;
    const id = response.data.tool_use_id;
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
  return evidence;
}
