import type { UsDailyQuote } from '../market/types.js';
import { US_SEMICONDUCTOR_ETF } from './catalog.js';
import type { RankedUsItem, UsReportData, UsTechGroupRanked } from './model.js';
import {
  sanitizeModelText,
  type AgyUsReportOutput,
  type UsNewsEnrichment,
  type UsQuoteSource,
} from './schemas.js';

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
  return sanitizeModelText(text).replace(/[\r\n]+/g, ' ').replaceAll('|', '｜').trim();
}

function escapeMarkdownInline(text: string): string {
  return sanitizeModelText(text).replaceAll('*', '\\*');
}

function driverMap(enrichment?: UsNewsEnrichment): Map<string, string> {
  const map = new Map<string, string>();
  if (!enrichment) return map;
  for (const entry of enrichment.stockDrivers) {
    const key = entry.symbol.trim().toUpperCase();
    if (key && entry.driver.trim()) map.set(key, sanitizeModelText(entry.driver));
  }
  return map;
}

function sectorCommentMap(enrichment?: UsNewsEnrichment): Map<string, string> {
  const map = new Map<string, string>();
  if (!enrichment?.sectorComments) return map;
  for (const entry of enrichment.sectorComments) {
    const key = entry.symbol.trim().toUpperCase();
    if (key && entry.comment.trim()) map.set(key, sanitizeModelText(entry.comment));
  }
  return map;
}

function formatCoverageLine(data: UsReportData, newsCli: 'agy' | 'claude'): string {
  const base = `${data.coveredCount}/${data.totalTracked} 项`;
  const fallbackLabel = newsCli === 'agy' ? 'agy 联网兜底' : 'Claude 联网兜底';
  if (data.fallbackCoveredCount > 0) {
    const fallbackList = data.fallbackSymbols.join('、');
    const missingNote = data.missingSymbols.length > 0 ? `；${data.missingSymbols.length} 项暂缺` : '';
    return `${base}（AKTools ${data.aktoolsCoveredCount} 项 + ${fallbackLabel} ${data.fallbackCoveredCount} 项：${fallbackList}${missingNote}）`;
  }
  if (data.missingSymbols.length > 0) {
    return `${base}（AKTools 精确收盘；${data.missingSymbols.length} 项暂缺）`;
  }
  return `${base}（AKTools 精确收盘）`;
}

function formatStaleTag(staleDate: string, tradingDate: string): string {
  return staleDate < tradingDate ? `滞后 ${staleDate}` : `非当日 ${staleDate}`;
}

function formatItemPriceCell(item: RankedUsItem, tradingDate: string, asUsd: boolean): string {
  if (!item.quote) {
    return item.staleDate ? `暂无当日数据（${formatStaleTag(item.staleDate, tradingDate)}）` : '暂无数据';
  }
  const formatted = asUsd ? formatUsdPrice(item.quote.close) : formatNumberPoints(item.quote.close);
  return item.quoteSource === 'agy_fallback' ? `${formatted}（联网）` : formatted;
}

function formatItemChangeCell(item: RankedUsItem): string {
  if (!item.quote) return item.staleDate ? '—' : '暂无数据';
  return formatSignedPct(item.quote.changePct);
}

function formatMetricWithSource(
  quote: UsDailyQuote | undefined,
  source: UsQuoteSource | undefined,
  staleDate: string | undefined,
  tradingDate: string,
  asUsd: boolean,
): string {
  if (!quote) {
    return staleDate ? `暂无当日数据（${formatStaleTag(staleDate, tradingDate)}）` : '暂无数据';
  }
  const priceText = asUsd ? formatUsdPrice(quote.close) : formatNumberPoints(quote.close);
  const tag = source === 'agy_fallback' ? '，联网' : '';
  return `${formatSignedPct(quote.changePct)}（${priceText}${tag}）`;
}

export function renderUsFullMarkdown(
  data: UsReportData,
  enrichment?: UsNewsEnrichment,
  fallbackNote?: string,
  newsCli: 'agy' | 'claude' = 'agy',
): string {
  const drivers = driverMap(enrichment);
  const sectorComments = sectorCommentMap(enrichment);
  const hasSectorComments = sectorComments.size > 0;
  const statusLine = enrichment?.marketStatusNote
    || (data.isMarketClosedToday
      ? `最近美股交易日为 ${data.tradingDate}（美东当日 ${data.nyDate} 暂无最新收盘数据，可能休市或尚未结算）。`
      : `美股正常交易日收盘数据已更新（${data.tradingDate}）。`);

  const lines: string[] = [
    `# 美股每日资讯与板块涨跌报告（${data.nyDate}）`,
    '',
    `- **当前美东时间（America/New_York）**：${data.nyTimeText}`,
    `- **最近一个美股交易日**：${data.tradingDate}`,
    `- **交易日与休市说明**：${sanitizeModelText(statusLine)}`,
    `- **行情数据覆盖**：${formatCoverageLine(data, newsCli)}`,
  ];

  if (fallbackNote) {
    lines.push(`- **补充说明**：${sanitizeModelText(fallbackNote)}`);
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
    const changePts = q?.change !== undefined
      ? `${q.change >= 0 ? '+' : ''}${formatNumberPoints(q.change)}`
      : (item.staleDate ? '—' : '暂无数据');
    lines.push(`| **${item.spec.label}** | ${formatItemPriceCell(item, data.tradingDate, false)} | **${formatItemChangeCell(item)}** | ${changePts} |`);
  }
  const vix = enrichment?.vix;
  if (vix?.close) {
    lines.push(`| **恐慌指数 (CBOE VIX)** | ${escapeTableCell(vix.close)}（联网） | **${escapeTableCell(vix.changePct || '—')}** | ${escapeTableCell(vix.change || '—')} |`);
  } else if (enrichment?.vixSummary) {
    lines.push(`| **恐慌指数 (CBOE VIX)** | ${escapeTableCell(enrichment.vixSummary)} | — | 联网检索 |`);
  }
  if (vix?.note) {
    lines.push('', `> **VIX 波动简评**：${sanitizeModelText(vix.note)}`);
  }

  lines.push('', '---', '', `## 2. 影响美股的重点大事（截至 ${data.nyDate}）`, '');
  if (enrichment?.majorEvents.length) {
    enrichment.majorEvents.forEach((event, index) => {
      lines.push(`${index + 1}. **${sanitizeModelText(event.title)}**：${sanitizeModelText(event.detail)}（影响：${sanitizeModelText(event.impact)}）`);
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
    hasSectorComments
      ? '| 排名 | 板块名称 | ETF 代码 | 收盘涨跌幅 | 收盘价 | 板块表现简评 |'
      : '| 排名 | 板块名称 | ETF 代码 | 收盘涨跌幅 | 收盘价 |',
    hasSectorComments
      ? '| --- | --- | --- | --- | --- | --- |'
      : '| --- | --- | --- | --- | --- |',
  );
  data.sectors.forEach((item, index) => {
    const highlight = item.spec.symbol === 'XLK';
    const nameCell = highlight ? `**${item.spec.label}**` : item.spec.label;
    const codeCell = highlight ? `**\`${item.spec.symbol}\`**` : `\`${item.spec.symbol}\``;
    const baseRow = `| ${index + 1} | ${nameCell} | ${codeCell} | **${formatItemChangeCell(item)}** | ${formatItemPriceCell(item, data.tradingDate, true)}`;
    if (hasSectorComments) {
      const comment = escapeTableCell(sectorComments.get(item.spec.symbol) ?? '随大盘震荡整理');
      lines.push(`${baseRow} | ${comment} |`);
    } else {
      lines.push(`${baseRow} |`);
    }
  });

  lines.push('', '---', '', `## 4. 科技板块与重点科技股追踪（${data.tradingDate} 收盘）`, '');
  const soxText = formatMetricWithSource(data.sox, data.soxSource, data.soxStaleDate, data.tradingDate, false);
  const smhText = formatMetricWithSource(data.smh, data.smhSource, data.smhStaleDate, data.tradingDate, true);
  const xlkText = formatMetricWithSource(
    data.xlkSector?.quote,
    data.xlkSector?.quoteSource,
    data.xlkSector?.staleDate,
    data.tradingDate,
    true,
  );
  lines.push(
    `- **核心科技指数与 ETF**：信息技术 \`XLK\` ${xlkText} ｜ 费城半导体 \`SOX\` ${soxText} ｜ 半导体 ETF \`SMH\` ${smhText}`,
  );
  if (enrichment?.techSummary) {
    lines.push(`- **板块主线点评**：${sanitizeModelText(enrichment.techSummary)}`);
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
      const driver = escapeTableCell(drivers.get(item.spec.symbol) ?? '暂无额外新闻，随板块波动');
      lines.push(`| **${escapeTableCell(item.spec.label).replaceAll('*', '\\*')}** | \`${item.spec.symbol}\` | ${formatItemPriceCell(item, data.tradingDate, true)} | **${formatItemChangeCell(item)}** | ${driver} |`);
    }
  }
  if (!data.techGroups.length) {
    lines.push('', '> 当前未追踪重点美股个股（可用 `/美股池添加 <代码>` 或 `/美股池重置` 恢复默认追踪池）。');
  }

  lines.push('', '---', '', '## 5. 数据来源说明', '');
  const fallbackDesc = data.fallbackCoveredCount > 0
    ? `；其中 ${data.fallbackSymbols.join('、')} 由 ${newsCli === 'agy' ? 'Antigravity `search_web`' : 'Claude `WebSearch`'} 联网兜底补齐`
    : '';
  lines.push(`- **美股指数与行情**：本机 AKTools（新浪财经美股日线 \`stock_us_hist_sina\` / \`index_us_daily_sina\` 与东财费城半导体指数 \`index_us_sox_em\`）${fallbackDesc}。`);
  const defaultSearchSource = newsCli === 'agy' ? 'Antigravity search_web 公开财经资讯' : 'Claude WebSearch 公开财经资讯';
  const sourceList = enrichment?.sources.length ? enrichment.sources.join('、') : defaultSearchSource;
  lines.push(`- **新闻与市场驱动**：${sourceList}（检索引擎：${newsCli === 'agy' ? 'Antigravity `search_web`' : 'Claude `WebSearch`'}）。`);

  return lines.join('\n');
}

function formatCompactSector(item: RankedUsItem, tradingDate: string): string {
  const q = item.quote;
  if (!q) {
    return `${item.spec.shortName} \`${item.spec.symbol}\`（${item.staleDate ? formatStaleTag(item.staleDate, tradingDate) : '暂无数据'}）`;
  }
  const tag = item.quoteSource === 'agy_fallback' ? '，联网' : '';
  return `${item.spec.shortName} \`${item.spec.symbol}\`（${formatSignedPct(q.changePct)}，${formatUsdPrice(q.close)}${tag}）`;
}

export function renderUsFeishuBrief(
  data: UsReportData,
  enrichment: UsNewsEnrichment | undefined,
  reportPathLabel: string,
  fallbackNote?: string,
  newsCli: 'agy' | 'claude' = 'agy',
): string {
  const statusPrefix = enrichment?.marketStatusNote
    || (data.isMarketClosedToday
      ? `美东当日（${data.nyDate}）暂无最新收盘数据，以下为最近交易日（${data.tradingDate}）收盘精华。`
      : `美股交易日（${data.tradingDate}）收盘简报（采集于美东 ${data.nyTimeText}）。`);

  const lines: string[] = [`> ${sanitizeModelText(statusPrefix)}`];
  if (data.fallbackCoveredCount > 0 || data.missingSymbols.length > 0) {
    lines.push(`> 行情覆盖：${formatCoverageLine(data, newsCli)}`);
  }
  if (fallbackNote) lines.push(`> ⚠️ ${sanitizeModelText(fallbackNote)}`);

  lines.push('', `**1. 三大指数（${data.tradingDate} 收盘）**`);
  for (const item of data.indices) {
    const q = item.quote;
    if (!q) {
      lines.push(`- **${item.spec.shortName}**：${item.staleDate ? `暂无当日数据（${formatStaleTag(item.staleDate, data.tradingDate)}）` : '暂无数据'}`);
      continue;
    }
    const pts = q.change !== undefined ? `，${q.change >= 0 ? '+' : ''}${formatNumberPoints(q.change)} 点` : '';
    const tag = item.quoteSource === 'agy_fallback' ? '，联网' : '';
    lines.push(`- **${item.spec.shortName}**：${formatNumberPoints(q.close)}（**${formatSignedPct(q.changePct)}**${pts}${tag}）`);
  }
  const vix = enrichment?.vix;
  if (vix?.close) {
    const vixDetail = [vix.changePct, vix.change ? `${vix.change} 点` : ''].filter(Boolean).join('，');
    const vixNote = vix.note ? `，${sanitizeModelText(vix.note)}` : '';
    lines.push(`- **VIX 恐慌指数**：${sanitizeModelText(vix.close)}${vixDetail ? `（${sanitizeModelText(vixDetail)}）` : ''}${vixNote}`);
  } else if (enrichment?.vixSummary) {
    lines.push(`- **VIX 恐慌指数**：${sanitizeModelText(enrichment.vixSummary)}`);
  }

  if (enrichment?.majorEvents.length) {
    lines.push('', `**2. 影响美股的重点大事（截至 ${data.nyDate}）**`);
    enrichment.majorEvents.forEach((event, index) => {
      lines.push(`${index + 1}. **${sanitizeModelText(event.title)}**：${sanitizeModelText(event.brief)}`);
    });
  }

  lines.push('', `**3. 标普 11 大板块表现（${data.tradingDate} 收盘）**`);
  if (data.topSectors.length) {
    lines.push(`- **领涨前三**：${data.topSectors.map(item => formatCompactSector(item, data.tradingDate)).join('、')}`);
  }
  if (data.bottomSectors.length) {
    lines.push(`- **表现靠后**：${data.bottomSectors.map(item => formatCompactSector(item, data.tradingDate)).join('、')}`);
  }
  if (data.xlkSector && !data.topSectors.includes(data.xlkSector) && !data.bottomSectors.includes(data.xlkSector)) {
    lines.push(`- **信息技术**：${formatCompactSector(data.xlkSector, data.tradingDate)}`);
  }

  lines.push('', `**4. 科技板块重点个股（${data.tradingDate} 收盘）**`);
  const soxPart = `\`SOX\` ${formatMetricWithSource(data.sox, data.soxSource, data.soxStaleDate, data.tradingDate, false)}`;
  const smhPart = `\`${US_SEMICONDUCTOR_ETF.symbol}\` ${formatMetricWithSource(data.smh, data.smhSource, data.smhStaleDate, data.tradingDate, true)}`;
  lines.push(`- **半导体指数**：${soxPart} ｜ ${smhPart}`);

  const groupLabels: Record<UsTechGroupRanked['id'], string> = {
    mega_cap: '科技巨头与流媒体',
    semis: '半导体与硬件',
    software: '云软件/网安',
    custom: '自选追踪美股',
  };
  for (const group of data.techGroups) {
    const itemsText = group.items.map(item => {
      const q = item.quote;
      const shortName = escapeMarkdownInline(item.spec.shortName);
      if (!q) {
        return `${shortName} ${item.staleDate ? `暂缺（${formatStaleTag(item.staleDate, data.tradingDate)}）` : '暂无数据'}`;
      }
      const tag = item.quoteSource === 'agy_fallback' ? '，联网' : '';
      return `${shortName} ${formatSignedPct(q.changePct)}（${formatUsdPrice(q.close)}${tag}）`;
    }).join('、');
    lines.push(`- **${groupLabels[group.id]}**：${itemsText}`);
  }
  if (!data.techGroups.length) {
    lines.push('- **重点个股**：当前未追踪个股（可用 `/美股池重置` 恢复默认追踪池）');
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
  const cleaned = sanitizeModelText(feishuBrief)
    .replace(/\n*📄\s*完整日报[：:][^\n]*$/u, '')
    .trimEnd();
  const suffixParts: string[] = [];
  if (archiveNotice?.trim()) {
    suffixParts.push(`> ⚠️ ${archiveNotice.trim()}`);
  }
  suffixParts.push(`📄 完整日报：\`${reportPathLabel}\``);
  return `${cleaned}\n\n${suffixParts.join('\n\n')}`;
}
