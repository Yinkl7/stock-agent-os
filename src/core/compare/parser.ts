import { findMentionedStocksInText, resolveAnalysisStock } from '../analysis/parser.js';
import type { Stock } from '../market/types.js';
import { isWatchlistReviewRequest } from '../review/index.js';
import { isUsDailyReportRequest } from '../us-report/index.js';

export const COMPARE_COMMAND_PATTERN = /^\/(?:多股对比|横向对比|个股对比|对比)(?:\s+([\s\S]*))?$/u;
export const STOCK_COMPARE_USAGE_HINT = '请提供 2 至 4 只不同的 A 股股票代码或名称，例如：`/对比 贵州茅台 五粮液` 或 `/对比 600519 000858 000568`。';

const NON_A_SHARE_MARKET = /美股|纳斯达克|纳指|标普|道琼斯|道指|港股|恒生|恒指|国企指数|美元指数/i;
const NATURAL_COMPARE_INTENT = /(?:横向对比|多股对比|对比一下|对比下|对比|比较一下|比较下|横评|谁更值得|哪个更好|哪个更强|二选一|三选一|选哪个|\bpk\b|\bvs\b)/iu;
const LEADING_COMPARE_PREFIX = /^(?:(?:请|帮我|麻烦|给我|我想|我要|可以|能不能|横向对比|多股对比|个股对比|对比一下|对比下|对比|比较一下|比较下|比较|横评|分析一下|分析下|分析|看看|看下|查一下|查下|一下)\s*)+/u;
const COMPARE_NOISE_PHRASES = [
  /(?:的)?(?:估值|基本面|财报|财务|资金流向?|主力资金|量价|表现|走势|盈利能力|优缺点|差异|区别|情况)/gu,
  /谁更值得关注|谁更值得买|谁更值得|哪个更好|哪个更强|二选一|三选一|选哪个|怎么样|如何|一下/gu,
  /横向对比|多股对比|个股对比|对比|比较|横评/gu,
];
const STOP_WORDS = new Set([
  '股票', '个股', '公司', '证券', '同业', '行业', '板块', '大盘', '市场', '龙头', '标的', '数据', '指标', '之间',
  '对比', '比较', '横评', '分析', '一下', '看看', '最近', '近期', '今天', '今日',
]);

export type StockCompareResolveResult =
  | { kind: 'resolved'; stocks: Stock[] }
  | { kind: 'too_few'; resolved: Stock[] }
  | { kind: 'too_many'; count: number; targets: string[] }
  | { kind: 'ambiguous'; target: string; candidates: Stock[] }
  | { kind: 'unmatched'; target: string };

function cleanInput(text: string): string {
  return text.trim().replace(/^`([^`]+)`$/u, '$1').trim();
}

export function isStockCompareCommand(text: string): boolean {
  return COMPARE_COMMAND_PATTERN.test(cleanInput(text));
}

export function hasStockCompareArgs(text: string): boolean {
  const match = COMPARE_COMMAND_PATTERN.exec(cleanInput(text));
  return Boolean(match?.[1]?.trim());
}

export function hasNaturalStockCompareIntent(text: string): boolean {
  const trimmed = cleanInput(text);
  if (!trimmed || trimmed.startsWith('/')) return false;
  if (/(?:自选股?|股票清单|我的清单|清单里|持仓)/u.test(trimmed)) return false;
  if (NON_A_SHARE_MARKET.test(trimmed) || trimmed.includes('公告')) return false;
  if (isWatchlistReviewRequest(trimmed) || isUsDailyReportRequest(trimmed)) return false;
  return NATURAL_COMPARE_INTENT.test(trimmed);
}

export function extractStockCompareTargets(text: string): string[] {
  const trimmed = cleanInput(text);
  if (!trimmed) return [];
  const cmdMatch = COMPARE_COMMAND_PATTERN.exec(trimmed);
  let body = cmdMatch ? (cmdMatch[1] ?? '').trim() : trimmed;
  if (!body) return [];

  const codes = [...new Set([...body.matchAll(/(?<!\d)\d{6}(?!\d)/g)].map(match => match[0]))];
  body = body.replace(/(?<!\d)\d{6}(?!\d)/g, ' ');
  for (const pattern of COMPARE_NOISE_PHRASES) {
    body = body.replace(pattern, ' ');
  }
  body = body.replace(LEADING_COMPARE_PREFIX, ' ');

  const parts = body
    .replace(/\s*(?:vs\.?|pk)\s*/gi, ' ')
    .replace(/[，。！？、,;；:：()（）\[\]【】"'`~|/\\]/g, ' ')
    .replace(/(?<=[\p{Script=Han}A-Za-z0-9]{2})\s*[和与及跟同]\s*(?=[\p{Script=Han}A-Za-z0-9]{2})/gu, ' ')
    .split(/\s+/u)
    .map(item => item.replace(/^的+|的+$/gu, '').trim())
    .filter(item => {
      if (item.length < 2 || item.length > 10) return false;
      if (!/\p{Script=Han}/u.test(item)) return false;
      return !STOP_WORDS.has(item);
    });

  return [...new Set([...codes, ...parts])];
}

export function resolveCompareStocks(
  targets: readonly string[],
  directory: readonly Stock[],
): StockCompareResolveResult {
  if (targets.length > 4) {
    return { kind: 'too_many', count: targets.length, targets: [...targets] };
  }
  const unique: Stock[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const resolved = resolveAnalysisStock([target], directory);
    if (resolved.kind === 'ambiguous') {
      return { kind: 'ambiguous', target: resolved.target, candidates: resolved.candidates };
    }
    if (resolved.kind === 'unmatched') {
      return { kind: 'unmatched', target: resolved.target };
    }
    if (resolved.kind === 'missing') continue;
    if (resolved.kind === 'resolved' && !seen.has(resolved.stock.code)) {
      seen.add(resolved.stock.code);
      unique.push(resolved.stock);
    }
  }
  if (unique.length < 2) {
    return { kind: 'too_few', resolved: unique };
  }
  if (unique.length > 4) {
    return { kind: 'too_many', count: unique.length, targets: unique.map(s => s.code) };
  }
  return { kind: 'resolved', stocks: unique };
}

export function resolveCompareStocksFromText(
  goal: string,
  directory: readonly Stock[],
): StockCompareResolveResult {
  const extracted = extractStockCompareTargets(goal);
  const direct = extracted.length >= 2 ? resolveCompareStocks(extracted, directory) : undefined;
  if (direct && (
    direct.kind === 'resolved'
    || direct.kind === 'too_many'
    || direct.kind === 'ambiguous'
    || (isStockCompareCommand(goal) && direct.kind === 'unmatched')
  )) {
    return direct;
  }
  const mentioned = findMentionedStocksInText(goal, directory);
  if (mentioned.length >= 2) {
    return mentioned.length > 4
      ? { kind: 'too_many', count: mentioned.length, targets: mentioned.map(s => s.code) }
      : { kind: 'resolved', stocks: mentioned };
  }
  return direct ?? resolveCompareStocks(extracted, directory);
}
