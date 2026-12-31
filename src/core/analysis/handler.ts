import { relative } from 'node:path';
import { z } from 'zod';
import type { BotConfig } from '../../app/config.js';
import { collectNotices } from '../market/notice-slots.js';
import { stockChoices } from '../market/stock-data.js';
import type { AkResult, Notice, Stock, StockAnalysisSnapshot, StockDataClient } from '../market/types.js';
import type { RunAi } from '../protocol.js';
import { recordWatchlistEventsFromNotices } from '../stocks/status-refresh.js';
import type { StockListStore } from '../stocks/store.js';
import { delayAbortable } from '../utils/abort.js';
import { formatShanghaiDate } from '../utils/date.js';
import { writeStockAnalysisArchive } from './archive.js';
import { deepReadNotices, type AnalyzedNoticeInput, type NoticeBodyReader } from './notices.js';
import { extractStockAnalysisTargets, findMentionedStocksInText, resolveAnalysisStock } from './parser.js';
import {
  buildStockAnalysisPrompt,
  parseStockAnalysisAiOutput,
  renderStageOneMarkdown,
  renderUnifiedAnalysisMarkdown,
  stockAnalysisAiJsonSchema,
  type StockAnalysisAiOutput,
} from './report.js';

const STAGE1_TIMEOUT_MS = 75_000;
const NOTICE_READ_STAGE_TIMEOUT_MS = 60_000;
const AI_SYNTHESIS_TIMEOUT_MS = 120_000;

export type StockAnalysisRunResult =
  | {
    status: 'failed';
    stage1Sent: false;
    answer: string;
  }
  | {
    status: 'success';
    stage1Sent: true;
    stock: Stock;
    inWatchlist: boolean;
    fullMarkdown: string;
    archiveRelPath?: string;
    summary: string;
    degraded: boolean;
  };

function extractNotices(result: AkResult | undefined): {
  notices: Notice[];
  status: 'ok' | 'empty' | 'error';
  errorReason?: string;
  transientError: boolean;
} {
  if (!result) return { notices: [], status: 'error', errorReason: '接口无返回', transientError: true };
  const slots = result.noticeSlots ?? (result.rows.length ? collectNotices(result.rows, result.code) : []);
  const valid = slots
    .filter((slot): slot is { kind: 'valid'; row: Notice } => slot.kind === 'valid')
    .map(slot => slot.row)
    .slice(0, 10);
  if (valid.length) return { notices: valid, status: 'ok', transientError: false };
  if (result.status === 'upstream_error' || result.status === 'missing_fields') {
    const codeSuffix = result.httpStatus ? `（HTTP ${result.httpStatus}）` : '';
    const transientError = result.reason === 'timeout' || result.reason === 'network';
    return {
      notices: [],
      status: 'error',
      errorReason: `${result.reason ?? result.status}${codeSuffix}`,
      transientError,
    };
  }
  return { notices: [], status: 'empty', transientError: false };
}

function hasAnySnapshotData(snapshot: StockAnalysisSnapshot): boolean {
  return [
    snapshot.profile,
    snapshot.business,
    snapshot.valuation,
    snapshot.financials,
    snapshot.shareholders,
    snapshot.holderCounts,
    snapshot.fundFlows,
    snapshot.researchReports,
  ].some(section => section.status === 'ok');
}

function describeAiError(error: unknown, timedOut: boolean): string {
  if (timedOut) return 'AI 研判超时';
  if (error instanceof Error) {
    if (error.message === 'AI 调用超时') return 'AI 调用超时';
    if (/格式无效|JSON|ZodError|structured_output/i.test(error.message) || error instanceof z.ZodError || error instanceof SyntaxError) {
      return 'AI 输出格式异常';
    }
    if (/login|auth|登录/i.test(error.message)) return 'CLI 登录状态异常';
  }
  return 'AI 服务暂不可用';
}

function isAiFormatError(error: unknown): boolean {
  if (error instanceof z.ZodError || error instanceof SyntaxError) return true;
  if (error instanceof Error) {
    return /格式无效|JSON|structured_output/i.test(error.message);
  }
  return false;
}

function formatAiDiagnostic(error: unknown): string {
  if (error instanceof z.ZodError) {
    return 'zod:' + error.issues.slice(0, 3).map(issue => `${issue.path.join('.') || 'root'}:${issue.code}`).join(',');
  }
  if (error instanceof SyntaxError) return 'json_syntax';
  if (error instanceof Error) {
    if (error.message === 'AI 调用超时') return 'timeout';
    if (error.message.includes('格式无效')) return 'runner_invalid';
    if (error.message.startsWith('AI CLI 异常退出')) return 'cli_exit';
    return error.name || 'error';
  }
  return 'unknown';
}

async function queryLatestNoticesWithRetry(
  stockData: StockDataClient,
  code: string,
  signal: AbortSignal,
): Promise<{ notices: Notice[]; status: 'ok' | 'empty' | 'error'; errorReason?: string }> {
  const attempt = async () => {
    try {
      const results = await stockData.query({ kind: 'notices', targets: [code], limit: 10 }, signal);
      return extractNotices(results[0]);
    } catch (error) {
      signal.throwIfAborted();
      const reason = error instanceof Error ? error.message : '公告查询异常';
      return { notices: [] as Notice[], status: 'error' as const, errorReason: reason, transientError: true };
    }
  };

  const first = await attempt();
  if (first.status !== 'error' || !first.transientError || signal.aborted) {
    return { notices: first.notices, status: first.status, errorReason: first.errorReason };
  }
  await delayAbortable(500, signal);
  const second = await attempt();
  return { notices: second.notices, status: second.status, errorReason: second.errorReason };
}

async function resolveTargetStock(
  goal: string,
  preResolvedStock: Stock | undefined,
  stockData: StockDataClient,
  signal: AbortSignal,
): Promise<{ stock: Stock } | { error: string }> {
  if (preResolvedStock) return { stock: preResolvedStock };
  const directCodes = [...new Set([...goal.matchAll(/(?<!\d)\d{6}(?!\d)/g)].map(match => match[0]))];
  if (!stockData.listStocks) {
    const targets = extractStockAnalysisTargets(goal);
    if (!targets.length) {
      return { error: '请提供 1 只 A 股股票代码或名称，例如：`/分析 600519` 或 `/分析 贵州茅台`。' };
    }
    if (targets.length > 1) {
      return { error: `每次仅支持分析 1 只股票，请重新指定单只股票。本次识别到：${targets.join('、')}` };
    }
    if (/^\d{6}$/.test(targets[0]!)) return { stock: { code: targets[0]!, name: targets[0]! } };
    return { error: '当前无法查询 A 股证券目录，请直接使用 6 位股票代码，例如：`/分析 600519`。' };
  }

  let directory: Stock[] | undefined;
  try {
    directory = await stockData.listStocks(signal);
  } catch {
    signal.throwIfAborted();
    directory = undefined;
  }
  if (!directory) {
    const targets = extractStockAnalysisTargets(goal);
    if (directCodes.length === 1 && targets.length <= 1) {
      return { stock: { code: directCodes[0]!, name: directCodes[0]! } };
    }
    if (directCodes.length > 1 || targets.length > 1) {
      return { error: `每次仅支持分析 1 只股票，请重新指定单只股票。本次识别到：${(directCodes.length > 1 ? directCodes : targets).join('、')}` };
    }
    return { error: '获取 A 股证券目录失败（请检查 AKTools 服务），也可直接使用 6 位股票代码重试，如 `/分析 600519`。' };
  }

  const mentioned = findMentionedStocksInText(goal, directory);
  if (mentioned.length === 1 && directCodes.length <= 1) return { stock: mentioned[0]! };
  if (mentioned.length > 1) {
    return {
      error: `每次仅支持分析 1 只股票，请重新指定单只股票。本次识别到：${mentioned.map(item => `${item.name}(${item.code})`).join('、')}`,
    };
  }

  const targets = extractStockAnalysisTargets(goal);
  const resolved = resolveAnalysisStock(targets, directory);
  if (resolved.kind === 'resolved') return { stock: resolved.stock };
  if (resolved.kind === 'ambiguous') return { error: stockChoices(resolved.candidates) };
  if (resolved.kind === 'multiple') {
    return { error: `每次仅支持分析 1 只股票，请重新指定单只股票。本次识别到：${resolved.targets.join('、')}` };
  }
  if (resolved.kind === 'missing') {
    return { error: '请提供 1 只 A 股股票代码或名称，例如：`/分析 600519` 或 `/分析 贵州茅台`。' };
  }
  return { error: `未匹配到 A 股股票「${resolved.target}」，请核对股票名称或提供 6 位股票代码后重试。` };
}

function replaceStageOneHint(stage1Markdown: string, hint: string): string {
  const line = `> ⏳ ${hint}`;
  return /\n> ⏳[^\n]*$/.test(stage1Markdown)
    ? stage1Markdown.replace(/\n> ⏳[^\n]*$/, `\n${line}`)
    : `${stage1Markdown}\n\n${line}`;
}

export async function runStockAnalysis(params: {
  bot: BotConfig;
  goal: string;
  now: number;
  reportDir: string;
  stockStore: StockListStore;
  stockData: StockDataClient;
  announcementReader: NoticeBodyReader;
  runAi: RunAi;
  signal: AbortSignal;
  announcementConcurrency?: number;
  preResolvedStock?: Stock;
  onProgress?: (detail: string) => void;
  onStageOneReady: (markdown: string) => Promise<void>;
  onLiveMarkdown?: (markdown: string) => void;
}): Promise<StockAnalysisRunResult> {
  const {
    bot,
    goal,
    now,
    reportDir,
    stockStore,
    stockData,
    announcementReader,
    runAi,
    signal,
    announcementConcurrency = 2,
    preResolvedStock,
    onProgress,
    onStageOneReady,
    onLiveMarkdown,
  } = params;
  signal.throwIfAborted();

  if (!stockData.fetchStockAnalysisSnapshot) {
    return {
      status: 'failed',
      stage1Sent: false,
      answer: '当前数据源未接入个股分析接口，请确认 AKTools 数据源配置。',
    };
  }

  onProgress?.('正在校验股票标的与拉取基础档案、财务及估值数据...');
  const targetResult = await resolveTargetStock(goal, preResolvedStock, stockData, signal);
  if ('error' in targetResult) {
    return { status: 'failed', stage1Sent: false, answer: targetResult.error };
  }
  let stock = targetResult.stock;

  const stage1Timeout = AbortSignal.timeout(STAGE1_TIMEOUT_MS);
  const stage1Signal = AbortSignal.any([signal, stage1Timeout]);

  // 先分批拉取结构化基础数据（限并发 3），再拉最近 10 条公告目录，避免集中打爆本地 AKTools。
  const [snapshotRes, watchlistRes] = await Promise.allSettled([
    stockData.fetchStockAnalysisSnapshot(stock.code, stock.name, stage1Signal),
    stockStore.list(),
  ]);
  signal.throwIfAborted();

  const snapshot: StockAnalysisSnapshot = snapshotRes.status === 'fulfilled'
    ? snapshotRes.value
    : {
      code: stock.code,
      name: stock.name,
      fetchedAt: new Date(now).toISOString(),
      sources: [],
      profile: { status: 'error', reason: stage1Timeout.aborted ? '拉取超时' : '接口异常' },
      business: { status: 'error', reason: stage1Timeout.aborted ? '拉取超时' : '接口异常' },
      valuation: { status: 'error', reason: stage1Timeout.aborted ? '拉取超时' : '接口异常' },
      financials: { status: 'error', reason: stage1Timeout.aborted ? '拉取超时' : '接口异常' },
      shareholders: { status: 'error', reason: stage1Timeout.aborted ? '拉取超时' : '接口异常' },
      holderCounts: { status: 'error', reason: stage1Timeout.aborted ? '拉取超时' : '接口异常' },
      fundFlows: { status: 'error', reason: stage1Timeout.aborted ? '拉取超时' : '接口异常' },
      researchReports: { status: 'error', reason: stage1Timeout.aborted ? '拉取超时' : '接口异常' },
    };

  if (snapshot.name && snapshot.name !== stock.code && stock.name === stock.code) {
    stock = { code: stock.code, name: snapshot.name };
  }

  const noticeExtracted = await queryLatestNoticesWithRetry(stockData, stock.code, stage1Signal);
  signal.throwIfAborted();

  if (!hasAnySnapshotData(snapshot) && !noticeExtracted.notices.length) {
    return {
      status: 'failed',
      stage1Sent: false,
      answer: `${stock.name}（${stock.code}）基础数据与公告均拉取失败，请检查本地 AKTools 服务后重试。`,
    };
  }

  const watchlist = watchlistRes.status === 'fulfilled' ? watchlistRes.value : [];
  const inWatchlist = watchlist.some(item => item.code === stock.code);
  if (inWatchlist && noticeExtracted.status !== 'error') {
    await recordWatchlistEventsFromNotices(
      stockStore,
      new Map([[stock.code, noticeExtracted.notices]]),
      now,
      [stock.code],
    );
  }

  const stage1Markdown = renderStageOneMarkdown(snapshot, noticeExtracted.notices, noticeExtracted.status, {
    inWatchlist,
    noticeErrorReason: noticeExtracted.errorReason,
  });
  await onStageOneReady(stage1Markdown);

  // 第 2 阶段：深读重点公告 + AI 综合研判，完成后合并成完整报告原地更新同一张卡片。
  let analyzedNotices: AnalyzedNoticeInput[] = [];
  if (noticeExtracted.notices.length) {
    const noticeReadTimeout = AbortSignal.timeout(NOTICE_READ_STAGE_TIMEOUT_MS);
    const noticeReadSignal = AbortSignal.any([signal, noticeReadTimeout]);
    try {
      analyzedNotices = await deepReadNotices({
        code: stock.code,
        notices: noticeExtracted.notices,
        reader: announcementReader,
        signal: noticeReadSignal,
        maxDeepRead: 5,
        concurrency: announcementConcurrency,
        perNoticeTimeoutMs: 15_000,
        now: () => Date.now(),
        onProgress: (done, total) => {
          onLiveMarkdown?.(replaceStageOneHint(
            stage1Markdown,
            `基础数据已就绪，正在深读重点公告正文（${done}/${total}）…`,
          ));
        },
      });
    } catch {
      signal.throwIfAborted();
      analyzedNotices = noticeExtracted.notices.map((notice, idx) => ({
        index: idx + 1,
        date: notice.公告日期,
        type: notice.公告类型,
        title: notice.公告标题,
        url: notice.网址,
        important: false,
        readMode: 'title_only',
      }));
    }
    const fullCount = analyzedNotices.filter(item => item.readMode === 'full_text').length;
    const selectedCount = analyzedNotices.filter(item => item.important).length;
    onLiveMarkdown?.(replaceStageOneHint(
      stage1Markdown,
      `重点公告读取完成（${fullCount}/${selectedCount} 篇提取正文），正在调用 AI 生成公告总结与综合研判…`,
    ));
  } else {
    onLiveMarkdown?.(replaceStageOneHint(
      stage1Markdown,
      '基础数据已就绪，正在调用 AI 生成综合研判…',
    ));
  }

  let ai: StockAnalysisAiOutput | undefined;
  let aiErrorReason: string | undefined;
  const aiTimeout = AbortSignal.timeout(AI_SYNTHESIS_TIMEOUT_MS);
  const aiSignal = AbortSignal.any([signal, aiTimeout]);
  const analysisBot: BotConfig = {
    ...bot,
    id: 'stock-analyst',
    role: 'A 股个股深度研究员',
    defaultCli: 'claude',
    systemPrompt: '你只负责根据程序传入的结构化股票数据与公告原文摘录输出客观研究结论。禁止编造任何未提供的数据与条款，不提供买卖操作建议。',
  };
  const basePrompt = buildStockAnalysisPrompt(analysisBot, snapshot, analyzedNotices, now);
  const invokeAi = async (extraReminder?: string): Promise<StockAnalysisAiOutput> => {
    const prompt = extraReminder ? `${basePrompt}\n\n${extraReminder}` : basePrompt;
    const aiResult = await runAi(analysisBot, prompt, aiSignal, now, goal, {
      mode: 'structured_json',
      cli: 'claude',
      jsonSchema: stockAnalysisAiJsonSchema,
      settingSources: 'user',
    });
    if (aiResult.action !== 'reply') {
      throw new Error('个股分析 AI 不能派发任务');
    }
    return parseStockAnalysisAiOutput(aiResult.text);
  };

  try {
    try {
      ai = await invokeAi();
    } catch (firstError) {
      signal.throwIfAborted();
      if (!aiTimeout.aborted && isAiFormatError(firstError)) {
        console.warn(`[个股分析] AI 首轮输出格式异常，将重试一次 code=${stock.code} diag=${formatAiDiagnostic(firstError)}`);
        ai = await invokeAi('【格式纠正】请严格输出符合 JSON Schema 的纯 JSON 对象，各字段简明扼要，不要附加任何解释或 Markdown 包裹。');
      } else {
        throw firstError;
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    aiErrorReason = describeAiError(error, aiTimeout.aborted);
    console.warn(`[个股分析] AI 研判降级 code=${stock.code} reason=${aiErrorReason} diag=${formatAiDiagnostic(error)}`);
  }

  let archiveRelPath: string | undefined;
  try {
    const reportDate = formatShanghaiDate(now);
    const archiveMarkdown = renderUnifiedAnalysisMarkdown(
      snapshot,
      noticeExtracted.status,
      analyzedNotices,
      ai,
      {
        inWatchlist,
        noticeErrorReason: noticeExtracted.errorReason,
        aiErrorReason,
        includeSourceFooter: true,
      },
    );
    const archived = await writeStockAnalysisArchive(reportDir, reportDate, stock.code, stock.name, archiveMarkdown);
    const rel = relative(process.cwd(), archived.reportPath);
    archiveRelPath = rel && !rel.startsWith('..') ? rel : archived.reportPath;
  } catch (error) {
    console.warn(`[个股分析] 本地归档写入失败 code=${stock.code} error=${error instanceof Error ? error.message : 'unknown'}`);
  }

  const fullMarkdown = renderUnifiedAnalysisMarkdown(
    snapshot,
    noticeExtracted.status,
    analyzedNotices,
    ai,
    {
      inWatchlist,
      noticeErrorReason: noticeExtracted.errorReason,
      aiErrorReason,
      archiveRelPath,
    },
  );
  const summary = `已完成：${stock.name}（${stock.code}）个股深度分析${ai ? '' : '（AI 研判已降级）'}`;

  return {
    status: 'success',
    stage1Sent: true,
    stock,
    inWatchlist,
    fullMarkdown,
    archiveRelPath,
    summary,
    degraded: !ai,
  };
}
