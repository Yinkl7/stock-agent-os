import { join } from 'node:path';
import type { BotConfig } from '../../app/config.js';
import type { StockDataClient, UsMarketSnapshot } from '../market/types.js';
import type { RunAi } from '../protocol.js';
import { writeUsDailyArchive } from './archive.js';
import { ALL_US_TRACKED_SYMBOLS, US_TOTAL_TRACKED_COUNT } from './catalog.js';
import {
  buildSummaryRow,
  buildUsReportData,
  formatNumberPoints,
  formatSignedPct,
  formatUsdPrice,
  renderUsFeishuBrief,
  renderUsFullMarkdown,
  usNewsJsonSchema,
  usNewsSchema,
  type UsNewsEnrichment,
  type UsReportData,
} from './report.js';

const COMMAND_PATTERN = /^\/(?:美股日报|美股简报|美股资讯)(?:\s+(?:一下|今日|今天))?$/u;
const EXCLUDED_PREFIX = /^\/(?:帮助|help|功能|定时|股票|复盘)/i;
const NATURAL_PATTERN = /(?:(?:今日|今天|每日|最新|盘后)?美股(?:每日)?(?:日报|简报|资讯日报|盘后日报|板块涨跌日报)|(?:生成|发送|查看|来份|来一份|帮我做个?)\s*(?:今日|今天)?美股(?:日报|简报))/u;

const NY_DATE_FORMAT = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });
const NY_TIME_FORMAT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
  hour12: false,
});

function formatNewYorkTime(now: number): { nyDate: string; nyTimeText: string } {
  const date = new Date(now);
  const nyDate = NY_DATE_FORMAT.format(date);
  const parts = new Map(NY_TIME_FORMAT.formatToParts(date).map(part => [part.type, part.value]));
  const hour = parts.get('hour') === '24' ? '00' : (parts.get('hour') ?? '00');
  const minute = parts.get('minute') ?? '00';
  const weekday = parts.get('weekday') ?? '';
  return {
    nyDate,
    nyTimeText: `${nyDate} ${hour}:${minute}（${weekday}）`,
  };
}

export function isUsDailyReportCommand(text: string): boolean {
  return COMMAND_PATTERN.test(text.trim());
}

export function isUsDailyReportRequest(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || EXCLUDED_PREFIX.test(trimmed)) return false;
  if (trimmed.includes('公告')) return false;
  if (/(?<!\d)\d{6}(?!\d)/.test(trimmed)) return false;
  if (trimmed.startsWith('/')) return isUsDailyReportCommand(trimmed);
  return NATURAL_PATTERN.test(trimmed);
}

export function buildUsNewsPrompt(data: UsReportData, newsCli: 'agy' | 'claude' = 'agy'): string {
  const searchTool = newsCli === 'agy' ? 'search_web' : 'WebSearch';
  const verifiedMarketFact = {
    nyDate: data.nyDate,
    nyTimeText: data.nyTimeText,
    latestTradingDate: data.tradingDate,
    isMarketClosedToday: data.isMarketClosedToday,
    indices: data.indices.map(item => ({
      symbol: item.spec.symbol,
      name: item.spec.shortName,
      close: item.quote?.close,
      changePct: item.quote?.changePct !== undefined ? Number(item.quote.changePct.toFixed(2)) : undefined,
    })),
    sox: data.sox ? { close: data.sox.close, changePct: data.sox.changePct !== undefined ? Number(data.sox.changePct.toFixed(2)) : undefined } : undefined,
    smh: data.smh ? { close: data.smh.close, changePct: data.smh.changePct !== undefined ? Number(data.smh.changePct.toFixed(2)) : undefined } : undefined,
    topSectors: data.topSectors.map(item => ({
      symbol: item.spec.symbol,
      name: item.spec.shortName,
      changePct: item.quote?.changePct !== undefined ? Number(item.quote.changePct.toFixed(2)) : undefined,
      close: item.quote?.close,
    })),
    bottomSectors: data.bottomSectors.map(item => ({
      symbol: item.spec.symbol,
      name: item.spec.shortName,
      changePct: item.quote?.changePct !== undefined ? Number(item.quote.changePct.toFixed(2)) : undefined,
      close: item.quote?.close,
    })),
    xlk: data.xlkSector?.quote
      ? { close: data.xlkSector.quote.close, changePct: Number(data.xlkSector.quote.changePct?.toFixed(2) ?? 0) }
      : undefined,
    techQuotes: data.techGroups.flatMap(g => g.items.map(item => ({
      symbol: item.spec.symbol,
      name: item.spec.label,
      close: formatUsdPrice(item.quote?.close),
      changePct: formatSignedPct(item.quote?.changePct),
    }))),
  };

  return [
    `你是专业的美股财经资讯研究员。请仅使用 ${searchTool} 工具联网查证，不得读写文件、不得执行系统命令。`,
    `当前美东时间为 ${data.nyTimeText}，程序已核对的美股最新收盘日为 ${data.tradingDate}。`,
    `请注意：三大指数、11 个板块 ETF、SOX/SMH 及 23 只科技股的精确收盘价与涨跌幅已由程序从行情源核对完毕（见下方 JSON）。请勿把搜索精力浪费在重复凑收盘价上，也严禁编造任何未从 ${searchTool} 核实到的新闻或指标。`,
    `请通过 ${searchTool} 检索并整理以下内容，按 JSON Schema 输出：`,
    '1. `marketStatusNote`：明确核实当前美东日期是否为美股休市日或半日提前收盘日，并给出交易日状态说明。',
    `2. \`vixSummary\`：尽量核实 ${data.tradingDate} 恐慌指数 CBOE VIX 收盘点位及涨跌幅摘要（如实填写；若未查到明确数据则输出空字符串 ""）。`,
    `3. \`majorEvents\`：全面检索截至 ${data.nyDate} 影响美股的 **10 件大事**（尽量覆盖宏观经济数据、美联储政策/利率、美债/美元、关税与地缘、大宗商品黄金/原油、比特币、AI/网安/半导体行业事件、重大并购或指引异动），每条包含标题、简报一句话要点（brief）、详细经过（detail）和市场影响分析（impact）。`,
    '4. `techSummary`：概括科技板块与半导体板块的核心强弱分化原因。',
    '5. `stockDrivers`：为下方关注名单中涨跌幅较大或有重要催化剂的科技股补充一句话驱动原因（symbol 使用大写的股票代码，如 NVDA、PLTR、NOW）。',
    '6. `summaryHighlights`：提炼 1 句用于汇总台账的单行摘要（不超过 120 字，不含换行）。',
    '7. `sources`：列出本次参考的主要财经媒体名称。',
    '指数参考：' + data.indices.map(i => `${i.spec.shortName}=${formatNumberPoints(i.quote?.close)}(${formatSignedPct(i.quote?.changePct)})`).join('；'),
    '已核对行情摘要 JSON：',
    JSON.stringify(verifiedMarketFact),
  ].join('\n\n');
}

export async function runUsDailyReport(params: {
  bot: Pick<BotConfig, 'id' | 'role' | 'defaultCli' | 'workspace' | 'appIdEnv' | 'appSecretEnv' | 'appId' | 'appSecret' | 'enabled' | 'systemPrompt'>;
  goal: string;
  now: number;
  reportDir: string;
  newsCli?: 'agy' | 'claude';
  stockData: StockDataClient;
  runAi: RunAi;
  signal: AbortSignal;
  onProgress?: (detail: string) => void;
}): Promise<{ status: 'success' | 'failed'; answer: string }> {
  const { bot, goal, now, reportDir, newsCli = 'agy', stockData, runAi, signal, onProgress } = params;
  signal.throwIfAborted();

  if (!stockData.fetchUsMarketSnapshot) {
    return { status: 'failed', answer: '当前数据源未接入美股行情接口，无法生成美股日报。' };
  }

  const { nyDate, nyTimeText } = formatNewYorkTime(now);
  onProgress?.(`正在拉取美股三大指数、SOX、11 大板块 ETF 与 23 只重点科技股行情（${US_TOTAL_TRACKED_COUNT} 项）…`);

  let snapshot: UsMarketSnapshot;
  let lastProgressReported = 0;
  try {
    snapshot = await stockData.fetchUsMarketSnapshot(ALL_US_TRACKED_SYMBOLS, signal, (done, total) => {
      if (done === total || done - lastProgressReported >= 7) {
        lastProgressReported = done;
        onProgress?.(`正在拉取美股收盘行情（已完成 ${done}/${total} 项）…`);
      }
    });
  } catch (error) {
    if (signal.aborted) throw error;
    console.error(`[美股日报] 行情拉取失败：${error instanceof Error ? error.name : 'unknown'}`);
    return { status: 'failed', answer: '美股行情数据获取失败，请检查本机 AKTools 服务状态后重试。' };
  }
  signal.throwIfAborted();

  const data = buildUsReportData(snapshot, nyDate, nyTimeText);
  if (data.coveredCount === 0) {
    return { status: 'failed', answer: '未能获取到任何美股指数或板块行情，请检查 AKTools 新浪美股接口是否正常。' };
  }

  let enrichment: UsNewsEnrichment | undefined;
  let fallbackNote: string | undefined;
  if (newsCli === 'agy' || bot.defaultCli === 'claude') {
    onProgress?.(`已核对 ${data.coveredCount}/${data.totalTracked} 项美股收盘数据，正在联网检索 10 件大事与科技股驱动…`);
    try {
      const profile = newsCli === 'agy'
        ? {
          mode: 'structured_json' as const,
          cli: 'agy' as const,
          jsonSchema: usNewsJsonSchema,
          effort: 'low' as const,
          cleanupSession: true,
        }
        : {
          mode: 'structured_json' as const,
          cli: 'claude' as const,
          jsonSchema: usNewsJsonSchema,
          tools: ['WebSearch'],
          settingSources: 'user',
        };
      const aiResult = await runAi(
        bot,
        buildUsNewsPrompt(data, newsCli),
        signal,
        now,
        goal,
        profile,
      );
      signal.throwIfAborted();
      enrichment = usNewsSchema.parse(JSON.parse(aiResult.text));
    } catch (error) {
      if (signal.aborted) throw error;
      console.warn(`[美股日报] 联网资讯检索失败，已降级保留精确行情：${error instanceof Error ? error.name : 'unknown'}`);
      fallbackNote = '联网资讯检索暂未完成（超时或网络波动），以下已完整保留精确行情数据。';
    }
  } else {
    fallbackNote = '当前资讯助手未配置 Claude CLI，仅输出精确行情数据。';
  }
  signal.throwIfAborted();

  onProgress?.('正在生成美股日报并更新本地台账…');
  const fullMarkdown = renderUsFullMarkdown(data, enrichment, fallbackNote, newsCli);
  const reportFileName = `${nyDate}.md`;
  const summaryRow = buildSummaryRow(data, enrichment, reportFileName);

  let reportPathLabel = join(reportDir, reportFileName);
  let archiveNotice: string | undefined;
  try {
    const saved = await writeUsDailyArchive(reportDir, nyDate, fullMarkdown, summaryRow);
    reportPathLabel = saved.reportPath;
  } catch (error) {
    console.error(`[美股日报] 本地归档写入失败：${error instanceof Error ? error.name : 'unknown'}`);
    archiveNotice = '（注：本地 Markdown 文件写入失败，请检查目录权限）';
  }

  const combinedNote = [fallbackNote, archiveNotice].filter(Boolean).join(' ');
  const brief = renderUsFeishuBrief(data, enrichment, reportPathLabel, combinedNote || undefined);
  return { status: 'success', answer: brief };
}
