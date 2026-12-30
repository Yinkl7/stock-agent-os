import { localTime, renderNews, type SearchReport } from './news.js';
import type {
  Action,
  EvidenceBundle,
  EvidenceItem,
  PriorMemberReport,
  Report,
} from './protocol.js';

export interface MemberExecutionOutcome {
  status: 'success' | 'partial' | 'empty' | 'failed';
  text: string;
  search?: SearchReport;
  evidenceItems: EvidenceItem[];
  gaps: string[];
  degradedReason?: string;
  quickAddStocks?: { code: string; name: string }[];
}

function normalizeTitleKey(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

function evidenceDedupKey(item: EvidenceItem): string {
  switch (item.kind) {
    case 'web_search':
      return `web_search:${item.url ?? item.title}`;
    case 'announcement':
      return item.url
        ? `announcement:url:${item.url}`
        : `announcement:${item.code ?? ''}:${normalizeTitleKey(item.title)}:${item.publishedAt ?? ''}`;
    case 'aktools_data':
      return `aktools_data:${item.code ?? ''}:${item.title}`;
  }
}

function evidencePrefix(kind: EvidenceItem['kind']): 'S' | 'D' | 'N' {
  if (kind === 'web_search') return 'S';
  if (kind === 'announcement') return 'N';
  return 'D';
}

export function appendEvidenceToBundle(
  bundle: EvidenceBundle,
  seenKeys: Set<string>,
  seenGaps: Set<string>,
  newItems: readonly EvidenceItem[],
  newGaps: readonly string[],
): EvidenceBundle {
  const counts = {
    S: bundle.items.filter(item => item.id.startsWith('S')).length,
    D: bundle.items.filter(item => item.id.startsWith('D')).length,
    N: bundle.items.filter(item => item.id.startsWith('N')).length,
  };
  for (const item of newItems) {
    const key = evidenceDedupKey(item);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const prefix = evidencePrefix(item.kind);
    counts[prefix]++;
    bundle.items.push({ ...item, id: `${prefix}${counts[prefix]}` });
  }
  for (const rawGap of newGaps) {
    const gap = rawGap.trim();
    if (!gap || seenGaps.has(gap)) continue;
    seenGaps.add(gap);
    bundle.gaps.push(gap);
  }
  return {
    createdAt: bundle.createdAt,
    items: [...bundle.items],
    gaps: [...bundle.gaps],
  };
}

export function toPriorReports(reports: readonly Report[]): PriorMemberReport[] {
  return reports.map(({ memberId, instruction, result }) => ({ memberId, instruction, result }));
}

export function legacySearchOutcome(result: Action & { search?: SearchReport }, isNews: boolean, now: number): MemberExecutionOutcome {
  if (!isNews) {
    return { status: 'success', text: result.text, evidenceItems: [], gaps: [] };
  }
  const search = result.search;
  if (!search) {
    return {
      status: 'failed',
      text: '没有检索证据，无法核实来源。',
      evidenceItems: [],
      gaps: ['没有检索证据'],
      degradedReason: 'missing_search_evidence',
    };
  }
  const fetchedAt = search.searchedAt || `${localTime(now)} 北京时间`;
  const evidenceItems: EvidenceItem[] = search.sources.map((source, index) => ({
    id: `S${index + 1}`,
    kind: 'web_search',
    title: source.title,
    summary: source.summary,
    url: source.url,
    ...(source.publishedAt && source.publishedAt !== '未知' ? { publishedAt: source.publishedAt } : {}),
    fetchedAt,
    sourceLabel: '联网公开检索',
  }));
  const gaps = [
    ...(search.gap ? [search.gap] : []),
    ...(search.supplement.length ? [`另有 ${search.supplement.length} 条补充资料因发布时间无法确认未计入可引用证据。`] : []),
  ];
  if (!search.sources.length) {
    return {
      status: search.status === 'failed' || search.status === 'missing' || search.status === 'unverified' ? 'failed' : 'empty',
      text: renderNews(search),
      search,
      evidenceItems: [],
      gaps,
    };
  }
  return {
    status: search.status === 'partial' || gaps.length ? 'partial' : 'success',
    text: result.text,
    search,
    evidenceItems,
    gaps,
  };
}
