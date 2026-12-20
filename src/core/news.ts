import { z } from 'zod';

export interface Evidence {
  called: boolean;
  failed: boolean;
  incomplete: boolean;
  completed: boolean;
  links: Array<{ title: string; url: string; excerpts: string[] }>;
}
export interface Source { id: string; title: string; url: string; summary: string; publishedAt: string }
export interface SearchLink { title: string; url: string }
export interface SearchReport {
  status: 'success' | 'partial' | 'empty' | 'failed' | 'missing' | 'unverified';
  searchedAt: string;
  sources: Source[];
  supplement: Source[];
  searchLinks?: SearchLink[];
  gap: string;
}
const item = z.strictObject({ url: z.string(), summary: z.string().trim().min(1).max(350), event: z.string().trim().min(1), primary: z.boolean() });
const selection = z.strictObject({
  kind: z.enum(['news', 'background']), items: z.array(z.unknown()),
  limit: z.number().int().positive().optional(), from: z.iso.date().optional(), to: z.iso.date().optional(),
  zone: z.string().default('Asia/Shanghai'),
});
export function localTime(ms: number, zone = 'Asia/Shanghai'): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'medium' }).format(ms);
}

// CLI 不提供单独的发布时间。只读带发布标识的时间，保留日期/分钟/秒精度。
function publication(text: string, zone: string) {
  const match = /(?:发布时间|发布日期|发布于|发表于|published(?: on| at)?)\s*[:：]?\s*(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})日?(?:[ T](\d\d?):(\d\d)(:\d\d)?(Z|[+-]\d\d:\d\d)?)?/i.exec(text);
  if (!match) return;
  const [,year,month,day,hour,minute,seconds,offset] = match;
  const date = [year, month!.padStart(2,'0'), day!.padStart(2,'0')].join('-');
  if (!z.iso.date().safeParse(date).success) return;
  if (!hour) return { day: date, label: date };
  const stamp = Date.parse(date+'T'+hour.padStart(2,'0')+':'+minute+(seconds ?? '')+(offset ?? '+08:00'));
  if (!Number.isFinite(stamp)) return;
  const label = localTime(stamp, zone).slice(0, seconds ? 19 : 16);
  return { day: label.slice(0,10), label, stamp };
}

export function verifyNews(text: string, evidence: Evidence, cutoff: number, searched: number, goal: string): SearchReport {
  const links = new Map<string, SearchLink>();
  for (const link of evidence.links) if (!links.has(link.url)) links.set(link.url, { title: link.title, url: link.url });
  const report: SearchReport = { status: 'unverified', searchedAt: evidence.called ? localTime(searched)+' 北京时间' : '', sources: [], supplement: [], searchLinks: [...links.values()].slice(0, 10), gap: '' };
  function finish(status: SearchReport['status'], gap: string) { return { ...report, status, gap }; }
  const invalid = () => finish('unverified', '无法核实本次检索结果或来源，请重试。');
  const empty = () => finish('empty', '本次检索未找到匹配资料，无法据此判断事件是否发生。');
  if (!evidence.called) return finish('missing', '未调用 WebSearch，无法核实本次资讯。');
  if (!evidence.links.length && evidence.failed) return finish('failed', '检索失败，请稍后重试。');
  if (!evidence.completed) return invalid();
  if (!evidence.links.length) return evidence.incomplete ? invalid() : empty();
  let plan: z.infer<typeof selection>;
  try {
    plan = selection.parse(JSON.parse(text));
    localTime(cutoff, plan.zone);
  } catch { return invalid(); }
  const { kind, zone } = plan;
  const today = localTime(cutoff, zone).slice(0,10);
  // 对明确写出的范围、数量再做本地约束，其余自然语言由资讯助手解析。
  const count = goal.match(/(\d+)\s*条/);
  const limit = count ? Number(count[1]) : plan.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) return invalid();
  let { from, to } = plan;
  const range = goal.match(/(\d{4}-\d{2}-\d{2})\s*(?:至|到|~|—)\s*(\d{4}-\d{2}-\d{2})/);
  if (range) {
    from = range[1];
    to = range[2];
    if (!z.iso.date().safeParse(from).success || !z.iso.date().safeParse(to).success) return invalid();
  } else if (/今天|今日/.test(goal) && !/截至|截止|到今天|至今天|昨天|昨日|以来|之前|以前/.test(goal)) {
    from = to = today;
  }
  if (from && to && from > to) return invalid();
  const recent = kind === 'news';
  const requested = limit ?? (recent ? 10 : undefined);
  const candidates = new Map<string,z.infer<typeof item>>();
  let rejected = evidence.incomplete;
  for (const raw of plan.items) {
    const parsed = item.safeParse(raw);
    if (!parsed.success) { rejected = true; continue; }
    candidates.set(parsed.data.url, parsed.data);
  }
  type Row = { source: Source; event: string; primary: boolean; order: number; stamp: number; extra: boolean };
  const rows: Row[] = [];
  for (const link of evidence.links) {
    const choice = candidates.get(link.url);
    if (!choice) continue;
    const { summary, primary, event } = choice;
    const excerpt = link.excerpts.find(line => line.replace(link.url,'').includes(summary));
    if (!link.title.includes(summary) && !excerpt) continue;
    candidates.delete(link.url);
    const time = publication([link.title, ...link.excerpts].join('\n'), zone);
    if (time && (time.day > today || (from && time.day < from) || (to && time.day > to) || (time.stamp !== undefined && time.stamp > cutoff))) continue;
    const extra = time ? time.stamp === undefined && time.day === today : recent || !!from || !!to;
    const publishedAt = time ? time.label+(time.stamp === undefined ? '' : ' '+zone) : '未知';
    rows.push({ source: { id: '', title: link.title, url: link.url, summary, publishedAt }, primary, event, extra, order: rows.length, stamp: time?.stamp ?? 0 });
  }
  rejected ||= candidates.size > 0;
  if (!rows.length) return rejected || evidence.failed ? invalid() : empty();
  const events = new Map<string,Row>();
  for (const row of rows) {
    const old = events.get(row.event);
    if (!old || (old.extra && !row.extra) || (old.extra === row.extra && !old.primary && row.primary)) events.set(row.event,row);
  }
  if (recent) {
    const days = new Map<string, number>();
    for (const {source} of events.values()) {
      const date = source.publishedAt.slice(0, 10);
      days.set(date, (days.get(date) ?? 0) + 1);
    }
    for (const row of events.values()) {
      if ((days.get(row.source.publishedAt) ?? 0) > 1) row.extra = true;
    }
  }
  const sorted = [...events.values()].sort((a,b) => {
    if (!recent) return Number(b.primary)-Number(a.primary) || a.order-b.order;
    return b.source.publishedAt.slice(0,10).localeCompare(a.source.publishedAt.slice(0,10)) || b.stamp-a.stamp || a.order-b.order;
  });
  for (const row of sorted) {
    const list = row.extra ? report.supplement : report.sources;
    if (requested && list.length >= requested) continue;
    row.source.id = (row.extra ? '补' : 'S')+(list.length+1);
    list.push(row.source);
  }
  const gaps = [];
  if (requested && report.sources.length < requested) gaps.push('符合条件的资料不足 '+requested+' 条。');
  if (report.supplement.length) gaps.push('部分发布时间无法确认，不计入条数。');
  if (rejected) gaps.push('部分引用无法核实，已剔除。');
  if (evidence.failed) gaps.push('部分检索失败。');
  return finish(gaps.length ? 'partial' : 'success',gaps.join(''));
}

function plain(value: string) {
  return value.replace(/[\r\n]/g,' ').replace(/https?:\/\/\S+/gi,'').replace(/([\[\]*_])/g,'\\$1');
}
function renderSource(source: Source) {
  const url = source.url.replace(/\(/g,'%28').replace(/\)/g,'%29');
  return '【'+source.id+'】['+plain(source.title)+']('+url+')\n'+plain(source.summary)+'\n发布时间'+(source.publishedAt === '未知' ? '未知' : ' '+source.publishedAt);
}
export function renderNews(report: SearchReport) {
  const links = !report.sources.length && !report.supplement.length ? report.searchLinks ?? [] : [];
  const result = links.length
    ? '本次检索到 '+links.length+' 个链接，公告正文尚未读取，暂无法核实内容。\n\n搜索结果链接\n'+links.map(link => {
      const url = link.url.replace(/\(/g,'%28').replace(/\)/g,'%29');
      return '- ['+plain(link.title)+']('+url+')';
    }).join('\n')
    : '本次共 '+report.sources.length+' 条。'+report.gap;
  return [report.searchedAt && '检索时间 '+report.searchedAt, result,
    ...report.sources.map(renderSource), report.supplement.length ? '补充资料（不计入条数）' : '', ...report.supplement.map(renderSource)].filter(Boolean).join('\n\n');
}

export function localRequest(goal: string) {
  return /^(你好|您好|嗨|谢谢|hello|hi)[！!。\s]*$/i.test(goal.trim()) ||
    /^(?:请)?(?:只|仅)(?:排版|调整格式|重新排版|格式化)[：:]/.test(goal.trim());
}

export function needsSearch(goal: string) {
  if (localRequest(goal)) return false;
  const selfIntroduction = /(?:介绍.{0,8}(?:你|你们|职责|功能|能力)|(?:你|你们).{0,8}(?:职责|功能|能力).{0,8}介绍)/.test(goal);
  const backgroundRequest = /介绍一下|介绍下|公司简介|企业简介|行业概况|公司背景|企业背景|行业背景|公司情况|企业情况|这家公司|这家企业|该公司|该企业|了解.{0,12}(?:公司|企业|行业|业务|主营|背景)/.test(goal);
  return !selfIntroduction && (backgroundRequest || /新闻|资讯|公告|政策|主营|行业概况|公司简介|行业背景|基础材料|查证|核实|联网|搜索|最新消息|近期动态|财报/.test(goal));
}

export function jointAnswer(report: SearchReport, analysis: string) {
  const ids = new Set(report.sources.map(source => source.id));
  const conclusions: string[] = [];
  const unknown: string[] = [];
  for (const line of analysis.split('\n').map(s => s.trim()).filter(Boolean)) {
    const refs = [...line.matchAll(/\[(S\d+)\]/g)];
    if (/https?:|www\.|\]\(|<|\[[^\]]*\][(\[]/i.test(line) || refs.some(ref => !ids.has(ref[1]!))) {
      unknown.push('存在未核实的引用，已剔除相关结论。');
    } else if (refs.length && !/未知|待核实/.test(line)) {
      conclusions.push(line.replace(/\[(S\d+)\]/g,'【$1】'));
    } else unknown.push('未核实 · '+plain(line));
  }
  return ['**已知事实**', renderNews(report), '**可能影响（推断）**', conclusions.join('\n') || '暂无可追溯的分析。',
    '**未知信息**', unknown.join('\n') || '实际影响及因果关系仍待核实。'].join('\n\n');
}
