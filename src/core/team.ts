import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { BotConfig, Config } from '../app/config.js';
import { buildAnswerContinuationCard, buildStockDataCard, buildTaskCard, splitMarkdownAnswer, type CardJson, type StockCardEntry } from '../im/card.js';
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
import type { RunAi } from './protocol.js';
import { handleScheduleCardAction, handleScheduleCommand } from './schedule/handler.js';
import { ScheduleRunner, type ScheduleExecutionResult } from './schedule/runner.js';
import { ScheduleStore, type ScheduleItem } from './schedule/store.js';
import { StockDirectory } from './stocks/directory.js';
import { handleStockCardAction } from './stocks/card-actions.js';
import { handleNaturalStockRequest, handleStockCommand, handleStockMediaImport } from './stocks/handler.js';
import { StockImportDraftStore } from './stocks/import.js';
import { isImportIntentText, parseNaturalStockIntent } from './stocks/parsers.js';
import { StockListStore } from './stocks/store.js';

export type { RunAi } from './protocol.js';

function failureDetails(error: unknown): string {
  if (!(error instanceof Error)) return 'failure_code=unknown';
  if (error.message.startsWith('无法启动 ')) return 'failure_code=cli_spawn_failed';
  if (error.message === 'AI 调用超时') return 'failure_code=cli_timeout';
  if (error.message === 'AI 输出超过限制') return 'failure_code=cli_output_limit';
  if (error.message.startsWith('AI CLI 异常退出，退出码 ')) {
    const match = error.message.match(/^AI CLI 异常退出，退出码 (-?\d+)(?: stderr_category=([a-z_]+))?(?: output_category=([a-z_]+))?(?: output_subtype=([a-z0-9_-]+))?(?: output_detail=([a-z_]+))?/);
    return match
      ? `failure_code=cli_exit_code_${match[1]} stderr_category=${match[2] ?? 'unavailable'} output_category=${match[3] ?? 'unavailable'} output_subtype=${match[4] ?? 'unavailable'} output_detail=${match[5] ?? 'unavailable'}`
      : 'failure_code=cli_exit';
  }
  if (error.message.startsWith('AI 返回的结果格式无效')) return 'failure_code=cli_output_invalid';
  if (error.message.startsWith('飞书回复失败')) return 'failure_code=feishu_reply_failed';
  if (error.message === '任务已取消') return 'failure_code=cancelled';
  return 'failure_code=task_error';
}

export type Reply = (botId: string, messageId: string, text: string) => Promise<void>;
export interface TaskCardPorts {
  replyCard(botId: string, messageId: string, card: CardJson): Promise<string>;
  updateCard(botId: string, cardMessageId: string, card: CardJson): Promise<void>;
  sendText?(botId: string, receiveIdType: ReceiveIdType, receiveId: string, text: string): Promise<void>;
  sendCard?(botId: string, receiveIdType: ReceiveIdType, receiveId: string, card: CardJson): Promise<string>;
  getMessage?(botId: string, messageId: string): Promise<FetchedMessage | undefined>;
  downloadResource?(botId: string, messageId: string, fileKey: string, type: 'image' | 'file', maxBytes?: number): Promise<DownloadedResource>;
}

interface DeliveryChannel {
  sendText(text: string): Promise<void>;
  sendCard?(card: CardJson): Promise<string>;
  sendContinuationCard?(card: CardJson): Promise<string>;
  updateCard?(cardMessageId: string, card: CardJson): Promise<void>;
}

interface ActiveTask {
  taskId: string;
  botId: string;
  cardTitle: string;
  requesterOpenId: string;
  controller: AbortController;
  startedAt: number;
  cardMessageId?: string;
  terminal: boolean;
  detail: string;
  cardUpdateQueue: Promise<void>;
  progressTimer?: ReturnType<typeof setTimeout>;
  updateCard?: (cardMessageId: string, card: CardJson) => Promise<void>;
}

export class Team {
  private readonly seen = new Map<string, number>();
  private active = 0;
  private readonly activeTasks = new Map<string, ActiveTask>();
  private readonly bots: Map<string, BotConfig>;
  private readonly stocks: StockListStore;
  private readonly stockDirectory: StockDirectory;
  private readonly stockDrafts = new StockImportDraftStore();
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
    this.stocks = new StockListStore(config.stockListPath ?? resolve('config/stocks/owner.json'));
    this.scheduleStore = new ScheduleStore(config.schedulePath ?? resolve('config/schedules/owner.json'));
    this.scheduler = new ScheduleRunner(this.scheduleStore, item => this.executeScheduledTask(item));
    this.stockData = stockData ?? new AkTools();
    this.stockDirectory = new StockDirectory(this.stockData);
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

    if (message.chatType === 'p2p') {
      if (!this.config.ownerOpenId) {
        await this.reply(botId, message.messageId, '负责人尚未配置 OWNER_OPEN_ID，暂不支持单聊。');
        return;
      }
      if (message.senderOpenId !== this.config.ownerOpenId) {
        await this.reply(botId, message.messageId, '你的 Open ID 尚未配置为股票负责人，暂不支持单聊。');
        return;
      }
    }
    const replyCard = this.cards ? (card: CardJson) => this.cards!.replyCard(botId, message.messageId, card) : undefined;
    if (botId === 'news-assistant' && (message.attachments?.length || (message.parentId && isImportIntentText(message.text, { allowEmpty: false })))) {
      const handled = await handleStockMediaImport({
        bot,
        message,
        stocks: this.stocks,
        directory: this.stockDirectory,
        drafts: this.stockDrafts,
        ownerOpenId: this.config.ownerOpenId,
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
      if (handled) return;
    }
    if (!message.text) {
      await this.reply(botId, message.messageId, message.chatType === 'p2p' ? '请输入你的问题或任务。' : '请在 @ 后输入你的问题或任务。');
      return;
    }
    if (message.text.length > 12000) {
      await this.reply(botId, message.messageId, '问题过长，请控制在 12000 个字符以内。');
      return;
    }
    if (message.text.startsWith('/定时')) {
      await handleScheduleCommand({
        botId,
        message,
        ownerOpenId: this.config.ownerOpenId,
        bots: this.bots,
        store: this.scheduleStore,
        runner: this.scheduler,
        respond: text => this.reply(botId, message.messageId, text),
        replyCard,
      });
      return;
    }
    if (botId === 'news-assistant' && message.text.startsWith('/股票')) {
      await handleStockCommand({
        message,
        stocks: this.stocks,
        directory: this.stockDirectory,
        drafts: this.stockDrafts,
        ownerOpenId: this.config.ownerOpenId,
        respond: text => this.reply('news-assistant', message.messageId, text),
        replyCard,
      });
      return;
    }
    if (botId === 'news-assistant') {
      const intent = parseNaturalStockIntent(message.text);
      if (intent) {
        await handleNaturalStockRequest({
          intent,
          message,
          stocks: this.stocks,
          directory: this.stockDirectory,
          drafts: this.stockDrafts,
          ownerOpenId: this.config.ownerOpenId,
          respond: text => this.reply('news-assistant', message.messageId, text),
          replyCard,
        });
        return;
      }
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

  private async executeScheduledTask(item: ScheduleItem): Promise<ScheduleExecutionResult> {
    const bot = this.bots.get(item.botId);
    if (!bot) {
      console.warn(`[定时任务] 跳过 ${item.id}：机器人 ${item.botId} 未启用`);
      return { status: 'failed', summary: `机器人 ${item.botId} 未启用` };
    }
    if (!this.cards?.sendText && !this.cards?.sendCard) {
      console.warn(`[定时任务] 无法推送 ${item.id}：未配置主动发送接口`);
      return { status: 'failed', summary: '未配置主动发送接口' };
    }
    const delivery: DeliveryChannel = {
      sendText: async text => {
        if (this.cards?.sendText) {
          await this.cards.sendText(item.botId, item.target.type, item.target.id, text);
        } else if (this.cards?.sendCard) {
          const parts = splitMarkdownAnswer(text);
          for (const [index, part] of parts.entries()) {
            await this.cards.sendCard(
              item.botId,
              item.target.type,
              item.target.id,
              buildAnswerContinuationCard(`定时 · ${item.name}`, index + 1, parts.length, part),
            );
          }
        }
      },
      ...(this.cards?.sendCard ? {
        sendCard: card => this.cards!.sendCard!(item.botId, item.target.type, item.target.id, card),
        sendContinuationCard: card => this.cards!.sendCard!(item.botId, item.target.type, item.target.id, card),
      } : {}),
      ...(this.cards ? {
        updateCard: (cardMessageId, card) => this.cards!.updateCard(item.botId, cardMessageId, card),
      } : {}),
    };
    const goal = item.taskType === 'list_announcements' ? '查清单里的公告' : item.prompt!;
    return this.runTask({
      bot,
      goal,
      requesterOpenId: this.config.ownerOpenId ?? '',
      cardTitle: `定时 · ${item.name} (${bot.id})`,
      scheduled: true,
      now: Date.now(),
      delivery,
      enforceOwnerForListNotice: false,
      forceListNotice: item.taskType === 'list_announcements',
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
    scheduleName?: string;
  }): Promise<ScheduleExecutionResult> {
    const { bot, goal, requesterOpenId, cardTitle, scheduled, now, delivery, enforceOwnerForListNotice, forceListNotice = false, scheduleName } = params;
    const botId = bot.id;
    const dataQuery = parseStockDataRequest(goal);
    const news = botId === 'news-assistant';
    const stockLookup = !forceListNotice && news && dataQuery && dataQuery.kind !== 'notices';
    const directNotice = !forceListNotice && news && dataQuery?.kind === 'notices' &&
      (!this.config.ownerOpenId || !/清单|列表/.test(goal)) ? dataQuery : undefined;
    const listNotice = forceListNotice || (news && !stockLookup && !directNotice && /公告/.test(goal) && !!this.config.ownerOpenId);

    if (news && !dataQuery && !listNotice && goal.includes('公告') && isStockDataRequest(goal)) {
      const hint = announcementOptions(goal) ? '请提供股票代码或名称后再查询公告。' : '请检查公告日期或条数。';
      await delivery.sendText(hint).catch(() => {});
      return { status: 'failed', summary: hint };
    }
    if (enforceOwnerForListNotice && listNotice && requesterOpenId !== this.config.ownerOpenId) {
      await delivery.sendText('你的 Open ID 尚未配置为股票负责人，无法查询个人股票清单。');
      return { status: 'failed', summary: '无权限' };
    }

    const notice = !!directNotice || listNotice;
    if (this.active >= 4) {
      const busyText = scheduled
        ? `定时任务「${scheduleName ?? cardTitle}」已跳过：当前已有 4 个任务正在执行。`
        : '当前已有 4 个任务正在执行，请稍后重新发送。';
      await delivery.sendText(busyText).catch(() => {});
      return { status: 'skipped', summary: '达到并发上限' };
    }

    this.active++;
    const taskId = randomUUID().slice(0, 8);
    const controller = new AbortController();
    const task: ActiveTask = {
      taskId,
      botId,
      cardTitle,
      requesterOpenId,
      controller,
      startedAt: Date.now(),
      terminal: false,
      detail: notice ? '正在查询公告，稍后将核对官方原文并生成摘要。' : '正在处理',
      cardUpdateQueue: Promise.resolve(),
      updateCard: delivery.updateCard,
    };
    const useCard = !stockLookup
      && delivery.sendCard !== undefined
      && delivery.updateCard !== undefined
      && (scheduled || bot.defaultCli === 'claude');
    if (useCard) this.activeTasks.set(taskId, task);

    let search: SearchReport | undefined;
    let stage = 'acknowledgement';
    const finish = async (answer: string, quickAddStocks?: StockCardEntry[]) => {
      controller.signal.throwIfAborted();
      stage = 'final_reply';
      if (!task.cardMessageId) {
        if (quickAddStocks?.length && delivery.sendCard) {
          const sent = await delivery.sendCard(buildStockDataCard(task.cardTitle, answer, quickAddStocks))
            .then(() => true)
            .catch(() => false);
          if (sent) return;
        }
        return delivery.sendText(answer);
      }
      task.terminal = true;
      const parts = splitMarkdownAnswer(answer);
      for (const [index, part] of parts.entries()) {
        const footerStocks = index === parts.length - 1 ? quickAddStocks : undefined;
        try {
          if (index === 0) await this.updateTaskCard(task, 'success', '执行完成', part, footerStocks);
          else if (delivery.sendContinuationCard) {
            await delivery.sendContinuationCard(buildAnswerContinuationCard(task.cardTitle, index + 1, parts.length, part, footerStocks));
          } else {
            await delivery.sendText(part);
          }
        } catch (error) {
          if (!notice && !scheduled) throw error;
          console.warn('[飞书] 结果卡片发送失败，改用文字回复剩余内容');
          return delivery.sendText(parts.slice(index).join('\n\n'));
        }
      }
    };
    const incomplete = (reason: string) => finish(search ? renderNews(search) + '\n\n' + reason : reason);

    try {
      console.info(`[任务 ${taskId}] 开始 bot=${botId}${scheduled ? ` scheduled=${scheduleName}` : ''}`);
      if (stockLookup) {
        stage = 'stock_data';
        let lookupFailed = false;
        const result = await queryStockData(goal, this.stockData, controller.signal).catch(() => {
          lookupFailed = true;
          return {
            title: '数据查询',
            text: '数据查询失败，请检查 AKTools 服务是否已启动，或稍后重试。',
            stocks: [] as Stock[],
          };
        });
        if (!lookupFailed && delivery.sendCard) {
          const quickAddStocks = await this.filterQuickAddStocks(result.stocks, requesterOpenId, scheduled, controller.signal);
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
        try {
          task.cardMessageId = await delivery.sendCard!(buildTaskCard({ title: task.cardTitle, status: 'running', detail: task.detail, taskId }));
          this.scheduleProgressUpdate(task);
        } catch (error) {
          if (!notice && !scheduled) throw error;
          console.warn('[飞书] 进度卡片发送失败，改用文字回复');
          await delivery.sendText(task.detail);
        }
      } else if (!notice) {
        await delivery.sendText(`已收到，正在处理。任务编号 ${taskId}`);
      }

      if (notice) {
        stage = 'announcement';
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), Math.min(this.config.cliTimeoutMs, 300_000));
        const signal = AbortSignal.any([controller.signal, deadline.signal]);
        const resolvedNoticeStocks = new Map<string, Stock>();
        const query = (input: AnnouncementQuery, list?: ReadonlyMap<string, string>) => answerAnnouncements(
          input,
          this.stockData,
          this.announcementReader,
          article => summarizeAnnouncement(bot, article, goal, this.runAi, signal),
          signal,
          detail => { task.detail = detail.length > 4000 ? splitMarkdownAnswer(detail)[0]! : detail; },
          this.config.announcementConcurrency,
          list,
          directNotice ? stock => { resolvedNoticeStocks.set(stock.code, stock); } : undefined,
        );
        let outcome: ScheduleExecutionResult = { status: 'success' };
        let answer: string;
        try {
          answer = directNotice
            ? await query(directNotice)
            : await runWatchlistAnnouncements(goal, this.stocks, query, dataQuery?.kind === 'notices' ? dataQuery.targets : undefined);
        } catch (error) {
          controller.signal.throwIfAborted();
          console.error(`[任务 ${taskId}] 公告查询失败 ${failureDetails(error)}`);
          answer = signal.aborted ? '公告查询超时，请缩小日期范围后重试。' : '公告查询失败，请检查 AKTools 服务或稍后重试。';
          outcome = { status: 'failed', summary: answer };
        } finally {
          clearTimeout(timer);
        }
        const quickAddStocks = directNotice && outcome.status === 'success'
          ? await this.filterQuickAddStocks([...resolvedNoticeStocks.values()], requesterOpenId, scheduled, controller.signal)
          : [];
        await finish(answer, quickAddStocks);
        return outcome;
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
        signal: controller.signal,
        useCard,
        runAi: this.runAi,
        finish,
        updateProgress: progress => this.updateTaskCard(task, 'running', progress),
        sendText: text => delivery.sendText(text),
        setStage: nextStage => { stage = nextStage; },
        onSearch: report => { search = report; },
      });
    } catch (error) {
      if (controller.signal.aborted) {
        if (useCard && !task.terminal) {
          task.terminal = true;
          await this.updateTaskCard(task, 'cancelled', '任务已终止').catch(() => {});
        }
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
      if (useCard) {
        task.terminal = true;
        const cardDetail = '任务处理失败。请检查本地 CLI 登录状态、CLI 版本、调用超时和飞书权限后重试。';
        if (task.cardMessageId) await this.updateTaskCard(task, 'failed', cardDetail).catch(() => {});
        else await delivery.sendText(cardDetail).catch(() => {});
      } else {
        await delivery.sendText(detail).catch(() => {});
      }
      return { status: 'failed', summary: detail };
    } finally {
      if (task.progressTimer) clearTimeout(task.progressTimer);
      this.activeTasks.delete(taskId);
      this.active--;
      console.info(`[任务 ${taskId}] 结束 bot=${botId}`);
    }
  }

  async handleCardAction(botId: string, action: CardAction): Promise<CardActionResponse | undefined> {
    const scheduleResponse = await handleScheduleCardAction(action, this.config.ownerOpenId, this.scheduleStore, this.scheduler);
    if (scheduleResponse) return scheduleResponse;

    const stockResponse = await handleStockCardAction(
      action,
      this.config.ownerOpenId,
      this.stocks,
      this.stockDirectory,
      this.stockDrafts,
    );
    if (stockResponse) return stockResponse;

    if (action.value.action !== 'cancel_task' || typeof action.value.taskId !== 'string') return;
    const task = this.activeTasks.get(action.value.taskId);
    if (!task || task.terminal) return { toast: { type: 'warning', content: '任务已结束或不存在。' } };
    if (task.botId !== botId || task.cardMessageId !== action.messageId || task.requesterOpenId !== action.operatorOpenId) {
      return { toast: { type: 'error', content: '只有任务发起人可以终止此任务。' } };
    }
    if (task.controller.signal.aborted) return { toast: { type: 'info', content: '终止指令已发送，请稍候。' } };
    task.controller.abort();
    return { toast: { type: 'success', content: '已发送终止指令。' } };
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

  private async filterQuickAddStocks(
    candidates: Stock[],
    requesterOpenId: string,
    scheduled: boolean,
    signal?: AbortSignal,
  ): Promise<StockCardEntry[]> {
    if (scheduled || !candidates.length || !this.config.ownerOpenId || requesterOpenId !== this.config.ownerOpenId) {
      return [];
    }
    const existingCodes = new Set(
      (await this.stocks.list().catch(() => [])).map(stock => stock.code),
    );
    const result: StockCardEntry[] = [];
    for (const candidate of candidates) {
      if (existingCodes.has(candidate.code)) continue;
      const name = candidate.name.trim() || (await this.stockDirectory.lookupName(candidate.code, signal)) || candidate.code;
      result.push({ code: candidate.code, name });
    }
    return result;
  }

  private async updateTaskCard(
    task: ActiveTask,
    status: 'running' | 'success' | 'failed' | 'cancelled',
    detail: string,
    answer?: string,
    quickAddStocks?: StockCardEntry[],
  ): Promise<void> {
    if (!task.cardMessageId || !task.updateCard) return;
    task.detail = detail;
    const card = buildTaskCard({
      title: task.cardTitle,
      status,
      detail,
      answer,
      taskId: task.taskId,
      durationMs: Date.now() - task.startedAt,
      quickAddStocks,
    });
    const update = task.cardUpdateQueue.then(() => task.updateCard!(task.cardMessageId!, card));
    task.cardUpdateQueue = update.catch(() => {});
    await update;
  }

  private scheduleProgressUpdate(task: ActiveTask): void {
    task.progressTimer = setTimeout(() => {
      if (task.terminal) return;
      void this.updateTaskCard(task, 'running', task.detail).catch(() => {
        console.warn('[飞书] 执行计时卡片更新失败');
      }).finally(() => {
        if (!task.terminal) this.scheduleProgressUpdate(task);
      });
    }, 1000);
    task.progressTimer.unref();
  }
}
