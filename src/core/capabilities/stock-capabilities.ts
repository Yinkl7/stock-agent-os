import {
  A_SHARE_CODE_PATTERN,
  extractStockAnalysisTargets,
  findMentionedStocksInText,
  renderCoreSectionsMarkdown,
  resolveAnalysisStock,
  runStockAnalysis,
} from '../analysis/index.js';
import { stockChoices } from '../market/stock-data.js';
import type { Stock, StockAnalysisSnapshot, StockDataClient } from '../market/types.js';
import { buildPrompt, type EvidenceItem, type MemberExecutionResult } from '../protocol.js';
import { isWatchlistReviewRequest, runWatchlistReview } from '../review/index.js';
import { formatShanghaiDate } from '../utils/date.js';
import {
  buildPayload,
  clipSummary,
  EMPTY_STOCK_STORE,
  extractValidStockCodes,
  formatBeijingTime,
  nextTempId,
  uniqueStrings,
  type MemberExecutionInput,
} from './shared.js';

const SNAPSHOT_INTENT_HINT = /基本面|估值|市盈率|市净率|财务|财报|年报|季报|中报|半年报|业绩|营收|净利润|现金流|分红|股东|主营|经营业务|公司档案|公司概况|公司情况|行情|股价|走势|资金流|主力资金|全面|综合|深度|投资价值|怎么样|值不值得|点评/u;

export async function runStockResearchCapability(
  input: MemberExecutionInput,
  materials: EvidenceItem[],
  extraGaps: readonly string[] = [],
  degradedReason?: string,
): Promise<MemberExecutionResult> {
  input.onProgress?.('股票助手正在基于已核实材料撰写研究研判…');
  const payload = buildPayload(input, materials);
  const prompt = buildPrompt(input.targetBot, false, input.bots, input.goal, [], 0, input.now, payload);
  const response = await input.runAi(input.targetBot, prompt, input.signal, input.now, input.goal);
  input.signal.throwIfAborted();
  if (response.action !== 'reply') {
    return {
      status: 'failed',
      text: '成员禁止派发任务，任务处理失败。',
      evidenceItems: [],
      gaps: uniqueStrings([...extraGaps, '股票助手返回了非法的派发动作']),
      degradedReason: 'invalid_member_action',
    };
  }
  const mergedGaps = uniqueStrings(extraGaps);
  if (degradedReason || mergedGaps.length) {
    return {
      status: 'partial',
      text: response.text,
      evidenceItems: [],
      gaps: mergedGaps,
      ...(degradedReason ? { degradedReason } : {}),
    };
  }
  return {
    status: 'success',
    text: response.text,
    evidenceItems: [],
    gaps: [],
  };
}

function hasAnySnapshotSection(snapshot: StockAnalysisSnapshot): boolean {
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

function collectSnapshotSectionGaps(snapshot: StockAnalysisSnapshot): string[] {
  const labels: Array<[string, StockAnalysisSnapshot['profile'] | StockAnalysisSnapshot['business'] | StockAnalysisSnapshot['valuation'] | StockAnalysisSnapshot['financials'] | StockAnalysisSnapshot['shareholders'] | StockAnalysisSnapshot['holderCounts'] | StockAnalysisSnapshot['fundFlows'] | StockAnalysisSnapshot['researchReports']]> = [
    ['公司基础档案', snapshot.profile],
    ['主营构成', snapshot.business],
    ['行情估值与分红', snapshot.valuation],
    ['财务指标', snapshot.financials],
    ['十大股东', snapshot.shareholders],
    ['股东户数', snapshot.holderCounts],
    ['资金流向', snapshot.fundFlows],
    ['机构盈利预测', snapshot.researchReports],
  ];
  return labels
    .filter(([, state]) => state.status === 'error')
    .map(([name, state]) => `${name}获取异常（${(state as { reason: string }).reason}）`);
}

async function resolveSingleStockForSnapshot(
  text: string,
  stockData: StockDataClient,
  signal: AbortSignal,
): Promise<{ stock: Stock } | { reason: string; message: string }> {
  const directCodes = extractValidStockCodes(text);
  let directory: Stock[] | undefined;
  if (stockData.listStocks) {
    try {
      directory = await stockData.listStocks(signal);
    } catch {
      signal.throwIfAborted();
      directory = undefined;
    }
  }
  if (!directory?.length) {
    if (directCodes.length === 1) return { stock: { code: directCodes[0]!, name: directCodes[0]! } };
    if (directCodes.length > 1) {
      return { reason: 'multiple_targets', message: `快照仅支持单只股票，请明确指定 1 只标的（识别到：${directCodes.join('、')}）。` };
    }
    return { reason: 'directory_unavailable', message: '无法获取 A 股证券目录且未提供 6 位股票代码，无法拉取个股快照。' };
  }

  const mentioned = findMentionedStocksInText(text, directory);
  if (mentioned.length === 1 && directCodes.length <= 1) return { stock: mentioned[0]! };
  if (mentioned.length > 1) {
    return {
      reason: 'multiple_targets',
      message: `快照仅支持单只股票（识别到：${mentioned.map(item => `${item.name}(${item.code})`).join('、')}）。`,
    };
  }
  const targets = extractStockAnalysisTargets(text);
  const resolved = resolveAnalysisStock(targets, directory);
  if (resolved.kind === 'resolved') return { stock: resolved.stock };
  if (resolved.kind === 'ambiguous') return { reason: 'ambiguous_stock', message: stockChoices(resolved.candidates) };
  if (resolved.kind === 'multiple') {
    return { reason: 'multiple_targets', message: `快照仅支持单只股票（识别到：${resolved.targets.join('、')}）。` };
  }
  return { reason: 'unmatched_stock', message: '未能解析出唯一的 A 股股票代码或名称。' };
}

async function fallbackSnapshotToResearch(
  input: MemberExecutionInput,
  gapMessage: string,
  failureMessage: string,
  degradedReason: string,
): Promise<MemberExecutionResult> {
  if (input.evidence.items.length > 0) {
    return runStockResearchCapability(input, input.evidence.items, [gapMessage], degradedReason);
  }
  return {
    status: 'failed',
    text: failureMessage,
    evidenceItems: [],
    gaps: [gapMessage],
    degradedReason,
  };
}

async function runStockSnapshotCapability(input: MemberExecutionInput): Promise<MemberExecutionResult> {
  if (!input.stockData.fetchStockAnalysisSnapshot) {
    return fallbackSnapshotToResearch(
      input,
      '当前数据源未接入个股快照接口，仅基于已有客观材料分析。',
      '当前数据源未接入个股分析接口且缺少其他已核实资料，暂无法形成研判。',
      'snapshot_unavailable',
    );
  }

  input.onProgress?.('股票助手正在校验标的并拉取基本面与行情快照…');
  const resolved = await resolveSingleStockForSnapshot(
    `${input.goal} ${input.taskText} ${input.evidence.items.map(item => item.code ?? '').join(' ')}`,
    input.stockData,
    input.signal,
  );
  if ('reason' in resolved) {
    return fallbackSnapshotToResearch(
      input,
      `未能唯一解析个股代码拉取快照（${resolved.message}），仅基于已有材料分析。`,
      resolved.message,
      resolved.reason,
    );
  }

  const stock = resolved.stock;
  let snapshot: StockAnalysisSnapshot;
  try {
    snapshot = await input.stockData.fetchStockAnalysisSnapshot(stock.code, stock.name, input.signal);
  } catch (error) {
    input.signal.throwIfAborted();
    return fallbackSnapshotToResearch(
      input,
      `未能获取 ${stock.code} AKTools 实时基本面与行情快照（${error instanceof Error ? error.name : 'unknown'}），仅基于已有公开材料分析。`,
      `${stock.name}（${stock.code}）基本面与行情快照获取失败且无前序已核实资料，暂无法形成研判。`,
      'snapshot_fetch_failed',
    );
  }

  if (!hasAnySnapshotSection(snapshot)) {
    return fallbackSnapshotToResearch(
      input,
      `未能获取 ${stock.code} 有效基本面或行情快照数据，仅基于已有公开材料分析。`,
      `${stock.name}（${stock.code}）基础数据为空且缺少前序资料，暂无法形成研判。`,
      'snapshot_empty',
    );
  }

  const finalStock: Stock = {
    code: snapshot.code || stock.code,
    name: snapshot.name && snapshot.name !== stock.code ? snapshot.name : stock.name,
  };
  const dateLabel = snapshot.valuation.status === 'ok' && snapshot.valuation.data.date
    ? snapshot.valuation.data.date
    : formatShanghaiDate(input.now);
  const coreMarkdown = renderCoreSectionsMarkdown(snapshot, { inWatchlist: false }).join('\n');
  const snapshotItem: EvidenceItem = {
    id: nextTempId('D', input.evidence.items, []),
    kind: 'aktools_data',
    code: finalStock.code,
    title: `${finalStock.code} ${finalStock.name} 基本面与交易快照（${dateLabel}）`,
    summary: clipSummary(coreMarkdown),
    fetchedAt: formatBeijingTime(input.now),
    sourceLabel: 'AKTools',
  };

  const sectionGaps = collectSnapshotSectionGaps(snapshot);
  const research = await runStockResearchCapability(
    input,
    [...input.evidence.items, snapshotItem],
    sectionGaps,
    sectionGaps.length ? 'snapshot_section_partial' : undefined,
  );
  if (research.status === 'failed') {
    return {
      status: 'partial',
      text: snapshotItem.summary,
      evidenceItems: [snapshotItem],
      gaps: uniqueStrings([...sectionGaps, ...research.gaps]),
      degradedReason: 'snapshot_research_failed',
      quickAddStocks: [finalStock],
    };
  }
  return {
    status: sectionGaps.length || research.status === 'partial' ? 'partial' : 'success',
    text: research.text,
    evidenceItems: [snapshotItem],
    gaps: uniqueStrings([...sectionGaps, ...research.gaps]),
    ...(sectionGaps.length ? { degradedReason: 'snapshot_section_partial' } : {}),
    quickAddStocks: [finalStock],
  };
}

async function runStockDeepAnalysisCapability(input: MemberExecutionInput): Promise<MemberExecutionResult> {
  const isOwner = Boolean(input.botOwnerOpenId && input.requesterOpenId === input.botOwnerOpenId);
  const effectiveStore = input.enforceOwner && !isOwner ? EMPTY_STOCK_STORE : input.stockStore;
  let capturedStage1: string | undefined;

  const result = await runStockAnalysis({
    bot: input.targetBot,
    goal: input.goal,
    now: input.now,
    reportDir: input.reportDir,
    stockStore: effectiveStore,
    stockData: input.stockData,
    announcementReader: input.announcementReader,
    runAi: input.runAi,
    signal: input.signal,
    announcementConcurrency: input.announcementConcurrency,
    onProgress: detail => input.onProgress?.(detail),
    onStageOneReady: async markdown => {
      capturedStage1 = markdown.replace(/\n+> ⏳[^\n]*$/u, '').trimEnd();
      input.onProgress?.('股票助手已获取个股档案与结构化数据，正在完成深度研判…');
    },
    onLiveMarkdown: () => {},
  });

  if (result.status === 'failed') {
    return fallbackSnapshotToResearch(
      input,
      `个股深度分析未能完成（${result.answer}），仅基于前序已核实材料分析。`,
      result.answer,
      'deep_analysis_failed',
    );
  }

  if (!capturedStage1) {
    const gap = '未能提取阶段一客观快照，仅保留成员研究报告。';
    return {
      status: input.evidence.items.length > 0 ? 'partial' : 'failed',
      text: result.fullMarkdown,
      evidenceItems: [],
      gaps: [gap],
      degradedReason: 'stage1_snapshot_missing',
      quickAddStocks: [result.stock],
    };
  }

  const dateLabel = formatShanghaiDate(input.now);
  const item: EvidenceItem = {
    id: nextTempId('D', input.evidence.items, []),
    kind: 'aktools_data',
    code: result.stock.code,
    title: `${result.stock.code} ${result.stock.name} 个股客观档案与数据（${dateLabel}）`,
    summary: clipSummary(capturedStage1),
    fetchedAt: formatBeijingTime(input.now),
    sourceLabel: 'AKTools',
  };

  return {
    status: 'success',
    text: result.fullMarkdown,
    evidenceItems: [item],
    gaps: [],
    quickAddStocks: [result.stock],
  };
}

async function runWatchlistReviewCapability(input: MemberExecutionInput): Promise<MemberExecutionResult> {
  if (input.enforceOwner && (!input.botOwnerOpenId || input.requesterOpenId !== input.botOwnerOpenId)) {
    return {
      status: 'failed',
      text: '你的 Open ID 尚未配置为股票负责人，无法查看个人股票清单盘后复盘。',
      evidenceItems: [],
      gaps: ['非负责人无权查询个人股票清单盘后复盘'],
      degradedReason: 'unauthorized',
    };
  }

  const result = await runWatchlistReview({
    bot: input.targetBot,
    goal: input.goal,
    now: input.now,
    stockStore: input.stockStore,
    stockData: input.stockData,
    runAi: input.runAi,
    signal: input.signal,
    onProgress: detail => input.onProgress?.(detail),
  });

  if (result.emptyWatchlist) {
    return {
      status: 'empty',
      text: result.answer,
      evidenceItems: [],
      gaps: [],
    };
  }
  if (result.status === 'failed') {
    return {
      status: 'failed',
      text: result.answer,
      evidenceItems: [],
      gaps: [result.answer],
      degradedReason: 'watchlist_review_failed',
    };
  }

  if (!result.dataText?.trim()) {
    const gap = '未能提取自选股复盘客观数据表，仅保留成员研究报告。';
    return {
      status: input.evidence.items.length > 0 ? 'partial' : 'failed',
      text: result.answer,
      evidenceItems: [],
      gaps: [gap],
      degradedReason: 'watchlist_data_missing',
    };
  }

  const item: EvidenceItem = {
    id: nextTempId('D', input.evidence.items, []),
    kind: 'aktools_data',
    title: `自选股盘后复盘客观数据（${formatShanghaiDate(input.now)}）`,
    summary: clipSummary(result.dataText),
    fetchedAt: formatBeijingTime(input.now),
    sourceLabel: 'AKTools',
  };

  if (!result.commentaryText?.trim()) {
    return {
      status: 'partial',
      text: result.answer,
      evidenceItems: [item],
      gaps: ['AI 复盘点评暂未生成，仅保留盘后客观数据。'],
      degradedReason: 'commentary_unavailable',
    };
  }

  return {
    status: 'success',
    text: result.commentaryText,
    evidenceItems: [item],
    gaps: [],
  };
}

async function resolveStockAutoCapability(
  input: MemberExecutionInput,
): Promise<'watchlist_review' | 'stock_snapshot' | 'stock_research'> {
  const combined = `${input.goal} ${input.taskText}`.trim();
  if (isWatchlistReviewRequest(combined)) {
    return 'watchlist_review';
  }
  if (!input.stockData.fetchStockAnalysisSnapshot) {
    return 'stock_research';
  }
  if (input.evidence.items.length > 0 && !SNAPSHOT_INTENT_HINT.test(input.goal)) {
    return 'stock_research';
  }

  const evidenceCodes = [...new Set(
    input.evidence.items
      .map(item => item.code)
      .filter((code): code is string => Boolean(code && A_SHARE_CODE_PATTERN.test(code))),
  )];
  const goalCodes = extractValidStockCodes(combined);
  const knownCodes = goalCodes.length ? goalCodes : evidenceCodes;
  if (knownCodes.length === 1) {
    const targetCode = knownCodes[0]!;
    const hasSnapshot = input.evidence.items.some(
      item => item.kind === 'aktools_data' && item.code === targetCode && (item.title.includes('快照') || item.title.includes('客观档案')),
    );
    return hasSnapshot ? 'stock_research' : 'stock_snapshot';
  }
  if (knownCodes.length > 1) {
    return 'stock_research';
  }

  if (input.stockData.listStocks) {
    const directory = await input.stockData.listStocks(AbortSignal.any([input.signal, AbortSignal.timeout(3_000)]))
      .catch(() => undefined);
    if (directory?.length) {
      const mentioned = findMentionedStocksInText(combined, directory);
      if (mentioned.length === 1) {
        const hasSnapshot = input.evidence.items.some(
          item => item.kind === 'aktools_data' && item.code === mentioned[0]!.code && (item.title.includes('快照') || item.title.includes('客观档案')),
        );
        return hasSnapshot ? 'stock_research' : 'stock_snapshot';
      }
      if (mentioned.length > 1) return 'stock_research';
    }
  }

  const targets = extractStockAnalysisTargets(combined);
  return targets.length === 1 ? 'stock_snapshot' : 'stock_research';
}

export async function executeStockCapability(input: MemberExecutionInput): Promise<MemberExecutionResult> {
  const resolved = input.capability === 'auto' ? await resolveStockAutoCapability(input) : input.capability;
  switch (resolved) {
    case 'stock_research':
      return runStockResearchCapability(input, input.evidence.items);
    case 'stock_snapshot':
      return runStockSnapshotCapability(input);
    case 'stock_deep_analysis':
      return runStockDeepAnalysisCapability(input);
    case 'watchlist_review':
      return runWatchlistReviewCapability(input);
    default:
      return {
        status: 'failed',
        text: `股票助手不支持能力 ${resolved}`,
        evidenceItems: [],
        gaps: [`股票助手不支持能力 ${resolved}`],
        degradedReason: 'unsupported_capability',
      };
  }
}
