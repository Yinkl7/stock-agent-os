import type { Stock } from '../market/types.js';
import { isWatchlistReviewRequest } from '../review/index.js';
import { isUsDailyReportRequest } from '../us-report/index.js';

export const A_SHARE_CODE_PATTERN = /^(?:60\d{4}|68[89]\d{3}|00[0-3]\d{3}|30[012]\d{3}|[48]\d{5}|92\d{4})$/;

const COMMAND_PATTERN = /^\/(?:个股分析|深度分析|公司分析|分析)(?:\s*([\s\S]*))?$/u;
const EXCLUDED_PREFIX = /^\/(?:帮助|help|功能|定时|股票|复盘|美股日报|美股简报|美股资讯|美股池|对比|多股对比|横向对比|个股对比|状态|status|报告|历史报告|归档|美股周报|预警)/i;
const NATURAL_ANALYSIS_INTENT = /(?:分析|研判|研究|诊断|评估|解读|深度了解|全面了解|了解(?:一下|下)?|介绍(?:一下|下)?|看看|看下|查一下|查下|梳理|总结|怎么样|如何|值不值得|基本面|经营业务|主营业务|公司所在地|注册地址|成立日期|十大股东|股东结构|股权结构|公司档案)/u;

const LEADING_PREFIX = /^(?:(?:请|帮我|麻烦|给我|我想|我要|我需要|可以|能不能|顺便|试着|继续|实现|查看|看看|看下|查一下|查下|查询一下|查询|了解一下|了解下|了解|介绍一下|介绍下|介绍|研究一下|研究下|研究|深度分析|个股分析|公司分析|全面分析|分析一下|分析下|分析|总结一下|总结下|总结|评估一下|评估下|评估|知道|查)\s*)+/u;

const ANALYSIS_NOISE_PHRASES = [
  /这[支只家]股(?:票)?/gu,
  /该(?:股票|公司|标的)/gu,
  /最近\s*(?:十|10|几|\d+)\s*条公告(?:说的什么|内容|摘要|总结)?/gu,
  /公告(?:说的什么|说了什么|内容|摘要|总结|情况)/gu,
  /(?:目前|当前|最新|现在)(?:的)?前?十大(?:流通)?股东(?:有哪些|名单|情况)?/gu,
  /前?十大(?:流通)?股东(?:有哪些|名单|情况)?/gu,
  /(?:公司的?|它的?)?(?:主营|经营)?业务(?:有哪些|是什么|构成|范围)?/gu,
  /公司所在地(?:在哪|是什么)?/gu,
  /注册地址|办公地址|成立日期|成立时间|上市日期|基本面|财务指标|财务数据|估值水平|估值分红|分红情况|股权结构|股东户数|资金流向|主力资金|机构评级|研报预测|盈利预测|综合研判|投资价值/gu,
  /(?:最近|最新|当前|目前)(?:的)?(?:情况|表现|走势|动态|基本面|经营|财务|发展|消息)?/gu,
  /有哪些|有什么|说了什么|说的什么|怎么样|是如何|如何|在哪里|是什么|前景|值不值得关注|值不值得|可以总结一下|总结一下|总结下|帮我总结|深度分析|详细分析|分析一下|分析下|研究一下|研究下|全面了解|了解一下|了解下|情况如何/gu,
  /以及|还有|除此之外|另外/gu,
];

const STOP_WORDS = new Set([
  '分析', '深度', '研究', '了解', '查看', '查询', '看看', '知道', '需要', '想要', '股票', '个股', '公司', '证券',
  '大盘', '市场', '行情', '指数', '板块', '行业', '概念', '美股', '港股', '股市', '资金', '主力', '研报',
  '公告', '财报', '财务', '估值', '分红', '股东', '业务', '主营', '地址', '日期', '时间', '信息', '数据',
  '清单', '列表', '今天', '今日', '昨天', '昨日', '最近', '最新', '目前', '现在', '美联储', '降息', '加息',
  '影响', '原因', '为什么', '什么', '哪些', '情况', '总结', '表现', '走势', '机会', '风险', '一下', '这个',
]);

export type StockAnalysisResolveResult =
  | { kind: 'resolved'; stock: Stock }
  | { kind: 'missing' }
  | { kind: 'multiple'; targets: string[] }
  | { kind: 'ambiguous'; target: string; candidates: Stock[] }
  | { kind: 'unmatched'; target: string };

export function isStockAnalysisCommand(text: string): boolean {
  return COMMAND_PATTERN.test(text.trim());
}

export function hasNaturalStockAnalysisIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('/') || EXCLUDED_PREFIX.test(trimmed)) return false;
  if (/(?:自选股?|股票清单|我的清单|清单里)/u.test(trimmed)) return false;
  if (isWatchlistReviewRequest(trimmed) || isUsDailyReportRequest(trimmed)) return false;
  return NATURAL_ANALYSIS_INTENT.test(trimmed);
}

export function extractStockAnalysisTargets(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const cmdMatch = COMMAND_PATTERN.exec(trimmed);
  let body = cmdMatch ? (cmdMatch[1] ?? '').trim() : trimmed;
  if (!body) return [];

  const codes = [...new Set([...body.matchAll(/(?<!\d)\d{6}(?!\d)/g)].map(match => match[0]))];
  body = body.replace(/(?<!\d)\d{6}(?!\d)/g, ' ');
  for (const pattern of ANALYSIS_NOISE_PHRASES) {
    body = body.replace(pattern, ' ');
  }
  body = body.replace(LEADING_PREFIX, ' ');

  const parts = body
    .replace(/[，。！？、,;；:：()（）\[\]【】"'`~]/g, ' ')
    .replace(/\b(?:的|和|与|及|把|对|给|关于|一下|吧|吗|呢|呀|的股票)\b/gu, ' ')
    .replace(/(?<=[\p{Script=Han}A-Za-z0-9]{2})(?:的|和|与|及)(?=[\p{Script=Han}A-Za-z0-9]{2})/gu, ' ')
    .split(/\s+/u)
    .map(item => item.replace(/^的+|的+$/gu, '').trim())
    .filter(item => {
      if (item.length < 2 || item.length > 10) return false;
      if (!/\p{Script=Han}/u.test(item)) return false;
      return !STOP_WORDS.has(item);
    });

  return [...new Set([...codes, ...parts])];
}

export function normalizeTargetName(value: string): string {
  return value
    .replace(/[\uFF01-\uFF5E]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, '')
    .toLowerCase();
}

export function findMentionedStocksInText(text: string, stocks: readonly Stock[]): Stock[] {
  const trimmed = text.trim();
  if (!trimmed || !stocks.length) return [];

  const matchedByCode = new Map<string, { stock: Stock; matchedByName: boolean }>();
  const codes = new Set([...trimmed.matchAll(/(?<!\d)\d{6}(?!\d)/g)].map(match => match[0]));
  const normalizedText = normalizeTargetName(trimmed);

  for (const stock of stocks) {
    if (codes.has(stock.code)) {
      matchedByCode.set(stock.code, { stock, matchedByName: false });
      continue;
    }
    const normalizedName = normalizeTargetName(stock.name);
    if (normalizedName.length >= 3 && normalizedText.includes(normalizedName)) {
      matchedByCode.set(stock.code, { stock, matchedByName: true });
    }
  }

  const candidates = [...matchedByCode.values()];
  if (candidates.length <= 1) return candidates.map(item => item.stock);

  const normalizedNames = candidates.map(item => ({
    item,
    key: normalizeTargetName(item.stock.name),
  }));
  return normalizedNames
    .filter(({ item, key }) => {
      if (!item.matchedByName) return true;
      return !normalizedNames.some(other => other.item.stock.code !== item.stock.code && other.key.length > key.length && other.key.includes(key));
    })
    .map(({ item }) => item.stock);
}

export function resolveAnalysisStock(targets: readonly string[], stocks: readonly Stock[]): StockAnalysisResolveResult {
  if (!targets.length) return { kind: 'missing' };
  if (targets.length > 1) return { kind: 'multiple', targets: [...targets] };

  const target = targets[0]!.trim();
  if (/^\d{6}$/.test(target)) {
    const matched = stocks.find(item => item.code === target);
    return matched ? { kind: 'resolved', stock: matched } : { kind: 'unmatched', target };
  }

  const key = normalizeTargetName(target);
  if (!key) return { kind: 'missing' };
  const exact = stocks.filter(item => normalizeTargetName(item.name) === key);
  if (exact.length === 1) return { kind: 'resolved', stock: exact[0]! };
  if (exact.length > 1) return { kind: 'ambiguous', target, candidates: exact.slice(0, 8) };

  const partial = stocks.filter(item => normalizeTargetName(item.name).includes(key));
  if (partial.length === 1) return { kind: 'resolved', stock: partial[0]! };
  if (partial.length > 1) return { kind: 'ambiguous', target, candidates: partial.slice(0, 8) };

  return { kind: 'unmatched', target };
}
