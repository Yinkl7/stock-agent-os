import { formatShanghaiDate } from '../utils/date.js';
import { DEFAULT_MARKET_INDEX_SYMBOLS, resolveIndexSpec, resolveIndexTargetsFromText } from './aktools-index.js';
import { renderReadableMarketData, stockChoices } from './stock-data-render.js';
import type { AkQuery, AkResult, DailyStockFlow, DateRange, Stock, StockDataClient } from './types.js';
export { stockChoices } from './stock-data-render.js';
export type { StockDataClient } from './types.js';

const date = /(?<!\d)(?:(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)|(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日?)/gu;
const ignoredNames = new Set([
  '最近', '最新', '今天', '今日', '昨天', '昨日', '历史', '行情', '股票', '数据', '财报', '公告', '年报', '季报',
  '利润', '净利润', '板块', '成分股', '成员', '名单', '信息',
  '资金', '资金流', '资金流向', '主力', '主力资金', '主力净流入', '净流入', '流入', '流出',
  '成交额', '成交量', '换手率', '振幅', '涨跌', '涨跌幅', '涨幅', '跌幅',
  '股价', '价格', '现价', '最新价', '收盘价', '开盘价', '收盘', '开盘', '走势', '表现', '情况',
  '大盘', '指数', '三大指数', '主要指数', '本周', '上周', '本月', '近一周',
]);
const ignoredPhrases = /影响|有何|什么|自述|伪造|杜撰|错配|异常|空结果|新闻|资讯|清单|列表/u;
const lookupIntent = /(?:查询|查一下|查|获取|查看|看看|列出|给我|帮我(?:查询|查|看))/u;
const lookupPrefix = /^(?:(?:请|帮我|麻烦|查询一下|查询|查一下|查看|查|看一下|看看|获取|列出|给我)\s*)+/u;
const industryIntent = /(?:所属|所在|属于(?:哪个|什么|哪一)?|是(?:哪个|什么))的?\s*行业(?:板块)?|行业归属/u;
const noticeQuestion = /(?:(?:有没有|有无|是否有|是否|有哪些|有什么|有没|有)\s*(?:发布|披露)?了?|(?:发布|披露)了?哪些)(?:新的?|最新的?)?(?=\s*公告)/u;
const listScope = /(?:我的?)?(?:股票)?(?:清单|列表)(?:里|中)?的?(?:所有|全部|每只)?(?:股票)?/gu;
const analysisIntent = /分析|影响|利好|利空|风险|解读|研判|怎么看|意味着|原因|变化/u;
const cashflowHint = /现金流量表|现金流/u;
const flowHint = /(?:主力)?资金流向|资金流|主力资金|主力净流入|净流入/u;
const quoteHint = /行情|股价|最新价|现价|收盘价|涨跌幅|涨幅|跌幅|成交额|成交量|换手率|[Kk]\s*线|日线|区间涨跌/u;
const indexGenericHint = /大盘|三大指数|主要指数|大盘指数|A股指数|沪深股市/i;
const marketDataSlash = /^\/(行情|股价|资金流向|资金流|资金|主力资金|大盘)(?:\s|$)/u;
const nonAShareMarketHint = /美股|纳斯达克|纳指|标普|道琼斯|道指|费城半导体|港股|恒生|恒指|国企指数|日经|欧股|富时|美元指数|黄金|原油|比特币|\b(?:NVDA|MSFT|AAPL|GOOG|GOOGL|AMZN|META|TSLA|AVGO|TSM|AMD|MU|BTC|ETH)\b/i;
const relativeTimeExpr = /近\s*\d+\s*[日天]|近一?个?月|近一?周|本周/gu;
const naturalQueryEnding = /多少|怎么样|如何|什么情况|表现|走势|情况|[?？]/u;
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

const noticeEnding = /公告(?:有哪些|有什么|呢|吗)?[。！？!?]*$/u;
const noticePeriod = /最近(?:\s*-?\d+\s*条)?|最新|今天|今日|昨天|昨日/gu;

function cleanGoal(goal: string): string {
  return goal.trim().replace(/^`([^`]+)`$/u, '$1').trim();
}

export function isMarketDataSlashCommand(goal: string): boolean {
  return marketDataSlash.test(cleanGoal(goal));
}

function requestText(goal: string): string {
  return cleanGoal(goal).replace(marketDataSlash, '').trim().replace(lookupPrefix, '');
}

function targetsFrom(goal: string): string[] {
  return stockTargets(requestText(goal).replace(listScope, ' ')
    .replace(/(?:从|自|于|在|到|至)(?=\s*(?:\d{4}-\d{1,2}-\d{1,2}|(?:\d{4}年)?\d{1,2}月\d{1,2}日?))/gu, ' ')
    .replace(date, ' ')
    .replace(relativeTimeExpr, ' ')
    .replace(industryIntent, ' ')
    .replace(noticeQuestion, ' ')
    .replace(/的(?=\s*(?:最近|最新|今天|今日|昨天|昨日|公告|行情|股价|资金|大盘))/gu, ' ')
    .replace(reportPeriod, ' ')
    .replace(fieldPattern, ' ')
    .replace(flowHint, ' ')
    .replace(quoteHint, ' ')
    .replace(/的(?=\s|$)/gu, ' ')
    .replace(/(?:最近|最新|今天|今日|昨天|昨日|历史|行情|股价|财报|公告|年报|季报|利润表|资产负债表|现金流量表|现金流|报告|数据|资金|主力|[Kk]\s*线|日线|区间涨跌|多少钱|多少|怎么样|如何|涨了|跌了|涨跌)/gu, ' '));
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
    return [year ?? formatShanghaiDate(Date.now()).slice(0, 4), month!.padStart(2, '0'), day!.padStart(2, '0')].join('-');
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
    const day = formatShanghaiDate(Date.now() + (yesterday ? -1 : 1) * 86_400_000);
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

function shiftShanghaiDate(days: number): string {
  return formatShanghaiDate(Date.now() + days * 86_400_000);
}

function relativeRangeFrom(text: string): DateRange | undefined {
  const today = formatShanghaiDate(Date.now());
  if (/昨天|昨日/u.test(text)) {
    const yesterday = shiftShanghaiDate(-1);
    return { from: yesterday, to: yesterday };
  }
  const nearDays = text.match(/近\s*(\d+)\s*[日天]/u);
  if (nearDays) {
    const count = Math.max(1, Math.min(Number(nearDays[1]), 90));
    return { from: shiftShanghaiDate(-(count - 1)), to: today };
  }
  if (/近一?个?月/u.test(text)) {
    return { from: shiftShanghaiDate(-29), to: today };
  }
  if (/近一?周/u.test(text)) {
    return { from: shiftShanghaiDate(-6), to: today };
  }
  if (/本周/u.test(text)) {
    const weekday = new Date(`${today}T00:00:00.000Z`).getUTCDay();
    const diff = weekday === 0 ? 6 : weekday - 1;
    return { from: shiftShanghaiDate(-diff), to: today };
  }
  return undefined;
}

export function isStockDataRequest(goal: string): boolean {
  const cleaned = cleanGoal(goal);
  if (nonAShareMarketHint.test(cleaned)) return false;
  if (analysisIntent.test(cleaned)) return false;
  if (marketDataSlash.test(cleaned)) return true;
  if (/清单|列表|自选股|持仓|复盘/.test(cleaned) && !cleaned.includes('公告')) return false;
  // 省略“查”的公告短句也走结构化查询，日期、条数仍由 announcementOptions 校验。
  if (noticeEnding.test(requestText(cleaned))
    && (/(?<!\d)\d{6}(?!\d)|最近|最新|今天|今日|昨天|昨日/u.test(cleaned) || absoluteDates(cleaned).length > 0)) return true;
  if (noticeQuestion.test(cleaned) || industryIntent.test(cleaned) || (/清单|列表/.test(cleaned) && cleaned.includes('公告'))) return true;
  if (lookupIntent.test(cleaned) && (/板块|成分股|财报|利润表|资产负债表|现金流|公告/.test(cleaned) || !!cleaned.match(fieldPattern))) {
    return true;
  }
  const hasMarketSignal = quoteHint.test(cleaned) || flowHint.test(cleaned)
    || indexGenericHint.test(cleaned) || resolveIndexTargetsFromText(cleaned).length > 0;
  if (!hasMarketSignal) return false;
  if (lookupIntent.test(cleaned) || naturalQueryEnding.test(cleaned)) return true;
  return /板块|成分股/.test(cleaned) ? false : targetsFrom(cleaned).length > 0 || resolveIndexTargetsFromText(cleaned).length > 0 || indexGenericHint.test(cleaned);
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

function resolveDateRange(goal: string): { valid: boolean; range?: DateRange } {
  const absolute = absoluteDates(goal);
  if (absolute.length > 2 || absolute.some(value => !validDate(value)) || (absolute.length === 2 && absolute[0]! > absolute[1]!)) {
    return { valid: false };
  }
  if (absolute.length) {
    return { valid: true, range: { from: absolute[0]!, to: absolute[1] ?? absolute[0]! } };
  }
  return { valid: true, range: relativeRangeFrom(goal) };
}

function leftoverNonDateText(text: string): string {
  return text
    .replace(date, ' ')
    .replace(relativeTimeExpr, ' ')
    .replace(/[，。！？、,;；:：()（）]/g, ' ')
    .replace(/(?:最近|最新|今天|今日|昨天|昨日|历史|大盘|三大指数|主要指数|指数|沪深股市|行情|走势|表现|情况|涨跌幅|涨幅|跌幅|多少|怎么样|如何|呢|吗)/gu, ' ')
    .trim();
}

export function parseStockDataRequest(goal: string): AkQuery | undefined {
  if (!isStockDataRequest(goal)) return;
  const cleaned = cleanGoal(goal);
  const slashMatch = marketDataSlash.exec(cleaned);
  const slashCmd = slashMatch?.[1];
  const body = slashMatch ? cleaned.slice(slashMatch[0].length).trim() : cleaned;

  if (!slashCmd && industryIntent.test(cleaned)) {
    const targets = targetsFrom(cleaned);
    return targets.length ? { kind: 'industry', targets } : undefined;
  }
  if (!slashCmd && /板块|成分股|概念板块|行业板块/.test(cleaned)) {
    const symbol = boardSymbolFrom(cleaned);
    if (!symbol) return;
    return {
      kind: 'board',
      category: /概念/.test(symbol) || /概念板块/.test(cleaned) ? 'concept' : 'industry',
      symbol,
      view: /成分股|成员|名单/.test(cleaned) ? 'members' : 'overview',
    };
  }
  if (!slashCmd && /公告/.test(cleaned)) {
    const parts = noticeParts(cleaned);
    if (!parts.targets.length) return;
    const options = noticeOptions(parts, false);
    return options && { kind: 'notices', targets: parts.targets, ...options };
  }

  const parsedRange = resolveDateRange(cleaned);
  if (!parsedRange.valid) return;

  if (!slashCmd && (/财报|利润表|资产负债表|现金流量表|现金流/.test(cleaned) || !!cleaned.match(fieldPattern))) {
    const targets = targetsFrom(cleaned);
    if (!targets.length) return;
    const metric = cleaned.match(fieldPattern)?.[0] as keyof typeof reportFields | undefined;
    const period = periodFrom(cleaned);
    const report = { kind: 'report' as const, targets, ...(period ? { period } : {}) };
    if (metric) {
      const [sheet, field] = reportFields[metric];
      return { ...report, sheet, fields: [field] };
    }
    const sheet = /资产负债/.test(cleaned) ? 'balance' : /现金流/.test(cleaned) ? 'cashflow' : 'profit';
    return { ...report, sheet };
  }

  const indexTargets = resolveIndexTargetsFromText(body);
  const wantsIndex = slashCmd === '大盘'
    || (slashCmd === '行情' && (indexTargets.length > 0 || indexGenericHint.test(body)))
    || (!slashCmd && (indexTargets.length > 0 || indexGenericHint.test(body)));
  if (wantsIndex) {
    if (indexTargets.length) {
      return { kind: 'index', targets: indexTargets, ...(parsedRange.range ? { range: parsedRange.range } : {}) };
    }
    const leftover = leftoverNonDateText(body);
    if (!leftover) {
      return { kind: 'index', targets: [...DEFAULT_MARKET_INDEX_SYMBOLS], ...(parsedRange.range ? { range: parsedRange.range } : {}) };
    }
    const tokens = leftover.split(/\s+/u).filter(Boolean);
    const specs = tokens.map(token => resolveIndexSpec(token));
    if (!specs.length || specs.some(spec => !spec)) return undefined;
    return {
      kind: 'index',
      targets: specs.map(spec => spec!.prefixedCode),
      ...(parsedRange.range ? { range: parsedRange.range } : {}),
    };
  }

  if (slashCmd && ['资金', '资金流', '资金流向', '主力资金'].includes(slashCmd) || (!slashCmd && flowHint.test(cleaned) && !cashflowHint.test(cleaned))) {
    const targets = targetsFrom(body);
    if (!targets.length) return;
    return {
      kind: 'flow',
      targets,
      ...(parsedRange.range ? { range: parsedRange.range } : {}),
      measure: 'both',
    };
  }

  if (slashCmd && ['行情', '股价'].includes(slashCmd) || (!slashCmd && quoteHint.test(cleaned))) {
    const targets = targetsFrom(body);
    if (!targets.length) return;
    return {
      kind: 'quote',
      targets,
      ...(parsedRange.range ? { range: parsedRange.range } : {}),
      adjust: '',
    };
  }

  return undefined;
}

const statusText: Record<AkResult['status'], string> = {
  unmatched: '未匹配到股票',
  success: '成功', empty: '无结果', ambiguous: '匹配不唯一', missing_fields: '字段缺失', upstream_error: '上游失败', truncated: '结果被截断',
};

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

function queryTitle(kind: AkQuery['kind']): string {
  switch (kind) {
    case 'report': return '财报查询';
    case 'notices': return '公告候选查询';
    case 'industry': return '所属行业查询';
    case 'board': return '板块信息查询';
    case 'quote': return 'A 股行情查询';
    case 'flow': return 'A 股资金流向';
    case 'index': return 'A 股大盘指数';
  }
}

export async function queryWithFlowFallback(
  query: AkQuery,
  client: StockDataClient,
  signal?: AbortSignal,
  nowMs = Date.now(),
): Promise<AkResult[]> {
  const results = await client.query(query, signal);
  if (query.kind !== 'flow' || query.range) return results;

  const emptyTargets = results
    .filter(result => result.status === 'empty' && (result.code || result.target))
    .map(result => result.code || result.target);
  if (!emptyTargets.length) return results;

  const today = formatShanghaiDate(nowMs);
  const lookbackRange: DateRange = {
    from: formatShanghaiDate(nowMs - 14 * 86_400_000),
    to: today,
  };
  let fallbackResults: AkResult[] = [];
  try {
    fallbackResults = await client.query(
      { kind: 'flow', targets: emptyTargets, range: lookbackRange, measure: query.measure },
      signal,
    );
  } catch {
    signal?.throwIfAborted();
    return results;
  }

  const byTarget = new Map<string, AkResult>();
  for (const fallback of fallbackResults) {
    if (fallback.code) byTarget.set(fallback.code, fallback);
    byTarget.set(fallback.target, fallback);
  }

  return results.map(result => {
    if (result.status !== 'empty') return result;
    const hit = (result.code ? byTarget.get(result.code) : undefined) ?? byTarget.get(result.target);
    if (!hit || !hit.rows.length) return result;
    return {
      ...result,
      rows: hit.rows.slice(0, 1),
      status: 'success',
      sources: [...new Set([...result.sources, ...hit.sources])],
    };
  });
}

export async function queryStockData(
  goal: string,
  client: StockDataClient,
  signal?: AbortSignal,
): Promise<{ text: string; title: string; stocks: Stock[]; preferCard: boolean }> {
  const query = parseStockDataRequest(goal);
  if (!query || (query.kind !== 'board' && !query.targets.length)) {
    return {
      title: '数据查询',
      text: '请提供股票代码或名称，或提供板块/指数名称后再查询行情、资金、指数、板块、财报或公告。',
      stocks: [],
      preferCard: false,
    };
  }

  const wantsLiveFlows = (query.kind === 'quote' || query.kind === 'flow')
    && !query.range
    && typeof client.listDailyFlows === 'function';

  const [results, dailyFlows] = await Promise.all([
    queryWithFlowFallback(query, client, signal),
    wantsLiveFlows
      ? client.listDailyFlows!(signal).catch(() => {
        signal?.throwIfAborted();
        return [] as DailyStockFlow[];
      })
      : Promise.resolve([] as DailyStockFlow[]),
  ]);

  const liveFlowByCode = new Map(dailyFlows.map(flow => [flow.code, flow]));
  const title = queryTitle(query.kind);
  const readable = query.kind === 'quote' || query.kind === 'flow' || query.kind === 'index';
  const body = readable
    ? renderReadableMarketData(query.kind, results, liveFlowByCode)
    : results.map(renderResult).join('\n\n');

  return {
    title,
    text: `${title}\n${body}`,
    stocks: query.kind === 'board' || query.kind === 'index' ? [] : extractResolvedStocks(results),
    preferCard: readable,
  };
}

export async function answerStockData(goal: string, client: StockDataClient, signal?: AbortSignal): Promise<string> {
  return (await queryStockData(goal, client, signal)).text;
}
