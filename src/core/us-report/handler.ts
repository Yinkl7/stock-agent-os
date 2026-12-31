import { join } from 'node:path';
import { z } from 'zod';
import type { BotConfig } from '../../app/config.js';
import type { StockDataClient, UsMarketSnapshot } from '../market/types.js';
import type { CliProfile, RunAi } from '../protocol.js';
import { formatNewYorkDateTime } from '../utils/date.js';
import { writeUsDailyArchive } from './archive.js';
import {
  buildUsLabelMap,
  computeUsTotalTrackedCount,
  resolveTrackedUsSymbols,
  US_SECTORS,
  US_TECH_GROUPS,
  type UsTechGroupSpec,
} from './catalog.js';
import { applyFallbackQuotes, buildUsReportData, type UsReportData } from './model.js';
import {
  buildAgySummaryRow,
  buildSummaryRow,
  finalizeAgyFeishuBrief,
  formatNumberPoints,
  formatSignedPct,
  formatUsdPrice,
  renderUsFeishuBrief,
  renderUsFullMarkdown,
} from './report.js';
import {
  agyUsReportJsonSchema,
  parseAgyUsReportOutput,
  parseUsNewsEnrichment,
  usNewsJsonSchema,
  type UsNewsEnrichment,
} from './schemas.js';
import { resolveEffectiveUsTechGroups, type UsWatchlistStore } from './watchlist-store.js';

const AKTOOLS_US_TIMEOUT_MS = 45_000;
const MIN_AKTOOLS_COVERAGE_FOR_HYBRID = 10;

const COMMAND_PATTERN = /^\/(?:美股日报|美股简报|美股资讯)(?:\s+(?:一下|今日|今天))?$/u;
const EXCLUDED_PREFIX = /^\/(?:帮助|help|功能|定时|股票|复盘|美股池|状态|status|报告|历史报告|归档|美股周报|预警)/i;
const NATURAL_PATTERN = /(?:(?:今日|今天|每日|最新|盘后)?美股(?:每日)?(?:日报|简报|资讯日报|盘后日报|板块涨跌日报)|(?:生成|发送|查看|来份|来一份|帮我做个?)\s*(?:今日|今天)?美股(?:日报|简报))/u;

type UsReportBot = Pick<
  BotConfig,
  'id' | 'role' | 'defaultCli' | 'workspace' | 'appIdEnv' | 'appSecretEnv' | 'appId' | 'appSecret' | 'enabled' | 'systemPrompt'
>;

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

function describeUsReportError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return `zod:${error.issues.slice(0, 5).map(issue => `${issue.path.join('.') || 'root'}:${issue.code}`).join(',')}`;
  }
  if (error instanceof SyntaxError) return 'json_syntax_error';
  if (error instanceof Error) {
    if (/超时|timeout/i.test(error.message)) return 'timeout';
    const tags = error.message.match(/(?:stderr_category|output_category|output_detail)=[A-Za-z0-9_.-]+/g);
    if (tags?.length) return tags.join(' ');
    return error.name;
  }
  return 'unknown';
}

function prependMarkdownNotice(markdown: string, notice: string): string {
  const trimmed = markdown.trimStart();
  const headingMatch = /^(# [^\n]+)\n*/.exec(trimmed);
  if (headingMatch) {
    const rest = trimmed.slice(headingMatch[0].length).trimStart();
    return `${headingMatch[1]}\n\n> ⚠️ ${notice}${rest ? `\n\n${rest}` : ''}`;
  }
  return `> ⚠️ ${notice}\n\n${trimmed}`;
}

export function buildAgyUsDailyPrompt(
  nyDate: string,
  nyTimeText: string,
  techGroups: readonly UsTechGroupSpec[] = US_TECH_GROUPS,
): string {
  const sectorListText = US_SECTORS.map(item => `${item.label}/\`${item.symbol}\``).join('、');
  const techGroupLines = techGroups.map(group => {
    const label = group.title.replace(/（[^）]*）$/u, '');
    const stocks = group.stocks.map(stock => `${stock.label} \`${stock.symbol}\``).join('、');
    return `   - ${label}：${stocks}`;
  });
  const totalTechCount = techGroups.reduce((sum, group) => sum + group.stocks.length, 0);

  const techSectionPrompt = totalTechCount > 0
    ? [
      `4. **科技板块与 ${totalTechCount} 只重点科技股追踪**：梳理信息技术（\`XLK\`）、费城半导体指数（\`SOX\`）与 \`SMH\` 表现及主线点评，并整理以下 ${totalTechCount} 只核心个股收盘价、涨跌幅与核心驱动消息（所有公司均按“中文名 (英文名)”标注，代码大写）：`,
      ...techGroupLines,
    ]
    : ['4. **科技板块追踪**：梳理信息技术（`XLK`）、费城半导体指数（`SOX`）与 `SMH` 表现及主线点评（当前重点美股追踪池为空，无需列举个股）。'];

  return [
    '你是专业的美股财经资讯研究员。请仅使用 `search_web` 工具联网查证，不得读写本地文件、不得执行任何系统命令。',
    '请先核实当前美东日期是否为美股休市日或半日提前收盘日；若休市或提前收盘，请明确标注说明，并汇总最新美股资讯及最近一个交易日的收盘数据。',
    '请通过 `search_web` 全面查证并整理以下全部内容（严格仅记录搜索结果中明确核实的数据，某项若实在未查到精确数值请如实注明“暂无数据”，严禁编造数字）：',
    '1. **三大指数与 VIX**：标普 500（S&P 500）、纳斯达克综合（Nasdaq Composite）、道琼斯工业平均（Dow Jones）及恐慌指数（CBOE VIX）的最新收盘点位、涨跌幅、涨跌点数与波动原因。',
    '2. **影响美股的 10 件大事（截至当前美东日期）**：全面检索当天影响美股的 10 件大事（尽量覆盖宏观经济数据、美联储政策/利率预期、美债收益率/美元指数、地缘与贸易/出口管制政策、原油/黄金/比特币、重要公司财报/并购/监管与个股异动等，每条均须附具体数据/代码与对市场或板块的具体影响分析）。',
    `3. **标普 500 ${US_SECTORS.length} 大板块涨跌一览（按涨跌幅由高到低排列）**：覆盖全部 ${US_SECTORS.length} 个 GICS 板块（${sectorListText}）的收盘涨跌幅与收盘价。`,
    ...techSectionPrompt,
    '请严格按 JSON Schema 输出三个字段（美元金额直接使用 `$` 符号，无需反斜杠转义）：',
    '- `fullMarkdown`：完整 Markdown 日报，以 `# 美股每日资讯与板块涨跌报告（YYYY-MM-DD）` 开头，依次包含交易日/休市说明、## 1. 大盘概览、## 2. 影响美股的重点大事（1-10 编号列表含影响分析）、## 3. 标普 500 十一大板块涨跌一览（Markdown 表格按由高到低排列）、## 4. 科技板块与重点科技股追踪（含主线点评与三大分组 Markdown 表格）、## 5. 数据来源说明。',
    '- `feishuBrief`：精简高密度飞书精华版简报，格式对齐：\n  首行 `> 美东时间 ...` 概括核心行情主线；\n  `**1. 三大指数（MM-DD 收盘）**`（含点位、涨跌幅与涨跌点数）；\n  `**2. 影响美股的 10 件大事（YYYY-MM-DD）**`（1-10 编号要点，每条带具体代码/数值或核心影响）；\n  `**3. 标普 11 大板块表现（MM-DD 收盘）**`（领涨前三、信息技术 `XLK` 与垫底表现）；\n  `**4. 科技板块重点个股（MM-DD 收盘）**`（半导体指数 `SOX` / `SMH` 与三大分组个股涨跌幅及收盘价汇总）。请勿在末尾附加本地文件路径（由程序统一追加）。',
    '- `summary`：用于更新 `SUMMARY.md` 汇总台账的结构化字段。',
    `当前美东时间为 ${nyTimeText}（美东日期 ${nyDate}，America/New_York），日报标题日期请使用 ${nyDate}。`,
  ].join('\n\n');
}

export function buildUsNewsPrompt(
  data: UsReportData,
  newsCli: 'agy' | 'claude' = 'agy',
  techGroups: readonly UsTechGroupSpec[] = US_TECH_GROUPS,
): string {
  const searchTool = newsCli === 'agy' ? 'search_web' : 'WebSearch';
  const labelMap = buildUsLabelMap(techGroups);
  const missingEntries = data.missingSymbols.map(symbol => ({
    symbol,
    name: labelMap.get(symbol) ?? symbol,
    staleDate: data.staleQuotes[symbol]?.date,
  }));

  const verifiedMarketFact = {
    nyDate: data.nyDate,
    nyTimeText: data.nyTimeText,
    latestTradingDate: data.tradingDate,
    isMarketClosedToday: data.isMarketClosedToday,
    aktoolsCoveredCount: data.aktoolsCoveredCount,
    missingSymbols: data.missingSymbols,
    indices: data.indices.map(item => ({
      symbol: item.spec.symbol,
      name: item.spec.shortName,
      close: item.quote?.close,
      changePct: item.quote?.changePct !== undefined ? Number(item.quote.changePct.toFixed(2)) : undefined,
    })),
    sox: data.sox ? { close: data.sox.close, changePct: data.sox.changePct !== undefined ? Number(data.sox.changePct.toFixed(2)) : undefined } : undefined,
    smh: data.smh ? { close: data.smh.close, changePct: data.smh.changePct !== undefined ? Number(data.smh.changePct.toFixed(2)) : undefined } : undefined,
    sectors: data.sectors.map(item => ({
      symbol: item.spec.symbol,
      name: item.spec.shortName,
      close: item.quote ? item.quote.close : '待兜底',
      changePct: item.quote?.changePct !== undefined ? Number(item.quote.changePct.toFixed(2)) : '待兜底',
    })),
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
      close: item.quote ? formatUsdPrice(item.quote.close) : '待兜底',
      changePct: item.quote ? formatSignedPct(item.quote.changePct) : '待兜底',
    }))),
  };

  const fallbackInstruction = missingEntries.length > 0
    ? `9. \`fallbackQuotes\`：仅针对以下 ${missingEntries.length} 个 AKTools 缺失或滞后标的，联网检索其 **${data.tradingDate}** 最新常规收盘价与涨跌幅（${missingEntries.map(m => `${m.symbol} ${m.name}`).join('、')}）；严禁返回已有精确行情的标的。若某标的实在查不到，跳过即可。`
    : `9. \`fallbackQuotes\`：当前 ${data.totalTracked} 项行情已全部由 AKTools 核对完毕，**必须输出空数组 \`[]\`**，不要把搜索轮次浪费在重复查询这些股价上。`;

  const techCount = data.techGroups.reduce((sum, g) => sum + g.items.length, 0);
  const stockDriversInstruction = techCount > 0
    ? `3. \`stockDrivers\`：为 ${techCount} 只重点科技股尽量逐一补充简洁具体的当日驱动或板块联动归因（\`symbol\` 使用大写代码，如 \`NVDA\`、\`PLTR\`、\`NOW\`，避免大面积只写“暂无额外新闻，随板块波动”）。`
    : '3. `stockDrivers`：当前未配置追踪个股，请输出空数组 `[]`。';
  const marketStatusInstruction = data.isMarketClosedToday
    ? `6. \`marketStatusNote\`：注意 AKTools 最新收盘日为 ${data.tradingDate}，早于当前美东日期 ${data.nyDate}。请联网核实 ${data.nyDate} 是美股休市日/尚未收盘，还是正常交易日但数据源尚未结算当日收盘，并给出准确说明。`
    : '6. `marketStatusNote`：明确核实当前美东日期是否为美股正常交易日、休市日或半日提前收盘日，并给出交易日状态说明。';

  return [
    `你是专业的美股财经资讯研究员。请仅使用 ${searchTool} 工具联网查证，不得读写本地文件、不得执行系统命令。`,
    `请注意：已有精确收盘价与涨跌幅的标的已由程序锁死（见下方 JSON），请把搜索精力集中于要闻、VIX、板块与个股归因（以及 \`missingSymbols\` 如有缺口）。严禁编造任何未从 ${searchTool} 核实到的新闻或数字，金额直接使用 \`$\` 无需反斜杠转义。`,
    `请通过 ${searchTool} 检索并整理以下内容，严格按 JSON Schema 输出：`,
    '1. `sectorComments`：为全部 11 个标普 500 板块 ETF（`XLK`, `XLC`, `XLY`, `XLP`, `XLF`, `XLV`, `XLI`, `XLE`, `XLB`, `XLU`, `XLRE`）各写 1 句 15–30 字的当日表现简评（结合下方 `sectors` 涨跌幅与市场主线）。',
    '2. `techSummary`：概括信息技术（`XLK`）、半导体（`SOX`/`SMH`）与软件板块的核心强弱分化原因。',
    stockDriversInstruction,
    '4. `summaryHighlights`：提炼 1 句用于汇总台账的单行摘要（不超过 120 字，不含换行）。',
    '5. `sources`：列出本次参考的主要财经媒体或官方平台名称（如 Reuters、CNBC、Investing.com、MarketWatch 等）。',
    `当前美东时间为 ${data.nyTimeText}（美东日期 ${data.nyDate}），程序已从 AKTools 核对 ${data.aktoolsCoveredCount}/${data.totalTracked} 项美股最新收盘数据（最新交易日 ${data.tradingDate}）。`,
    marketStatusInstruction,
    `7. \`vix\` 与 \`vixSummary\`：核实 ${data.tradingDate} 恐慌指数 CBOE VIX 收盘点位（\`close\`）、涨跌点数（\`change\`）、涨跌幅（\`changePct\`）与简评（\`note\`，不超过 60 字），并填入 \`vixSummary\` 一句话摘要；未查到明确数据时对应字段输出空字符串 \`""\`。`,
    `8. \`majorEvents\`：全面检索截至 ${data.nyDate} 影响美股的 **10 件大事**（尽量覆盖宏观经济数据、美联储政策/利率、美债收益率/美元指数、关税与地缘、大宗商品黄金/原油、比特币、AI/网安/半导体行业事件、重要公司财报/并购或异动），每条包含标题（\`title\`）、简报一句话要点（\`brief\`）、详细事实经过（\`detail\`，含具体数值/代码）和市场影响分析（\`impact\`）。`,
    fallbackInstruction,
    '指数参考：' + data.indices.map(i => `${i.spec.shortName}=${i.quote ? `${formatNumberPoints(i.quote.close)}(${formatSignedPct(i.quote.changePct)})` : '待兜底'}`).join('；'),
    '已核对行情摘要 JSON：',
    JSON.stringify(verifiedMarketFact),
  ].join('\n\n');
}

async function fetchUsNewsEnrichment(params: {
  bot: UsReportBot;
  goal: string;
  now: number;
  newsCli: 'agy' | 'claude';
  baseData: UsReportData;
  techGroups: readonly UsTechGroupSpec[];
  runAi: RunAi;
  signal: AbortSignal;
  onProgress?: (detail: string) => void;
}): Promise<{ enrichment?: UsNewsEnrichment; fallbackNote?: string }> {
  const { bot, goal, now, newsCli, baseData, techGroups, runAi, signal, onProgress } = params;
  if (newsCli === 'claude' && bot.defaultCli !== 'claude') {
    return { fallbackNote: '当前资讯助手未配置 Claude CLI，仅输出精确行情数据。' };
  }

  const missingHint = baseData.missingSymbols.length
    ? `（另 ${baseData.missingSymbols.length} 项待联网兜底）`
    : '';
  const cliLabel = newsCli === 'agy' ? 'Antigravity (agy)' : 'Claude';
  onProgress?.(
    `已通过 AKTools 核对 ${baseData.aktoolsCoveredCount}/${baseData.totalTracked} 项收盘行情${missingHint}，正在通过 ${cliLabel} 联网检索 10 件大事与板块个股驱动…`,
  );

  const profile: CliProfile = newsCli === 'agy'
    ? {
      mode: 'structured_json',
      cli: 'agy',
      jsonSchema: usNewsJsonSchema,
      effort: 'medium',
      cleanupSession: true,
    }
    : {
      mode: 'structured_json',
      cli: 'claude',
      jsonSchema: usNewsJsonSchema,
      tools: ['WebSearch'],
      settingSources: 'user',
    };

  try {
    const aiResult = await runAi(bot, buildUsNewsPrompt(baseData, newsCli, techGroups), signal, now, goal, profile);
    signal.throwIfAborted();
    return { enrichment: parseUsNewsEnrichment(JSON.parse(aiResult.text)) };
  } catch (error) {
    if (signal.aborted) throw error;
    console.warn(`[美股日报] ${cliLabel} 资讯检索失败，已降级保留 AKTools 精确行情 diag=${describeUsReportError(error)}`);
    return { fallbackNote: '联网资讯检索暂未完成（超时或网络波动），以下已完整保留 AKTools 精确行情数据。' };
  }
}

export async function runUsDailyReport(params: {
  bot: UsReportBot;
  goal: string;
  now: number;
  reportDir: string;
  newsCli?: 'agy' | 'claude';
  usWatchlistStore?: UsWatchlistStore;
  stockData: StockDataClient;
  runAi: RunAi;
  signal: AbortSignal;
  onProgress?: (detail: string) => void;
}): Promise<{ status: 'success' | 'failed'; answer: string }> {
  const { bot, goal, now, reportDir, newsCli = 'agy', usWatchlistStore, stockData, runAi, signal, onProgress } = params;
  signal.throwIfAborted();

  const { nyDate, nyTimeText } = formatNewYorkDateTime(now);
  const reportFileName = `${nyDate}.md`;

  if (newsCli === 'claude' && !stockData.fetchUsMarketSnapshot) {
    return { status: 'failed', answer: '当前数据源未接入美股行情接口，无法生成美股日报。' };
  }

  const effectiveTechGroups = usWatchlistStore
    ? resolveEffectiveUsTechGroups(await usWatchlistStore.load().catch(() => undefined))
    : US_TECH_GROUPS;
  const trackedSymbols = resolveTrackedUsSymbols(effectiveTechGroups);
  const totalTracked = computeUsTotalTrackedCount(effectiveTechGroups);
  const trackedTechCount = effectiveTechGroups.reduce((sum, g) => sum + g.stocks.length, 0);

  let snapshot: UsMarketSnapshot | undefined;
  let aktoolsErrorReason: string | undefined;

  if (stockData.fetchUsMarketSnapshot) {
    onProgress?.(`正在通过 AKTools 拉取美股三大指数、SOX、11 大板块 ETF 与 ${trackedTechCount} 只重点美股行情（${totalTracked} 项）…`);
    const akTimeout = AbortSignal.timeout(AKTOOLS_US_TIMEOUT_MS);
    const akSignal = AbortSignal.any([signal, akTimeout]);
    let lastProgressReported = 0;
    try {
      snapshot = await stockData.fetchUsMarketSnapshot(trackedSymbols, akSignal, (done, total) => {
        if (done === total || done - lastProgressReported >= 7) {
          lastProgressReported = done;
          onProgress?.(`正在通过 AKTools 拉取美股收盘行情（已完成 ${done}/${total} 项）…`);
        }
      });
    } catch (error) {
      if (signal.aborted) throw error;
      aktoolsErrorReason = akTimeout.aborted ? '拉取超时' : '服务不可达或接口异常';
      console.warn(`[美股日报] AKTools 行情拉取失败（${aktoolsErrorReason}）：${error instanceof Error ? error.name : 'unknown'}`);
    }
    signal.throwIfAborted();
  } else {
    aktoolsErrorReason = '未接入 AKTools 美股接口';
  }

  const baseData = snapshot ? buildUsReportData(snapshot, nyDate, nyTimeText, effectiveTechGroups) : undefined;
  const canUseHybrid = newsCli === 'agy'
    ? Boolean(baseData && baseData.aktoolsCoveredCount >= MIN_AKTOOLS_COVERAGE_FOR_HYBRID)
    : Boolean(baseData && baseData.aktoolsCoveredCount > 0);

  if (!canUseHybrid) {
    if (newsCli === 'claude') {
      return {
        status: 'failed',
        answer: aktoolsErrorReason && !baseData
          ? '美股行情数据获取失败，请检查本机 AKTools 服务状态后重试。'
          : '未能获取到任何美股指数或板块行情，请检查 AKTools 新浪美股接口是否正常。',
      };
    }

    onProgress?.('本机 AKTools 行情暂不可用，切换为 Antigravity (agy) 全量联网兜底生成美股日报…');
    let report;
    try {
      const aiResult = await runAi(
        bot,
        buildAgyUsDailyPrompt(nyDate, nyTimeText, effectiveTechGroups),
        signal,
        now,
        goal,
        {
          mode: 'structured_json',
          cli: 'agy',
          jsonSchema: agyUsReportJsonSchema,
          effort: 'medium',
          cleanupSession: true,
        },
      );
      signal.throwIfAborted();
      report = parseAgyUsReportOutput(JSON.parse(aiResult.text));
    } catch (error) {
      if (signal.aborted) throw error;
      console.error(`[美股日报] Antigravity 全量兜底生成失败 diag=${describeUsReportError(error)}`);
      return {
        status: 'failed',
        answer: '美股日报生成失败（AKTools 不可用且 Antigravity 联网检索异常），请检查 AKTools 与 agy CLI 状态后重试。',
      };
    }

    const degradeNotice = aktoolsErrorReason
      ? `本机 AKTools 行情暂不可用（${aktoolsErrorReason}），本次行情由 Antigravity (agy) 联网检索兜底（个别冷门标的可能存在口径偏差）。`
      : `本机 AKTools 仅获取 ${baseData?.aktoolsCoveredCount ?? 0}/${totalTracked} 项有效行情，本次已自动切换为 Antigravity (agy) 全量联网兜底。`;

    const fullMarkdownWithNotice = prependMarkdownNotice(report.fullMarkdown, degradeNotice);
    const briefWithNotice = `> ⚠️ ${degradeNotice}\n\n${report.feishuBrief.trimStart()}`;

    onProgress?.('正在归档完整美股日报并更新本地汇总台账…');
    const summaryRow = buildAgySummaryRow(nyDate, report.summary, reportFileName);
    let reportPathLabel = join(reportDir, reportFileName);
    let archiveNotice: string | undefined;
    try {
      const saved = await writeUsDailyArchive(reportDir, nyDate, fullMarkdownWithNotice, summaryRow);
      reportPathLabel = saved.reportPath;
    } catch (error) {
      console.error(`[美股日报] 本地归档写入失败：${error instanceof Error ? error.name : 'unknown'}`);
      archiveNotice = '注：本地 Markdown 文件写入失败，请检查目录权限。';
    }

    return {
      status: 'success',
      answer: finalizeAgyFeishuBrief(briefWithNotice, reportPathLabel, archiveNotice),
    };
  }

  const verifiedBaseData = baseData!;
  const { enrichment, fallbackNote } = await fetchUsNewsEnrichment({
    bot,
    goal,
    now,
    newsCli,
    baseData: verifiedBaseData,
    techGroups: effectiveTechGroups,
    runAi,
    signal,
    onProgress,
  });
  signal.throwIfAborted();

  const finalData = applyFallbackQuotes(verifiedBaseData, enrichment?.fallbackQuotes);

  onProgress?.('正在生成美股日报并更新本地台账…');
  const fullMarkdown = renderUsFullMarkdown(finalData, enrichment, fallbackNote, newsCli);
  const summaryRow = buildSummaryRow(finalData, enrichment, reportFileName);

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
  const brief = renderUsFeishuBrief(finalData, enrichment, reportPathLabel, combinedNote || undefined, newsCli);
  return { status: 'success', answer: brief };
}
