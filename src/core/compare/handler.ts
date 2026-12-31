import { relative } from 'node:path';
import type { BotConfig } from '../../app/config.js';
import { A_SHARE_CODE_PATTERN } from '../analysis/parser.js';
import { stockChoices } from '../market/stock-data.js';
import type { AkResult, Stock, StockAnalysisSnapshot, StockDataClient } from '../market/types.js';
import type { RunAi } from '../protocol.js';
import type { StockListStore } from '../stocks/store.js';
import { describeAiError, formatAiDiagnostic, isAiFormatError } from '../utils/ai-structured.js';
import { runWithConcurrency } from '../utils/concurrency.js';
import { formatShanghaiDate } from '../utils/date.js';
import { writeStockCompareArchive } from './archive.js';
import { buildCompareStockMetrics, type CompareStockMetrics } from './metrics.js';
import {
  extractStockCompareTargets,
  resolveCompareStocksFromText,
  STOCK_COMPARE_USAGE_HINT,
} from './parser.js';
import {
  buildStockComparePrompt,
  parseStockCompareAiOutput,
  renderCompareFullMarkdown,
  renderCompareStageOneMarkdown,
  stockCompareAiJsonSchema,
  type StockCompareAiOutput,
} from './report.js';

const STAGE1_TIMEOUT_MS = 90_000;
const AI_SYNTHESIS_TIMEOUT_MS = 120_000;
const SNAPSHOT_CONCURRENCY = 2;

export type StockCompareRunResult =
  | {
    status: 'failed';
    stage1Sent: false;
    answer: string;
  }
  | {
    status: 'success';
    stage1Sent: true;
    stocks: Stock[];
    fullMarkdown: string;
    archiveRelPath?: string;
    summary: string;
    degraded: boolean;
  };

function resolveDirectCodesFallback(
  goal: string,
  nameUnsupportedMessage: string,
): { stocks: Stock[] } | { error: string } {
  const targets = extractStockCompareTargets(goal);
  if (!targets.length) return { error: STOCK_COMPARE_USAGE_HINT };

  const uniqueStocks: Stock[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    if (!A_SHARE_CODE_PATTERN.test(target)) {
      if (/^\d{6}$/.test(target)) {
        return { error: `未识别到有效的 A 股代码「${target}」，请核对后重试（例如：\`/对比 600519 000858\`）。` };
      }
      return { error: nameUnsupportedMessage };
    }
    if (!seen.has(target)) {
      seen.add(target);
      uniqueStocks.push({ code: target, name: target });
    }
  }
  if (uniqueStocks.length < 2) return { error: STOCK_COMPARE_USAGE_HINT };
  if (uniqueStocks.length > 4) {
    return { error: `每次对比仅支持 2 至 4 只股票（本次识别到 ${uniqueStocks.length} 只），请精简后重试。` };
  }
  return { stocks: uniqueStocks };
}

async function resolveTargetStocks(
  goal: string,
  preResolvedStocks: readonly Stock[] | undefined,
  stockData: StockDataClient,
  signal: AbortSignal,
): Promise<{ stocks: Stock[] } | { error: string }> {
  if (preResolvedStocks?.length) {
    const unique: Stock[] = [];
    const seen = new Set<string>();
    for (const stock of preResolvedStocks) {
      if (!A_SHARE_CODE_PATTERN.test(stock.code) || seen.has(stock.code)) continue;
      seen.add(stock.code);
      unique.push(stock);
    }
    if (unique.length < 2) return { error: STOCK_COMPARE_USAGE_HINT };
    if (unique.length > 4) {
      return { error: `每次对比仅支持 2 至 4 只股票（本次识别到 ${unique.length} 只），请精简后重试。` };
    }
    return { stocks: unique };
  }

  if (!stockData.listStocks) {
    return resolveDirectCodesFallback(
      goal,
      '当前无法查询 A 股证券目录，请直接使用 6 位 A 股代码，例如：`/对比 600519 000858`。',
    );
  }

  let directory: Stock[];
  try {
    directory = await stockData.listStocks(signal);
  } catch (error) {
    signal.throwIfAborted();
    const message = error instanceof Error ? error.message : '目录服务不可用';
    return resolveDirectCodesFallback(
      goal,
      `无法加载 A 股证券目录（${message}），请稍后重试或改用 6 位股票代码（例如：\`/对比 600519 000858\`）。`,
    );
  }

  const resolved = resolveCompareStocksFromText(goal, directory);
  switch (resolved.kind) {
    case 'resolved':
      return { stocks: resolved.stocks };
    case 'too_few':
      return { error: STOCK_COMPARE_USAGE_HINT };
    case 'too_many':
      return { error: `每次对比仅支持 2 至 4 只股票（本次识别到 ${resolved.count} 只），请精简后重试。` };
    case 'ambiguous':
      return { error: [`标的「${resolved.target}」匹配不唯一：`, stockChoices(resolved.candidates)].join('\n') };
    case 'unmatched':
      return { error: `未识别到 A 股标的「${resolved.target}」，请确认股票名称或改用 6 位股票代码，例如：\`/对比 600519 000858\`。` };
  }
}

export async function runStockCompare(params: {
  bot: BotConfig;
  goal: string;
  now: number;
  reportDir: string;
  stockStore: StockListStore;
  stockData: StockDataClient;
  runAi: RunAi;
  signal: AbortSignal;
  preResolvedStocks?: Stock[];
  stage1TimeoutMs?: number;
  onProgress?: (detail: string) => void;
  onStageOneReady: (markdown: string) => Promise<void>;
  onLiveMarkdown?: (markdown: string) => void;
}): Promise<StockCompareRunResult> {
  const {
    bot,
    goal,
    now,
    reportDir,
    stockStore,
    stockData,
    runAi,
    signal,
    preResolvedStocks,
    stage1TimeoutMs = STAGE1_TIMEOUT_MS,
    onProgress,
    onStageOneReady,
    onLiveMarkdown,
  } = params;

  onProgress?.('正在识别并校验对比标的（2–4 只 A 股）…');
  const resolved = await resolveTargetStocks(goal, preResolvedStocks, stockData, signal);
  if ('error' in resolved) {
    return { status: 'failed', stage1Sent: false, answer: resolved.error };
  }
  const stocks = resolved.stocks;

  if (!stockData.fetchStockAnalysisSnapshot) {
    return {
      status: 'failed',
      stage1Sent: false,
      answer: '当前 AKTools 客户端尚未启用个股结构化数据抓取能力，请检查服务配置。',
    };
  }
  const fetchSnapshot = stockData.fetchStockAnalysisSnapshot.bind(stockData);

  const stage1Timeout = AbortSignal.timeout(stage1TimeoutMs);
  const stage1Signal = AbortSignal.any([signal, stage1Timeout]);
  const today = formatShanghaiDate(now);
  const quoteFrom = formatShanghaiDate(now - 45 * 86_400_000);

  onProgress?.(`正在并发拉取 ${stocks.map(s => `${s.name}(${s.code})`).join('、')} 的估值、财务与近 20 日量价数据…`);

  const watchlistPromise = stockStore.list()
    .then(list => new Set(list.map(item => item.code)))
    .catch(() => new Set<string>());

  const quotesPromise = stockData.query(
    { kind: 'quote', targets: stocks.map(s => s.code), range: { from: quoteFrom, to: today }, adjust: 'qfq' },
    stage1Signal,
  ).catch(error => {
    signal.throwIfAborted();
    console.warn(`[多股对比] 20日行情拉取降级 reason=${error instanceof Error ? error.message : 'unknown'}`);
    return [] as AkResult[];
  });

  const snapshotsByCode = new Map<string, StockAnalysisSnapshot | undefined>();
  let completedSnapshots = 0;

  const snapshotTasks = stocks.map(stock => async () => {
    try {
      const snap = await fetchSnapshot(stock.code, stock.name, stage1Signal);
      snapshotsByCode.set(stock.code, snap);
    } catch (error) {
      signal.throwIfAborted();
      console.warn(`[多股对比] 快照拉取降级 code=${stock.code} reason=${error instanceof Error ? error.message : 'unknown'}`);
      snapshotsByCode.set(stock.code, undefined);
    } finally {
      completedSnapshots++;
      onProgress?.(`正在拉取多股数据（${completedSnapshots}/${stocks.length}）…`);
    }
  });

  const [watchlistCodes, quoteResults] = await Promise.all([
    watchlistPromise,
    quotesPromise,
    runWithConcurrency(snapshotTasks, SNAPSHOT_CONCURRENCY, { signal: stage1Signal }).catch(error => {
      signal.throwIfAborted();
      console.warn(`[多股对比] 基础数据抓取超时降级 reason=${error instanceof Error ? error.message : 'timeout'}`);
      return [];
    }),
  ]);
  signal.throwIfAborted();

  const quotesByCode = new Map<string, AkResult>();
  for (const res of quoteResults) {
    if (res.code) quotesByCode.set(res.code, res);
    else quotesByCode.set(res.target, res);
  }

  const metricsList: CompareStockMetrics[] = stocks.map(stock => buildCompareStockMetrics({
    stock,
    snapshot: snapshotsByCode.get(stock.code),
    quoteResult: quotesByCode.get(stock.code),
    inWatchlist: watchlistCodes.has(stock.code),
  }));

  if (metricsList.every(item => !item.hasAnyData)) {
    return {
      status: 'failed',
      stage1Sent: false,
      answer: stage1Timeout.aborted
        ? '多股对比基础数据拉取超时，请稍后重试。'
        : '多股对比基础数据拉取失败（估值、财务、行情与资金均未获取到有效数据），请检查 AKTools 服务是否正常或稍后重试。',
    };
  }

  const normalizedStocks: Stock[] = metricsList.map(item => ({ code: item.code, name: item.name }));
  const stage1Markdown = renderCompareStageOneMarkdown(metricsList, now);
  await onStageOneReady(stage1Markdown);
  onLiveMarkdown?.(stage1Markdown);

  // 第 2 阶段：调用 Claude 结构化输出差异化对比点评，失败或超时时完整保留第 1 阶段三张对比表。
  let ai: StockCompareAiOutput | undefined;
  let aiErrorReason: string | undefined;
  const aiTimeout = AbortSignal.timeout(AI_SYNTHESIS_TIMEOUT_MS);
  const aiSignal = AbortSignal.any([signal, aiTimeout]);
  const compareBot: BotConfig = {
    ...bot,
    id: 'stock-analyst',
    role: 'A 股多股横向对比研究员',
    defaultCli: 'claude',
    systemPrompt: '你只负责根据程序传入的多只 A 股公开结构化指标输出客观横向对比结论。禁止编造任何未提供的数字，严禁给出买卖操作建议或目标价。',
  };
  const basePrompt = buildStockComparePrompt(compareBot, metricsList, now);
  const invokeAi = async (extraReminder?: string): Promise<StockCompareAiOutput> => {
    const prompt = extraReminder ? `${basePrompt}\n\n${extraReminder}` : basePrompt;
    const aiResult = await runAi(compareBot, prompt, aiSignal, now, goal, {
      mode: 'structured_json',
      cli: 'claude',
      jsonSchema: stockCompareAiJsonSchema,
      settingSources: 'user',
    });
    if (aiResult.action !== 'reply') {
      throw new Error('多股对比 AI 不能派发任务');
    }
    return parseStockCompareAiOutput(aiResult.text);
  };

  try {
    try {
      ai = await invokeAi();
    } catch (firstError) {
      signal.throwIfAborted();
      if (!aiTimeout.aborted && isAiFormatError(firstError)) {
        console.warn(`[多股对比] AI 首轮输出格式异常，将重试一次 diag=${formatAiDiagnostic(firstError)}`);
        ai = await invokeAi('【格式纠正】请严格输出符合 JSON Schema 的纯 JSON 对象，各字段简明扼要，不要附加任何解释或 Markdown 包裹。');
      } else {
        throw firstError;
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    aiErrorReason = describeAiError(error, aiTimeout.aborted, 'AI 对比超时');
    console.warn(`[多股对比] AI 点评降级 reason=${aiErrorReason} diag=${formatAiDiagnostic(error)}`);
  }

  let archiveRelPath: string | undefined;
  try {
    const archiveMarkdown = renderCompareFullMarkdown(metricsList, now, ai, {
      aiErrorReason,
      includeSourceFooter: true,
    });
    const archived = await writeStockCompareArchive(reportDir, today, normalizedStocks, archiveMarkdown);
    const rel = relative(process.cwd(), archived.reportPath);
    archiveRelPath = rel && !rel.startsWith('..') ? rel : archived.reportPath;
  } catch (error) {
    console.warn(`[多股对比] 本地归档写入失败 error=${error instanceof Error ? error.message : 'unknown'}`);
  }

  const fullMarkdown = renderCompareFullMarkdown(metricsList, now, ai, {
    aiErrorReason,
    archiveRelPath,
  });
  const summary = `已完成：${normalizedStocks.map(s => `${s.name}(${s.code})`).join(' vs ')} 多股横向对比${ai ? '' : '（AI 点评已降级）'}`;

  return {
    status: 'success',
    stage1Sent: true,
    stocks: normalizedStocks,
    fullMarkdown,
    archiveRelPath,
    summary,
    degraded: !ai,
  };
}
