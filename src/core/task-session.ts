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
  delivery: DeliveryChannel;
  cardMessageId?: string;
  terminal: boolean;
  detail: string;
  cardUpdateQueue: Promise<void>;
  progressTimer?: ReturnType<typeof setTimeout>;
}

export class TaskSession {
  constructor(
    private readonly state: ActiveTaskState,
    private readonly registry: Map<string, ActiveTaskState>,
  ) {
    if (state.useCard) registry.set(state.taskId, state);
  }

  get signal(): AbortSignal {
    return this.state.controller.signal;
  }

  setDetail(detail: string): void {
    this.state.detail = detail.length > 4000 ? splitMarkdownAnswer(detail)[0]! : detail;
  }

  async startProgressCard(): Promise<void> {
    if (!this.state.useCard || !this.state.delivery.sendCard) return;
    try {
      this.state.cardMessageId = await this.state.delivery.sendCard(buildTaskCard({
        title: this.state.cardTitle,
        status: 'running',
        detail: this.state.detail,
        taskId: this.state.taskId,
      }));
      this.scheduleProgressUpdate();
    } catch (error) {
      if (!this.state.fallbackOnCardError) throw error;
      console.warn('[飞书] 进度卡片发送失败，改用文字回复');
      await this.state.delivery.sendText(this.state.detail);
    }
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
    if (this.state.progressTimer) clearTimeout(this.state.progressTimer);
    try {
      await this.updateCard('running', preview);
    } catch (error) {
      if (error === this.state.controller.signal.reason && this.state.controller.signal.aborted) throw error;
      console.warn('[飞书] 阶段进度卡片更新失败，将在下次计时继续尝试');
    } finally {
      if (!this.state.terminal) this.scheduleProgressUpdate();
    }
  }

  async finishInPlace(fullMarkdown: string, quickAddStocks?: StockCardEntry[]): Promise<void> {
    this.state.controller.signal.throwIfAborted();
    if (!this.state.cardMessageId || !this.state.delivery.updateCard) {
      return this.finish(fullMarkdown, quickAddStocks);
    }

    const candidateCard = buildTaskCard({
      title: this.state.cardTitle,
      status: 'success',
      detail: '执行完成',
      answer: fullMarkdown,
      taskId: this.state.taskId,
      durationMs: Date.now() - this.state.startedAt,
      quickAddStocks,
    });

    if (estimateCardBytes(candidateCard) <= SAFE_SINGLE_CARD_BYTES) {
      this.state.terminal = true;
      if (this.state.progressTimer) clearTimeout(this.state.progressTimer);
      try {
        await this.updateCard('success', '执行完成', fullMarkdown, quickAddStocks);
        return;
      } catch (error) {
        if (!this.state.fallbackOnCardError) throw error;
        console.warn('[飞书] 单卡完整更新失败，降级为分页卡片或文字回复');
        return this.finish(fullMarkdown, quickAddStocks);
      }
    }

    await this.finishByByteChunks(fullMarkdown, quickAddStocks);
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

  private async finishByByteChunks(fullMarkdown: string, quickAddStocks?: StockCardEntry[]): Promise<void> {
    this.state.terminal = true;
    if (this.state.progressTimer) clearTimeout(this.state.progressTimer);
    const parts = splitMarkdownAnswer(fullMarkdown, 3_500);
    for (const [index, part] of parts.entries()) {
      this.state.controller.signal.throwIfAborted();
      const footerStocks = index === parts.length - 1 ? quickAddStocks : undefined;
      try {
        if (index === 0) {
          await this.updateCard('success', '执行完成', part, footerStocks);
        } else if (this.state.delivery.sendContinuationCard) {
          await this.state.delivery.sendContinuationCard(
            buildAnswerContinuationCard(this.state.cardTitle, index + 1, parts.length, part, footerStocks),
          );
          if (index + 1 < parts.length) await delayAbortable(250, this.state.controller.signal);
        } else {
          await this.state.delivery.sendText(part);
        }
      } catch (error) {
        if (!this.state.fallbackOnCardError) throw error;
        console.warn('[飞书] 续卡发送失败，改用文字回复剩余内容');
        if (index === 0) {
          await this.updateCard('success', '执行完成，详细内容已改用文字回复。', '执行完成，详细内容已改用文字回复。').catch(() => {});
        }
        return this.state.delivery.sendText(parts.slice(index).join('\n\n'));
      }
    }
  }

  async finish(answer: string, quickAddStocks?: StockCardEntry[]): Promise<void> {
    this.state.controller.signal.throwIfAborted();
    if (!this.state.cardMessageId) {
      if (quickAddStocks?.length && this.state.delivery.sendCard) {
        const sent = await this.state.delivery.sendCard(buildStockDataCard(this.state.cardTitle, answer, quickAddStocks))
          .then(() => true)
          .catch(() => false);
        if (sent) return;
      }
      return this.state.delivery.sendText(answer);
    }

    this.state.terminal = true;
    const parts = splitMarkdownAnswer(answer);
    for (const [index, part] of parts.entries()) {
      const footerStocks = index === parts.length - 1 ? quickAddStocks : undefined;
      try {
        if (index === 0) {
          await this.updateCard('success', '执行完成', part, footerStocks);
        } else if (this.state.delivery.sendContinuationCard) {
          await this.state.delivery.sendContinuationCard(
            buildAnswerContinuationCard(this.state.cardTitle, index + 1, parts.length, part, footerStocks),
          );
        } else {
          await this.state.delivery.sendText(part);
        }
      } catch (error) {
        if (!this.state.fallbackOnCardError) throw error;
        console.warn('[飞书] 结果卡片发送失败，改用文字回复剩余内容');
        if (index === 0) {
          await this.updateCard('success', '执行完成，详细内容已改用文字回复。', '执行完成，详细内容已改用文字回复。').catch(() => {});
        }
        return this.state.delivery.sendText(parts.slice(index).join('\n\n'));
      }
    }
  }

  async markCancelled(): Promise<void> {
    if (this.state.useCard && !this.state.terminal) {
      this.state.terminal = true;
      await this.updateCard('cancelled', '任务已终止').catch(() => {});
    }
  }

  async fail(textDetail: string, cardDetail: string): Promise<void> {
    if (this.state.useCard) {
      this.state.terminal = true;
      if (this.state.cardMessageId) await this.updateCard('failed', cardDetail).catch(() => {});
      else await this.state.delivery.sendText(cardDetail).catch(() => {});
      return;
    }
    await this.state.delivery.sendText(textDetail).catch(() => {});
  }

  dispose(): void {
    if (this.state.progressTimer) clearTimeout(this.state.progressTimer);
    this.registry.delete(this.state.taskId);
  }

  private async updateCard(
    status: 'running' | 'success' | 'failed' | 'cancelled',
    detail: string,
    answer?: string,
    quickAddStocks?: StockCardEntry[],
  ): Promise<void> {
    if (!this.state.cardMessageId || !this.state.delivery.updateCard) return;
    this.state.detail = detail;
    const card = buildTaskCard({
      title: this.state.cardTitle,
      status,
      detail,
      answer,
      taskId: this.state.taskId,
      durationMs: Date.now() - this.state.startedAt,
      quickAddStocks,
    });
    const update = this.state.cardUpdateQueue.then(() => this.state.delivery.updateCard!(this.state.cardMessageId!, card));
    this.state.cardUpdateQueue = update.catch(() => {});
    await update;
  }

  private scheduleProgressUpdate(): void {
    this.state.progressTimer = setTimeout(() => {
      if (this.state.terminal) return;
      void this.updateCard('running', this.state.detail).catch(() => {
        console.warn('[飞书] 执行计时卡片更新失败');
      }).finally(() => {
        if (!this.state.terminal) this.scheduleProgressUpdate();
      });
    }, this.state.progressIntervalMs);
    this.state.progressTimer.unref();
  }
}

export class TaskSessionManager {
  private readonly activeTasks = new Map<string, ActiveTaskState>();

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
      progressIntervalMs: params.progressIntervalMs ?? 1000,
      delivery: params.delivery,
      terminal: false,
      detail: params.initialDetail,
      cardUpdateQueue: Promise.resolve(),
    }, this.activeTasks);
  }

  handleCancelAction(botId: string, action: CardAction): CardActionResponse | undefined {
    if (action.value.action !== 'cancel_task' || typeof action.value.taskId !== 'string') return undefined;
    const task = this.activeTasks.get(action.value.taskId);
    if (!task || task.terminal) return { toast: { type: 'warning', content: '任务已结束或不存在。' } };
    if (task.botId !== botId || task.cardMessageId !== action.messageId || task.requesterOpenId !== action.operatorOpenId) {
      return { toast: { type: 'error', content: '只有任务发起人可以终止此任务。' } };
    }
    if (task.controller.signal.aborted) return { toast: { type: 'info', content: '终止指令已发送，请稍候。' } };
    task.controller.abort();
    return { toast: { type: 'success', content: '已发送终止指令。' } };
  }
}
