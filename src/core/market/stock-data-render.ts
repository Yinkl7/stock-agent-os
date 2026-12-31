import type { AkResult, AkRow, DailyStockFlow } from './types.js';

export function stockChoices(candidates: AkResult['candidates']): string {
  const choices = candidates?.map(candidate => candidate.code + ' ' + candidate.name) ?? [];
  return ['匹配到多只股票，请指定股票代码重新查询：', ...choices].join('\n');
}

function numField(row: AkRow | undefined, key: string): number | undefined {
  const val = row?.[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function strField(row: AkRow | undefined, key: string): string | undefined {
  const val = row?.[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function formatAmountYuan(yuan: number, signed = false): string {
  const sign = signed ? (yuan > 0 ? '+' : yuan < 0 ? '-' : '') : (yuan < 0 ? '-' : '');
  const abs = Math.abs(yuan);
  if (abs >= 1e8) return `${sign}${(abs / 1e8).toFixed(2)} 亿元`;
  if (abs >= 1e4) return `${sign}${(abs / 1e4).toFixed(2)} 万元`;
  return `${sign}${abs.toFixed(0)} 元`;
}

function formatSignedPct(val: number): string {
  return `${val > 0 ? '+' : ''}${val.toFixed(2)}%`;
}

function formatSignedNum(val: number): string {
  return `${val > 0 ? '+' : ''}${val.toFixed(2)}`;
}

function formatVolume(hands: number): string {
  const abs = Math.abs(hands);
  if (abs >= 1e4) return `${(hands / 1e4).toFixed(2)} 万手`;
  return `${hands.toFixed(0)} 手`;
}

function renderStatusFailure(result: AkResult, label: string): string {
  if (result.status === 'ambiguous') {
    return [`### ${label}`, stockChoices(result.candidates)].join('\n');
  }
  if (result.status === 'unmatched') {
    return `- ⚠️ **${result.target}**：未匹配到对应标的`;
  }
  if (result.status === 'missing_fields' || result.status === 'upstream_error') {
    return `- ⚠️ **${label}**：查询失败（${result.reason ?? result.status}${result.httpStatus ? `，HTTP ${result.httpStatus}` : ''}）`;
  }
  return `- **${label}**：暂无该时间段数据（${result.fetchedAt}）`;
}

function mergedSources(result: AkResult, extra?: string): string {
  const list = extra && !result.sources.includes(extra)
    ? [...result.sources, extra]
    : result.sources;
  return list.length ? list.join('、') : 'AKTools';
}

function formatLiveQuoteLine(liveFlow: DailyStockFlow): string {
  return `- **同花顺即时**：最新价 \`${liveFlow.price.toFixed(2)}\` 元（${formatSignedPct(liveFlow.changePct)}） · 成交额 ${formatAmountYuan(liveFlow.amountYuan)} · 换手率 ${liveFlow.turnoverRate.toFixed(2)}% · 主力净额 **${formatAmountYuan(liveFlow.netFlowYuan, true)}**（流入 ${formatAmountYuan(liveFlow.inflowYuan)} / 流出 ${formatAmountYuan(liveFlow.outflowYuan)}）`;
}

function renderQuoteResult(result: AkResult, liveFlow?: DailyStockFlow): string {
  const name = result.name || strField(result.rows[0], '股票简称') || liveFlow?.name || result.target;
  const code = result.code || liveFlow?.code || '';
  const label = code && code !== name ? `${name}（${code}）` : name;

  if (result.status === 'ambiguous' || result.status === 'unmatched') {
    return renderStatusFailure(result, label);
  }
  if (!result.rows.length) {
    if (!liveFlow) return renderStatusFailure(result, label);
    const reason = result.reason
      ? `${result.reason}${result.httpStatus ? ` HTTP ${result.httpStatus}` : ''}`
      : result.status;
    return [
      `### ${label}`,
      `- **说明**：日线行情暂不可用（${reason}），以下仅展示同花顺即时行情`,
      formatLiveQuoteLine(liveFlow),
      `- **来源**：${mergedSources(result, 'stock_fund_flow_individual_ths')} · ${result.fetchedAt}`,
    ].join('\n');
  }

  const lines = [`### ${label}`];
  if (result.rows.length === 1) {
    const row = result.rows[0]!;
    const close = numField(row, '收盘');
    const pct = numField(row, '涨跌幅');
    const changeAmt = numField(row, '涨跌额');
    const dateStr = strField(row, '日期');
    const open = numField(row, '开盘');
    const high = numField(row, '最高');
    const low = numField(row, '最低');
    const amount = numField(row, '成交额');
    const volume = numField(row, '成交量');
    const turnover = numField(row, '换手率');

    if (close !== undefined) {
      const pctText = pct !== undefined
        ? `（${formatSignedPct(pct)}${changeAmt !== undefined ? ` / ${formatSignedNum(changeAmt)} 元` : ''}）`
        : '';
      lines.push(`- **最新收盘**：\`${close.toFixed(2)}\` 元${pctText}${dateStr ? ` · ${dateStr}` : ''}`);
    }
    if (open !== undefined || high !== undefined || low !== undefined) {
      lines.push(`- **开盘 / 最高 / 最低**：${open !== undefined ? open.toFixed(2) : '-'} / ${high !== undefined ? high.toFixed(2) : '-'} / ${low !== undefined ? low.toFixed(2) : '-'}`);
    }
    const tradeParts: string[] = [];
    if (amount !== undefined) tradeParts.push(`成交额 ${formatAmountYuan(amount)}`);
    if (volume !== undefined) tradeParts.push(`成交量 ${formatVolume(volume)}`);
    if (turnover !== undefined) tradeParts.push(`换手率 ${turnover.toFixed(2)}%`);
    if (tradeParts.length) lines.push(`- **量能与换手**：${tradeParts.join(' · ')}`);
    if (liveFlow) {
      lines.push(formatLiveQuoteLine(liveFlow));
    }
    if (result.unavailableFields?.length) {
      lines.push(`- **说明**：当前日线数据源暂缺 ${result.unavailableFields.join('、')}`);
    }
    lines.push(`- **来源**：${mergedSources(result, liveFlow ? 'stock_fund_flow_individual_ths' : undefined)} · ${result.fetchedAt}`);
    return lines.join('\n');
  }

  const latest = result.rows[0]!;
  const earliest = result.rows.at(-1)!;
  const latestClose = numField(latest, '收盘');
  const earliestClose = numField(earliest, '收盘');
  if (latestClose !== undefined && earliestClose !== undefined && earliestClose > 0) {
    const periodPct = ((latestClose - earliestClose) / earliestClose) * 100;
    lines.push(`- **区间走势**：${strField(earliest, '日期') ?? '-'} → ${strField(latest, '日期') ?? '-'}（${result.rows.length} 个交易日），区间涨跌 **${formatSignedPct(periodPct)}**`);
  }
  const preview = result.rows.slice(0, 20);
  lines.push('| 日期 | 收盘 | 涨跌幅 | 成交额 | 换手率 |');
  lines.push('| --- | ---: | ---: | ---: | ---: |');
  for (const row of preview) {
    const c = numField(row, '收盘');
    const p = numField(row, '涨跌幅');
    const amt = numField(row, '成交额');
    const tr = numField(row, '换手率');
    lines.push(`| ${strField(row, '日期') ?? '-'} | ${c !== undefined ? c.toFixed(2) : '-'} | ${p !== undefined ? formatSignedPct(p) : '-'} | ${amt !== undefined ? formatAmountYuan(amt) : '-'} | ${tr !== undefined ? `${tr.toFixed(2)}%` : '-'} |`);
  }
  if (result.rows.length > preview.length) {
    lines.push(`- 仅展示最近 ${preview.length} 条（共 ${result.rows.length} 条）`);
  }
  lines.push(`- **来源**：${mergedSources(result)} · ${result.fetchedAt}`);
  return lines.join('\n');
}

function renderFlowResult(result: AkResult, liveFlow?: DailyStockFlow): string {
  const name = result.name || liveFlow?.name || result.target;
  const code = result.code || liveFlow?.code || '';
  const label = code && code !== name ? `${name}（${code}）` : name;

  if (result.status === 'ambiguous' || result.status === 'unmatched') {
    return renderStatusFailure(result, label);
  }
  if (!result.rows.length) {
    if (!liveFlow) return renderStatusFailure(result, label);
    const reason = result.reason
      ? `${result.reason}${result.httpStatus ? ` HTTP ${result.httpStatus}` : ''}`
      : result.status;
    return [
      `### ${label}`,
      `- **说明**：历史资金流暂不可用（${reason}），以下仅展示同花顺即时资金流`,
      `- **同花顺即时明细**：最新价 \`${liveFlow.price.toFixed(2)}\` 元（${formatSignedPct(liveFlow.changePct)}） · 流入 ${formatAmountYuan(liveFlow.inflowYuan)} / 流出 ${formatAmountYuan(liveFlow.outflowYuan)} · 净额 **${formatAmountYuan(liveFlow.netFlowYuan, true)}**`,
      `- **成交额 / 换手率**：${formatAmountYuan(liveFlow.amountYuan)} / ${liveFlow.turnoverRate.toFixed(2)}%`,
      `- **来源**：${mergedSources(result, 'stock_fund_flow_individual_ths')} · ${result.fetchedAt}`,
    ].join('\n');
  }

  const lines = [`### ${label}`];
  if (result.rows.length === 1) {
    const row = result.rows[0]!;
    const net = numField(row, '主力净流入-净额');
    const netPct = numField(row, '主力净流入-净占比');
    const amount = numField(row, '成交额');
    const dateStr = strField(row, '日期');
    if (net !== undefined) {
      lines.push(`- **主力净流入**：**${formatAmountYuan(net, true)}**${netPct !== undefined ? `（净占比 ${formatSignedPct(netPct)}）` : ''}${dateStr ? ` · ${dateStr}` : ''}`);
    }
    if (amount !== undefined) {
      lines.push(`- **日成交额**：${formatAmountYuan(amount)}`);
    }
    if (liveFlow) {
      lines.push(`- **同花顺即时明细**：最新价 \`${liveFlow.price.toFixed(2)}\` 元（${formatSignedPct(liveFlow.changePct)}） · 流入 ${formatAmountYuan(liveFlow.inflowYuan)} / 流出 ${formatAmountYuan(liveFlow.outflowYuan)} · 净额 **${formatAmountYuan(liveFlow.netFlowYuan, true)}**（成交额 ${formatAmountYuan(liveFlow.amountYuan)} · 换手率 ${liveFlow.turnoverRate.toFixed(2)}%）`);
    }
    lines.push(`- **来源**：${mergedSources(result, liveFlow ? 'stock_fund_flow_individual_ths' : undefined)} · ${result.fetchedAt}`);
    return lines.join('\n');
  }

  let totalNet = 0;
  let hasNet = false;
  for (const row of result.rows) {
    const net = numField(row, '主力净流入-净额');
    if (net !== undefined) {
      totalNet += net;
      hasNet = true;
    }
  }
  const latest = result.rows[0]!;
  const earliest = result.rows.at(-1)!;
  if (hasNet) {
    lines.push(`- **区间汇总**：${strField(earliest, '日期') ?? '-'} → ${strField(latest, '日期') ?? '-'}（${result.rows.length} 个交易日），累计主力净流入 **${formatAmountYuan(totalNet, true)}**`);
  }
  const preview = result.rows.slice(0, 20);
  lines.push('| 日期 | 主力净流入 | 主力净占比 | 成交额 |');
  lines.push('| --- | ---: | ---: | ---: |');
  for (const row of preview) {
    const net = numField(row, '主力净流入-净额');
    const netPct = numField(row, '主力净流入-净占比');
    const amt = numField(row, '成交额');
    lines.push(`| ${strField(row, '日期') ?? '-'} | ${net !== undefined ? formatAmountYuan(net, true) : '-'} | ${netPct !== undefined ? formatSignedPct(netPct) : '-'} | ${amt !== undefined ? formatAmountYuan(amt) : '-'} |`);
  }
  if (result.rows.length > preview.length) {
    lines.push(`- 仅展示最近 ${preview.length} 条（共 ${result.rows.length} 条）`);
  }
  lines.push(`- **来源**：${mergedSources(result)} · ${result.fetchedAt}`);
  return lines.join('\n');
}

function renderIndexResult(result: AkResult): string {
  const name = result.name || strField(result.rows[0], '名称') || result.target;
  const code = result.code || strField(result.rows[0], '指数代码') || '';
  const label = code && code !== name ? `${name}（${code}）` : name;
  if (!result.rows.length) return renderStatusFailure(result, label);

  if (result.rows.length === 1) {
    const row = result.rows[0]!;
    const latest = numField(row, '最新价');
    const pct = numField(row, '涨跌幅');
    const amt = numField(row, '涨跌额');
    const turnoverAmt = numField(row, '成交额');
    const dateStr = strField(row, '日期');
    const pointStr = latest !== undefined ? `**${latest.toFixed(2)}**` : '-';
    const changeStr = pct !== undefined
      ? `（${formatSignedPct(pct)}${amt !== undefined ? ` / ${formatSignedNum(amt)}` : ''}）`
      : '';
    const extra = [
      turnoverAmt !== undefined ? `成交额 ${formatAmountYuan(turnoverAmt)}` : undefined,
      dateStr,
    ].filter(Boolean).join(' · ');
    return `- **${name}**${code ? `（\`${code}\`）` : ''}：${pointStr}${changeStr}${extra ? ` · ${extra}` : ''}`;
  }

  const lines = [`### ${label}`];
  const preview = result.rows.slice(0, 20);
  lines.push('| 日期 | 收盘 | 涨跌幅 | 涨跌额 | 成交额 |');
  lines.push('| --- | ---: | ---: | ---: | ---: |');
  for (const row of preview) {
    const latest = numField(row, '最新价');
    const pct = numField(row, '涨跌幅');
    const amt = numField(row, '涨跌额');
    const turnoverAmt = numField(row, '成交额');
    lines.push(`| ${strField(row, '日期') ?? '-'} | ${latest !== undefined ? latest.toFixed(2) : '-'} | ${pct !== undefined ? formatSignedPct(pct) : '-'} | ${amt !== undefined ? formatSignedNum(amt) : '-'} | ${turnoverAmt !== undefined ? formatAmountYuan(turnoverAmt) : '-'} |`);
  }
  if (result.rows.length > preview.length) {
    lines.push(`- 仅展示最近 ${preview.length} 条（共 ${result.rows.length} 条）`);
  }
  lines.push(`- **来源**：${mergedSources(result)} · ${result.fetchedAt}`);
  return lines.join('\n');
}

export function renderReadableMarketData(
  kind: 'quote' | 'flow' | 'index',
  results: AkResult[],
  liveFlowByCode: Map<string, DailyStockFlow>,
): string {
  if (kind === 'quote') {
    return results.map(r => renderQuoteResult(r, r.code ? liveFlowByCode.get(r.code) : undefined)).join('\n\n');
  }
  if (kind === 'flow') {
    return results.map(r => renderFlowResult(r, r.code ? liveFlowByCode.get(r.code) : undefined)).join('\n\n');
  }
  const rendered = results.map(renderIndexResult).join('\n');
  const sources = [...new Set(results.flatMap(r => r.sources))];
  const fetchedAt = results.find(r => r.fetchedAt)?.fetchedAt;
  const hasRows = results.some(r => r.rows.length > 0);
  const footer = hasRows && (sources.length || fetchedAt)
    ? `\n\n- **来源**：${sources.join('、') || 'AKTools'}${fetchedAt ? ` · ${fetchedAt}` : ''}`
    : '';
  return results.every(r => r.rows.length <= 1) ? `${rendered}${footer}` : results.map(renderIndexResult).join('\n\n');
}
