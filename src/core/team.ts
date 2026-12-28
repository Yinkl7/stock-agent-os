import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { BotConfig, Config } from '../app/config.js';
import { buildAnswerContinuationCard, buildStockDataCard, splitMarkdownAnswer, type CardJson } from '../im/card.js';
import type { CardAction, CardActionResponse, DownloadedResource, FetchedMessage, ReceiveIdType } from '../im/feishu.js';
import type { IncomingMessage } from '../im/messages.js';
import {
  AnnouncementReader,
  answerAnnouncements,
  runWatchlistAnnouncements,
  summarizeAnnouncement,
  type AnnouncementQuery,
} from './announcements/index.js';
import { runDispatchLoop } from './dispatch.js';
import { AkTools } from './market/aktools.js';
import { announcementOptions, isStockDataRequest, parseStockDataRequest, queryStockData } from './market/stock-data.js';
import type { Stock, StockDataClient } from './market/types.js';
import { renderNews, type SearchReport } from './news.js';
import type { RunAi, TaskExecutionResult } from './protocol.js';
import {
  A_SHARE_CODE_PATTERN,
  extractStockAnalysisTargets,
  findMentionedStocksInText,
  hasNaturalStockAnalysisIntent,
  isStockAnalysisCommand,
  resolveAnalysisStock,
  runStockAnalysis,
} from './analysis/index.js';
import { isWatchlistReviewCommand, isWatchlistReviewRequest, runWatchlistReview } from './review/index.js';
import { isUsDailyReportCommand, isUsDailyReportRequest, runUsDailyReport } from './us-report/index.js';
import { handleHelpCardAction, handleHelpCommand, parseHelpTopic } from './help.js';
import { handleScheduleCardAction, handleScheduleCommand } from './schedule/handler.js';
import { ScheduleRunner } from './schedule/runner.js';
import { ScheduleStore, type ScheduleItem } from './schedule/store.js';
import { StockModule } from './stocks/index.js';
import { failureDetails, TaskSessionManager, type DeliveryChannel } from './task-session.js';

export type { RunAi } from './protocol.js';

export type Reply = (botId: string, messageId: string, text: string) => Promise<void>;

export interface CardPorts {
  replyCard(botId: string, messageId: string, card: CardJson): Promise<string>;
  updateCard(botId: string, cardMessageId: string, card: CardJson): Promise<void>;
}

export interface ProactiveMessagePorts {
  sendText?(botId: string, receiveIdType: ReceiveIdType, receiveId: string, text: string): Promise<void>;
  sendCard?(botId: string, receiveIdType: ReceiveIdType, receiveId: string, card: CardJson): Promise<string>;
}

export interface MediaResourcePorts {
  getMessage?(botId: string, messageId: string): Promise<FetchedMessage | undefined>;
  downloadResource?(botId: string, messageId: string, fileKey: string, type: 'image' | 'file', maxBytes?: number): Promise<DownloadedResource>;
}

export type TaskCardPorts = CardPorts & ProactiveMessagePorts & MediaResourcePorts;

export class Team {
  private readonly seen = new Map<string, number>();
  private active = 0;
  private readonly sessions = new TaskSessionManager();
  private readonly bots: Map<string, BotConfig>;
  private readonly stocks: StockModule;
  private readonly scheduleStore: ScheduleStore;
  private readonly scheduler: ScheduleRunner;
  private readonly stockData: StockDataClient;
  private readonly announcementReader: AnnouncementReader;

  constructor(
    private readonly config: Config,
    private readonly runAi: RunAi,
    private readonly reply: Reply,
    private readonly cards?: TaskCardPorts,
    stockData?: StockDataClient,
    announcementReader?: AnnouncementReader,
  ) {
    this.bots = new Map(config.bots.filter(bot => bot.enabled).map(bot => [bot.id, bot]));
    this.stockData = stockData ?? new AkTools();
    this.stocks = new StockModule(config.stockListPath ?? resolve('config/stocks/owner.json'), this.stockData);
    this.scheduleStore = new ScheduleStore(config.schedulePath ?? resolve('config/schedules/owner.json'));
    this.scheduler = new ScheduleRunner(this.scheduleStore, item => this.executeScheduledTask(item));
    this.announcementReader = announcementReader ?? new AnnouncementReader();
  }

  async startScheduler(): Promise<void> {
    await this.scheduler.start();
  }

  stopScheduler(): void {
    this.scheduler.stop();
  }

  async handle(botId: string, message: IncomingMessage): Promise<void> {
    const bot = this.bots.get(botId);
    if (!bot) return;
    const key = `${botId}:${message.messageId}`;
    const now = Date.now();
    for (const [entry, at] of this.seen) { if (now - at > 3600000) this.seen.delete(entry); }
    if (this.seen.has(key)) return;
    this.seen.set(key, now);
    if (this.seen.size > 10000) this.seen.delete(this.seen.keys().next().value!);

    const botOwnerOpenId = this.ownerOpenIdFor(botId);
    if (message.chatType === 'p2p') {
      if (!botOwnerOpenId) {
        await this.reply(botId, message.messageId, '负责人尚未配置 OWNER_OPEN_ID，暂不支持单聊。');
        return;
      }
      if (message.senderOpenId !== botOwnerOpenId) {
        await this.reply(botId, message.messageId, '你的 Open ID 尚未配置为股票负责人，暂不支持单聊。');
        return;
      }
    }

    const replyCard = this.cards ? (card: CardJson) => this.cards!.replyCard(botId, message.messageId, card) : undefined;
    if (botId === 'news-assistant') {
      const handledMedia = await this.stocks.tryHandleMediaOrQuote({
        bot,
        message,
        ownerOpenId: botOwnerOpenId,
        runAi: this.runAi,
        respond: text => this.reply(botId, message.messageId, text),
        replyCard,
        getMessage: this.cards?.getMessage ? messageId => this.cards!.getMessage!(botId, messageId) : undefined,
        downloadResource: this.cards?.downloadResource
          ? (messageId, fileKey, type, maxBytes) => this.cards!.downloadResource!(botId, messageId, fileKey, type, maxBytes)
          : undefined,
        acquireSlot: () => this.acquireSlot(),
        ocrTimeoutMs: Math.min(this.config.cliTimeoutMs, 120_000),
      });
      if (handledMedia) return;
    }

    if (!message.text) {
      await this.reply(botId, message.messageId, message.chatType === 'p2p' ? '请输入你的问题或任务。' : '请在 @ 后输入你的问题或任务。');
      return;
    }
    if (message.text.length > 12000) {
      await this.reply(botId, message.messageId, '问题过长，请控制在 12000 个字符以内。');
      return;
    }
    const helpTopic = parseHelpTopic(message.text);
    if (helpTopic) {
      await handleHelpCommand({
        bot,
        topic: helpTopic,
        showQuickButtons: Boolean(botOwnerOpenId && message.senderOpenId === botOwnerOpenId),
        respond: text => this.reply(botId, message.messageId, text),
        replyCard,
      });
      return;
    }
    if (message.text.startsWith('/定时')) {
      await handleScheduleCommand({
        botId,
        message,
        ownerOpenId: botOwnerOpenId,
        bots: this.bots,
        store: this.scheduleStore,
        runner: this.scheduler,
        respond: text => this.reply(botId, message.messageId, text),
        replyCard,
      });
      return;
    }
    if (botId !== 'stock-assistant' && isWatchlistReviewCommand(message.text)) {
      await this.reply(
        botId,
        message.messageId,
        '自选股盘后复盘由股票助手负责，请直接向股票助手发送 `/复盘`（或“复盘”），也可使用 `/定时添加 工作日 15:30 复盘`。',
      );
      return;
    }
    if (botId !== 'news-assistant' && isUsDailyReportCommand(message.text)) {
      await this.reply(
        botId,
        message.messageId,
        '美股每日简报由资讯助手负责，请直接向资讯助手发送 `/美股日报`，也可使用 `/定时添加 美东 工作日 20:00 私聊 美股日报`。',
      );
      return;
    }
    if (botId !== 'stock-assistant' && isStockAnalysisCommand(message.text)) {
      await this.reply(
        botId,
        message.messageId,
        '个股深度分析由股票助手负责，请直接向股票助手发送 `/分析 600519` 或 `/分析 贵州茅台`。',
      );
      return;
    }
    if (botId === 'news-assistant') {
      const handledText = await this.stocks.tryHandleText({
        message,
        ownerOpenId: botOwnerOpenId,
        respond: text => this.reply('news-assistant', message.messageId, text),
        replyCard,
      });
      if (handledText) return;
    }

    const delivery: DeliveryChannel = {
      sendText: text => this.reply(botId, message.messageId, text),
      ...(this.cards ? {
        sendCard: card => this.cards!.replyCard(botId, message.messageId, card),
        sendContinuationCard: card => this.cards!.replyCard(botId, message.messageId, card),
        updateCard: (cardMessageId, card) => this.cards!.updateCard(botId, cardMessageId, card),
      } : {}),
    };
    await this.runTask({
      bot,
      goal: message.text,
      requesterOpenId: message.senderOpenId,
      cardTitle: bot.id,
      scheduled: false,
      now,
      delivery,
      enforceOwnerForListNotice: true,
    });
  }

  private async executeScheduledTask(item: ScheduleItem): Promise<TaskExecutionResult> {
    const bot = this.bots.get(item.botId);
    if (!bot) {
      console.warn(`[定时任务] 跳过 ${item.id}：机器人 ${item.botId} 未启用`);
      return { status: 'failed', summary: `机器人 ${item.botId} 未启用` };
    }
    if (!this.cards?.sendText && !this.cards?.sendCard) {
      console.warn(`[定时任务] 无法推送 ${item.id}：未配置主动发送接口`);
      return { status: 'failed', summary: '未配置主动发送接口' };
    }
    const deliveryTargetId = item.target.type === 'open_id'
      ? (this.ownerOpenIdFor(item.botId) ?? item.target.id)
      : item.target.id;
    const delivery: DeliveryChannel = {
      sendText: async text => {
        if (this.cards?.sendText) {
          await this.cards.sendText(item.botId, item.target.type, deliveryTargetId, text);
        } else if (this.cards?.sendCard) {
          const parts = splitMarkdownAnswer(text);
          for (const [index, part] of parts.entries()) {
            await this.cards.sendCard(
              item.botId,
              item.target.type,
              deliveryTargetId,
              buildAnswerContinuationCard(`定时 · ${item.name}`, index + 1, parts.length, part),
            );
          }
        }
      },
      ...(this.cards?.sendCard ? {
        sendCard: card => this.cards!.sendCard!(item.botId, item.target.type, deliveryTargetId, card),
        sendContinuationCard: card => this.cards!.sendCard!(item.botId, item.target.type, deliveryTargetId, card),
      } : {}),
      ...(this.cards ? {
        updateCard: (cardMessageId, card) => this.cards!.updateCard(item.botId, cardMessageId, card),
      } : {}),
    };
    const goal = item.taskType === 'list_announcements'
      ? '查清单里的公告'
      : item.taskType === 'watchlist_review'
        ? '盘后复盘'
        : item.taskType === 'us_daily_report'
          ? '美股日报'
          : item.prompt!;
    return this.runTask({
      bot,
      goal,
      requesterOpenId: this.ownerOpenIdFor(item.botId) ?? '',
      cardTitle: `定时 · ${item.name} (${bot.id})`,
      scheduled: true,
      now: Date.now(),
      delivery,
      enforceOwnerForListNotice: false,
      forceListNotice: item.taskType === 'list_announcements',
      forceWatchlistReview: item.taskType === 'watchlist_review',
      forceUsDailyReport: item.taskType === 'us_daily_report',
      scheduleName: item.name,
    });
  }

  private async runTask(params: {
    bot: BotConfig;
    goal: string;
    requesterOpenId: string;
    cardTitle: string;
    scheduled: boolean;
    now: number;
    delivery: DeliveryChannel;
    enforceOwnerForListNotice: boolean;
    forceListNotice?: boolean;
    forceWatchlistReview?: boolean;
    forceUsDailyReport?: boolean;
    scheduleName?: string;
  }): Promise<TaskExecutionResult> {
    const {
      bot,
      goal,
      requesterOpenId,
      cardTitle,
      scheduled,
      now,
      delivery,
      enforceOwnerForListNotice,
      forceListNotice = false,
      forceWatchlistReview = false,
      forceUsDailyReport = false,
      scheduleName,
    } = params;
    const botId = bot.id;
    const botOwnerOpenId = this.ownerOpenIdFor(botId);
    const dataQuery = parseStockDataRequest(goal);
    const news = botId === 'news-assistant';
    const usDailyReport = forceUsDailyReport || (news && isUsDailyReportRequest(goal));
    const stockLookup = !forceListNotice && !usDailyReport && news && dataQuery && dataQuery.kind !== 'notices';
    const directNotice = !forceListNotice && !usDailyReport && news && dataQuery?.kind === 'notices' &&
      (!botOwnerOpenId || !/清单|列表/.test(goal)) ? dataQuery : undefined;
    const listNotice = forceListNotice || (!usDailyReport && news && !stockLookup && !directNotice && /公告/.test(goal) && !!botOwnerOpenId);
    const watchlistReview = forceWatchlistReview || (botId === 'stock-assistant' && !listNotice && !usDailyReport && isWatchlistReviewRequest(goal));

    let stockAnalysis = false;
    let preResolvedAnalysisStock: Stock | undefined;
    if (botId === 'stock-assistant' && !listNotice && !usDailyReport && !watchlistReview) {
      if (isStockAnalysisCommand(goal)) {
        stockAnalysis = true;
      } else if (hasNaturalStockAnalysisIntent(goal)) {
        const validSixDigitCodes = [...new Set(
          [...goal.matchAll(/(?<!\d)\d{6}(?!\d)/g)]
            .map(match => match[0])
            .filter(code => A_SHARE_CODE_PATTERN.test(code)),
        )];
        const directory = this.stockData.listStocks
          ? await this.stockData.listStocks(AbortSignal.timeout(3_000)).catch(() => undefined)
          : undefined;
        if (directory?.length) {
          const mentioned = findMentionedStocksInText(goal, directory);
          if (mentioned.length === 1) {
            stockAnalysis = true;
            if (validSixDigitCodes.length <= 1) preResolvedAnalysisStock = mentioned[0];
          } else if (mentioned.length > 1) {
            stockAnalysis = true;
          } else {
            const targets = extractStockAnalysisTargets(goal);
            const matchedTargets = targets.filter(target => {
              const res = resolveAnalysisStock([target], directory);
              return res.kind === 'resolved' || res.kind === 'ambiguous';
            });
            if (matchedTargets.length > 0) {
              stockAnalysis = true;
              if (targets.length === 1) {
                const resolved = resolveAnalysisStock(targets, directory);
                if (resolved.kind === 'resolved') preResolvedAnalysisStock = resolved.stock;
              }
            }
          }
        } else if (validSixDigitCodes.length > 0) {
          stockAnalysis = true;
        }
      }
    }

    if (news && !usDailyReport && !dataQuery && !listNotice && goal.includes('公告') && isStockDataRequest(goal)) {
      const hint = announcementOptions(goal) ? '请提供股票代码或名称后再查询公告。' : '请检查公告日期或条数。';
      await delivery.sendText(hint).catch(() => {});
      return { status: 'failed', summary: hint };
    }
    if (enforceOwnerForListNotice && listNotice && requesterOpenId !== botOwnerOpenId) {
      await delivery.sendText('你的 Open ID 尚未配置为股票负责人，无法查询个人股票清单。');
      return { status: 'failed', summary: '无权限' };
    }
    if (enforceOwnerForListNotice && watchlistReview && (!botOwnerOpenId || requesterOpenId !== botOwnerOpenId)) {
      await delivery.sendText('你的 Open ID 尚未配置为股票负责人，无法查看个人股票清单盘后复盘。');
      return { status: 'failed', summary: '无权限' };
    }
    if (enforceOwnerForListNotice && usDailyReport && (!botOwnerOpenId || requesterOpenId !== botOwnerOpenId)) {
      await delivery.sendText('你的 Open ID 尚未配置为股票负责人，无法生成或推送美股日报。');
      return { status: 'failed', summary: '无权限' };
    }

    const notice = !!directNotice || listNotice;
    const releaseSlot = this.acquireSlot();
    if (!releaseSlot) {
      const busyText = scheduled
        ? `定时任务「${scheduleName ?? cardTitle}」已跳过：当前已有 4 个任务正在执行。`
        : '当前已有 4 个任务正在执行，请稍后重新发送。';
      await delivery.sendText(busyText).catch(() => {});
      return { status: 'skipped', summary: '达到并发上限' };
    }

    const taskId = randomUUID().slice(0, 8);
    const useCard = !stockLookup
      && delivery.sendCard !== undefined
      && delivery.updateCard !== undefined
      && (scheduled || bot.defaultCli === 'claude');
    const session = this.sessions.create({
      taskId,
      botId,
      cardTitle,
      requesterOpenId,
      initialDetail: watchlistReview
        ? '正在汇总自选股盘后行情与资金流，稍后将生成复盘日报。'
        : usDailyReport
          ? '正在拉取美股指数、11 大板块与重点科技股行情，稍后将归档并推送简报。'
          : stockAnalysis
            ? '正在拉取公司档案、主营业务、估值财务、十大股东与最近公告目录...'
            : notice
              ? '正在查询公告，稍后将核对官方原文并生成摘要。'
              : '正在处理',
      useCard,
      fallbackOnCardError: notice || watchlistReview || usDailyReport || stockAnalysis || scheduled,
      progressIntervalMs: 1_000,
      delivery,
    });

    let search: SearchReport | undefined;
    let stage = 'acknowledgement';
    const finish = async (answer: string, candidates?: Stock[]) => {
      session.signal.throwIfAborted();
      stage = 'final_reply';
      const quickAddStocks = candidates
        ? await this.stocks.filterQuickAddStocks(candidates, requesterOpenId, botOwnerOpenId, scheduled, session.signal)
        : undefined;
      return session.finish(answer, quickAddStocks);
    };
    const incomplete = (reason: string) => finish(search ? renderNews(search) + '\n\n' + reason : reason);

    try {
      console.info(`[任务 ${taskId}] 开始 bot=${botId}${scheduled ? ` scheduled=${scheduleName}` : ''}`);
      if (stockLookup) {
        stage = 'stock_data';
        let lookupFailed = false;
        const result = await queryStockData(goal, this.stockData, session.signal).catch(() => {
          lookupFailed = true;
          return {
            title: '数据查询',
            text: '数据查询失败，请检查 AKTools 服务是否已启动，或稍后重试。',
            stocks: [] as Stock[],
          };
        });
        if (!lookupFailed && delivery.sendCard) {
          const quickAddStocks = await this.stocks.filterQuickAddStocks(
            result.stocks,
            requesterOpenId,
            botOwnerOpenId,
            scheduled,
            session.signal,
          );
          if (quickAddStocks.length) {
            const sent = await delivery.sendCard(buildStockDataCard(result.title, result.text, quickAddStocks))
              .then(() => true)
              .catch(() => false);
            if (sent) return { status: 'success' };
          }
        }
        await delivery.sendText(result.text);
        return { status: 'success' };
      }

      if (useCard) {
        await session.startProgressCard();
      } else if (!notice && !watchlistReview && !usDailyReport && !stockAnalysis) {
        await delivery.sendText(`已收到，正在处理。任务编号 ${taskId}`);
      }

      if (stockAnalysis) {
        stage = 'stock_analysis';
        const timeoutMs = Math.min(this.config.cliTimeoutMs, 270_000);
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), timeoutMs);
        const boundedSignal = AbortSignal.any([session.signal, deadline.signal]);
        let stage1Markdown: string | undefined;
        try {
          const analysisResult = await runStockAnalysis({
            bot,
            goal,
            now,
            reportDir: this.config.stockAnalysisDir ?? resolve('reports/stock-analysis'),
            stockStore: this.stocks.store,
            stockData: this.stockData,
            announcementReader: this.announcementReader,
            runAi: this.runAi,
            signal: boundedSignal,
            announcementConcurrency: this.config.announcementConcurrency,
            preResolvedStock: preResolvedAnalysisStock,
            onProgress: detail => session.setDetail(detail),
            onStageOneReady: async markdown => {
              stage1Markdown = markdown;
              await session.updateLiveMarkdown(markdown);
            },
            onLiveMarkdown: markdown => session.setLiveMarkdown(markdown),
          });
          if (analysisResult.status === 'failed') {
            await finish(analysisResult.answer);
            return { status: 'failed', summary: analysisResult.answer };
          }
          const quickAddStocks = await this.stocks.filterQuickAddStocks(
            [analysisResult.stock],
            requesterOpenId,
            botOwnerOpenId,
            scheduled,
            session.signal,
          );
          await session.finishInPlace(analysisResult.fullMarkdown, quickAddStocks);
          return { status: 'success', summary: analysisResult.summary };
        } catch (error) {
          session.signal.throwIfAborted();
          console.error(`[任务 ${taskId}] 个股分析失败 ${failureDetails(error)}`);
          const errMsg = deadline.signal.aborted
            ? '个股分析总体超时（5 分钟内收敛保护），请稍后重试。'
            : '个股分析失败，请检查 AKTools 服务或稍后重试。';
          if (stage1Markdown) {
            const cleanStage1 = stage1Markdown.replace(/\n+> ⏳[^\n]*$/u, '').trimEnd();
            const degradedBody = `${cleanStage1}\n\n---\n> ⚠️ **后续公告深读或 AI 研判未能完成**（${errMsg}），以上已获取的基础数据完整保留。`;
            await session.finishInPlace(degradedBody).catch(() => {});
          } else {
            await finish(errMsg).catch(() => {});
          }
          return { status: 'failed', summary: errMsg };
        } finally {
          clearTimeout(timer);
        }
      }

      if (watchlistReview) {
        stage = 'watchlist_review';
        return await this.runBoundedTask({
          taskId,
          label: '盘后复盘',
          timeoutMs: Math.min(this.config.cliTimeoutMs, 180_000),
          timeoutMessage: '盘后复盘超时，请稍后重试。',
          errorMessage: '盘后复盘失败，请检查 AKTools 服务或稍后重试。',
          session,
          finish,
          work: signal => runWatchlistReview({
            bot,
            goal,
            now,
            stockStore: this.stocks.store,
            stockData: this.stockData,
            runAi: this.runAi,
            signal,
            onProgress: detail => session.setDetail(detail),
          }),
        });
      }

      if (usDailyReport) {
        stage = 'us_daily_report';
        const reportDir = this.config.usReportDir ?? resolve('reports/us-daily');
        return await this.runBoundedTask({
          taskId,
          label: '美股日报',
          timeoutMs: Math.min(this.config.cliTimeoutMs, 300_000),
          timeoutMessage: '美股日报生成超时，请稍后重试。',
          errorMessage: '美股日报生成失败，请检查 AKTools 服务或稍后重试。',
          session,
          finish,
          work: signal => runUsDailyReport({
            bot,
            goal,
            now,
            reportDir,
            newsCli: this.config.usReportCli ?? 'agy',
            stockData: this.stockData,
            runAi: this.runAi,
            signal,
            onProgress: detail => session.setDetail(detail),
          }),
        });
      }

      if (notice) {
        stage = 'announcement';
        const resolvedNoticeStocks = new Map<string, Stock>();
        return await this.runBoundedTask({
          taskId,
          label: '公告查询',
          timeoutMs: Math.min(this.config.cliTimeoutMs, 300_000),
          timeoutMessage: '公告查询超时，请缩小日期范围后重试。',
          errorMessage: '公告查询失败，请检查 AKTools 服务或稍后重试。',
          session,
          finish,
          work: async signal => {
            const query = (input: AnnouncementQuery, list?: ReadonlyMap<string, string>) => answerAnnouncements(
              input,
              this.stockData,
              this.announcementReader,
              article => summarizeAnnouncement(bot, article, goal, this.runAi, signal),
              signal,
              detail => session.setDetail(detail),
              this.config.announcementConcurrency,
              list,
              directNotice ? stock => { resolvedNoticeStocks.set(stock.code, stock); } : undefined,
            );
            const answer = directNotice
              ? await query(directNotice)
              : await runWatchlistAnnouncements(goal, this.stocks.store, query, dataQuery?.kind === 'notices' ? dataQuery.targets : undefined);
            return {
              status: 'success',
              answer,
              candidates: directNotice ? [...resolvedNoticeStocks.values()] : undefined,
            };
          },
        });
      }

      return await runDispatchLoop({
        taskId,
        bot,
        leader: botId === this.config.teamLeader,
        bots: this.config.bots,
        enabledBots: this.bots,
        maxDispatches: this.config.maxDispatches,
        goal,
        now,
        signal: session.signal,
        useCard,
        runAi: this.runAi,
        finish: answer => finish(answer),
        updateProgress: progress => session.updateProgress(progress),
        sendText: text => delivery.sendText(text),
        setStage: nextStage => { stage = nextStage; },
        onSearch: report => { search = report; },
      });
    } catch (error) {
      if (session.signal.aborted) {
        await session.markCancelled();
        return { status: 'cancelled', summary: '任务已终止' };
      }
      console.error(`[任务 ${taskId}] 处理失败 bot=${botId} stage=${stage} ${failureDetails(error)}`);
      if (stage === 'news_cli' || (botId === 'news-assistant' && stage === 'member_cli')) {
        const msg = error instanceof Error && error.message === 'AI 调用超时' ? '检索超时，请稍后重试。' : '检索失败，请检查 Claude 检索配置或稍后重试。';
        await finish(msg).catch(() => {});
        return { status: 'failed', summary: msg };
      }
      if (search && (stage === 'member_cli' || stage === 'ceo_cli' || stage === 'action_validation')) {
        const msg = stage === 'ceo_cli' ? '汇总失败，请稍后重试。' : '股票分析失败，请稍后重试。';
        await incomplete(msg).catch(() => {});
        return { status: 'failed', summary: msg };
      }
      const detail = scheduled
        ? '任务处理失败。请检查本地 CLI 登录状态、CLI 版本、调用超时和飞书权限后重试。'
        : `任务 ${taskId} 处理失败。请检查本地 CLI 登录状态、CLI 版本、调用超时和飞书权限后重试。`;
      await session.fail(detail, '任务处理失败。请检查本地 CLI 登录状态、CLI 版本、调用超时和飞书权限后重试。');
      return { status: 'failed', summary: detail };
    } finally {
      session.dispose();
      releaseSlot();
      console.info(`[任务 ${taskId}] 结束 bot=${botId}`);
    }
  }

  private async runBoundedTask(params: {
    taskId: string;
    label: string;
    timeoutMs: number;
    timeoutMessage: string;
    errorMessage: string;
    session: ReturnType<TaskSessionManager['create']>;
    finish: (answer: string, candidates?: Stock[]) => Promise<void>;
    work: (signal: AbortSignal) => Promise<{ status: 'success' | 'failed'; answer: string; candidates?: Stock[] }>;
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

  async handleCardAction(botId: string, action: CardAction): Promise<CardActionResponse | undefined> {
    const ownerOpenId = this.ownerOpenIdFor(botId);
    const helpResponse = await handleHelpCardAction({
      action,
      ownerOpenId,
      stocks: this.stocks.store,
      scheduleStore: this.scheduleStore,
      scheduler: this.scheduler,
    });
    if (helpResponse) return helpResponse;

    const scheduleResponse = await handleScheduleCardAction(action, ownerOpenId, this.scheduleStore, this.scheduler);
    if (scheduleResponse) return scheduleResponse;

    const stockResponse = await this.stocks.handleCardAction(action, ownerOpenId);
    if (stockResponse) return stockResponse;

    return this.sessions.handleCancelAction(botId, action);
  }

  private ownerOpenIdFor(botId: string): string | undefined {
    return this.bots.get(botId)?.ownerOpenId ?? this.config.ownerOpenId;
  }

  private acquireSlot(): (() => void) | undefined {
    if (this.active >= 4) return undefined;
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
    };
  }
}
