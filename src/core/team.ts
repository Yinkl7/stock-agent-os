import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { BotConfig, Config } from '../app/config.js';
import { buildAnswerContinuationCard, splitMarkdownAnswer, type CardJson } from '../im/card.js';
import type { CardAction, CardActionResponse, DownloadedResource, FetchedMessage, ReceiveIdType } from '../im/feishu.js';
import { extractFetchedMessageText, type IncomingMessage } from '../im/messages.js';
import {
  AlertRulesStore,
  AlertStateStore,
  handleAlertCardAction,
  handleAlertCommand,
  isAlertCommand,
  isAlertScanCommand,
} from './alerts/index.js';
import {
  AnnouncementReader,
  closePdfWorkerPool,
  type AnnouncementQuery,
  type AnnouncementReaderPort,
} from './announcements/index.js';
import { handleHelpCardAction, handleHelpCommand, parseHelpTopic } from './help.js';
import { AkTools } from './market/aktools.js';
import type { Stock, StockDataClient } from './market/types.js';
import { renderNews, type SearchReport } from './news.js';
import {
  collectSystemStatus,
  handleSystemStatusCardAction,
  handleSystemStatusCommand,
  isSystemStatusCommand,
} from './ops/index.js';
import type { RunAi, TaskExecutionResult } from './protocol.js';
import {
  handleReportCardAction,
  handleReportCommand,
  isReportCommand,
  type ReportDirs,
} from './reports/index.js';
import { handleScheduleCardAction, handleScheduleCommand } from './schedule/handler.js';
import { ScheduleRunner } from './schedule/runner.js';
import { ScheduleStore, type ScheduleItem } from './schedule/store.js';
import { StockModule } from './stocks/index.js';
import { executeRoutedTask } from './task-executors.js';
import {
  crossBotCommandRedirect,
  resolveLeaderSlashForward,
  resolveScheduledTaskInput,
  resolveTaskRoute,
  taskPresentation,
  type ForcedTaskKind,
} from './task-router.js';
import { failureDetails, TaskSessionManager, type DeliveryChannel } from './task-session.js';
import { handleUsWatchlistCommand, isUsWatchlistCommand, UsWatchlistStore } from './us-report/index.js';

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
  downloadResource?(botId: string, messageId: string, fileKey: string, type: 'image' | 'file', maxBytes?: number, signal?: AbortSignal): Promise<DownloadedResource>;
  getConnectedBots?(): ReadonlyMap<string, { name: string; connectedAt: number }>;
}

export type TaskCardPorts = CardPorts & ProactiveMessagePorts & MediaResourcePorts;

export class Team {
  private readonly startedAt = Date.now();
  private readonly seen = new Map<string, number>();
  private readonly pendingQuickActions = new Set<string>();
  private active = 0;
  private readonly sessions = new TaskSessionManager();
  private readonly bots: Map<string, BotConfig>;
  private readonly stocks: StockModule;
  private readonly alertRulesStore: AlertRulesStore;
  private readonly alertStateStore: AlertStateStore;
  private readonly usWatchlistStore: UsWatchlistStore;
  private readonly scheduleStore: ScheduleStore;
  private readonly scheduler: ScheduleRunner;
  private readonly stockData: StockDataClient;
  private readonly announcementReader: AnnouncementReaderPort;

  constructor(
    private readonly config: Config,
    private readonly runAi: RunAi,
    private readonly reply: Reply,
    private readonly cards?: TaskCardPorts,
    stockData?: StockDataClient,
    announcementReader?: AnnouncementReaderPort,
  ) {
    this.bots = new Map(config.bots.filter(bot => bot.enabled).map(bot => [bot.id, bot]));
    this.stockData = stockData ?? new AkTools();
    this.stocks = new StockModule(config.stockListPath ?? resolve('config/stocks/owner.json'), this.stockData);
    this.alertRulesStore = new AlertRulesStore(config.alertRulesPath ?? resolve('config/stocks/alert-rules.json'));
    this.alertStateStore = new AlertStateStore(config.alertStatePath ?? resolve('config/stocks/alert-state.json'));
    this.usWatchlistStore = new UsWatchlistStore(config.usWatchlistPath ?? resolve('config/us-watchlist.json'));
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

  async shutdown(timeoutMs = 2_000): Promise<void> {
    this.stopScheduler();
    await this.sessions.abortAllForShutdown(timeoutMs);
    await closePdfWorkerPool();
  }

  async handle(botId: string, message: IncomingMessage): Promise<void> {
    const bot = this.bots.get(botId);
    if (!bot) return;
    const key = `${botId}:${message.messageId}`;
    const now = Date.now();
    for (const [entry, at] of this.seen) {
      if (now - at <= 3600000) break;
      this.seen.delete(entry);
    }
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
    const isLeader = botId === this.config.teamLeader;
    const canManageStocks = botId === 'news-assistant' || isLeader;
    if (canManageStocks) {
      const handledMedia = await this.stocks.tryHandleMediaOrQuote({
        bot: isLeader ? (this.bots.get('news-assistant') ?? bot) : bot,
        sessionBotId: botId,
        allowNonImportFallback: isLeader,
        message,
        ownerOpenId: botOwnerOpenId,
        runAi: this.runAi,
        respond: text => this.reply(botId, message.messageId, text),
        replyCard,
        updateCard: this.cards ? (cardMessageId, card) => this.cards!.updateCard(botId, cardMessageId, card) : undefined,
        sessions: this.sessions,
        progressIntervalMs: this.config.progressIntervalMs ?? 3_000,
        getMessage: this.cards?.getMessage ? messageId => this.cards!.getMessage!(botId, messageId) : undefined,
        downloadResource: this.cards?.downloadResource
          ? (messageId, fileKey, type, maxBytes, signal) => this.cards!.downloadResource!(botId, messageId, fileKey, type, maxBytes, signal)
          : undefined,
        acquireSlot: () => this.acquireSlot(),
        maxConcurrentTasks: this.maxConcurrentTasks,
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
    if (isSystemStatusCommand(message.text)) {
      await handleSystemStatusCommand({
        message,
        ownerOpenId: botOwnerOpenId,
        collect: () => this.collectStatus(),
        respond: text => this.reply(botId, message.messageId, text),
        replyCard,
      });
      return;
    }
    if (isReportCommand(message.text)) {
      await handleReportCommand({
        message,
        ownerOpenId: botOwnerOpenId,
        dirs: this.reportDirs(),
        stockStore: this.stocks.store,
        respond: text => this.reply(botId, message.messageId, text),
        replyCard,
      });
      return;
    }
    const redirect = crossBotCommandRedirect(botId, message.text, this.config.teamLeader);
    if (redirect) {
      await this.reply(botId, message.messageId, redirect);
      return;
    }
    if (canManageStocks) {
      if (isAlertCommand(message.text) && !isAlertScanCommand(message.text)) {
        await handleAlertCommand({
          botId,
          message,
          ownerOpenId: botOwnerOpenId,
          bots: this.bots,
          stockStore: this.stocks.store,
          rulesStore: this.alertRulesStore,
          stateStore: this.alertStateStore,
          scheduleStore: this.scheduleStore,
          scheduler: this.scheduler,
          respond: text => this.reply(botId, message.messageId, text),
          replyCard,
        });
        return;
      }
      if (isUsWatchlistCommand(message.text)) {
        await handleUsWatchlistCommand({
          message,
          store: this.usWatchlistStore,
          ownerOpenId: botOwnerOpenId,
          respond: text => this.reply(botId, message.messageId, text),
        });
        return;
      }
      const handledText = await this.stocks.tryHandleText({
        message,
        ownerOpenId: botOwnerOpenId,
        respond: text => this.reply(botId, message.messageId, text),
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
    const leaderForward = isLeader ? resolveLeaderSlashForward(message.text) : undefined;
    if (leaderForward?.kind === 'invalid') {
      await this.reply(botId, message.messageId, leaderForward.message);
      return;
    }
    if (leaderForward?.kind === 'forward') {
      const targetBot = this.bots.get(leaderForward.targetBotId)
        ?? (leaderForward.fallbackToSelf ? bot : undefined);
      if (!targetBot) {
        await this.reply(botId, message.messageId, `${leaderForward.targetBotId} 机器人未启用，无法执行${leaderForward.label}。`);
        return;
      }
      await this.runTask({
        bot: targetBot,
        cardBotId: botId,
        goal: leaderForward.goal,
        requesterOpenId: message.senderOpenId,
        cardTitle: targetBot.id,
        scheduled: false,
        now,
        delivery,
        enforceOwnerForListNotice: true,
        forceKind: leaderForward.forceKind,
        ...(leaderForward.directNoticeQuery ? { directNoticeQuery: leaderForward.directNoticeQuery } : {}),
      });
      return;
    }
    await this.runTask({
      bot,
      goal: message.text,
      requesterOpenId: message.senderOpenId,
      cardTitle: bot.id,
      scheduled: false,
      now,
      delivery,
      enforceOwnerForListNotice: true,
      ...(message.parentId ? { parentId: message.parentId } : {}),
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
    const { goal, forceKind } = resolveScheduledTaskInput(item);
    return this.runTask({
      bot,
      goal,
      requesterOpenId: this.ownerOpenIdFor(item.botId) ?? '',
      cardTitle: `定时 · ${item.name} (${bot.id})`,
      scheduled: true,
      now: Date.now(),
      delivery,
      enforceOwnerForListNotice: false,
      forceKind,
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
    forceKind?: ForcedTaskKind;
    directNoticeQuery?: AnnouncementQuery;
    scheduleName?: string;
    cardBotId?: string;
    preAcquiredReleaseSlot?: () => void;
    skipRefreshLockCheck?: boolean;
    skipAlertLockCheck?: boolean;
    parentId?: string;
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
      forceKind,
      directNoticeQuery,
      scheduleName,
      cardBotId,
      preAcquiredReleaseSlot,
      skipRefreshLockCheck = false,
      skipAlertLockCheck = false,
      parentId,
    } = params;
    const botId = bot.id;
    const sessionBotId = cardBotId ?? botId;
    const botOwnerOpenId = this.ownerOpenIdFor(sessionBotId) ?? this.ownerOpenIdFor(botId);

    let route: Awaited<ReturnType<typeof resolveTaskRoute>>;
    try {
      route = await resolveTaskRoute({
        botId,
        goal,
        requesterOpenId,
        botOwnerOpenId,
        enforceOwner: enforceOwnerForListNotice,
        forceKind,
        directNoticeQuery,
        stockData: this.stockData,
      });
    } catch (error) {
      preAcquiredReleaseSlot?.();
      throw error;
    }
    if (route.kind === 'rejected') {
      preAcquiredReleaseSlot?.();
      await delivery.sendText(route.message).catch(err => this.logReplyFailure(`bot=${botId}`, 'rejected', err));
      return { status: 'failed', summary: route.summary };
    }
    const effectiveGoal = (route.kind === 'list_notice' || route.kind === 'direct_notice') && route.normalizedGoal
      ? route.normalizedGoal
      : goal;

    const replyContext = route.kind === 'dispatch' && parentId
      ? await this.fetchReplyContext(sessionBotId, parentId)
      : undefined;

    let acquiredRefreshLock = false;
    if (route.kind === 'stock_status_refresh' && !skipRefreshLockCheck) {
      if (this.pendingQuickActions.has('stock_refresh_status')) {
        preAcquiredReleaseSlot?.();
        await delivery.sendText('自选股状态正在刷新中，请勿重复操作。')
          .catch(err => this.logReplyFailure(`bot=${botId}`, 'refresh_busy', err));
        return { status: 'skipped', summary: '状态刷新正在进行中' };
      }
      this.pendingQuickActions.add('stock_refresh_status');
      acquiredRefreshLock = true;
    }

    let acquiredAlertLock = false;
    if (route.kind === 'watchlist_alert' && !skipAlertLockCheck) {
      if (this.pendingQuickActions.has('watchlist_alert_scan')) {
        preAcquiredReleaseSlot?.();
        if (!scheduled) {
          await delivery.sendText('自选股异动检测正在进行中，请勿重复操作。')
            .catch(err => this.logReplyFailure(`bot=${botId}`, 'alert_busy', err));
        }
        return { status: 'skipped', summary: '异动检测正在进行中' };
      }
      this.pendingQuickActions.add('watchlist_alert_scan');
      acquiredAlertLock = true;
    }

    const releaseSlot = preAcquiredReleaseSlot ?? this.acquireSlot();
    if (!releaseSlot) {
      if (acquiredRefreshLock) this.pendingQuickActions.delete('stock_refresh_status');
      if (acquiredAlertLock) this.pendingQuickActions.delete('watchlist_alert_scan');
      if (scheduled && route.kind === 'watchlist_alert') {
        return { status: 'skipped', summary: '达到并发上限' };
      }
      const limit = this.maxConcurrentTasks;
      const busyText = scheduled
        ? `定时任务「${scheduleName ?? cardTitle}」已跳过：当前已有 ${limit} 个任务正在执行。`
        : `当前已有 ${limit} 个任务正在执行，请稍后重新发送。`;
      await delivery.sendText(busyText).catch(err => this.logReplyFailure(`bot=${botId}`, 'busy', err));
      return { status: 'skipped', summary: '达到并发上限' };
    }

    const presentation = taskPresentation(route, scheduled);
    const taskId = randomUUID().slice(0, 8);
    const useCard = presentation.allowCard
      && delivery.sendCard !== undefined
      && delivery.updateCard !== undefined
      && (scheduled || bot.defaultCli === 'claude' || route.kind === 'stock_status_refresh' || route.kind === 'stock_compare' || route.kind === 'watchlist_alert');
    const session = this.sessions.create({
      taskId,
      botId: sessionBotId,
      cardTitle,
      requesterOpenId,
      initialDetail: presentation.initialDetail,
      useCard,
      fallbackOnCardError: presentation.fallbackOnCardError,
      progressIntervalMs: this.config.progressIntervalMs ?? 3_000,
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
      const quickActionStocks = candidates
        ? this.stocks.selectQuickActionStocks(candidates, requesterOpenId, botOwnerOpenId, scheduled)
        : undefined;
      return session.finish(answer, quickAddStocks, quickActionStocks);
    };
    const incomplete = (reason: string) => finish(search ? renderNews(search) + '\n\n' + reason : reason);

    try {
      console.info(`[任务 ${taskId}] 开始 bot=${botId}${scheduled ? ` scheduled=${scheduleName}` : ''}`);
      if (useCard) {
        await session.startProgressCard();
      } else if (presentation.sendTextAckWhenNoCard) {
        await delivery.sendText(`已收到，正在处理。任务编号 ${taskId}`);
      }

      return await executeRoutedTask(route, {
        taskId,
        bot,
        enabledBots: this.bots,
        config: this.config,
        goal: effectiveGoal,
        now,
        requesterOpenId,
        botOwnerOpenId,
        scheduled,
        useCard,
        delivery,
        session,
        stocks: this.stocks,
        alertRulesStore: this.alertRulesStore,
        alertStateStore: this.alertStateStore,
        usWatchlistStore: this.usWatchlistStore,
        stockData: this.stockData,
        announcementReader: this.announcementReader,
        runAi: this.runAi,
        ...(replyContext ? { replyContext } : {}),
        finish,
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
        await finish(msg).catch(err => this.logReplyFailure(`task=${taskId}`, 'news_cli_error', err));
        return { status: 'failed', summary: msg };
      }
      if (search && (stage === 'member_cli' || stage === 'ceo_cli' || stage === 'action_validation')) {
        const msg = stage === 'ceo_cli' ? '汇总失败，请稍后重试。' : '股票分析失败，请稍后重试。';
        await incomplete(msg).catch(err => this.logReplyFailure(`task=${taskId}`, 'incomplete_error', err));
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
      if (acquiredRefreshLock) this.pendingQuickActions.delete('stock_refresh_status');
      if (acquiredAlertLock) this.pendingQuickActions.delete('watchlist_alert_scan');
      console.info(`[任务 ${taskId}] 结束 bot=${botId}`);
    }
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

    const statusResponse = await handleSystemStatusCardAction({
      action,
      ownerOpenId,
      collect: () => this.collectStatus(),
    });
    if (statusResponse) return statusResponse;

    const reportResponse = await handleReportCardAction({
      action,
      ownerOpenId,
      dirs: this.reportDirs(),
      stockStore: this.stocks.store,
    });
    if (reportResponse) return reportResponse;

    const scheduleResponse = await handleScheduleCardAction(action, ownerOpenId, this.scheduleStore, this.scheduler);
    if (scheduleResponse) return scheduleResponse;

    const alertResponse = await handleAlertCardAction({
      action,
      ownerOpenId,
      stockStore: this.stocks.store,
      rulesStore: this.alertRulesStore,
      stateStore: this.alertStateStore,
      scheduleStore: this.scheduleStore,
      scheduler: this.scheduler,
    });
    if (alertResponse) return alertResponse;

    const stockResponse = await this.stocks.handleCardAction(action, ownerOpenId);
    if (stockResponse) return stockResponse;

    const quickAction = action.value.action;
    if (quickAction === 'stock_quick_analyze' || quickAction === 'stock_quick_notices') {
      if (!ownerOpenId || action.operatorOpenId !== ownerOpenId) {
        return { toast: { type: 'error', content: '只有股票负责人可以使用快捷分析或公告查询。' } };
      }
      const code = typeof action.value.code === 'string' ? action.value.code.trim() : '';
      if (!/^\d{6}$/.test(code)) {
        return { toast: { type: 'error', content: '无效的 A 股股票代码。' } };
      }
      const isAnalyze = quickAction === 'stock_quick_analyze';
      const requiredBotId = isAnalyze ? 'stock-assistant' : 'news-assistant';
      const targetBot = this.bots.get(requiredBotId);
      if (!targetBot) {
        return { toast: { type: 'warning', content: `${requiredBotId} 机器人未启用，无法发起${isAnalyze ? '深度分析' : '公告查询'}。` } };
      }
      const dedupeKey = `${botId}:${action.messageId}:${quickAction}:${code}`;
      if (this.pendingQuickActions.has(dedupeKey)) {
        return { toast: { type: 'warning', content: `${code} 正在处理中，请勿重复点击。` } };
      }
      const releaseSlot = this.acquireSlot();
      if (!releaseSlot) {
        return { toast: { type: 'warning', content: `当前已有 ${this.maxConcurrentTasks} 个任务正在执行，请稍后再试。` } };
      }
      this.pendingQuickActions.add(dedupeKey);
      const delivery: DeliveryChannel = {
        sendText: text => this.reply(botId, action.messageId, text),
        ...(this.cards ? {
          sendCard: card => this.cards!.replyCard(botId, action.messageId, card),
          sendContinuationCard: card => this.cards!.replyCard(botId, action.messageId, card),
          updateCard: (cardMessageId, card) => this.cards!.updateCard(botId, cardMessageId, card),
        } : {}),
      };
      void this.runTask({
        bot: targetBot,
        cardBotId: botId,
        goal: isAnalyze ? `/分析 ${code}` : `查 ${code} 最近公告`,
        requesterOpenId: action.operatorOpenId,
        cardTitle: targetBot.id,
        scheduled: false,
        now: Date.now(),
        delivery,
        enforceOwnerForListNotice: true,
        forceKind: isAnalyze ? 'stock_analysis' : 'direct_notice',
        preAcquiredReleaseSlot: releaseSlot,
      })
        .catch(err => this.logReplyFailure(`bot=${botId}`, 'quick_action_task', err))
        .finally(() => {
          releaseSlot();
          this.pendingQuickActions.delete(dedupeKey);
        });
      return {
        toast: {
          type: 'success',
          content: isAnalyze ? `已发起 ${code} 深度分析` : `已发起 ${code} 近期公告查询`,
        },
      };
    }

    if (quickAction === 'stock_refresh_status') {
      if (!ownerOpenId || action.operatorOpenId !== ownerOpenId) {
        return { toast: { type: 'error', content: '只有股票负责人可以刷新自选股状态。' } };
      }
      const dedupeKey = 'stock_refresh_status';
      if (this.pendingQuickActions.has(dedupeKey)) {
        return { toast: { type: 'warning', content: '自选股状态正在刷新中，请勿重复点击。' } };
      }
      const targetBot = this.bots.get('news-assistant') ?? this.bots.get(botId);
      if (!targetBot) {
        return { toast: { type: 'warning', content: '当前未找到可用的执行机器人。' } };
      }
      const releaseSlot = this.acquireSlot();
      if (!releaseSlot) {
        return { toast: { type: 'warning', content: `当前已有 ${this.maxConcurrentTasks} 个任务正在执行，请稍后再试。` } };
      }
      this.pendingQuickActions.add(dedupeKey);
      const delivery: DeliveryChannel = {
        sendText: text => this.reply(botId, action.messageId, text),
        ...(this.cards ? {
          sendCard: card => this.cards!.replyCard(botId, action.messageId, card),
          sendContinuationCard: card => this.cards!.replyCard(botId, action.messageId, card),
          updateCard: (cardMessageId, card) => this.cards!.updateCard(botId, cardMessageId, card),
        } : {}),
      };
      void this.runTask({
        bot: targetBot,
        cardBotId: botId,
        goal: '/股票刷新状态',
        requesterOpenId: action.operatorOpenId,
        cardTitle: '自选股状态刷新',
        scheduled: false,
        now: Date.now(),
        delivery,
        enforceOwnerForListNotice: true,
        forceKind: 'stock_status_refresh',
        preAcquiredReleaseSlot: releaseSlot,
        skipRefreshLockCheck: true,
      })
        .catch(err => this.logReplyFailure(`bot=${botId}`, 'stock_refresh_status_task', err))
        .finally(() => {
          releaseSlot();
          this.pendingQuickActions.delete(dedupeKey);
        });
      return {
        toast: { type: 'success', content: '已开始刷新自选股近期状态' },
      };
    }

    if (quickAction === 'alert_scan_now') {
      if (!ownerOpenId || action.operatorOpenId !== ownerOpenId) {
        return { toast: { type: 'error', content: '只有股票负责人可以触发异动预警检测。' } };
      }
      const dedupeKey = 'watchlist_alert_scan';
      if (this.pendingQuickActions.has(dedupeKey)) {
        return { toast: { type: 'warning', content: '自选股异动检测正在进行中，请勿重复点击。' } };
      }
      const targetBot = this.bots.get('news-assistant') ?? this.bots.get(botId);
      if (!targetBot) {
        return { toast: { type: 'warning', content: '当前未找到可用的执行机器人。' } };
      }
      const releaseSlot = this.acquireSlot();
      if (!releaseSlot) {
        return { toast: { type: 'warning', content: `当前已有 ${this.maxConcurrentTasks} 个任务正在执行，请稍后再试。` } };
      }
      this.pendingQuickActions.add(dedupeKey);
      const delivery: DeliveryChannel = {
        sendText: text => this.reply(botId, action.messageId, text),
        ...(this.cards ? {
          sendCard: card => this.cards!.replyCard(botId, action.messageId, card),
          sendContinuationCard: card => this.cards!.replyCard(botId, action.messageId, card),
          updateCard: (cardMessageId, card) => this.cards!.updateCard(botId, cardMessageId, card),
        } : {}),
      };
      void this.runTask({
        bot: targetBot,
        cardBotId: botId,
        goal: '/预警检测',
        requesterOpenId: action.operatorOpenId,
        cardTitle: '自选股异动检测',
        scheduled: false,
        now: Date.now(),
        delivery,
        enforceOwnerForListNotice: true,
        forceKind: 'watchlist_alert',
        preAcquiredReleaseSlot: releaseSlot,
        skipAlertLockCheck: true,
      })
        .catch(err => this.logReplyFailure(`bot=${botId}`, 'alert_scan_now_task', err))
        .finally(() => {
          releaseSlot();
          this.pendingQuickActions.delete(dedupeKey);
        });
      return {
        toast: { type: 'success', content: '已发起自选股异动检测' },
      };
    }

    return this.sessions.handleCancelAction(botId, action);
  }

  private get maxConcurrentTasks(): number {
    return this.config.maxConcurrentTasks ?? 4;
  }

  private logReplyFailure(scope: string, stage: string, error: unknown): void {
    console.warn(`[飞书] ${scope} stage=${stage} 回复发送失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
  }

  private ownerOpenIdFor(botId: string): string | undefined {
    return this.bots.get(botId)?.ownerOpenId ?? this.config.ownerOpenId;
  }

  private reportDirs(): ReportDirs {
    return {
      analysisDir: this.config.stockAnalysisDir ?? resolve('reports/stock-analysis'),
      compareDir: this.config.stockCompareDir ?? resolve('reports/stock-compare'),
      reviewDir: this.config.watchlistReviewDir ?? resolve('reports/watchlist-review'),
      usDailyDir: this.config.usReportDir ?? resolve('reports/us-daily'),
    };
  }

  private collectStatus() {
    const now = Date.now();
    return collectSystemStatus({
      now,
      startedAt: this.startedAt,
      bots: this.bots,
      connectedBots: this.cards?.getConnectedBots?.(),
      ownerOpenIdFor: id => this.ownerOpenIdFor(id),
      activeCount: this.active,
      maxConcurrentTasks: this.maxConcurrentTasks,
      activeTasks: this.sessions.listActive(now),
      stockData: this.stockData,
      stockStore: this.stocks.store,
      usWatchlistStore: this.usWatchlistStore,
      scheduleStore: this.scheduleStore,
      scheduler: this.scheduler,
      reportDirs: this.reportDirs(),
    });
  }

  private async fetchReplyContext(botId: string, parentId: string): Promise<string | undefined> {
    if (!this.cards?.getMessage) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), 3_000);
      timer.unref();
    });
    const fetchPromise = this.cards.getMessage(botId, parentId).catch(error => {
      console.warn(`[飞书] bot=${botId} 引用消息读取失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
      return undefined;
    });
    try {
      const fetched = await Promise.race([fetchPromise, timeout]);
      if (!fetched) return undefined;
      return extractFetchedMessageText(fetched.messageType, fetched.content);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private acquireSlot(): (() => void) | undefined {
    if (this.active >= this.maxConcurrentTasks) return undefined;
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
    };
  }
}
