import { z } from 'zod';
import type { UsDailyQuote, UsMarketSnapshot } from '../market/types.js';
import {
  US_INDICES,
  US_SECTORS,
  US_SEMICONDUCTOR_ETF,
  US_TECH_GROUPS,
  US_TOTAL_TRACKED_COUNT,
  type UsNamedSymbol,
} from './catalog.js';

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

function clipText(value: string, maxChars: number, fallback = ''): string {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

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

export const usNewsSchema = z.strictObject({
  marketStatusNote: z.string().trim().min(1).max(600),
  vixSummary: z.string().trim().max(240),
  majorEvents: z.array(z.strictObject({
    title: z.string().trim().min(1).max(200),
    brief: z.string().trim().min(1).max(260),
    detail: z.string().trim().min(1).max(800),
    impact: z.string().trim().min(1).max(300),
  })).min(1).max(12),
  techSummary: z.string().trim().max(600),
  stockDrivers: z.array(z.strictObject({
    symbol: z.string().trim().min(1).max(16),
    driver: z.string().trim().min(1).max(240),
  })).max(30),
  summaryHighlights: z.string().trim().min(1).max(300),
  sources: z.array(z.string().trim().min(1).max(120)).max(20),
});

export type UsNewsEnrichment = z.infer<typeof usNewsSchema>;

export const usNewsJsonSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    marketStatusNote: { type: 'string', description: '当前美东交易日/休市/提前收盘确认说明' },
    vixSummary: { type: 'string', description: 'VIX 恐慌指数表现摘要；未核实到则输出空字符串' },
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
    summaryHighlights: { type: 'string', description: '用于汇总台账的核心要点浓缩句（单行、不含换行）' },
    sources: {
      type: 'array',
      items: { type: 'string' },
      description: '参考信源名称列表（如 Reuters、CNBC、Bloomberg 等）',
    },
  },
  required: ['marketStatusNote', 'vixSummary', 'majorEvents', 'techSummary', 'stockDrivers', 'summaryHighlights', 'sources'],
};

export interface RankedUsItem {
  spec: UsNamedSymbol;
  quote?: UsDailyQuote;
}

export interface UsTechGroupRanked {
  id: 'mega_cap' | 'semis' | 'software';
  title: string;
  items: RankedUsItem[];
}

export interface UsReportData {
  nyDate: string;
  nyTimeText: string;
  tradingDate: string;
  isMarketClosedToday: boolean;
  totalTracked: number;
  coveredCount: number;
  indices: RankedUsItem[];
  sox?: UsDailyQuote;
  smh?: UsDailyQuote;
  sectors: RankedUsItem[];
  topSectors: RankedUsItem[];
  bottomSectors: RankedUsItem[];
  xlkSector?: RankedUsItem;
  techGroups: UsTechGroupRanked[];
}

function sortByChangeDesc(items: RankedUsItem[]): RankedUsItem[] {
  return items.slice().sort((a, b) => {
    const aChg = a.quote?.changePct ?? -Infinity;
    const bChg = b.quote?.changePct ?? -Infinity;
    if (aChg !== bChg) return bChg - aChg;
    return a.spec.symbol.localeCompare(b.spec.symbol);
  });
}

export function buildUsReportData(snapshot: UsMarketSnapshot, nyDate: string, nyTimeText: string): UsReportData {
  const allQuotes: UsDailyQuote[] = [
    ...Object.values(snapshot.indices).filter((q): q is UsDailyQuote => q !== undefined),
    ...(snapshot.sox ? [snapshot.sox] : []),
    ...Object.values(snapshot.quotes).filter((q): q is UsDailyQuote => q !== undefined),
  ];
  const tradingDate = allQuotes.length
    ? allQuotes.map(q => q.date).reduce((latest, cur) => (cur > latest ? cur : latest))
    : nyDate;

  const indices: RankedUsItem[] = US_INDICES.map(spec => ({
    spec,
    quote: snapshot.indices[spec.symbol],
  }));
  const smh = snapshot.quotes[US_SEMICONDUCTOR_ETF.symbol];
  const sectors = sortByChangeDesc(
    US_SECTORS.map(spec => ({
      spec,
      quote: snapshot.quotes[spec.symbol],
    })),
  );
  const validSectors = sectors.filter(item => item.quote !== undefined);
  const topSectors = validSectors.slice(0, 3);
  const bottomSectors = validSectors.length > 3 ? validSectors.slice(Math.max(3, validSectors.length - 3)) : [];
  const xlkSector = sectors.find(item => item.spec.symbol === 'XLK');

  const techGroups: UsTechGroupRanked[] = US_TECH_GROUPS.map(group => ({
    id: group.id,
    title: group.title,
    items: sortByChangeDesc(group.stocks.map(spec => ({
      spec,
      quote: snapshot.quotes[spec.symbol],
    }))),
  }));

  const coveredCount =
    indices.filter(item => item.quote !== undefined).length
    + (snapshot.sox ? 1 : 0)
    + (smh ? 1 : 0)
    + sectors.filter(item => item.quote !== undefined).length
    + techGroups.reduce((sum, g) => sum + g.items.filter(item => item.quote !== undefined).length, 0);

  const totalTracked = US_TOTAL_TRACKED_COUNT;

  return {
    nyDate,
    nyTimeText,
    tradingDate,
    isMarketClosedToday: tradingDate < nyDate,
    totalTracked,
    coveredCount,
    indices,
    ...(snapshot.sox ? { sox: snapshot.sox } : {}),
    ...(smh ? { smh } : {}),
    sectors,
    topSectors,
    bottomSectors,
    ...(xlkSector ? { xlkSector } : {}),
    techGroups,
  };
}

export function formatSignedPct(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '暂无数据';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
}

export function formatNumberPoints(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '暂无数据';
  return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatUsdPrice(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '暂无数据';
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function escapeTableCell(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replaceAll('|', '｜').trim();
}

function driverMap(enrichment?: UsNewsEnrichment): Map<string, string> {
  const map = new Map<string, string>();
  if (!enrichment) return map;
  for (const entry of enrichment.stockDrivers) {
    const key = entry.symbol.trim().toUpperCase();
    if (key && entry.driver.trim()) map.set(key, entry.driver.trim());
  }
  return map;
}

export function renderUsFullMarkdown(
  data: UsReportData,
  enrichment?: UsNewsEnrichment,
  fallbackNote?: string,
  newsCli: 'agy' | 'claude' = 'agy',
): string {
  const drivers = driverMap(enrichment);
  const statusLine = enrichment?.marketStatusNote
    || (data.isMarketClosedToday
      ? `最近美股交易日为 ${data.tradingDate}（美东当日 ${data.nyDate} 暂无最新收盘数据，可能休市或尚未结算）。`
      : `美股正常交易日收盘数据已更新（${data.tradingDate}）。`);

  const lines: string[] = [
    `# 美股每日资讯与板块涨跌报告（${data.nyDate}）`,
    '',
    `- **当前美东时间（America/New_York）**：${data.nyTimeText}`,
    `- **最近一个美股交易日**：${data.tradingDate}`,
    `- **交易日与休市说明**：${statusLine}`,
    `- **行情数据覆盖**：${data.coveredCount}/${data.totalTracked} 项（AKTools 新浪美股日线 + 东财费城半导体指数）`,
  ];

  if (fallbackNote) {
    lines.push(`- **补充说明**：${fallbackNote}`);
  }

  lines.push(
    '',
    '---',
    '',
    `## 1. 大盘概览（${data.tradingDate} 收盘）`,
    '',
    '| 指数 | 收盘点位 | 日涨跌幅 | 涨跌点数 |',
    '| --- | --- | --- | --- |',
  );
  for (const item of data.indices) {
    const q = item.quote;
    const changePts = q?.change !== undefined ? `${q.change >= 0 ? '+' : ''}${formatNumberPoints(q.change)}` : '暂无数据';
    lines.push(`| **${item.spec.label}** | ${formatNumberPoints(q?.close)} | **${formatSignedPct(q?.changePct)}** | ${changePts} |`);
  }
  if (enrichment?.vixSummary) {
    lines.push(`| **恐慌指数 (CBOE VIX)** | ${escapeTableCell(enrichment.vixSummary)} | — | 联网检索 |`);
  }

  lines.push('', '---', '', `## 2. 影响美股的重点大事（截至 ${data.nyDate}）`, '');
  if (enrichment?.majorEvents.length) {
    enrichment.majorEvents.forEach((event, index) => {
      lines.push(`${index + 1}. **${event.title}**：${event.detail}（影响：${event.impact}）`);
    });
  } else {
    lines.push('> 本次联网资讯检索暂未返回重点事件摘要，上方大盘与下方板块个股收盘数据已完整核对。');
  }

  lines.push(
    '',
    '---',
    '',
    `## 3. 标普 500 十一大板块涨跌一览（${data.tradingDate} 收盘，按涨跌幅由高到低排列）`,
    '',
    '| 排名 | 板块名称 | ETF 代码 | 收盘涨跌幅 | 收盘价 |',
    '| --- | --- | --- | --- | --- |',
  );
  data.sectors.forEach((item, index) => {
    const q = item.quote;
    const highlight = item.spec.symbol === 'XLK';
    const nameCell = highlight ? `**${item.spec.label}**` : item.spec.label;
    const codeCell = highlight ? `**\`${item.spec.symbol}\`**` : `\`${item.spec.symbol}\``;
    lines.push(`| ${index + 1} | ${nameCell} | ${codeCell} | **${formatSignedPct(q?.changePct)}** | ${formatUsdPrice(q?.close)} |`);
  });

  lines.push('', '---', '', `## 4. 科技板块与重点科技股追踪（${data.tradingDate} 收盘）`, '');
  const soxText = data.sox ? `${formatSignedPct(data.sox.changePct)}（${formatNumberPoints(data.sox.close)}）` : '暂无数据';
  const smhText = data.smh ? `${formatSignedPct(data.smh.changePct)}（${formatUsdPrice(data.smh.close)}）` : '暂无数据';
  const xlkText = data.xlkSector?.quote
    ? `${formatSignedPct(data.xlkSector.quote.changePct)}（${formatUsdPrice(data.xlkSector.quote.close)}）`
    : '暂无数据';
  lines.push(
    `- **核心科技指数与 ETF**：信息技术 \`XLK\` ${xlkText} ｜ 费城半导体 \`SOX\` ${soxText} ｜ 半导体 ETF \`SMH\` ${smhText}`,
  );
  if (enrichment?.techSummary) {
    lines.push(`- **板块主线点评**：${enrichment.techSummary}`);
  }

  for (const group of data.techGroups) {
    lines.push(
      '',
      `### ${group.title}`,
      '',
      '| 公司 | 代码 | 收盘价 | 日涨跌幅 | 核心动态 |',
      '| --- | --- | --- | --- | --- |',
    );
    for (const item of group.items) {
      const q = item.quote;
      const driver = escapeTableCell(drivers.get(item.spec.symbol) ?? '暂无额外新闻，随板块波动');
      lines.push(`| **${item.spec.label}** | \`${item.spec.symbol}\` | ${formatUsdPrice(q?.close)} | **${formatSignedPct(q?.changePct)}** | ${driver} |`);
    }
  }

  lines.push('', '---', '', '## 5. 数据来源说明', '');
  lines.push('- **美股指数与行情**：本机 AKTools（新浪财经美股日线 `stock_us_hist_sina` / `index_us_daily_sina` 与东财费城半导体指数 `index_us_sox_em`）。');
  const defaultSearchSource = newsCli === 'agy' ? 'Antigravity search_web 公开财经资讯' : 'Claude WebSearch 公开财经资讯';
  const sourceList = enrichment?.sources.length ? enrichment.sources.join('、') : defaultSearchSource;
  lines.push(`- **新闻与市场驱动**：${sourceList}（检索引擎：${newsCli === 'agy' ? 'Antigravity `search_web`' : 'Claude `WebSearch`'}）。`);

  return lines.join('\n');
}

function formatCompactSector(item: RankedUsItem): string {
  const q = item.quote;
  return `${item.spec.shortName} \`${item.spec.symbol}\`（${formatSignedPct(q?.changePct)}，${formatUsdPrice(q?.close)}）`;
}

export function renderUsFeishuBrief(
  data: UsReportData,
  enrichment: UsNewsEnrichment | undefined,
  reportPathLabel: string,
  fallbackNote?: string,
): string {
  const statusPrefix = enrichment?.marketStatusNote
    || (data.isMarketClosedToday
      ? `美东当日（${data.nyDate}）暂无最新收盘数据，以下为最近交易日（${data.tradingDate}）收盘精华。`
      : `美股交易日（${data.tradingDate}）收盘简报（采集于美东 ${data.nyTimeText}）。`);

  const lines: string[] = [`> ${statusPrefix}`];
  if (fallbackNote) lines.push(`> ⚠️ ${fallbackNote}`);

  lines.push('', `**1. 三大指数（${data.tradingDate} 收盘）**`);
  for (const item of data.indices) {
    const q = item.quote;
    const pts = q?.change !== undefined ? `，${q.change >= 0 ? '+' : ''}${formatNumberPoints(q.change)} 点` : '';
    lines.push(`- **${item.spec.shortName}**：${formatNumberPoints(q?.close)}（**${formatSignedPct(q?.changePct)}**${pts}）`);
  }
  if (enrichment?.vixSummary) {
    lines.push(`- **VIX 恐慌指数**：${enrichment.vixSummary}`);
  }

  if (enrichment?.majorEvents.length) {
    lines.push('', `**2. 影响美股的重点大事（截至 ${data.nyDate}）**`);
    enrichment.majorEvents.forEach((event, index) => {
      lines.push(`${index + 1}. **${event.title}**：${event.brief}`);
    });
  }

  lines.push('', `**3. 标普 11 大板块表现（${data.tradingDate} 收盘）**`);
  if (data.topSectors.length) {
    lines.push(`- **领涨前三**：${data.topSectors.map(formatCompactSector).join('、')}`);
  }
  if (data.bottomSectors.length) {
    lines.push(`- **表现靠后**：${data.bottomSectors.map(formatCompactSector).join('、')}`);
  }
  if (data.xlkSector && !data.topSectors.includes(data.xlkSector) && !data.bottomSectors.includes(data.xlkSector)) {
    lines.push(`- **信息技术**：${formatCompactSector(data.xlkSector)}`);
  }

  lines.push('', `**4. 科技板块重点个股（${data.tradingDate} 收盘）**`);
  const soxPart = data.sox ? `\`SOX\` ${formatSignedPct(data.sox.changePct)}（${formatNumberPoints(data.sox.close)}）` : '`SOX` 暂无数据';
  const smhPart = data.smh ? `\`SMH\` ${formatSignedPct(data.smh.changePct)}（${formatUsdPrice(data.smh.close)}）` : '`SMH` 暂无数据';
  lines.push(`- **半导体指数**：${soxPart} ｜ ${smhPart}`);

  const groupLabels: Record<UsTechGroupRanked['id'], string> = {
    mega_cap: '科技巨头与流媒体',
    semis: '半导体与硬件',
    software: '云软件/网安',
  };
  for (const group of data.techGroups) {
    const itemsText = group.items.map(item => {
      const q = item.quote;
      return `${item.spec.shortName} ${formatSignedPct(q?.changePct)}（${formatUsdPrice(q?.close)}）`;
    }).join('、');
    lines.push(`- **${groupLabels[group.id]}**：${itemsText}`);
  }

  lines.push('', `📄 完整日报：\`${reportPathLabel}\``);
  return lines.join('\n');
}

export function buildSummaryRow(
  data: UsReportData,
  enrichment: UsNewsEnrichment | undefined,
  reportFileName: string,
): string {
  const sp = data.indices.find(item => item.spec.symbol === '.INX')?.quote;
  const ndx = data.indices.find(item => item.spec.symbol === '.IXIC')?.quote;
  const dji = data.indices.find(item => item.spec.symbol === '.DJI')?.quote;
  const xlk = data.xlkSector?.quote;
  const top = data.topSectors[0];
  const bottom = data.sectors.filter(item => item.quote !== undefined).at(-1);

  const tradingLabel = data.isMarketClosedToday
    ? `${data.tradingDate}（${data.nyDate} 休市或未开盘）`
    : data.tradingDate;
  const spCell = `${formatSignedPct(sp?.changePct)} (${formatNumberPoints(sp?.close)})`;
  const ndxCell = `${formatSignedPct(ndx?.changePct)} (${formatNumberPoints(ndx?.close)})`;
  const djiCell = `${formatSignedPct(dji?.changePct)} (${formatNumberPoints(dji?.close)})`;
  const xlkCell = `**${formatSignedPct(xlk?.changePct)}** (${formatUsdPrice(xlk?.close)})`;
  const topCell = top ? `${top.spec.shortName} \`${top.spec.symbol}\` (${formatSignedPct(top.quote?.changePct)})` : '暂无数据';
  const bottomCell = bottom ? `${bottom.spec.shortName} \`${bottom.spec.symbol}\` (${formatSignedPct(bottom.quote?.changePct)})` : '暂无数据';
  const highlight = escapeTableCell(
    enrichment?.summaryHighlights
    || enrichment?.majorEvents.slice(0, 3).map(e => e.title).join('；')
    || '已完成行情汇总（联网要闻暂缺）',
  );

  return `| ${data.nyDate} | ${escapeTableCell(tradingLabel)} | ${spCell} | ${ndxCell} | ${djiCell} | ${xlkCell} | ${topCell} | ${bottomCell} | ${highlight} | [${reportFileName}](./${reportFileName}) |`;
}

export function buildAgySummaryRow(
  nyDate: string,
  summary: AgyUsReportOutput['summary'],
  reportFileName: string,
): string {
  return `| ${nyDate} | ${escapeTableCell(summary.tradingDateLabel)} | ${escapeTableCell(summary.sp500)} | ${escapeTableCell(summary.nasdaq)} | ${escapeTableCell(summary.dow)} | ${escapeTableCell(summary.xlk)} | ${escapeTableCell(summary.topSector)} | ${escapeTableCell(summary.bottomSector)} | ${escapeTableCell(summary.highlights)} | [${reportFileName}](./${reportFileName}) |`;
}

export function finalizeAgyFeishuBrief(
  feishuBrief: string,
  reportPathLabel: string,
  archiveNotice?: string,
): string {
  const cleaned = feishuBrief
    .trim()
    .replaceAll('\\$', '$')
    .replace(/\[([^\]]+)\]\(\s*(?:javascript|data):[^)\n]*\)/gi, '$1')
    .replace(/(?:javascript|data):\S+/gi, '')
    .replace(/\n*📄\s*完整日报[：:][^\n]*$/u, '')
    .trimEnd();
  const suffixParts: string[] = [];
  if (archiveNotice?.trim()) {
    suffixParts.push(`> ⚠️ ${archiveNotice.trim()}`);
  }
  suffixParts.push(`📄 完整日报：\`${reportPathLabel}\``);
  return `${cleaned}\n\n${suffixParts.join('\n\n')}`;
}
