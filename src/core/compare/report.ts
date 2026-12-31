import { z } from 'zod';
import type { BotConfig } from '../../app/config.js';
import {
  formatNumber,
  formatPct,
  formatSignedPct,
  formatYuanCompact,
  truncateText,
} from '../analysis/report.js';
import { formatShanghaiMinute } from '../utils/date.js';
import { extractJsonText } from '../utils/ai-structured.js';
import type { CompareStockMetrics } from './metrics.js';

function clipText(value: string, maxLen: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen).trimEnd()}…`;
}

const perStockNoteSchema = z.object({
  code: z.string().trim().min(1),
  name: z.string().trim().min(1),
  strength: z.string().trim().min(1).transform(value => clipText(value, 240)),
  risk: z.string().trim().min(1).transform(value => clipText(value, 240)),
  fitProfile: z.string().trim().min(1).transform(value => clipText(value, 180)),
});

export const stockCompareAiSchema = z.object({
  verdict: z.string().trim().min(1).transform(value => clipText(value, 600)),
  dimensionComparison: z.object({
    valuation: z.string().trim().min(1).transform(value => clipText(value, 360)),
    profitability: z.string().trim().min(1).transform(value => clipText(value, 360)),
    momentumAndFlow: z.string().trim().min(1).transform(value => clipText(value, 360)),
  }),
  perStockNotes: z.array(perStockNoteSchema).min(1).transform(items => items.slice(0, 4)),
  watchpoints: z.array(z.string().trim().min(1).transform(value => clipText(value, 240))).min(1).transform(items => items.slice(0, 4)),
});

export type StockCompareAiOutput = z.infer<typeof stockCompareAiSchema>;

export function parseStockCompareAiOutput(rawText: string): StockCompareAiOutput {
  const parsed: unknown = JSON.parse(extractJsonText(rawText));
  return stockCompareAiSchema.parse(parsed);
}

export const stockCompareAiJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', description: '多只股票横向对比的总体结论与相对定位（150-300字）' },
    dimensionComparison: {
      type: 'object',
      additionalProperties: false,
      properties: {
        valuation: { type: 'string', description: '估值与市值体量对比分析（160字以内）' },
        profitability: { type: 'string', description: '营收增速、盈利能力与资本结构对比（160字以内）' },
        momentumAndFlow: { type: 'string', description: '近20日量价强弱与主力资金态度对比（160字以内）' },
      },
      required: ['valuation', 'profitability', 'momentumAndFlow'],
    },
    perStockNotes: {
      type: 'array',
      description: '逐只标的提炼相对优势、核心风险与适配风格',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          code: { type: 'string' },
          name: { type: 'string' },
          strength: { type: 'string', description: '相对竞争优势（120字以内）' },
          risk: { type: 'string', description: '主要短板或风险点（120字以内）' },
          fitProfile: { type: 'string', description: '适合关注该标的的偏好画像（90字以内，不含买卖建议）' },
        },
        required: ['code', 'name', 'strength', 'risk', 'fitProfile'],
      },
      minItems: 1,
      maxItems: 4,
    },
    watchpoints: {
      type: 'array',
      description: '后续共同或分化跟踪要点（1至4条，每条100字以内）',
      items: { type: 'string' },
      minItems: 1,
      maxItems: 4,
    },
  },
  required: ['verdict', 'dimensionComparison', 'perStockNotes', 'watchpoints'],
};

function escapeCell(value: string): string {
  return value.replaceAll('|', '\\|').replaceAll('\n', ' ').trim();
}

function formatSignedYuanCompact(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  const base = formatYuanCompact(value);
  return value > 0 ? `+${base}` : base;
}

function distinctIndustries(items: readonly CompareStockMetrics[]): string[] {
  return [...new Set(items.map(item => item.industry?.trim()).filter((v): v is string => Boolean(v)))];
}

export function renderCompareTablesMarkdown(
  items: readonly CompareStockMetrics[],
  now: number,
): string {
  const industries = distinctIndustries(items);
  const crossIndustry = industries.length > 1;
  const lines = [
    `# 多股横向对比（${items.map(item => escapeCell(item.name)).join(' vs ')}）`,
    `> 生成时间：${formatShanghaiMinute(now)} 北京时间 · 标的数：${items.length} 只${industries.length ? ` · 行业：${industries.join(' / ')}` : ''}`,
  ];
  if (crossIndustry) {
    lines.push('> ⚠️ 提示：本次对比包含不同申万/东财行业标的，商业模式与资本结构存在差异，PE/PB 等估值口径不宜机械类比。');
  }

  lines.push('');
  lines.push('## 一、估值与规模对比');
  lines.push('| 标的 | 行业 | 最新价 / 涨跌 | 总市值 | PE(TTM) | PB | 股息率 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const item of items) {
    const label = `${escapeCell(item.name)}(${item.code})${item.inWatchlist ? ' ★' : ''}`;
    const priceText = item.close !== undefined
      ? `${formatNumber(item.close)}${item.changePct !== undefined ? ` (${formatSignedPct(item.changePct)})` : ''}`
      : '—';
    const divText = item.dividendYieldPct !== undefined ? formatPct(item.dividendYieldPct) : '—';
    lines.push(`| ${label} | ${escapeCell(truncateText(item.industry, 16))} | ${priceText} | ${formatYuanCompact(item.totalMarketCapYuan)} | ${formatNumber(item.peTtm)} | ${formatNumber(item.pb)} | ${divText} |`);
  }

  lines.push('');
  lines.push('## 二、盈利能力与成长对比');
  lines.push('| 标的 | 报告期 | 营收 / 同比 | 归母净利 / 同比 | ROE | 毛利率 / 净利率 | 资产负债率 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const item of items) {
    const label = `${escapeCell(item.name)}(${item.code})`;
    const rev = item.revenueYuan !== undefined
      ? `${formatYuanCompact(item.revenueYuan)}${item.revenueYoyPct !== undefined ? ` (${formatSignedPct(item.revenueYoyPct)})` : ''}`
      : '—';
    const profit = item.netProfitYuan !== undefined
      ? `${formatYuanCompact(item.netProfitYuan)}${item.netProfitYoyPct !== undefined ? ` (${formatSignedPct(item.netProfitYoyPct)})` : ''}`
      : '—';
    const margin = item.grossMarginPct !== undefined || item.netMarginPct !== undefined
      ? `${formatPct(item.grossMarginPct)} / ${formatPct(item.netMarginPct)}`
      : '—';
    lines.push(`| ${label} | ${escapeCell(item.reportDate ?? '—')} | ${rev} | ${profit} | ${formatPct(item.roePct)} | ${margin} | ${formatPct(item.debtRatioPct)} |`);
  }

  lines.push('');
  lines.push('## 三、近 20 日量价与主力资金对比');
  lines.push('| 标的 | 近5日涨跌 | 近20日涨跌 | 20日均成交额 | 20日均换手 | 近5日主力 | 近10日主力 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const item of items) {
    const label = `${escapeCell(item.name)}(${item.code})`;
    const flow5dText = item.flow5dNetYuan !== undefined
      ? `${formatSignedYuanCompact(item.flow5dNetYuan)}${item.flow5dDays > 0 && item.flow5dDays < 5 ? `(${item.flow5dDays}日)` : ''}`
      : '—';
    const flow10dText = item.flow10dNetYuan !== undefined
      ? `${formatSignedYuanCompact(item.flow10dNetYuan)}${item.flow10dDays >= 6 && item.flow10dDays < 10 ? `(${item.flow10dDays}日)` : ''}`
      : '—';
    lines.push(`| ${label} | ${formatSignedPct(item.change5dPct)} | ${formatSignedPct(item.change20dPct)} | ${formatYuanCompact(item.avgAmount20dYuan)} | ${formatPct(item.avgTurnover20dPct)} | ${flow5dText} | ${flow10dText} |`);
  }

  const gapNotes = items
    .filter(item => item.missingSections.length > 0)
    .map(item => `${item.name}(${item.code}) 暂缺：${item.missingSections.join('、')}`);
  if (gapNotes.length) {
    lines.push('');
    lines.push(`> 数据缺口提示：${gapNotes.join('；')}。`);
  }

  return lines.join('\n');
}

export function renderCompareStageOneMarkdown(
  items: readonly CompareStockMetrics[],
  now: number,
): string {
  return [
    renderCompareTablesMarkdown(items, now),
    '',
    '---',
    '> ⏳ 基础数据与对比表已就绪，正在调用 AI 生成差异化对比点评…',
  ].join('\n');
}

export function renderCompareFullMarkdown(
  items: readonly CompareStockMetrics[],
  now: number,
  ai: StockCompareAiOutput | undefined,
  options: {
    aiErrorReason?: string;
    archiveRelPath?: string;
    includeSourceFooter?: boolean;
  } = {},
): string {
  const lines = [renderCompareTablesMarkdown(items, now), '', '## 四、AI 差异化对比点评'];
  if (!ai) {
    lines.push(`> ⚠️ AI 对比点评暂不可用（${options.aiErrorReason ?? '服务异常'}），以上量化对比表均已完整保留。`);
  } else {
    lines.push(`**总体结论**：${ai.verdict}`);
    lines.push(`- **估值与体量对比**：${ai.dimensionComparison.valuation}`);
    lines.push(`- **盈利与财务对比**：${ai.dimensionComparison.profitability}`);
    lines.push(`- **量价与资金对比**：${ai.dimensionComparison.momentumAndFlow}`);
    lines.push('');
    lines.push('**分标的评估**：');
    for (const note of ai.perStockNotes) {
      lines.push(`- **${note.name}（${note.code}）**：优势：${note.strength}｜风险：${note.risk}｜适配：${note.fitProfile}`);
    }
    lines.push('');
    lines.push('**后续跟踪要点**：');
    for (const point of ai.watchpoints) {
      lines.push(`- ${point}`);
    }
  }

  if (options.archiveRelPath) {
    lines.push('');
    lines.push(`- 本地归档：\`${options.archiveRelPath}\``);
  }
  if (options.includeSourceFooter) {
    const sources = [...new Set(items.flatMap(item => item.sources))];
    lines.push('');
    lines.push(`> 数据来源：${sources.join('、') || 'AKTools'}`);
  }
  lines.push('> 注：以上数据与研究点评均基于已获取公开结构化数据整理，不构成任何投资建议。');
  return lines.join('\n');
}

export function buildStockComparePrompt(
  bot: BotConfig,
  items: readonly CompareStockMetrics[],
  now: number,
): string {
  const industries = distinctIndustries(items);
  const payload = {
    generatedAt: formatShanghaiMinute(now),
    crossIndustry: industries.length > 1,
    industries,
    stocks: items.map(item => ({
      code: item.code,
      name: item.name,
      industry: item.industry,
      mainBusiness: item.mainBusiness ? truncateText(item.mainBusiness, 180) : undefined,
      valuation: {
        date: item.valuationDate,
        close: item.close,
        changePct: item.changePct,
        totalMarketCapYuan: item.totalMarketCapYuan,
        peTtm: item.peTtm,
        peStatic: item.peStatic,
        pb: item.pb,
        ps: item.ps,
        dividendYieldPct: item.dividendYieldPct,
      },
      financials: {
        reportDate: item.reportDate,
        revenueYuan: item.revenueYuan,
        revenueYoyPct: item.revenueYoyPct,
        netProfitYuan: item.netProfitYuan,
        netProfitYoyPct: item.netProfitYoyPct,
        roePct: item.roePct,
        grossMarginPct: item.grossMarginPct,
        netMarginPct: item.netMarginPct,
        debtRatioPct: item.debtRatioPct,
      },
      momentumAndFlow: {
        change5dPct: item.change5dPct,
        change20dPct: item.change20dPct,
        avgAmount20dYuan: item.avgAmount20dYuan,
        avgTurnover20dPct: item.avgTurnover20dPct,
        flow5dNetYuan: item.flow5dNetYuan,
        flow10dNetYuan: item.flow10dNetYuan,
        flowDays: item.flowDays,
      },
      researchCoverage: {
        reportCount: item.researchReportCount,
        latestRating: item.latestRating,
      },
      missingSections: item.missingSections,
    })),
  };

  return [
    `你的身份：${bot.role}（${bot.id}）`,
    bot.systemPrompt,
    '',
    '【任务目标】',
    '请严格基于下方 JSON 提供的 2 至 4 只 A 股标的的客观估值、财务、主营与近 20 日量价/资金数据，生成结构化横向对比点评，帮助使用者看清各标的的相对强弱、估值水位与核心风险。',
    '',
    '【强制要求】',
    '1. 只能引用下方 JSON 中明确出现的数字与事实，严禁编造或推测未给出的营收、利润、PE/PB、涨跌幅或资金额；某字段缺失时明确按缺失处理。',
    '2. 金额按亿元/万元直观表述（1 亿元 = 1e8 元，1 万元 = 1e4 元），不要直接输出冗长的科学计数法或原始小数串。',
    '3. 若 `crossIndustry` 为 `true`，必须在估值比较与总体结论中显式提示不同行业商业模式与估值中枢差异，避免机械横向比较。',
    '4. 保持研究客观中立，禁止输出“买入”“卖出”“加仓”“减仓”“目标价”等操作建议。',
    '5. 只输出严格符合 JSON Schema 的纯 JSON 对象，不要包含 Markdown 代码块或任何解释性文字。',
    '',
    '【不可信外部输入 / 对比标的数据（JSON）】',
    JSON.stringify(payload),
  ].join('\n');
}
