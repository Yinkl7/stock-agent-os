import type { StockCardEntry, StockListCardEventBadge } from '../../im/card.js';
import type { Notice } from '../market/types.js';
import { formatShanghaiDate } from '../utils/date.js';
import { formatStockMetaText, formatWatchlistGroupLabel } from './meta.js';
import type { WatchlistStock } from './store.js';

export const STOCK_EVENT_TYPES = [
  'risk',
  'reduction',
  'restructuring',
  'buyback',
  'dividend',
  'earnings',
  'increase',
  'refinancing',
  'incentive',
  'contract',
] as const;

export type StockEventType = (typeof STOCK_EVENT_TYPES)[number];

export type StockEventStage = 'planned' | 'progress' | 'completed' | 'terminated' | 'alert';

export interface StockEventStatus {
  type: StockEventType;
  label: string;
  stage: StockEventStage;
  date: string;
  title: string;
  updatedAt: string;
}

export interface StockEventNoticeInput {
  title: string;
  date: string;
  category?: string;
}

const MAX_STORED_TITLE_CHARS = 120;
const MAX_DISPLAY_EVENTS = 3;
const DAY_MS = 86_400_000;

const PRIORITY_INDEX = new Map<StockEventType, number>(
  STOCK_EVENT_TYPES.map((type, idx) => [type, idx]),
);

const STAGE_RANK: Record<StockEventStage, number> = {
  planned: 1,
  progress: 2,
  alert: 2,
  completed: 3,
  terminated: 4,
};

const RISK_PATTERN = /立案(?:调查|告知书)?|行政处罚|监管函|警示函|关注函|问询函|责令改正|公开谴责|通报批评|退市风险(?:警示)?|被实施(?:退市|其他)风险警示|实施\*?ST|终止上市风险|ST风险|重大诉讼|重大仲裁|股票交易异常波动|严重异常波动|大额解禁|限售股(?:上市)?流通|停牌/u;

const RESTRUCTURING_EXCLUDE = /无重大资产重组|不存在.*重组|不构成重大资产重组|未.*筹划.*重组/u;
const RESTRUCTURING_INCLUDE = /重大资产重组|发行股份购买资产|现金购买资产|重大资产购买|重大资产出售|吸收合并|控制权(?:拟)?变更|实际控制人(?:拟)?变更|借壳|并购重组/u;

const BUYBACK_EXCLUDE = /限制性股票|股权激励|员工持股|业绩承诺.*补偿|回购注销.*(?:限制性|激励|补偿)|注销.*限制性股票/u;
const BUYBACK_INCLUDE = /(?:以集中竞价|回购(?:公司)?股份|股份回购)/u;

const REDUCTION_EXCLUDE = /不减持|承诺不减持|未减持|免于/u;
const REDUCTION_INCLUDE = /减持/u;

const INCREASE_EXCLUDE = /不增持|未增持/u;
const INCREASE_INCLUDE = /增持/u;

const DIVIDEND_EXCLUDE = /回报规划|股东回报|未来三年|不进行利润分配|不派发现金红利|不分红/u;
const DIVIDEND_INCLUDE = /权益分派|利润分配|分红派息|派发现金红利|现金分红|中期分红|特别分红/u;

const REFINANCING_EXCLUDE = /转股结果|付息|赎回|不提前赎回|不向?下修正|不下修|募集资金|跟踪评级|回售/u;
const REFINANCING_INCLUDE = /向特定对象发行|非公开发行|定增|可转换公司债券|可转债|配股|向不特定对象发行/u;

const INCENTIVE_EXCLUDE = /回购注销/u;
const INCENTIVE_INCLUDE = /(?:股权激励计划|限制性股票激励计划|股票期权激励计划|员工持股计划).*(?:草案|预案|授予|归属|解锁|实施完成|购买完成|进展|终止)|(?:草案|预案|授予|归属|解锁|实施完成|购买完成|终止).*(?:股权激励计划|限制性股票激励计划|股票期权激励计划|员工持股计划)/u;

const EARNINGS_EXCLUDE = /鉴证|核查|审计|评估|评价|内控|内部控制|自查|环境|社会|治理|ESG|可持续|调研|述职/u;
const EARNINGS_INCLUDE = /业绩预告|业绩快报|业绩修正|预增|预减|预亏|扭亏|(?:年度|半年度|第?[一二三]季度)报告(?:全文|摘要)?/u;

const CONTRACT_INCLUDE = /重大合同|中标(?:通知书|候选人)?|签署.*(?:战略合作|合作框架|采购合同|销售合同|供货合同|日常经营.*合同)|获得.*(?:注册批件|药品注册|临床试验批准|定点通知|定点函)/u;

const TYPE_FILTER_ALIASES: Record<StockEventType, readonly string[]> = {
  risk: ['风险', '监管', '立案', '处罚', '问询', '问询函', '警示函', '监管函', '解禁', '异动', '停牌', '退市', '诉讼'],
  reduction: ['减持'],
  restructuring: ['重组', '并购', '借壳', '控制权'],
  buyback: ['回购'],
  dividend: ['分红', '派息', '权益分派'],
  earnings: ['业绩', '财报', '年报', '半年报', '季报', '预增', '预减', '快报', '预告'],
  increase: ['增持'],
  refinancing: ['再融资', '定增', '可转债', '配股', '增发'],
  incentive: ['激励', '股权激励', '员工持股'],
  contract: ['合同', '重大合同', '中标', '签约', '获批'],
};

function clipTitle(title: string): string {
  const clean = title.replace(/\s+/gu, ' ').trim();
  if (clean.length <= MAX_STORED_TITLE_CHARS) return clean;
  return `${clean.slice(0, MAX_STORED_TITLE_CHARS - 1)}…`;
}

function isValidIsoDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === date;
}

function utcDayIndex(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00.000Z`) / DAY_MS);
}

function resolveRiskLabel(text: string): string {
  if (/立案/.test(text)) return '风险·立案';
  if (/行政处罚|公开谴责|通报批评/.test(text)) return '风险·处罚';
  if (/退市风险(?:警示)?|被实施(?:退市|其他)风险警示|实施\*?ST|终止上市风险|ST风险/u.test(text)) return '风险·退市';
  if (/问询函|关注函/.test(text)) return '风险·问询函';
  if (/警示函/.test(text)) return '风险·警示函';
  if (/监管函|责令改正/.test(text)) return '风险·监管函';
  if (/大额解禁|限售股(?:上市)?流通/.test(text)) return '风险·解禁';
  if (/异常波动/.test(text)) return '风险·异动';
  if (/重大诉讼|重大仲裁/.test(text)) return '风险·诉讼';
  if (/停牌/.test(text)) return '风险·停牌';
  return '风险·监管';
}

function resolveFourStage(
  text: string,
  prefix: string,
  plannedLabel: string,
  patterns: { terminated: RegExp; completed: RegExp; progress: RegExp },
): { stage: StockEventStage; label: string } {
  if (patterns.terminated.test(text)) return { stage: 'terminated', label: `${prefix}·终止` };
  if (patterns.completed.test(text)) return { stage: 'completed', label: `${prefix}·完成` };
  if (patterns.progress.test(text)) return { stage: 'progress', label: `${prefix}·进展` };
  return { stage: 'planned', label: `${prefix}·${plannedLabel}` };
}

export function classifyNoticeEvents(notice: StockEventNoticeInput, updatedAt: string): StockEventStatus[] {
  const title = clipTitle(notice.title);
  const date = notice.date.trim();
  if (!title || !isValidIsoDate(date)) return [];

  const events: StockEventStatus[] = [];
  const make = (type: StockEventType, label: string, stage: StockEventStage): StockEventStatus => ({
    type,
    label,
    stage,
    date,
    title,
    updatedAt,
  });

  if (RISK_PATTERN.test(title)) {
    events.push(make('risk', resolveRiskLabel(title), 'alert'));
  }

  if (!RESTRUCTURING_EXCLUDE.test(title) && RESTRUCTURING_INCLUDE.test(title)) {
    const { stage, label } = resolveFourStage(title, '重组', '筹划', {
      terminated: /终止|撤回|否决/u,
      completed: /实施完成|过户完成|交割完成|资产过户|完成过户/u,
      progress: /草案|预案|报告书|注册批复|同意注册|受理|进展/u,
    });
    events.push(make('restructuring', label, stage));
  } else if (!BUYBACK_EXCLUDE.test(title) && BUYBACK_INCLUDE.test(title)) {
    const { stage, label } = resolveFourStage(title, '回购', '预案', {
      terminated: /终止|取消/u,
      completed: /实施完成|实施结果|回购完成/u,
      progress: /进展|首次回购|比例达到|达到/u,
    });
    events.push(make('buyback', label, stage));
  } else if (!REDUCTION_EXCLUDE.test(title) && REDUCTION_INCLUDE.test(title)) {
    const { stage, label } = resolveFourStage(title, '减持', '计划', {
      terminated: /提前终止|终止减持|终止/u,
      completed: /实施完成|减持完成|减持结果|届满/u,
      progress: /进展|过半|达到/u,
    });
    events.push(make('reduction', label, stage));
  } else if (!INCREASE_EXCLUDE.test(title) && INCREASE_INCLUDE.test(title)) {
    const { stage, label } = resolveFourStage(title, '增持', '计划', {
      terminated: /终止/u,
      completed: /实施完成|增持完成|增持结果|完成|届满/u,
      progress: /进展|首次增持|过半/u,
    });
    events.push(make('increase', label, stage));
  } else if (!DIVIDEND_EXCLUDE.test(title) && DIVIDEND_INCLUDE.test(title)) {
    const completed = /实施/u.test(title);
    events.push(make('dividend', completed ? '分红·实施' : '分红·预案', completed ? 'completed' : 'planned'));
  } else if (!REFINANCING_EXCLUDE.test(title) && REFINANCING_INCLUDE.test(title)) {
    const { stage, label } = resolveFourStage(title, '再融资', '预案', {
      terminated: /终止|撤回/u,
      completed: /上市公告书|发行结果|发行完成/u,
      progress: /同意注册|批复|受理|审核|进展/u,
    });
    events.push(make('refinancing', label, stage));
  } else if (!INCENTIVE_EXCLUDE.test(title) && INCENTIVE_INCLUDE.test(title)) {
    const { stage, label } = resolveFourStage(title, '股权激励', '草案', {
      terminated: /终止/u,
      completed: /授予完成|实施完成|购买完成/u,
      progress: /授予|进展|归属|解锁/u,
    });
    events.push(make('incentive', label, stage));
  } else if (!EARNINGS_EXCLUDE.test(title) && EARNINGS_INCLUDE.test(title)) {
    let label = '业绩·预告';
    if (/预增|扭亏/u.test(title)) label = '业绩·预增';
    else if (/预减|预亏|首亏|续亏/u.test(title)) label = '业绩·预减';
    else if (/快报/u.test(title)) label = '业绩·快报';
    else if (/报告/u.test(title)) label = '业绩·财报';
    events.push(make('earnings', label, 'progress'));
  } else if (CONTRACT_INCLUDE.test(title)) {
    const terminated = /终止/u.test(title);
    events.push(make('contract', terminated ? '重大合同·终止' : '重大合同·签约', terminated ? 'terminated' : 'progress'));
  }
  return events;
}

export function classifyNoticeEvent(notice: StockEventNoticeInput, updatedAt: string): StockEventStatus | undefined {
  return classifyNoticeEvents(notice, updatedAt)[0];
}

export function classifyNotices(notices: readonly Notice[], updatedAt: string): StockEventStatus[] {
  const classified: StockEventStatus[] = [];
  for (const notice of notices) {
    classified.push(...classifyNoticeEvents({
      title: notice.公告标题,
      date: notice.公告日期,
      category: notice.公告类型,
    }, updatedAt));
  }
  return classified;
}

function eventRetentionDays(event: StockEventStatus): number {
  if (event.type === 'dividend') {
    if (event.stage === 'completed') return 30;
    if (event.stage === 'terminated') return 14;
    return 90;
  }
  if (event.type === 'risk' || event.type === 'earnings' || event.type === 'contract') {
    return event.stage === 'terminated' ? 14 : 60;
  }
  return event.stage === 'completed' || event.stage === 'terminated' ? 14 : 90;
}

export function isEventActive(event: StockEventStatus, now: number): boolean {
  if (!isValidIsoDate(event.date)) return false;
  const ageDays = utcDayIndex(formatShanghaiDate(now)) - utcDayIndex(event.date);
  // 交易所晚间公告常署次日公告日期（ageDays = -1），放宽至 -2 天；超过则视为异常未来日期。
  if (ageDays < -2) return false;
  return ageDays <= eventRetentionDays(event);
}

export function sortStockEvents(events: readonly StockEventStatus[]): StockEventStatus[] {
  return [...events].sort((a, b) => {
    const priorityDiff = (PRIORITY_INDEX.get(a.type) ?? 99) - (PRIORITY_INDEX.get(b.type) ?? 99);
    if (priorityDiff !== 0) return priorityDiff;
    return b.date.localeCompare(a.date);
  });
}

function shouldReplaceEvent(current: StockEventStatus, candidate: StockEventStatus): boolean {
  if (candidate.date !== current.date) {
    return candidate.date > current.date;
  }
  const rankDiff = STAGE_RANK[candidate.stage] - STAGE_RANK[current.stage];
  if (rankDiff !== 0) {
    return rankDiff > 0;
  }
  if (candidate.label === current.label && candidate.title === current.title) {
    return false;
  }
  return true;
}

export function mergeStockEvents(
  existing: readonly StockEventStatus[] | undefined,
  incoming: readonly StockEventStatus[],
  now: number,
): StockEventStatus[] {
  const byType = new Map<StockEventType, StockEventStatus>();
  for (const event of existing ?? []) {
    if (!isEventActive(event, now)) continue;
    const prev = byType.get(event.type);
    if (!prev || shouldReplaceEvent(prev, event)) {
      byType.set(event.type, event);
    }
  }
  for (const event of incoming) {
    if (!isEventActive(event, now)) continue;
    const prev = byType.get(event.type);
    if (!prev || shouldReplaceEvent(prev, event)) {
      byType.set(event.type, event);
    }
  }
  return sortStockEvents([...byType.values()]);
}

export function getActiveStockEvents(
  events: readonly StockEventStatus[] | undefined,
  now: number,
  limit = MAX_DISPLAY_EVENTS,
): StockEventStatus[] {
  if (!events?.length) return [];
  const active = sortStockEvents(events.filter(event => isEventActive(event, now)));
  return limit > 0 ? active.slice(0, limit) : active;
}

export function toStockListCardEntries(
  stocks: readonly WatchlistStock[],
  now = Date.now(),
): Array<StockCardEntry & {
  groupLabel?: string;
  costPrice?: number;
  note?: string;
  tags?: string[];
  eventBadges?: StockListCardEventBadge[];
}> {
  return stocks.map(stock => {
    const active = getActiveStockEvents(stock.events, now, MAX_DISPLAY_EVENTS);
    const eventBadges: StockListCardEventBadge[] = active.map(event => ({
      label: event.label,
      date: event.date.slice(5),
      ...(event.type === 'risk' ? { isRisk: true } : {}),
    }));
    const groupLabel = formatWatchlistGroupLabel(stock.group);
    const tags = stock.tags?.length ? [...stock.tags] : undefined;
    return {
      code: stock.code,
      name: stock.name,
      ...(groupLabel ? { groupLabel } : {}),
      ...(stock.costPrice !== undefined ? { costPrice: stock.costPrice } : {}),
      ...(stock.note ? { note: stock.note } : {}),
      ...(tags ? { tags } : {}),
      ...(eventBadges.length ? { eventBadges } : {}),
    };
  });
}

export function formatStockStatusText(
  stock: Pick<WatchlistStock, 'group' | 'costPrice' | 'note' | 'tags' | 'events'>,
  now = Date.now(),
  maxEvents = MAX_DISPLAY_EVENTS,
): string {
  const metaText = formatStockMetaText(stock);
  const active = getActiveStockEvents(stock.events, now, maxEvents);
  const eventText = active
    .map(event => `${event.type === 'risk' ? '⚠️' : ''}${event.label}(${event.date.slice(5)})`)
    .join(' · ');
  const tagText = stock.tags?.length ? stock.tags.map(tag => `#${tag}`).join(' ') : '';
  return [metaText, eventText, tagText].filter(Boolean).join(' ｜ ');
}

export function sanitizeStockFilter(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\r\n\t\u0000-\u001f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 32);
}

export function isStockStatusRefreshCommand(text: string): boolean {
  return /^\/(?:股票刷新状态|股票状态刷新)$/u.test(text.trim());
}

export function matchesStockFilter(
  stock: WatchlistStock,
  rawKeyword: string,
  now = Date.now(),
): boolean {
  const keyword = sanitizeStockFilter(rawKeyword).toLowerCase();
  if (!keyword) return true;
  const active = getActiveStockEvents(stock.events, now, 0);
  const tags = stock.tags ?? [];
  if (keyword === '有状态' || keyword === '事件' || keyword === '全部事件' || keyword === '有标签') {
    return active.length > 0 || tags.length > 0;
  }
  if (keyword === '持仓' || keyword === '核心' || keyword === '核心持仓' || keyword === 'holding') {
    return stock.group === 'holding';
  }
  if (keyword === '观察' || keyword === '观察列表' || keyword === 'watch') {
    return stock.group === 'watch';
  }
  if (keyword === '有成本' || keyword === '成本') {
    return stock.costPrice !== undefined;
  }
  if (keyword === '有备注') {
    return Boolean(stock.note);
  }
  if (stock.code.toLowerCase().includes(keyword) || stock.name.toLowerCase().includes(keyword)) {
    return true;
  }
  if (stock.note && stock.note.toLowerCase().includes(keyword)) {
    return true;
  }
  if (tags.some(tag => tag.toLowerCase().includes(keyword))) {
    return true;
  }
  return active.some(event => {
    if (event.label.toLowerCase().includes(keyword) || event.title.toLowerCase().includes(keyword)) {
      return true;
    }
    const aliases = TYPE_FILTER_ALIASES[event.type];
    return aliases.some(alias => {
      const lowerAlias = alias.toLowerCase();
      return lowerAlias === keyword || (keyword.length >= 2 && lowerAlias.includes(keyword));
    });
  });
}

export type StockTagCommandParseResult =
  | { kind: 'invalid'; message: string }
  | { kind: 'query'; target: string }
  | { kind: 'clear'; target: string }
  | { kind: 'update'; target: string; add: string[]; remove: string[] };

function sanitizeTagName(raw: string): string {
  return raw
    .replace(/[\r\n\t\u0000-\u001f]+/gu, '')
    .replace(/^[#＃]+/u, '')
    .trim();
}

export function parseStockTagCommandArgs(rawArgs: string): StockTagCommandParseResult {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return {
      kind: 'invalid',
      message: '命令用法：`/股票标签 <代码或名称> +标签 / -标签`（支持多个标签，或使用 `清空` / 仅传代码查看当前标签）。',
    };
  }
  const tokens = trimmed.split(/\s+/u).filter(Boolean);
  const target = tokens[0]!;
  const rest = tokens.slice(1);
  if (!rest.length) {
    return { kind: 'query', target };
  }
  if (rest.length === 1 && (rest[0] === '清空' || rest[0] === '清除')) {
    return { kind: 'clear', target };
  }
  const add: string[] = [];
  const remove: string[] = [];
  for (const token of rest) {
    if (token.startsWith('+') || token.startsWith('＋')) {
      const tag = sanitizeTagName(token.slice(1));
      if (!tag) return { kind: 'invalid', message: '标签名称不能为空。' };
      if (tag.length > 20) return { kind: 'invalid', message: `标签「${tag}」过长，请控制在 20 字以内。` };
      if (!add.includes(tag)) add.push(tag);
      continue;
    }
    if (token.startsWith('-') || token.startsWith('－')) {
      const tag = sanitizeTagName(token.slice(1));
      if (!tag) return { kind: 'invalid', message: '要移除的标签名称不能为空。' };
      if (!remove.includes(tag)) remove.push(tag);
      continue;
    }
    return {
      kind: 'invalid',
      message: `无法识别标签操作「${token}」，请使用 \`+标签\` 添加或 \`-标签\` 移除（例如：\`/股票标签 600519 +高股息观察 -短线\`）。`,
    };
  }
  return { kind: 'update', target, add, remove };
}
