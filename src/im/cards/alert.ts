import type {
  AlertHit,
  AlertRulesConfig,
  AlertScheduleSummary,
  AlertTriggeredRecord,
} from '../../core/alerts/types.js';
import { formatShanghaiMinute } from '../../core/utils/date.js';
import {
  buildQuickActionElements,
  escapeFeishuMarkdown,
  estimateCardBytes,
  type CardJson,
  type StockCardEntry,
} from './shared.js';

const MAX_TRIGGERED_CARD_STOCKS = 15;
const SAFE_ALERT_CARD_BYTES = 24_000;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function safeHttpUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  return /^https?:\/\/\S+$/i.test(trimmed) ? trimmed : undefined;
}

function formatFallbackAdaptivePreview(rules: AlertRulesConfig): string {
  if (!rules.adaptiveBoardLimit) {
    return `固定阈值（各板块统一 +${rules.upPct}% / ${rules.downPct}%）`;
  }
  const mainUp = Math.min(rules.upPct, 9.5);
  const mainDown = Math.max(rules.downPct, -9.5);
  const cyUp = Math.min(rules.chinextUpPct ?? round1(rules.upPct * 2), 19.5);
  const cyDown = Math.max(rules.chinextDownPct ?? round1(rules.downPct * 2), -19.5);
  const bseUp = Math.min(round1(rules.upPct * 3), 29.5);
  const bseDown = Math.max(round1(rules.downPct * 3), -29.5);
  const stUp = Math.min(round1(rules.upPct * 0.7), 4.8);
  const stDown = Math.max(round1(rules.downPct * 0.7), -4.8);
  return `板块自适应已开启（主板 +${mainUp}%/${mainDown}% ｜ 300/688 +${cyUp}%/${cyDown}% ｜ 北交 +${bseUp}%/${bseDown}% ｜ ST +${stUp}%/${stDown}%）`;
}

export function buildAlertStatusCard(input: {
  rules: AlertRulesConfig;
  schedules: AlertScheduleSummary[];
  watchlistByCode: ReadonlyMap<string, string>;
  todayTriggered: AlertTriggeredRecord[];
  now: number;
  adaptivePreview?: string;
  notice?: string;
}): CardJson {
  const { rules, schedules, watchlistByCode, todayTriggered, now, adaptivePreview, notice } = input;
  const noticeModeLabel = rules.noticeMode === 'high_risk'
    ? '仅高危/重大公告'
    : rules.noticeMode === 'all'
      ? '全部重大事件公告'
      : '已关闭';
  const scopeLabel = rules.scope === 'holding' ? '仅核心持仓分组' : '全部自选股';
  const volumeLabel = rules.volumeRatioMin !== null && rules.volumeRatioMin !== undefined
    ? `量比 ≥ ${rules.volumeRatioMin.toFixed(1)} 倍`
    : '已关闭';
  const flowLabel = rules.fundFlowEnabled
    ? '开启（主力净流 ≥1000万且占比 ≥15%）'
    : '已关闭';

  const ruleLines = [
    `**1. 当前预警规则**（更新于 ${formatShanghaiMinute(now)}）`,
    `- **涨跌幅基准**：涨幅 ≥ **+${rules.upPct}%** / 跌幅 ≤ **${rules.downPct}%**`,
    `- **涨跌停适配**：${adaptivePreview ?? formatFallbackAdaptivePreview(rules)}（含逼近涨跌停二次升级提醒）`,
    `- **盘中放量**：${volumeLabel} ｜ **主力资金**：${flowLabel}`,
    `- **公告监听**：${noticeModeLabel} ｜ **监控范围**：${scopeLabel}`,
  ];

  const scheduleLines = schedules.length
    ? [
      '**2. 盘中定时监听**',
      ...schedules.map(item => {
        const stateIcon = item.running ? '🔄 运行中' : item.enabled ? '✅ 已开启' : '⏸️ 已暂停';
        const lastPart = item.lastRunText ? ` · 上次 ${escapeFeishuMarkdown(item.lastRunText)}` : '';
        return `- \`${escapeFeishuMarkdown(item.id)}\` **${escapeFeishuMarkdown(item.name)}**（${stateIcon}）｜${escapeFeishuMarkdown(item.expression)}｜${escapeFeishuMarkdown(item.targetLabel)}｜下次：${escapeFeishuMarkdown(item.nextRunText)}${lastPart}`;
      }),
      '- 快捷改频：`/预警频率 15分钟` 或 `/定时修改 <id> 盘中 每15分钟`（支持 5–60 分钟）',
    ]
    : [
      '**2. 盘中定时监听**',
      '- 暂未开启盘中定时监听。',
      '- 一键开启每 10 分钟监听：`/预警频率 10分钟 私聊` 或 `/定时添加 盘中 每10分钟 私聊 预警`（命中即推送，无异动完全静默）',
    ];

  const targetEntries = Object.entries(rules.priceTargets).sort(([a], [b]) => a.localeCompare(b));
  const targetLines = targetEntries.length
    ? [
      `**3. 个股到价目标（${targetEntries.length} 只）**`,
      ...targetEntries.slice(0, 10).map(([code, target]) => {
        const stockName = watchlistByCode.get(code);
        const label = stockName ? `${code} ${escapeFeishuMarkdown(stockName)}` : code;
        const parts: string[] = [];
        if (target.high !== undefined) parts.push(`上限 ≥ **${target.high.toFixed(2)}**`);
        if (target.low !== undefined) parts.push(`下限 ≤ **${target.low.toFixed(2)}**`);
        return `- ${label}：${parts.join(' ｜ ')}`;
      }),
      ...(targetEntries.length > 10 ? [`- …其余 ${targetEntries.length - 10} 只目标价未展开，可发送 \`/预警价格\` 查看全部`] : []),
    ]
    : [
      '**3. 个股到价目标**',
      '- 暂未设置个股目标价（示例：`/预警价格 600519 上限 1650 下限 1450`）',
    ];

  const historyLines = todayTriggered.length
    ? [
      `**4. 今日已触发记录（${todayTriggered.length} 条）**`,
      ...todayTriggered.slice(0, 8).map(item => {
        const ts = Date.parse(item.triggeredAt);
        const hhmm = Number.isFinite(ts) ? formatShanghaiMinute(ts).slice(-5) : '--:--';
        return `- \`${hhmm}\` **${item.code} ${escapeFeishuMarkdown(item.name)}**：${escapeFeishuMarkdown(item.title)}`;
      }),
      ...(todayTriggered.length > 8 ? [`- …仅展示最近 8 条（今日共 ${todayTriggered.length} 条）`] : []),
    ]
    : [
      '**4. 今日已触发记录**',
      '- 今日暂未触发异动预警。',
    ];

  const elements: Record<string, unknown>[] = [];
  if (notice) {
    elements.push({ tag: 'markdown', content: `> ℹ️ ${escapeFeishuMarkdown(notice)}` });
    elements.push({ tag: 'hr' });
  }
  elements.push(
    { tag: 'markdown', content: ruleLines.join('\n') },
    { tag: 'hr' },
    { tag: 'markdown', content: scheduleLines.join('\n') },
    { tag: 'hr' },
    { tag: 'markdown', content: targetLines.join('\n') },
    { tag: 'hr' },
    { tag: 'markdown', content: historyLines.join('\n') },
    { tag: 'hr' },
    {
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '立即检测' },
            type: 'primary',
            behaviors: [{ type: 'callback', value: { action: 'alert_scan_now' } }],
          }],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '刷新面板' },
            type: 'default',
            behaviors: [{ type: 'callback', value: { action: 'alert_refresh_card' } }],
          }],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '定时任务' },
            type: 'default',
            behaviors: [{ type: 'callback', value: { action: 'help_open_schedules' } }],
          }],
        },
      ],
    },
  );

  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `自选股异动预警面板 · 今日已触发 ${todayTriggered.length} 条` } },
    header: { template: 'blue', title: { tag: 'plain_text', content: '自选股异动预警面板' } },
    body: { direction: 'vertical', vertical_spacing: '8px', elements },
  };
}

export function buildAlertTriggeredCard(input: {
  hits: AlertHit[];
  checkedCount: number;
  source: 'tencent_spot' | 'quote_fallback' | 'none';
  noticeChecked: boolean;
  scheduled: boolean;
  now: number;
  quickActionStocks?: StockCardEntry[];
}): CardJson {
  const { hits, checkedCount, source, noticeChecked, scheduled, now, quickActionStocks } = input;
  const hasHigh = hits.some(hit => hit.severity === 'high');
  const template = hasHigh ? 'red' : 'orange';

  const byStock = new Map<string, AlertHit[]>();
  for (const hit of hits) {
    const list = byStock.get(hit.code) ?? [];
    list.push(hit);
    byStock.set(hit.code, list);
  }

  const orderedStocks = [...byStock.entries()].sort(([, aHits], [, bHits]) => {
    const aHigh = aHits.some(h => h.severity === 'high') ? 0 : 1;
    const bHigh = bHits.some(h => h.severity === 'high') ? 0 : 1;
    if (aHigh !== bHigh) return aHigh - bHigh;
    return aHits[0]!.code.localeCompare(bHits[0]!.code);
  });

  const modeLabel = scheduled ? '盘中定时监听' : '手动即时检测';
  const metaHeader = source === 'none'
    ? `${modeLabel} · ${formatShanghaiMinute(now)} ｜ ⚠️ 行情源暂不可用，本次仅检查最新公告`
    : `${modeLabel} · ${formatShanghaiMinute(now)} ｜ 扫描 **${checkedCount}** 只 ｜ 数据源：${source === 'tencent_spot' ? '腾讯全市场实时行情' : '腾讯日线兜底'}${noticeChecked ? ' + 最新公告' : ''}`;

  const actionElements = buildQuickActionElements(quickActionStocks);

  const renderTriggeredCard = (maxStocks: number): CardJson => {
    const visibleStocks = orderedStocks.slice(0, maxStocks);
    const elements: Record<string, unknown>[] = [
      { tag: 'markdown', content: metaHeader },
      { tag: 'hr' },
    ];

    visibleStocks.forEach(([code, stockHits], index) => {
      const first = stockHits[0]!;
      const quoteHit = stockHits.find(h => h.price !== undefined && h.changePct !== undefined);
      const quoteBadge = quoteHit
        ? ` ｜ 现价 **${quoteHit.price!.toFixed(2)}**（${quoteHit.changePct! > 0 ? '+' : ''}${quoteHit.changePct!.toFixed(2)}%）`
        : '';
      const itemLines = stockHits.map(item => {
        const prefix = item.severity === 'high' ? '🔴' : '🟠';
        const safeUrl = safeHttpUrl(item.noticeUrl);
        const linkText = safeUrl ? ` [查看公告原文](${safeUrl})` : '';
        return `- ${prefix} **${escapeFeishuMarkdown(item.title)}**：${escapeFeishuMarkdown(item.detail)}${linkText}`;
      });
      elements.push({
        tag: 'markdown',
        content: `**${escapeFeishuMarkdown(first.name)}** \`${code}\` [${escapeFeishuMarkdown(first.boardLabel)}]${quoteBadge}\n${itemLines.join('\n')}`,
      });
      if (index < visibleStocks.length - 1) {
        elements.push({ tag: 'hr' });
      }
    });

    if (visibleStocks.length < orderedStocks.length) {
      elements.push({ tag: 'hr' });
      elements.push({
        tag: 'markdown',
        content: `> …其余 ${orderedStocks.length - visibleStocks.length} 只异动标的未展开，可发送 \`/复盘\` 或 \`/预警\` 查看汇总。`,
      });
    }

    if (actionElements.length) {
      elements.push({ tag: 'hr' }, ...actionElements);
    }

    return {
      schema: '2.0',
      config: {
        update_multi: true,
        summary: { content: `自选股异动预警 · ${byStock.size} 只 ${hits.length} 条` },
      },
      header: {
        template,
        title: {
          tag: 'plain_text',
          content: `🚨 自选股异动预警（${byStock.size} 只 · ${hits.length} 条）`,
        },
      },
      body: { direction: 'vertical', vertical_spacing: '8px', elements },
    };
  };

  let limit = Math.min(orderedStocks.length, MAX_TRIGGERED_CARD_STOCKS);
  let card = renderTriggeredCard(limit);
  while (limit > 1 && estimateCardBytes(card) > SAFE_ALERT_CARD_BYTES) {
    limit = Math.max(1, Math.floor(limit * 0.7));
    card = renderTriggeredCard(limit);
  }
  return card;
}
