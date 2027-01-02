import { resolve } from 'node:path';
import type { BotConfig, Config } from '../app/config.js';
import { buildAlertTriggeredCard, buildStockDataCard, buildStockListCard } from '../im/card.js';
import { runWatchlistAlertScan, type AlertRulesStore, type AlertStateStore } from './alerts/index.js';
import { runStockAnalysis } from './analysis/index.js';
import { runStockCompare } from './compare/index.js';
import {
  type AnnouncementReaderPort,
  answerAnnouncements,
  runWatchlistAnnouncements,
  summarizeAnnouncement,
  type AnnouncementQuery,
} from './announcements/index.js';
import { EMPTY_STOCK_STORE } from './capabilities/shared.js';
import { runDispatchLoop } from './dispatch.js';
import { queryStockData } from './market/stock-data.js';
import type { Notice, Stock, StockDataClient } from './market/types.js';
import { executeMemberCapability } from './member-capabilities.js';
import { renderEvidenceBundle } from './news.js';
import type { SearchReport } from './news.js';
import type { EvidenceBundle, RunAi, TaskExecutionResult } from './protocol.js';
import { runWatchlistReview } from './review/index.js';
import {
  recordWatchlistEventsFromNotices,
  runWatchlistStatusRefresh,
  toStockListCardEntries,
  type StockListStore,
  type StockModule,
} from './stocks/index.js';
import type { RunnableTask } from './task-router.js';
import { failureDetails, type DeliveryChannel, type TaskSession } from './task-session.js';
import { runUsDailyReport, type UsWatchlistStore } from './us-report/index.js';

export interface TaskExecutionContext {
  taskId: string;
  bot: BotConfig;
  enabledBots: ReadonlyMap<string, BotConfig>;
  config: Config;
  goal: string;
  now: number;
  requesterOpenId: string;
  botOwnerOpenId: string | undefined;
  scheduled: boolean;
  useCard: boolean;
  delivery: DeliveryChannel;
  session: TaskSession;
  stocks: StockModule;
  alertRulesStore: AlertRulesStore;
  alertStateStore: AlertStateStore;
  usWatchlistStore?: UsWatchlistStore;
  stockData: StockDataClient;
  announcementReader: AnnouncementReaderPort;
  runAi: RunAi;
  replyContext?: string;
  finish: (answer: string, candidates?: Stock[]) => Promise<void>;
  setStage: (stage: string) => void;
  onSearch: (report: SearchReport) => void;
}

async function runBoundedTask(params: {
  taskId: string;
  label: string;
  timeoutMs: number;
  timeoutMessage: string;
  errorMessage: string;
  session: TaskSession;
  finish: (answer: string, candidates?: Stock[]) => Promise<void>;
  work: (signal: AbortSignal) => Promise<{ status: 'success' | 'failed'; answer: string; candidates?: Stock[]; summary?: string }>;
}): Promise<TaskExecutionResult> {
  const { taskId, label, timeoutMs, timeoutMessage, errorMessage, session, finish, work } = params;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const signal = AbortSignal.any([session.signal, deadline.signal]);
  let outcome: TaskExecutionResult = { status: 'success' };
  let answer: string;
  let candidates: Stock[] | undefined;
  try {
    const result = await work(signal);
    answer = result.answer;
    if (result.status === 'failed') {
      outcome = { status: 'failed', summary: answer };
    } else {
      candidates = result.candidates;
      if (result.summary) {
        outcome = { status: 'success', summary: result.summary };
      }
    }
  } catch (error) {
    session.signal.throwIfAborted();
    console.error(`[任务 ${taskId}] ${label}失败 ${failureDetails(error)}`);
    answer = signal.aborted ? timeoutMessage : errorMessage;
    outcome = { status: 'failed', summary: answer };
  } finally {
    clearTimeout(timer);
  }
  await finish(answer, candidates);
  return outcome;
}

async function executeStockLookup(ctx: TaskExecutionContext): Promise<TaskExecutionResult> {
  ctx.setStage('stock_data');
  let lookupFailed = false;
  const result = await queryStockData(ctx.goal, ctx.stockData, ctx.session.signal).catch(() => {
    lookupFailed = true;
    return {
      title: '数据查询',
      text: '数据查询失败，请检查 AKTools 服务是否已启动，或稍后重试。',
      stocks: [] as Stock[],
      preferCard: false,
    };
  });
  if (!lookupFailed && ctx.delivery.sendCard) {
    const quickAddStocks = await ctx.stocks.filterQuickAddStocks(
      result.stocks,
      ctx.requesterOpenId,
      ctx.botOwnerOpenId,
      ctx.scheduled,
      ctx.session.signal,
    );
    const quickActionStocks = ctx.stocks.selectQuickActionStocks(
      result.stocks,
      ctx.requesterOpenId,
      ctx.botOwnerOpenId,
      ctx.scheduled,
    );
    if (quickAddStocks.length || quickActionStocks.length || result.preferCard) {
      const sent = await ctx.delivery.sendCard(buildStockDataCard(result.title, result.text, quickAddStocks, quickActionStocks))
        .then(() => true)
        .catch(() => false);
      if (sent) return { status: 'success' };
    }
  }
  await ctx.delivery.sendText(result.text);
  return { status: 'success' };
}

function canAccessOwnerWatchlist(ctx: TaskExecutionContext): boolean {
  return ctx.scheduled || Boolean(ctx.botOwnerOpenId && ctx.requesterOpenId === ctx.botOwnerOpenId);
}

function effectiveStockStore(ctx: TaskExecutionContext): StockListStore {
  return canAccessOwnerWatchlist(ctx) ? ctx.stocks.store : EMPTY_STOCK_STORE;
}

async function executeStockAnalysis(
  task: Extract<RunnableTask, { kind: 'stock_analysis' }>,
  ctx: TaskExecutionContext,
): Promise<TaskExecutionResult> {
  ctx.setStage('stock_analysis');
  const timeoutMs = Math.min(ctx.config.cliTimeoutMs, 270_000);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const boundedSignal = AbortSignal.any([ctx.session.signal, deadline.signal]);
  let stage1Markdown: string | undefined;
  let analysisResult: Awaited<ReturnType<typeof runStockAnalysis>> | undefined;
  let degradedError: string | undefined;

  try {
    analysisResult = await runStockAnalysis({
      bot: ctx.bot,
      goal: ctx.goal,
      now: ctx.now,
      reportDir: ctx.config.stockAnalysisDir ?? resolve('reports/stock-analysis'),
      stockStore: effectiveStockStore(ctx),
      stockData: ctx.stockData,
      announcementReader: ctx.announcementReader,
      runAi: ctx.runAi,
      signal: boundedSignal,
      announcementConcurrency: ctx.config.announcementConcurrency,
      preResolvedStock: task.preResolvedStock,
      onProgress: detail => ctx.session.setDetail(detail),
      onStageOneReady: async markdown => {
        stage1Markdown = markdown;
        await ctx.session.updateLiveMarkdown(markdown);
      },
      onLiveMarkdown: markdown => ctx.session.setLiveMarkdown(markdown),
    });
  } catch (error) {
    ctx.session.signal.throwIfAborted();
    console.error(`[任务 ${ctx.taskId}] 个股分析失败 ${failureDetails(error)}`);
    degradedError = deadline.signal.aborted
      ? '个股分析总体超时（5 分钟内收敛保护），请稍后重试。'
      : '个股分析失败，请检查 AKTools 服务或稍后重试。';
  } finally {
    clearTimeout(timer);
  }

  ctx.setStage('final_reply');
  if (degradedError !== undefined) {
    if (stage1Markdown) {
      const cleanStage1 = stage1Markdown.replace(/\n+> ⏳[^\n]*$/u, '').trimEnd();
      const degradedBody = `${cleanStage1}\n\n---\n> ⚠️ **后续公告深读或 AI 研判未能完成**（${degradedError}），以上已获取的基础数据完整保留。`;
      await ctx.session.finishInPlace(degradedBody).catch(() => {});
    } else {
      await ctx.finish(degradedError).catch(() => {});
    }
    return { status: 'failed', summary: degradedError };
  }

  if (analysisResult!.status === 'failed') {
    await ctx.finish(analysisResult!.answer);
    return { status: 'failed', summary: analysisResult!.answer };
  }

  const quickAddStocks = await ctx.stocks.filterQuickAddStocks(
    [analysisResult!.stock],
    ctx.requesterOpenId,
    ctx.botOwnerOpenId,
    ctx.scheduled,
    ctx.session.signal,
  );
  await ctx.session.finishInPlace(analysisResult!.fullMarkdown, quickAddStocks);
  return { status: 'success', summary: analysisResult!.summary };
}

async function executeStockCompare(
  task: Extract<RunnableTask, { kind: 'stock_compare' }>,
  ctx: TaskExecutionContext,
): Promise<TaskExecutionResult> {
  ctx.setStage('stock_compare');
  const timeoutMs = Math.min(ctx.config.cliTimeoutMs, 270_000);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const boundedSignal = AbortSignal.any([ctx.session.signal, deadline.signal]);
  let stage1Markdown: string | undefined;
  let compareResult: Awaited<ReturnType<typeof runStockCompare>> | undefined;
  let degradedError: string | undefined;

  try {
    compareResult = await runStockCompare({
      bot: ctx.bot,
      goal: ctx.goal,
      now: ctx.now,
      reportDir: ctx.config.stockCompareDir ?? resolve('reports/stock-compare'),
      stockStore: effectiveStockStore(ctx),
      stockData: ctx.stockData,
      runAi: ctx.runAi,
      signal: boundedSignal,
      preResolvedStocks: task.preResolvedStocks,
      onProgress: detail => ctx.session.setDetail(detail),
      onStageOneReady: async markdown => {
        stage1Markdown = markdown;
        await ctx.session.updateLiveMarkdown(markdown);
      },
      onLiveMarkdown: markdown => ctx.session.setLiveMarkdown(markdown),
    });
  } catch (error) {
    ctx.session.signal.throwIfAborted();
    console.error(`[任务 ${ctx.taskId}] 多股对比失败 ${failureDetails(error)}`);
    degradedError = deadline.signal.aborted
      ? '多股对比分析超时，请稍后重试。'
      : '多股对比分析失败，请检查 AKTools 服务或稍后重试。';
  } finally {
    clearTimeout(timer);
  }

  ctx.setStage('final_reply');
  if (degradedError !== undefined) {
    if (stage1Markdown) {
      const cleanStage1 = stage1Markdown.replace(/\n+> ⏳[^\n]*$/u, '').trimEnd();
      const degradedBody = `${cleanStage1}\n\n---\n> ⚠️ **AI 对比点评未能完成**（${degradedError}），以上量化对比表均已完整保留。`;
      await ctx.session.finishInPlace(degradedBody).catch(() => {});
    } else {
      await ctx.finish(degradedError).catch(() => {});
    }
    return { status: 'failed', summary: degradedError };
  }

  if (compareResult!.status === 'failed') {
    await ctx.finish(compareResult!.answer);
    return { status: 'failed', summary: compareResult!.answer };
  }

  const quickAddStocks = await ctx.stocks.filterQuickAddStocks(
    compareResult!.stocks,
    ctx.requesterOpenId,
    ctx.botOwnerOpenId,
    ctx.scheduled,
    ctx.session.signal,
  );
  const quickActionStocks = ctx.stocks.selectQuickActionStocks(
    compareResult!.stocks,
    ctx.requesterOpenId,
    ctx.botOwnerOpenId,
    ctx.scheduled,
  );
  await ctx.session.finishInPlace(compareResult!.fullMarkdown, quickAddStocks, quickActionStocks);
  return { status: 'success', summary: compareResult!.summary };
}

export async function executeRoutedTask(task: RunnableTask, ctx: TaskExecutionContext): Promise<TaskExecutionResult> {
  switch (task.kind) {
    case 'stock_lookup':
      return executeStockLookup(ctx);

    case 'stock_analysis':
      return executeStockAnalysis(task, ctx);

    case 'stock_compare':
      return executeStockCompare(task, ctx);

    case 'watchlist_review':
      ctx.setStage('watchlist_review');
      return runBoundedTask({
        taskId: ctx.taskId,
        label: '盘后复盘',
        timeoutMs: Math.min(ctx.config.cliTimeoutMs, 180_000),
        timeoutMessage: '盘后复盘超时，请稍后重试。',
        errorMessage: '盘后复盘失败，请检查 AKTools 服务或稍后重试。',
        session: ctx.session,
        finish: ctx.finish,
        work: signal => runWatchlistReview({
          bot: ctx.bot,
          goal: ctx.goal,
          now: ctx.now,
          reportDir: ctx.config.watchlistReviewDir ?? resolve('reports/watchlist-review'),
          stockStore: ctx.stocks.store,
          stockData: ctx.stockData,
          runAi: ctx.runAi,
          signal,
          onProgress: detail => ctx.session.setDetail(detail),
        }),
      });

    case 'us_daily_report': {
      ctx.setStage('us_daily_report');
      const reportDir = ctx.config.usReportDir ?? resolve('reports/us-daily');
      const newsCli = ctx.config.usReportCli ?? 'agy';
      return runBoundedTask({
        taskId: ctx.taskId,
        label: '美股日报',
        timeoutMs: Math.min(ctx.config.cliTimeoutMs, 300_000),
        timeoutMessage: '美股日报生成超时，请稍后重试。',
        errorMessage: newsCli === 'agy'
          ? '美股日报生成失败，请检查 agy CLI 登录状态或稍后重试。'
          : '美股日报生成失败，请检查 AKTools 服务或稍后重试。',
        session: ctx.session,
        finish: ctx.finish,
        work: signal => runUsDailyReport({
          bot: ctx.bot,
          goal: ctx.goal,
          now: ctx.now,
          reportDir,
          newsCli,
          usWatchlistStore: ctx.usWatchlistStore,
          stockData: ctx.stockData,
          runAi: ctx.runAi,
          signal,
          onProgress: detail => ctx.session.setDetail(detail),
        }),
      });
    }

    case 'stock_status_refresh': {
      ctx.setStage('stock_status_refresh');
      const timeoutMs = Math.min(ctx.config.cliTimeoutMs, 180_000);
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), timeoutMs);
      const signal = AbortSignal.any([ctx.session.signal, deadline.signal]);
      try {
        const result = await runWatchlistStatusRefresh({
          stockStore: ctx.stocks.store,
          stockData: ctx.stockData,
          now: ctx.now,
          signal,
          concurrency: ctx.config.announcementConcurrency,
          onProgress: detail => ctx.session.setDetail(detail),
        });
        ctx.session.signal.throwIfAborted();
        ctx.setStage('final_reply');
        if (result.status === 'success' && !result.emptyWatchlist) {
          await ctx.session.finishWithCard(
            buildStockListCard(toStockListCardEntries(result.stocks, ctx.now), result.summaryNotice),
            result.fallbackText,
          );
        } else {
          await ctx.finish(result.fallbackText);
        }
        return { status: result.status, summary: result.summaryNotice };
      } catch (error) {
        ctx.session.signal.throwIfAborted();
        const msg = deadline.signal.aborted
          ? '自选股状态刷新超时，请稍后重试。'
          : '自选股状态刷新失败，请检查 AKTools 服务是否已启动。';
        console.error(`[任务 ${ctx.taskId}] 状态刷新失败 ${failureDetails(error)}`);
        await ctx.finish(msg);
        return { status: 'failed', summary: msg };
      } finally {
        clearTimeout(timer);
      }
    }

    case 'watchlist_alert': {
      ctx.setStage('watchlist_alert');
      const timeoutMs = Math.min(ctx.config.cliTimeoutMs, 120_000);
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), timeoutMs);
      const signal = AbortSignal.any([ctx.session.signal, deadline.signal]);
      try {
        const result = await runWatchlistAlertScan({
          stockStore: ctx.stocks.store,
          rulesStore: ctx.alertRulesStore,
          stateStore: ctx.alertStateStore,
          stockData: ctx.stockData,
          now: ctx.now,
          scheduled: ctx.scheduled,
          signal,
          concurrency: ctx.config.announcementConcurrency,
          onProgress: detail => ctx.session.setDetail(detail),
        });
        ctx.session.signal.throwIfAborted();
        ctx.setStage('final_reply');
        if (result.status === 'triggered') {
          const quickActionStocks = ctx.stocks.selectQuickActionStocks(
            result.candidates,
            ctx.requesterOpenId,
            ctx.botOwnerOpenId,
            false,
          );
          await ctx.session.finishWithCard(
            buildAlertTriggeredCard({
              hits: result.alerts,
              checkedCount: result.checkedCount,
              source: result.source,
              noticeChecked: result.noticeChecked,
              scheduled: ctx.scheduled,
              now: ctx.now,
              quickActionStocks,
            }),
            result.fallbackText,
          );
          return { status: 'success', summary: result.summary };
        }
        if (result.status === 'failed') {
          if (!ctx.scheduled) {
            await ctx.finish(result.fallbackText);
          }
          return { status: 'failed', summary: result.summary };
        }
        if (ctx.scheduled) {
          return { status: 'skipped', summary: result.summary };
        }
        await ctx.finish(result.fallbackText);
        return { status: 'success', summary: result.summary };
      } catch (error) {
        ctx.session.signal.throwIfAborted();
        const msg = deadline.signal.aborted
          ? '自选股异动检测超时，请稍后重试。'
          : '自选股异动检测失败，请检查 AKTools 服务是否已启动。';
        console.error(`[任务 ${ctx.taskId}] 异动检测失败 ${failureDetails(error)}`);
        if (!ctx.scheduled) {
          await ctx.finish(msg);
        }
        return { status: 'failed', summary: msg };
      } finally {
        clearTimeout(timer);
      }
    }

    case 'direct_notice':
    case 'list_notice': {
      ctx.setStage('announcement');
      const resolvedNoticeStocks = new Map<string, Stock>();
      const observedNotices = new Map<string, Notice[]>();
      const direct = task.kind === 'direct_notice' ? task.query : undefined;
      const named = task.kind === 'list_notice' ? task.namedTargets : undefined;
      return runBoundedTask({
        taskId: ctx.taskId,
        label: '公告查询',
        timeoutMs: Math.min(ctx.config.cliTimeoutMs, 300_000),
        timeoutMessage: '公告查询超时，请缩小日期范围后重试。',
        errorMessage: '公告查询失败，请检查 AKTools 服务或稍后重试。',
        session: ctx.session,
        finish: ctx.finish,
        work: async signal => {
          const query = (input: AnnouncementQuery, list?: ReadonlyMap<string, string>) => answerAnnouncements(
            input,
            ctx.stockData,
            ctx.announcementReader,
            article => summarizeAnnouncement(ctx.bot, article, ctx.goal, ctx.runAi, signal),
            signal,
            detail => ctx.session.setDetail(detail),
            ctx.config.announcementConcurrency,
            list,
            direct ? stock => { resolvedNoticeStocks.set(stock.code, stock); } : undefined,
            (code, notices) => {
              const existing = observedNotices.get(code) ?? [];
              observedNotices.set(code, [...existing, ...notices]);
            },
          );
          const answer = direct
            ? await query(direct)
            : await runWatchlistAnnouncements(ctx.goal, ctx.stocks.store, query, named);
          if (canAccessOwnerWatchlist(ctx)) {
            await recordWatchlistEventsFromNotices(ctx.stocks.store, observedNotices, ctx.now);
          }
          return {
            status: 'success',
            answer,
            candidates: direct ? [...resolvedNoticeStocks.values()] : undefined,
          };
        },
      });
    }

    case 'dispatch': {
      const timeoutMs = Math.min(ctx.config.cliTimeoutMs, 300_000);
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), timeoutMs);
      const boundedSignal = AbortSignal.any([ctx.session.signal, deadline.signal]);
      const collectedCandidates = new Map<string, Stock>();
      let latestEvidence: EvidenceBundle | undefined;
      let latestSearch = false;
      let delivered = false;
      let currentStage = 'ceo_cli';

      const finishIdempotent = async (answer: string) => {
        if (delivered) return;
        delivered = true;
        const candidates = collectedCandidates.size ? [...collectedCandidates.values()] : undefined;
        return ctx.finish(answer, candidates);
      };

      try {
        return await runDispatchLoop({
          taskId: ctx.taskId,
          bot: ctx.bot,
          leader: ctx.bot.id === ctx.config.teamLeader,
          bots: ctx.config.bots,
          enabledBots: ctx.enabledBots,
          maxDispatches: ctx.config.maxDispatches,
          goal: ctx.goal,
          now: ctx.now,
          signal: boundedSignal,
          useCard: ctx.useCard,
          runAi: ctx.runAi,
          finish: finishIdempotent,
          updateProgress: progress => ctx.session.updateProgress(progress),
          sendText: text => ctx.delivery.sendText(text),
          setStage: nextStage => {
            currentStage = nextStage;
            ctx.setStage(nextStage);
          },
          onSearch: report => {
            latestSearch = true;
            ctx.onSearch(report);
          },
          requesterOpenId: ctx.requesterOpenId,
          botOwnerOpenId: ctx.botOwnerOpenId,
          enforceOwner: !ctx.scheduled,
          ...(ctx.replyContext ? { quotedMessage: ctx.replyContext } : {}),
          executeMember: call => executeMemberCapability({
            ...call,
            bots: ctx.config.bots,
            stockData: ctx.stockData,
            announcementReader: ctx.announcementReader,
            stockStore: ctx.stocks.store,
            runAi: ctx.runAi,
            reportDir: ctx.config.stockAnalysisDir ?? resolve('reports/stock-analysis'),
            announcementConcurrency: ctx.config.announcementConcurrency ?? 2,
          }),
          onEvidence: bundle => {
            latestEvidence = bundle;
          },
          onCandidates: stocks => {
            for (const stock of stocks) {
              if (stock.code && !collectedCandidates.has(stock.code)) {
                collectedCandidates.set(stock.code, stock);
              }
            }
          },
        });
      } catch (error) {
        ctx.session.signal.throwIfAborted();
        if (delivered) {
          return { status: 'failed', summary: '协作任务异常（已交付结果）' };
        }
        if (deadline.signal.aborted) {
          console.error(`[任务 ${ctx.taskId}] 协作任务超时 stage=${currentStage} ${failureDetails(error)}`);
          const timeoutBody = latestEvidence?.items.length
            ? `${renderEvidenceBundle(latestEvidence)}\n\n> ⚠️ 团队协作总体超时（5 分钟收敛保护），以上保留已核实的客观事实与数据来源，尚未完成全部联合研判。`
            : '团队协作总体超时（5 分钟收敛保护），请缩小问题范围后重试。';
          await finishIdempotent(timeoutBody).catch(finishError => {
            console.error(`[任务 ${ctx.taskId}] 超时兜底回复发送失败 ${failureDetails(finishError)}`);
          });
          return { status: 'failed', summary: '协作任务超时' };
        }
        const hasStructuredEvidence = Boolean(latestEvidence?.items.some(item => item.kind !== 'web_search'));
        if (latestEvidence?.items.length && (!latestSearch || hasStructuredEvidence)) {
          console.error(`[任务 ${ctx.taskId}] 协作下游失败 stage=${currentStage} ${failureDetails(error)}`);
          const degradedBody = `${renderEvidenceBundle(latestEvidence)}\n\n> ⚠️ 后续成员分析或汇总未能完成，以上保留已核实的客观事实与数据来源。`;
          await finishIdempotent(degradedBody).catch(finishError => {
            console.error(`[任务 ${ctx.taskId}] 降级保留证据回复发送失败 ${failureDetails(finishError)}`);
          });
          return { status: 'failed', summary: '后续分析未能完成' };
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }
  }
}
