import { randomUUID } from 'node:crypto';
import type { Config, BotConfig } from './config.js';
import { buildPrompt, type Action, type Report } from './protocol.js';
import type { IncomingMessage } from '../im/messages.js';
import { buildAnswerContinuationCard, buildTaskCard, splitMarkdownAnswer, type CardJson } from '../im/card.js';
import type { CardAction, CardActionResponse } from '../im/feishu.js';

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

export type RunAi = (bot: BotConfig, prompt: string, signal?: AbortSignal) => Promise<Action>;
export type Reply = (botId: string, messageId: string, text: string) => Promise<void>;
export interface TaskCardPorts {
  replyCard(botId: string, messageId: string, card: CardJson): Promise<string>;
  updateCard(botId: string, cardMessageId: string, card: CardJson): Promise<void>;
}

interface ActiveTask {
  botId: string;
  requesterOpenId: string;
  controller: AbortController;
  startedAt: number;
  sourceMessageId: string;
  cardMessageId?: string;
  terminal: boolean;
  detail: string;
  cardUpdateQueue: Promise<void>;
  progressTimer?: ReturnType<typeof setTimeout>;
}

export class Team {
  private readonly seen = new Map<string, number>();
  private active = 0;
  private readonly activeTasks = new Map<string, ActiveTask>();
  private readonly bots: Map<string, BotConfig>;
  constructor(private readonly config: Config, private readonly runAi: RunAi, private readonly reply: Reply, private readonly cards?: TaskCardPorts) {
    this.bots = new Map(config.bots.map(bot => [bot.id, bot]));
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
    if (!message.text) { await this.reply(botId, message.messageId, '请在 @ 后输入你的问题或任务。'); return; }
    if (message.text.length > 12000) { await this.reply(botId, message.messageId, '问题过长，请控制在 12000 个字符以内。'); return; }
    if (this.active >= 4) { await this.reply(botId, message.messageId, '当前已有 4 个任务正在执行，请稍后重新发送。'); return; }
    this.active++;
    const taskId = randomUUID().slice(0, 8);
    const send = (id: string, text: string) => this.reply(id, message.messageId, text);
    const controller = new AbortController();
    const task: ActiveTask = {
      botId,
      requesterOpenId: message.senderOpenId,
      controller,
      startedAt: Date.now(),
      sourceMessageId: message.messageId,
      terminal: false,
      detail: '正在处理',
      cardUpdateQueue: Promise.resolve(),
    };
    const useCard = bot.defaultCli === 'claude' && this.cards !== undefined;
    if (useCard) this.activeTasks.set(taskId, task);
    const reports: Report[] = [];
    let stage = 'acknowledgement';
    try {
      if (useCard) {
        task.cardMessageId = await this.cards!.replyCard(botId, message.messageId, buildTaskCard({ title: bot.id, status: 'running', detail: '正在处理', taskId }));
        this.scheduleProgressUpdate(task);
      } else {
        await send(botId, `已收到，正在处理。任务编号 ${taskId}`);
      }
      console.info(`[任务 ${taskId}] 开始 bot=${botId}`);
      for (let dispatched = 0; ; dispatched++) {
        stage = botId === this.config.teamLeader ? 'ceo_cli' : 'member_cli';
        const action = await this.runAi(bot, buildPrompt(bot, botId === this.config.teamLeader, this.config.bots, message.text, reports, this.config.maxDispatches - dispatched), controller.signal);
        if (controller.signal.aborted) throw new Error('任务已取消');
        if (action.action === 'reply') {
          stage = 'final_reply';
          if (useCard) {
            task.terminal = true;
            const answerParts = splitMarkdownAnswer(action.text);
            await this.updateTaskCard(task, 'success', '执行完成', answerParts[0]);
            for (let index = 1; index < answerParts.length; index++) {
              await this.cards!.replyCard(botId, task.sourceMessageId, buildAnswerContinuationCard(bot.id, index + 1, answerParts.length, answerParts[index]!));
            }
          }
          else await send(botId, action.text);
          return;
        }
        if (botId !== this.config.teamLeader) { stage = 'action_validation'; throw new Error('仅团队负责人可以派发任务'); }
        if (dispatched >= this.config.maxDispatches) {
          stage = 'final_reply';
          const summary = `任务 ${taskId} 已达到派发上限 ${this.config.maxDispatches}。请缩小任务范围后重试。${reports.length ? `\n\n已完成的成员结果\n${reports.map(report => `${report.memberId}\n${report.result}`).join('\n\n')}` : ''}`;
          if (useCard) {
            task.terminal = true;
            await this.updateTaskCard(task, 'success', '已达到派发上限', summary);
          } else {
            await send(botId, summary);
          }
          return;
        }
        const target = this.bots.get(action.targetBotId);
        if (!target || target.id === botId) { stage = 'action_validation'; throw new Error('派发目标无效'); }
        console.info(`[任务 ${taskId}] 派发 ${botId} -> ${target.id} 次数=${dispatched + 1}`);
        stage = 'dispatch_progress_reply';
        if (useCard) await this.updateTaskCard(task, 'running', `任务已派发给 ${target.id}。\n${action.text}`);
        else await send(botId, `任务 ${taskId} 已派发给 ${target.id}。\n${action.text}`);
        const instruction = JSON.stringify({ originalGoal: message.text, task: action.text, instruction: action.instruction });
        stage = 'member_cli';
        const result = await this.runAi(target, buildPrompt(target, false, this.config.bots, instruction, [], 0), controller.signal);
        if (controller.signal.aborted) throw new Error('任务已取消');
        if (result.action !== 'reply') { stage = 'action_validation'; throw new Error('成员禁止派发任务'); }
        reports.push({ memberId: target.id, instruction: action.instruction, result: result.text });
        console.info(`[任务 ${taskId}] ${target.id} 结果已交回 CEO 助理`);
      }
    } catch (error) {
      if (controller.signal.aborted) {
        if (useCard && !task.terminal) {
          task.terminal = true;
          await this.updateTaskCard(task, 'cancelled', '任务已终止');
        }
        return;
      }
      console.error(`[任务 ${taskId}] 处理失败 bot=${botId} stage=${stage} ${failureDetails(error)}`);
      if (useCard) {
        task.terminal = true;
        const detail = '任务处理失败。请检查本地 CLI 登录状态、CLI 版本、调用超时和飞书权限后重试。';
        if (task.cardMessageId) await this.updateTaskCard(task, 'failed', detail);
        else await send(botId, detail);
      }
      else await send(botId, `任务 ${taskId} 处理失败。请检查本地 CLI 登录状态、CLI 版本、调用超时和飞书权限后重试。`);
    } finally {
      if (task.progressTimer) clearTimeout(task.progressTimer);
      this.activeTasks.delete(taskId);
      this.active--;
      console.info(`[任务 ${taskId}] 结束 bot=${botId}`);
    }
  }

  async handleCardAction(botId: string, action: CardAction): Promise<CardActionResponse | undefined> {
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

  private async updateTaskCard(task: ActiveTask, status: 'running' | 'success' | 'failed' | 'cancelled', detail: string, answer?: string): Promise<void> {
    if (!task.cardMessageId || !this.cards) return;
    task.detail = detail;
    const card = buildTaskCard({
      title: task.botId,
      status,
      detail,
      answer,
      taskId: '',
      durationMs: Date.now() - task.startedAt,
    });
    const update = task.cardUpdateQueue.then(() => this.cards!.updateCard(task.botId, task.cardMessageId!, card));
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
