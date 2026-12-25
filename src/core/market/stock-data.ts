import type { AkQuery, AkResult, Stock, StockDataClient } from './types.js';
export type { StockDataClient } from './types.js';

const date = /(?<!\d)(?:(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)|(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日?)/gu;
const ignoredNames = new Set(['最近', '最新', '今天', '今日', '昨天', '昨日', '历史', '行情', '股票', '数据', '财报', '公告', '年报', '季报', '利润', '净利润', '板块', '成分股', '成员', '名单', '信息']);
const ignoredPhrases = /影响|有何|什么|自述|伪造|杜撰|错配|异常|空结果|新闻|资讯|清单|列表/u;
const lookupIntent = /(?:查询|查一下|查|获取|查看|看看|列出|给我|帮我(?:查询|查))/u;
const lookupPrefix = /^(?:(?:请|帮我|麻烦|查询一下|查询|查一下|查看|查|看一下|看看|获取|列出|给我)\s*)+/u;
const industryIntent = /(?:所属|所在|属于(?:哪个|什么|哪一)?|是(?:哪个|什么))的?\s*行业(?:板块)?|行业归属/u;
const noticeQuestion = /(?:(?:有没有|有无|是否有|是否|有哪些|有什么|有没|有)\s*(?:发布|披露)?了?|(?:发布|披露)了?哪些)(?:新的?|最新的?)?(?=\s*公告)/u;
const listScope = /(?:我的?)?(?:股票)?(?:清单|列表)(?:里|中)?的?(?:所有|全部|每只)?(?:股票)?/gu;
const analysisIntent = /分析|影响|利好|利空|风险|解读|研判|怎么看|意味着|原因|变化/u;
const reportPeriod = /(?<!\d)(\d{4})(?!\d)\s*(?:年\s*)?(?:(?:第\s*)?([一二三四1-4])\s*季(?:度)?报?|[-/]?\s*[Qq]\s*([1-4])\b|(半年报|中报)|年?报)?/gu;
const reportFields = {
  归母净利润: ['profit', 'PARENT_NETPROFIT'],
  净利润: ['profit', 'NETPROFIT'],
  营业收入: ['profit', 'OPERATE_INCOME'],
  营收: ['profit', 'OPERATE_INCOME'],
  基本每股收益: ['metrics', 'EPSJB'],
  每股净资产: ['metrics', 'BPS'],
  加权净资产收益率: ['metrics', 'ROEJQ'],
} as const;
const fieldPattern = new RegExp(Object.keys(reportFields).join('|'), 'gu');

const shanghai = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
const noticeEnding = /公告(?:有哪些|有什么|呢|吗)?[。！？!?]*$/u;
const noticePeriod = /最近(?:\s*-?\d+\s*条)?|最新|今天|今日|昨天|昨日/gu;

function requestText(goal: string): string {
  return goal.trim().replace(/^`([^`]+)`$/u, '$1').trim().replace(lookupPrefix, '');
}

function targetsFrom(goal: string): string[] {
  return stockTargets(requestText(goal).replace(listScope, ' ')
    .replace(date, ' ')
    .replace(industryIntent, ' ')
    .replace(noticeQuestion, ' ')
    .replace(/的(?=\s*(?:最近|最新|今天|今日|公告))/gu, ' ')
    .replace(reportPeriod, ' ')
    .replace(fieldPattern, ' ')
    .replace(/的(?=\s|$)/gu, ' ')
    .replace(/(?:最近|最新|今天|今日|昨天|昨日|历史|行情|股价|财报|公告|年报|季报|利润表|资产负债表|现金流量表|现金流|报告|数据)/gu, ' '));
}

function stockTargets(text: string): string[] {
  const codes = [...text.matchAll(/(?<!\d)\d{6}(?!\d)/g)].map(match => match[0]!);
  const withoutCodes = text.replace(/[，。！？、,;；:：()（）]/g, ' ')
    // 时间词已移除，此时只分隔并列目标，保留“和而泰”等证券简称。
    .replace(/(?<=[\p{Script=Han}A-Za-z0-9]{2})\s*[和及与]\s*(?=[\p{Script=Han}A-Za-z0-9]{2})/gu, ' ')
    .replace(/(?<!\d)\d{6}(?!\d)/g, ' ');
  const names = withoutCodes.split(/\s+/u)
    .map(value => value.trim())
    .filter(value => value.length >= 2 && value.length <= 10 && /\p{Script=Han}/u.test(value)
      && !ignoredNames.has(value) && !ignoredPhrases.test(value));
  return [...new Set([...codes, ...names])];
}

function absoluteDates(goal: string): string[] {
  return [...goal.matchAll(date)].map(match => {
    const [year, month, day] = match[1] ? match.slice(1, 4) : match.slice(4, 7);
    return [year ?? shanghai.format(Date.now()).slice(0, 4), month!.padStart(2, '0'), day!.padStart(2, '0')].join('-');
  });
}

function validDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

// 公告只从查询短语的边界提取时间，保留“数据港”“今天国际”等完整简称。
function noticeParts(goal: string) {
  const values = absoluteDates(goal);
  const text = requestText(goal).replace(listScope, ' ').replace(noticeQuestion, ' ')
    .replace(noticeEnding, '').replace(/公告/gu, ' ').replace(date, ' ')
    .trim().replace(/[的在]$/u, '').trim();
  const periods = [...text.matchAll(noticePeriod)];
  const last = periods.at(-1);
  // 日期已给出时保留完整名称。前置的“今天”等须有分隔、代码或问句作为时间线索。
  const prefix = periods[0];
  const hasPrefix = prefix?.index === 0 && !values.length &&
    (/^最/u.test(prefix[0]) || /^[\s\d]/u.test(text.slice(prefix[0].length)) || noticeQuestion.test(goal));
  const period = last && text.endsWith(last[0]) ? last : hasPrefix ? prefix : undefined;
  const names = period ? text.slice(0, period.index) + ' ' + text.slice(period.index + period[0].length) : text;
  return { targets: stockTargets(names.trim().replace(/[的在]$/u, '')), period: period?.[0] ?? '', values };
}

function noticeOptions({ period, values }: ReturnType<typeof noticeParts>, list: boolean) {
  if (values.length > 2 || values.some(value => !validDate(value)) || (values.length === 2 && values[0]! > values[1]!)) return;
  const count = period.match(/-?\d+/u);
  if (count && Number(count[0]) <= 0) return;
  const [from, to = from] = values;
  if (from && to) return { range: { from, to } };
  const yesterday = /昨天|昨日/u.test(period);
  if (yesterday || /最新|今天|今日/u.test(period) || (list && !period)) {
    const day = shanghai.format(Date.now() + (yesterday ? -1 : 1) * 86_400_000);
    return { range: { from: day, to: day } };
  }
  return count ? { limit: Math.min(Number(count[0]), 10) } : {};
}

export function announcementOptions(goal: string, list = false) {
  return noticeOptions(noticeParts(goal), list);
}

function periodFrom(goal: string): string | undefined {
  const match = goal.matchAll(reportPeriod).next().value;
  if (!match) return;
  const [, year, chinese, latin, half] = match;
  const quarter = chinese ? ({ 一: '1', 二: '2', 三: '3', 四: '4' }[chinese] ?? chinese) : half ? '2' : latin;
  return quarter ? year + '-Q' + quarter : year;
}

export function isStockDataRequest(goal: string): boolean {
  if (analysisIntent.test(goal)) return false;
  // 省略“查”的公告短句也走结构化查询，日期、条数仍由 announcementOptions 校验。
  if (noticeEnding.test(requestText(goal))
    && (/(?<!\d)\d{6}(?!\d)|最近|最新|今天|今日|昨天|昨日/u.test(goal) || absoluteDates(goal).length > 0)) return true;
  if (noticeQuestion.test(goal) || industryIntent.test(goal) || (/清单|列表/.test(goal) && goal.includes('公告'))) return true;
  return lookupIntent.test(goal) && (/板块|成分股|财报|利润表|资产负债表|现金流|公告/.test(goal) || !!goal.match(fieldPattern));
}

function boardSymbolFrom(goal: string): string | undefined {
  const value = goal.trim().replace(lookupPrefix, '')
    .replace(/板块信息|板块|成分股|成员股|成员|名单|信息|行业|概念/gu, match => match === '概念' ? '概念' : ' ')
    .replace(/[，。！？、,;；:：()（）]/g, ' ')
    .trim();
  const direct = value.match(/([\p{Script=Han}]{2,10})概念/u);
  if (direct) return `${direct[1]}概念`;
  const candidate = value.split(/\s+|和|及|与/u).find(item => item.length >= 2 && item.length <= 10 && /\p{Script=Han}/u.test(item));
  return candidate;
}

export function parseStockDataRequest(goal: string): AkQuery | undefined {
  if (!isStockDataRequest(goal)) return;
  if (industryIntent.test(goal)) {
    const targets = targetsFrom(goal);
    return targets.length ? { kind: 'industry', targets } : undefined;
  }
  if (/板块|成分股|概念板块|行业板块/.test(goal)) {
    const symbol = boardSymbolFrom(goal);
    if (!symbol) return;
    return {
      kind: 'board',
      category: /概念/.test(symbol) || /概念板块/.test(goal) ? 'concept' : 'industry',
      symbol,
      view: /成分股|成员|名单/.test(goal) ? 'members' : 'overview',
    };
  }
  if (/公告/.test(goal)) {
    const parts = noticeParts(goal);
    if (!parts.targets.length) return;
    const options = noticeOptions(parts, false);
    return options && { kind: 'notices', targets: parts.targets, ...options };
  }
  const targets = targetsFrom(goal);
  if (!targets.length) return;
  const absolute = absoluteDates(goal);
  if (absolute.length > 2 || absolute.some(value => !validDate(value)) || (absolute.length === 2 && absolute[0]! > absolute[1]!)) return;
  const metric = goal.match(fieldPattern)?.[0] as keyof typeof reportFields | undefined;
  const period = periodFrom(goal);
  const report = { kind: 'report' as const, targets, ...(period ? { period } : {}) };
  if (metric) {
    const [sheet, field] = reportFields[metric];
    return { ...report, sheet, fields: [field] };
  }
  const sheet = /资产负债/.test(goal) ? 'balance' : /现金流/.test(goal) ? 'cashflow' : 'profit';
  return { ...report, sheet };
}

const statusText: Record<AkResult['status'], string> = {
  unmatched: '未匹配到股票',
  success: '成功', empty: '无结果', ambiguous: '匹配不唯一', missing_fields: '字段缺失', upstream_error: '上游失败', truncated: '结果被截断',
};

export function stockChoices(candidates: AkResult['candidates']): string {
  const choices = candidates?.map(candidate => candidate.code + ' ' + candidate.name) ?? [];
  return ['匹配到多只股票，请指定股票代码重新查询：', ...choices].join('\n');
}

function renderResult(result: AkResult): string {
  const lines = [`目标：${result.target}`, `状态：${statusText[result.status]}`];
  if (result.code) lines.push(`代码：${result.code}`);
  if (result.name) lines.push(`名称：${result.name}`);
  if (result.sources.length) lines.push(`来源：${result.sources.join('、')}`);
  lines.push(`查询时间：${result.fetchedAt}`);
  if (result.unavailableFields?.length) lines.push(`缺失字段：${result.unavailableFields.join('、')}`);
  if (result.reason) lines.push(`失败原因：${result.reason}${result.httpStatus ? `（HTTP ${result.httpStatus}）` : ''}`);
  if (result.status === 'ambiguous') lines.push(stockChoices(result.candidates));
  const reportDates = [...new Set(result.rows.map(row => row.REPORT_DATE).filter((value): value is string => typeof value === 'string' && value.length > 0))];
  const noticeDates = [...new Set(result.rows.map(row => row.公告日期).filter((value): value is string => typeof value === 'string' && value.length > 0))];
  if (reportDates.length) lines.push(`报告期：${reportDates.join('、')}`);
  if (noticeDates.length) lines.push(`公告日期：${noticeDates.join('、')}`);
  if (result.rows.length) lines.push(`数据：${result.rows.map(row => JSON.stringify(row)).join('\n')}`);
  return lines.join('\n');
}

function extractResolvedStocks(results: AkResult[]): Stock[] {
  const seen = new Map<string, Stock>();
  for (const result of results) {
    if (result.status === 'ambiguous' || result.status === 'unmatched') continue;
    const code = result.code?.trim();
    if (!code || !/^\d{6}$/.test(code) || seen.has(code)) continue;
    const row = result.rows[0];
    const rowName = typeof row?.股票简称 === 'string' ? row.股票简称.trim()
      : typeof row?.名称 === 'string' ? row.名称.trim() : '';
    const name = result.name?.trim() || rowName;
    seen.set(code, { code, name });
  }
  return [...seen.values()];
}

export async function queryStockData(
  goal: string,
  client: StockDataClient,
  signal?: AbortSignal,
): Promise<{ text: string; title: string; stocks: Stock[] }> {
  const query = parseStockDataRequest(goal);
  if (!query || (query.kind !== 'board' && !query.targets.length)) {
    return {
      title: '数据查询',
      text: '请提供股票代码或名称，或提供板块名称后再查询板块、财报或公告。',
      stocks: [],
    };
  }
  const results = await client.query(query, signal);
  const title = query.kind === 'report' ? '财报查询' : query.kind === 'notices' ? '公告候选查询'
    : query.kind === 'industry' ? '所属行业查询' : '板块信息查询';
  return {
    title,
    text: `${title}\n${results.map(renderResult).join('\n\n')}`,
    stocks: query.kind === 'board' ? [] : extractResolvedStocks(results),
  };
}

export async function answerStockData(goal: string, client: StockDataClient, signal?: AbortSignal): Promise<string> {
  return (await queryStockData(goal, client, signal)).text;
}
