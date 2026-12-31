import { z } from 'zod';

export type UsQuoteSource = 'aktools' | 'agy_fallback';

const MAX_US_STOCK_DRIVERS = 60;
const MAX_US_FALLBACK_QUOTES = 70;

export interface UsVixQuote {
  close: string;
  change: string;
  changePct: string;
  note: string;
}

export interface UsFallbackQuote {
  symbol: string;
  date: string;
  close: number;
  changePct: number;
  change?: number;
}

export interface UsSectorComment {
  symbol: string;
  comment: string;
}

export function sanitizeModelText(value: string): string {
  return value
    .replaceAll('\\$', '$')
    .replace(/\[([^\]]+)\]\(\s*(?:javascript|data):[^)\n]*\)/gi, '$1')
    .replace(/(?:javascript|data):\S+/gi, '')
    .trim();
}

export function clipText(value: string, maxChars: number, fallback = ''): string {
  const sanitized = sanitizeModelText(value);
  if (!sanitized) return fallback;
  if (sanitized.length <= maxChars) return sanitized;
  return `${sanitized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function normalizeUsSymbol(raw: string): string {
  const upper = raw.trim().toUpperCase();
  if (upper === 'DJI' || upper === '^DJI' || upper === '.DJI') return '.DJI';
  if (upper === 'SPX' || upper === '^GSPC' || upper === 'GSPC' || upper === 'INX' || upper === '.INX') return '.INX';
  if (upper === 'IXIC' || upper === '^IXIC' || upper === '.IXIC') return '.IXIC';
  if (upper === '^SOX' || upper === 'SOX') return 'SOX';
  return upper;
}

export const agyUsReportSchema = z.strictObject({
  fullMarkdown: z.string().trim().min(1),
  feishuBrief: z.string().trim().min(1),
  summary: z.strictObject({
    tradingDateLabel: z.string().trim(),
    sp500: z.string().trim(),
    nasdaq: z.string().trim(),
    dow: z.string().trim(),
    xlk: z.string().trim(),
    topSector: z.string().trim(),
    bottomSector: z.string().trim(),
    highlights: z.string().trim(),
  }),
});

export type AgyUsReportOutput = z.infer<typeof agyUsReportSchema>;

export function parseAgyUsReportOutput(raw: unknown): AgyUsReportOutput {
  const parsed = agyUsReportSchema.parse(raw);
  return {
    fullMarkdown: clipText(parsed.fullMarkdown, 40_000),
    feishuBrief: clipText(parsed.feishuBrief, 16_000),
    summary: {
      tradingDateLabel: clipText(parsed.summary.tradingDateLabel, 120, '暂无数据'),
      sp500: clipText(parsed.summary.sp500, 100, '暂无数据'),
      nasdaq: clipText(parsed.summary.nasdaq, 100, '暂无数据'),
      dow: clipText(parsed.summary.dow, 100, '暂无数据'),
      xlk: clipText(parsed.summary.xlk, 100, '暂无数据'),
      topSector: clipText(parsed.summary.topSector, 120, '暂无数据'),
      bottomSector: clipText(parsed.summary.bottomSector, 120, '暂无数据'),
      highlights: clipText(parsed.summary.highlights, 260, '已完成美股日报汇总'),
    },
  };
}

export const agyUsReportJsonSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    fullMarkdown: { type: 'string', description: '当天完整结构化 Markdown 日报正文（YYYY-MM-DD.md）' },
    feishuBrief: { type: 'string', description: '用于飞书卡片推送的精简精华版简报（含三大指数、10件大事、11大板块表现与科技重点个股）' },
    summary: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tradingDateLabel: { type: 'string', description: '对应美股交易日（如休市可注明休市说明）' },
        sp500: { type: 'string', description: 'S&P 500 涨跌幅及收盘点位，例如 -0.16% (7,418.97)' },
        nasdaq: { type: 'string', description: 'Nasdaq 涨跌幅及收盘点位' },
        dow: { type: 'string', description: 'Dow Jones 涨跌幅及收盘点位' },
        xlk: { type: 'string', description: '科技板块 XLK 涨跌幅及收盘价' },
        topSector: { type: 'string', description: '领涨板块名称、代码与涨跌幅' },
        bottomSector: { type: 'string', description: '垫底板块名称、代码与涨跌幅' },
        highlights: { type: 'string', description: '单行核心要点摘要（不含换行，不超过 120 字）' },
      },
      required: ['tradingDateLabel', 'sp500', 'nasdaq', 'dow', 'xlk', 'topSector', 'bottomSector', 'highlights'],
    },
  },
  required: ['fullMarkdown', 'feishuBrief', 'summary'],
};

const usVixSchema = z.strictObject({
  close: z.string(),
  change: z.string(),
  changePct: z.string(),
  note: z.string(),
});

const usFallbackQuoteSchema = z.strictObject({
  symbol: z.string(),
  date: z.string(),
  close: z.number(),
  changePct: z.number(),
  change: z.number().optional(),
});

const usSectorCommentSchema = z.strictObject({
  symbol: z.string().trim().min(1).max(16),
  comment: z.string().trim().min(1).max(160),
});

export const usNewsSchema = z.strictObject({
  marketStatusNote: z.string().trim().min(1).max(600),
  vixSummary: z.string().trim().max(240),
  vix: usVixSchema.optional(),
  majorEvents: z.array(z.strictObject({
    title: z.string().trim().min(1).max(200),
    brief: z.string().trim().min(1).max(300),
    detail: z.string().trim().min(1).max(1_000),
    impact: z.string().trim().min(1).max(400),
  })).min(1).max(12),
  techSummary: z.string().trim().max(800),
  stockDrivers: z.array(z.strictObject({
    symbol: z.string().trim().min(1).max(16),
    driver: z.string().trim().min(1).max(300),
  })).max(MAX_US_STOCK_DRIVERS),
  sectorComments: z.array(usSectorCommentSchema).max(15).optional(),
  fallbackQuotes: z.array(usFallbackQuoteSchema).max(MAX_US_FALLBACK_QUOTES).optional(),
  summaryHighlights: z.string().trim().min(1).max(260),
  sources: z.array(z.string().trim().min(1).max(120)).max(20),
});

export type UsNewsEnrichment = z.infer<typeof usNewsSchema>;

const rawUsNewsSchema = z.object({
  marketStatusNote: z.string(),
  vixSummary: z.string().optional().default(''),
  vix: z.object({
    close: z.string().optional().default(''),
    change: z.string().optional().default(''),
    changePct: z.string().optional().default(''),
    note: z.string().optional().default(''),
  }).optional(),
  majorEvents: z.array(z.object({
    title: z.string(),
    brief: z.string(),
    detail: z.string(),
    impact: z.string(),
  })),
  techSummary: z.string().optional().default(''),
  stockDrivers: z.array(z.object({
    symbol: z.string(),
    driver: z.string(),
  })).optional().default([]),
  sectorComments: z.array(z.object({
    symbol: z.string(),
    comment: z.string(),
  })).optional().default([]),
  fallbackQuotes: z.array(z.object({
    symbol: z.string(),
    date: z.string().optional().default(''),
    close: z.number(),
    changePct: z.number(),
    change: z.number().optional(),
  })).optional().default([]),
  summaryHighlights: z.string().optional().default(''),
  sources: z.array(z.string()).optional().default([]),
});

export function parseUsNewsEnrichment(raw: unknown): UsNewsEnrichment {
  const parsed = rawUsNewsSchema.parse(raw);
  const marketStatusNote = clipText(parsed.marketStatusNote, 600);
  if (!marketStatusNote) {
    throw new Error('marketStatusNote is empty');
  }

  const majorEvents = parsed.majorEvents
    .map(event => ({
      title: clipText(event.title, 200),
      brief: clipText(event.brief, 300),
      detail: clipText(event.detail, 1_000),
      impact: clipText(event.impact, 400),
    }))
    .filter(event => event.title && event.brief && event.detail && event.impact)
    .slice(0, 12);
  if (!majorEvents.length) {
    throw new Error('majorEvents is empty');
  }

  const stockDrivers = parsed.stockDrivers
    .map(entry => ({
      symbol: entry.symbol.trim().toUpperCase().slice(0, 16),
      driver: clipText(entry.driver, 300),
    }))
    .filter(entry => entry.symbol && entry.driver)
    .slice(0, MAX_US_STOCK_DRIVERS);

  const sectorComments = parsed.sectorComments
    .map(entry => ({
      symbol: entry.symbol.trim().toUpperCase().slice(0, 16),
      comment: clipText(entry.comment, 160),
    }))
    .filter(entry => entry.symbol && entry.comment)
    .slice(0, 15);

  const fallbackQuotes: UsFallbackQuote[] = parsed.fallbackQuotes
    .map(entry => ({
      symbol: normalizeUsSymbol(entry.symbol),
      date: entry.date.trim(),
      close: entry.close,
      changePct: entry.changePct,
      ...(entry.change !== undefined && Number.isFinite(entry.change) ? { change: entry.change } : {}),
    }))
    .filter(entry =>
      Boolean(entry.symbol)
      && Number.isFinite(entry.close)
      && entry.close > 0
      && Number.isFinite(entry.changePct)
      && Math.abs(entry.changePct) <= 80,
    )
    .slice(0, MAX_US_FALLBACK_QUOTES);

  const vix = parsed.vix
    ? {
      close: clipText(parsed.vix.close, 40),
      change: clipText(parsed.vix.change, 40),
      changePct: clipText(parsed.vix.changePct, 40),
      note: clipText(parsed.vix.note, 200),
    }
    : undefined;

  const fallbackHighlights = majorEvents.slice(0, 3).map(item => item.title).join('；') || '已完成美股要闻整理';
  const summaryHighlights = clipText(parsed.summaryHighlights.replace(/[\r\n]+/g, ' '), 260, fallbackHighlights);
  const sources = [...new Set(parsed.sources.map(item => clipText(item, 120)).filter(Boolean))].slice(0, 20);

  return {
    marketStatusNote,
    vixSummary: clipText(parsed.vixSummary, 240),
    ...(vix && (vix.close || vix.change || vix.changePct || vix.note) ? { vix } : {}),
    majorEvents,
    techSummary: clipText(parsed.techSummary, 800),
    stockDrivers,
    ...(sectorComments.length ? { sectorComments } : {}),
    ...(fallbackQuotes.length ? { fallbackQuotes } : {}),
    summaryHighlights,
    sources,
  };
}

export const usNewsJsonSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    marketStatusNote: { type: 'string', description: '当前美东交易日/休市/提前收盘确认说明' },
    vixSummary: { type: 'string', description: 'VIX 恐慌指数一句话表现摘要；未核实到则输出空字符串 ""' },
    vix: {
      type: 'object',
      additionalProperties: false,
      description: '恐慌指数 CBOE VIX 结构化收盘数据；未核实到的字段输出空字符串 ""',
      properties: {
        close: { type: 'string', description: 'VIX 收盘点位，如 15.64；未知输出 ""' },
        change: { type: 'string', description: 'VIX 涨跌点数，如 +0.21；未知输出 ""' },
        changePct: { type: 'string', description: 'VIX 涨跌幅，如 +1.36%；未知输出 ""' },
        note: { type: 'string', description: 'VIX 波动原因简评（不超过 60 字）；未知输出 ""' },
      },
      required: ['close', 'change', 'changePct', 'note'],
    },
    majorEvents: {
      type: 'array',
      description: '当天影响美股的重要事件（尽量提供 10 件大事，不足时按实际核实条数输出）',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          brief: { type: 'string', description: '用于飞书精简简报的一句话要点' },
          detail: { type: 'string', description: '用于完整 Markdown 日报的详细事实描述' },
          impact: { type: 'string', description: '对美股大盘或板块的具体影响分析' },
        },
        required: ['title', 'brief', 'detail', 'impact'],
      },
    },
    techSummary: { type: 'string', description: '当日科技板块与半导体整体主线点评' },
    stockDrivers: {
      type: 'array',
      description: '重点科技个股的核心驱动或新闻简评（symbol 为股票代码如 NVDA）',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          symbol: { type: 'string' },
          driver: { type: 'string' },
        },
        required: ['symbol', 'driver'],
      },
    },
    sectorComments: {
      type: 'array',
      description: '标普 500 十一大板块的简短表现简评（symbol 如 XLK、XLE，comment 15-30 字）',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          symbol: { type: 'string' },
          comment: { type: 'string' },
        },
        required: ['symbol', 'comment'],
      },
    },
    fallbackQuotes: {
      type: 'array',
      description: '仅用于补齐提示中列出的 missingSymbols 缺失/滞后行情；无缺口时必须输出空数组 []',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          symbol: { type: 'string', description: '与 missingSymbols 一致的代码，如 INTC、SOX、.DJI' },
          date: { type: 'string', description: '对应美股交易日 YYYY-MM-DD' },
          close: { type: 'number', description: '收盘价或收盘点位（正数）' },
          changePct: { type: 'number', description: '涨跌幅百分比数值，如 -1.60 表示 -1.60%' },
          change: { type: 'number', description: '涨跌点数或金额，如未知可按收盘价与涨跌幅推算' },
        },
        required: ['symbol', 'date', 'close', 'changePct', 'change'],
      },
    },
    summaryHighlights: { type: 'string', description: '用于汇总台账的核心要点浓缩句（单行、不含换行）' },
    sources: {
      type: 'array',
      items: { type: 'string' },
      description: '参考信源名称列表（如 Reuters、CNBC、Bloomberg 等）',
    },
  },
  required: [
    'marketStatusNote',
    'vixSummary',
    'vix',
    'majorEvents',
    'techSummary',
    'stockDrivers',
    'sectorComments',
    'fallbackQuotes',
    'summaryHighlights',
    'sources',
  ],
};
