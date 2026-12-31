import {
  buildAnswerContinuationCard,
  buildStockDataCard,
  buildTaskCard,
  estimateCardBytes,
  splitMarkdownAnswer,
  type CardJson,
  type StockCardEntry,
} from '../im/card.js';
import type { CardAction, CardActionResponse } from '../im/feishu.js';

import { delayAbortable } from './utils/abort.js';

const SAFE_SINGLE_CARD_BYTES = 24_000;
const DEFAULT_PROGRESS_INTERVAL_MS = 3_000;
const MAX_PROGRESS_BACKOFF_MS = 30_000;

function logDeliveryFailure(stage: string, error: unknown): void {
  console.warn(`[飞书] ${stage} 发送失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
}

async function enqueueCardUpdate(
  state: ActiveTaskState,
  status: 'running' | 'success' | 'failed' | 'cancelled',
  detail: string,
  answer?: string,
  quickAddStocks?: StockCardEntry[],
  quickActionStocks?: StockCardEntry[],
): Promise<void> {
  if (!state.cardMessageId || !state.delivery.updateCard) return;
  if (status === 'running' && (state.terminal || state.controller.signal.aborted)) return;
  state.detail = detail;
  const card = buildTaskCard({
    title: state.cardTitle,
    status,
    detail,
    answer,
    taskId: state.taskId,
    durationMs: Date.now() - state.startedAt,
    quickAddStocks,
    quickActionStocks,
  });
  const update = state.cardUpdateQueue.then(() => state.delivery.updateCard!(state.cardMessageId!, card));
  state.cardUpdateQueue = update.catch(() => {});
  await update;
}

export function failureDetails(error: unknown): string {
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

export interface DeliveryChannel {
  sendText(text: string): Promise<void>;
  sendCard?(card: CardJson): Promise<string>;
  sendContinuationCard?(card: CardJson): Promise<string>;
  updateCard?(cardMessageId: string, card: CardJson): Promise<void>;
}

interface ActiveTaskState {
  taskId: string;
  botId: string;
  cardTitle: string;
  requesterOpenId: string;
  controller: AbortController;
  startedAt: number;
  useCard: boolean;
  fallbackOnCardError: boolean;
  progressIntervalMs: number;
  consecutiveProgressFailures: number;
  delivery: DeliveryChannel;
  cardMessageId?: string;
  terminal: boolean;
  detail: string;
  cardUpdateQueue: Promise<void>;
  startCardPromise?: Promise<void>;
  progressTimer?: ReturnType<typeof setTimeout>;
}

export class TaskSession {
  constructor(
    private readonly state: ActiveTaskState,
    private readonly registry: Map<string, ActiveTaskState>,
  ) {
    registry.set(state.taskId, state);
  }

  get signal(): AbortSignal {
    return this.state.controller.signal;
  }

  setDetail(detail: string): void {
    this.state.detail = detail.length > 4000 ? splitMarkdownAnswer(detail)[0]! : detail;
  }

  startProgressCard(): Promise<void> {
    if (!this.state.useCard || !this.state.delivery.sendCard) return Promise.resolve();
    if (this.state.terminal || this.state.controller.signal.aborted) return Promise.resolve();
    const run = (async () => {
      try {
        this.state.cardMessageId = await this.state.delivery.sendCard!(buildTaskCard({
          title: this.state.cardTitle,
          status: 'running',
          detail: this.state.detail,
          taskId: this.state.taskId,
        }));
        if (this.state.terminal || this.state.controller.signal.aborted) {
          const cancelDetail = this.state.terminal ? (this.state.detail || '任务已终止') : '任务已终止';
          this.state.terminal = true;
          await enqueueCardUpdate(this.state, 'cancelled', cancelDetail)
            .catch(err => logDeliveryFailure('cancelled_card_update', err));
          return;
        }
        this.scheduleProgressUpdate();
      } catch (error) {
        if (this.state.terminal || this.state.controller.signal.aborted) return;
        if (!this.state.fallbackOnCardError) throw error;
        console.warn('[飞书] 进度卡片发送失败，改用文字回复');
        await this.state.delivery.sendText(this.state.detail);
      }
    })();
    const tracked = run.finally(() => {
      if (this.state.startCardPromise === tracked) {
        this.state.startCardPromise = undefined;
      }
    });
    this.state.startCardPromise = tracked;
    return run;
  }

  updateProgress(progress: string): Promise<void> {
    return this.updateCard('running', progress);
  }

  setLiveMarkdown(markdown: string): void {
    this.state.detail = this.fitWithinCardBytes(markdown);
  }

  async updateLiveMarkdown(markdown: string): Promise<void> {
    this.state.controller.signal.throwIfAborted();
    if (!this.state.cardMessageId || !this.state.delivery.updateCard) return;

    const preview = this.fitWithinCardBytes(markdown);
    this.state.detail = preview;
    this.clearProgressTimer();
    try {
      await this.updateCard('running', preview);
      this.state.consecutiveProgressFailures = 0;
    } catch (error) {
      if (error === this.state.controller.signal.reason && this.state.controller.signal.aborted) throw error;
      this.state.consecutiveProgressFailures = Math.min(4, this.state.consecutiveProgressFailures + 1);
      console.warn('[飞书] 阶段进度卡片更新失败，将在下次计时继续尝试');
    } finally {
      if (!this.state.terminal) this.scheduleProgressUpdate();
    }
  }

  async finishInPlace(
    fullMarkdown: string,
    quickAddStocks?: StockCardEntry[],
    quickActionStocks?: StockCardEntry[],
  ): Promise<void> {
    this.state.controller.signal.throwIfAborted();
    if (!this.state.cardMessageId || !this.state.delivery.updateCard) {
      return this.finish(fullMarkdown, quickAddStocks, quickActionStocks);
    }

    const candidateCard = buildTaskCard({
      title: this.state.cardTitle,
      status: 'success',
      detail: '执行完成',
      answer: fullMarkdown,
      taskId: this.state.taskId,
      durationMs: Date.now() - this.state.startedAt,
      quickAddStocks,
      quickActionStocks,
    });

    if (estimateCardBytes(candidateCard) <= SAFE_SINGLE_CARD_BYTES) {
      this.state.terminal = true;
      this.clearProgressTimer();
      try {
        await this.updateCard('success', '执行完成', fullMarkdown, quickAddStocks, quickActionStocks);
        return;
      } catch (error) {
        if (!this.state.fallbackOnCardError) throw error;
        console.warn('[飞书] 单卡完整更新失败，降级为分页卡片或文字回复');
        return this.finish(fullMarkdown, quickAddStocks, quickActionStocks);
      }
    }

    await this.deliverCardParts(splitMarkdownAnswer(fullMarkdown, 3_500), quickAddStocks, 250, quickActionStocks);
  }

  private fitWithinCardBytes(markdown: string): string {
    const baseBytes = estimateCardBytes(buildTaskCard({
      title: this.state.cardTitle,
      status: 'running',
      detail: '',
      taskId: this.state.taskId,
      durationMs: Date.now() - this.state.startedAt,
    }));
    const availableBytes = Math.max(2_000, SAFE_SINGLE_CARD_BYTES - baseBytes - 512);
    if (Buffer.byteLength(markdown, 'utf8') <= availableBytes) return markdown;
    let sliceLen = Math.min(markdown.length, Math.floor(availableBytes / 2));
    while (sliceLen > 500 && Buffer.byteLength(markdown.slice(0, sliceLen), 'utf8') > availableBytes) {
      sliceLen = Math.floor(sliceLen * 0.85);
    }
    return `${markdown.slice(0, sliceLen).trimEnd()}\n\n> …内容较长，完整版将在分析完成后呈现。`;
  }

  private clearProgressTimer(): void {
    if (this.state.progressTimer) {
      clearTimeout(this.state.progressTimer);
      this.state.progressTimer = undefined;
    }
  }

  private async deliverCardParts(
    parts: string[],
    quickAddStocks?: StockCardEntry[],
    paceMs = 0,
    quickActionStocks?: StockCardEntry[],
  ): Promise<void> {
    this.state.terminal = true;
    this.clearProgressTimer();
    for (const [index, part] of parts.entries()) {
      this.state.controller.signal.throwIfAborted();
      const footerAddStocks = index === parts.length - 1 ? quickAddStocks : undefined;
      const footerActionStocks = index === parts.length - 1 ? quickActionStocks : undefined;
      try {
        if (index === 0) {
          await this.updateCard('success', '执行完成', part, footerAddStocks, footerActionStocks);
        } else if (this.state.delivery.sendContinuationCard) {
          await this.state.delivery.sendContinuationCard(
            buildAnswerContinuationCard(this.state.cardTitle, index + 1, parts.length, part, footerAddStocks, footerActionStocks),
          );
          if (paceMs > 0 && index + 1 < parts.length) {
            await delayAbortable(paceMs, this.state.controller.signal);
          }
        } else {
          await this.state.delivery.sendText(part);
        }
      } catch (error) {
        if (!this.state.fallbackOnCardError) throw error;
        console.warn('[飞书] 结果卡片发送失败，改用文字回复剩余内容');
        if (index === 0) {
          await this.updateCard('success', '执行完成，详细内容已改用文字回复。', '执行完成，详细内容已改用文字回复。')
            .catch(err => logDeliveryFailure('fallback_card_update', err));
        }
        return this.state.delivery.sendText(parts.slice(index).join('\n\n'));
      }
    }
  }

  async finish(
    answer: string,
    quickAddStocks?: StockCardEntry[],
    quickActionStocks?: StockCardEntry[],
  ): Promise<void> {
    this.state.controller.signal.throwIfAborted();
    if (!this.state.cardMessageId) {
      this.state.terminal = true;
      this.clearProgressTimer();
      if ((quickAddStocks?.length || quickActionStocks?.length) && this.state.delivery.sendCard) {
        const sent = await this.state.delivery.sendCard(buildStockDataCard(this.state.cardTitle, answer, quickAddStocks, quickActionStocks))
          .then(() => true)
          .catch(err => {
            logDeliveryFailure('stock_data_card', err);
            return false;
          });
        if (sent) return;
      }
      return this.state.delivery.sendText(answer);
    }

    await this.deliverCardParts(splitMarkdownAnswer(answer), quickAddStocks, 0, quickActionStocks);
  }

  async finishWithCard(card: CardJson, fallbackText: string): Promise<void> {
    this.state.controller.signal.throwIfAborted();
    this.state.terminal = true;
    this.clearProgressTimer();
    let inPlaceFailed = false;
    if (this.state.cardMessageId && this.state.delivery.updateCard) {
      try {
        const update = this.state.cardUpdateQueue.then(() => this.state.delivery.updateCard!(this.state.cardMessageId!, card));
        this.state.cardUpdateQueue = update.catch(() => {});
        await update;
        return;
      } catch (err) {
        inPlaceFailed = true;
        logDeliveryFailure('finish_with_card_update', err);
      }
    }
    if (inPlaceFailed) {
      await this.updateCard('success', '执行完成，已通过新消息发送结果。')
        .catch(err => logDeliveryFailure('finish_with_card_fallback_status', err));
    }
    if (this.state.delivery.sendCard) {
      const sent = await this.state.delivery.sendCard(card)
        .then(() => true)
        .catch(err => {
          logDeliveryFailure('finish_with_card', err);
          return false;
        });
      if (sent) return;
    }
    await this.state.delivery.sendText(fallbackText);
  }

  async markCancelled(): Promise<void> {
    if (this.state.useCard && !this.state.terminal) {
      this.state.terminal = true;
      this.clearProgressTimer();
      await this.updateCard('cancelled', '任务已终止')
        .catch(err => logDeliveryFailure('cancelled_card_update', err));
    }
  }

  async fail(textDetail: string, cardDetail: string): Promise<void> {
    if (this.state.terminal) return;
    this.state.terminal = true;
    this.clearProgressTimer();
    if (this.state.useCard) {
      if (this.state.cardMessageId) {
        await this.updateCard('failed', cardDetail)
          .catch(err => logDeliveryFailure('failed_card_update', err));
      } else {
        await this.state.delivery.sendText(cardDetail)
          .catch(err => logDeliveryFailure('failed_card_fallback_text', err));
      }
      return;
    }
    await this.state.delivery.sendText(textDetail)
      .catch(err => logDeliveryFailure('failed_text_reply', err));
  }

  dispose(): void {
    this.clearProgressTimer();
    this.registry.delete(this.state.taskId);
  }

  private async updateCard(
    status: 'running' | 'success' | 'failed' | 'cancelled',
    detail: string,
    answer?: string,
    quickAddStocks?: StockCardEntry[],
    quickActionStocks?: StockCardEntry[],
  ): Promise<void> {
    await enqueueCardUpdate(this.state, status, detail, answer, quickAddStocks, quickActionStocks);
  }

  private scheduleProgressUpdate(): void {
    if (this.state.terminal) return;
    this.clearProgressTimer();
    const delayMs = Math.min(
      MAX_PROGRESS_BACKOFF_MS,
      this.state.progressIntervalMs * (2 ** this.state.consecutiveProgressFailures),
    );
    this.state.progressTimer = setTimeout(() => {
      if (this.state.terminal) return;
      void this.updateCard('running', this.state.detail)
        .then(
          () => {
            this.state.consecutiveProgressFailures = 0;
          },
          error => {
            this.state.consecutiveProgressFailures = Math.min(4, this.state.consecutiveProgressFailures + 1);
            logDeliveryFailure('progress_timer_card_update', error);
          },
        )
        .finally(() => {
          if (!this.state.terminal) this.scheduleProgressUpdate();
        });
    }, delayMs);
    this.state.progressTimer.unref();
  }
}

export interface ActiveTaskSummary {
  taskId: string;
  botId: string;
  cardTitle: string;
  elapsedMs: number;
  detail: string;
}

export class TaskSessionManager {
  private readonly activeTasks = new Map<string, ActiveTaskState>();

  listActive(now = Date.now()): ActiveTaskSummary[] {
    return [...this.activeTasks.values()]
      .filter(task => !task.terminal)
      .sort((a, b) => a.startedAt - b.startedAt)
      .map(task => {
        const singleLine = task.detail.replace(/[\r\n\t]+/gu, ' ').replace(/\s+/gu, ' ').trim();
        const detail = singleLine.length > 80 ? `${singleLine.slice(0, 79).trimEnd()}…` : singleLine;
        return {
          taskId: task.taskId,
          botId: task.botId,
          cardTitle: task.cardTitle,
          elapsedMs: Math.max(0, now - task.startedAt),
          detail,
        };
      });
  }

  create(params: {
    taskId: string;
    botId: string;
    cardTitle: string;
    requesterOpenId: string;
    initialDetail: string;
    useCard: boolean;
    fallbackOnCardError: boolean;
    progressIntervalMs?: number;
    delivery: DeliveryChannel;
  }): TaskSession {
    return new TaskSession({
      taskId: params.taskId,
      botId: params.botId,
      cardTitle: params.cardTitle,
      requesterOpenId: params.requesterOpenId,
      controller: new AbortController(),
      startedAt: Date.now(),
      useCard: params.useCard,
      fallbackOnCardError: params.fallbackOnCardError,
      progressIntervalMs: params.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS,
      consecutiveProgressFailures: 0,
      delivery: params.delivery,
      terminal: false,
      detail: params.initialDetail,
      cardUpdateQueue: Promise.resolve(),
    }, this.activeTasks);
  }

  handleCancelAction(botId: string, action: CardAction): CardActionResponse | undefined {
    if (action.value.action !== 'cancel_task' || typeof action.value.taskId !== 'string') return undefined;
    const task = this.activeTasks.get(action.value.taskId);
    if (!task || task.terminal || !task.useCard) return { toast: { type: 'warning', content: '任务已结束或不存在。' } };
    if (task.botId !== botId || task.cardMessageId !== action.messageId || task.requesterOpenId !== action.operatorOpenId) {
      return { toast: { type: 'error', content: '只有任务发起人可以终止此任务。' } };
    }
    if (task.controller.signal.aborted) return { toast: { type: 'info', content: '终止指令已发送，请稍候。' } };
    task.controller.abort();
    return { toast: { type: 'success', content: '已发送终止指令。' } };
  }

  /**
   * Aborts all in-flight tasks during service shutdown and best-effort updates active cards to cancelled
   * within the given deadline so users are not left staring at stuck "running" cards.
   */
  async abortAllForShutdown(timeoutMs = 2_000): Promise<void> {
    const updates: Array<Promise<void>> = [];
    for (const task of [...this.activeTasks.values()]) {
      if (task.progressTimer) {
        clearTimeout(task.progressTimer);
        task.progressTimer = undefined;
      }
      const wasTerminal = task.terminal;
      task.terminal = true;
      task.controller.abort();
      if (!wasTerminal) {
        task.detail = '服务正在关闭，任务已终止';
        if (task.useCard) {
          if (task.cardMessageId && task.delivery.updateCard) {
            updates.push(
              enqueueCardUpdate(task, 'cancelled', task.detail)
                .catch(err => logDeliveryFailure('shutdown_cancelled_card_update', err)),
            );
          } else if (task.startCardPromise) {
            updates.push(task.startCardPromise.catch(() => {}));
          }
        }
      }
    }
    if (updates.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(updates),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }
}
