import { renderNews } from '../news.js';
import { buildPrompt, type EvidenceItem, type MemberExecutionResult } from '../protocol.js';
import {
  buildPayload,
  clipSummary,
  formatBeijingTime,
  nextTempId,
  uniqueStrings,
  type MemberExecutionInput,
} from './shared.js';

export async function runWebSearchCapability(
  input: MemberExecutionInput,
  existingItems: EvidenceItem[] = input.evidence.items,
): Promise<MemberExecutionResult> {
  if (input.targetBot.defaultCli !== 'claude') {
    return {
      status: 'failed',
      text: '资讯助手不可用，请检查是否启用及 Claude 配置。',
      evidenceItems: [],
      gaps: ['资讯助手未配置 Claude CLI，无法执行联网检索'],
      degradedReason: 'news_cli_unavailable',
    };
  }
  input.onProgress?.('资讯助手正在联网查证公开资料…');
  const payload = buildPayload(input, existingItems);
  const prompt = buildPrompt(input.targetBot, false, input.bots, input.goal, [], 0, input.now, payload);
  const response = await input.runAi(input.targetBot, prompt, input.signal, input.now, input.goal, { mode: 'news_search' });
  input.signal.throwIfAborted();
  if (response.action !== 'reply') {
    return {
      status: 'failed',
      text: '成员禁止派发任务，任务处理失败。',
      evidenceItems: [],
      gaps: ['资讯助手返回了非法的派发动作'],
      degradedReason: 'invalid_member_action',
    };
  }
  const search = response.search;
  if (!search) {
    return {
      status: 'failed',
      text: '资讯助手未返回可核实的检索证据，无法核实本次资讯。',
      evidenceItems: [],
      gaps: ['未返回可核实的联网检索证据'],
      degradedReason: 'missing_search_evidence',
    };
  }

  const evidenceItems: EvidenceItem[] = [];
  for (const source of search.sources) {
    evidenceItems.push({
      id: nextTempId('S', existingItems, evidenceItems),
      kind: 'web_search',
      title: source.title,
      summary: clipSummary(source.summary),
      url: source.url,
      publishedAt: source.publishedAt === '未知' ? undefined : source.publishedAt,
      fetchedAt: search.searchedAt || formatBeijingTime(input.now),
      sourceLabel: '联网公开检索',
    });
  }

  const gaps = [...(search.gap ? [search.gap] : [])];
  if (search.supplement.length) {
    gaps.push(`另有 ${search.supplement.length} 条补充资料因发布时间无法确认未计入可引用证据。`);
  }
  const uniqueGaps = uniqueStrings(gaps);
  const rendered = renderNews(search);

  if (search.status === 'failed' || search.status === 'missing' || search.status === 'unverified') {
    return {
      status: 'failed',
      text: rendered || '联网检索失败或结果未能核实。',
      search,
      evidenceItems: [],
      gaps: uniqueGaps.length ? uniqueGaps : ['联网检索未通过可信校验'],
      degradedReason: `search_${search.status}`,
    };
  }
  if (search.status === 'empty' || !evidenceItems.length) {
    return {
      status: 'empty',
      text: rendered || '本次检索未找到匹配资料，无法据此判断事件是否发生。',
      search,
      evidenceItems: [],
      gaps: uniqueGaps,
    };
  }
  return {
    status: search.status === 'partial' || uniqueGaps.length > 0 ? 'partial' : 'success',
    text: rendered,
    search,
    evidenceItems,
    gaps: uniqueGaps,
    ...(search.status === 'partial' ? { degradedReason: 'search_partial' } : {}),
  };
}
