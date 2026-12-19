import { randomUUID } from 'node:crypto';
import type { Config, BotConfig } from './config.js';
import { buildPrompt, type Action, type Report } from './protocol.js';
import type { IncomingMessage } from '../im/messages.js';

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

export type RunAi = (bot: BotConfig, prompt: string) => Promise<Action>;
export type Reply = (botId: string, messageId: string, text: string) => Promise<void>;

export class Team {
  private readonly seen = new Map<string, number>();
  private active = 0;
  private readonly bots: Map<string, BotConfig>;
  constructor(private readonly config: Config, private readonly runAi: RunAi, private readonly reply: Reply) {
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
    const reports: Report[] = [];
    let stage = 'acknowledgement';
    try {
      await send(botId, `已收到，正在处理。任务编号 ${taskId}`);
      console.info(`[任务 ${taskId}] 开始 bot=${botId}`);
      for (let dispatched = 0; ; dispatched++) {
        stage = botId === this.config.teamLeader ? 'ceo_cli' : 'member_cli';
        const action = await this.runAi(bot, buildPrompt(bot, botId === this.config.teamLeader, this.config.bots, message.text, reports, this.config.maxDispatches - dispatched));
        if (action.action === 'reply') { stage = 'final_reply'; await send(botId, action.text); return; }
        if (botId !== this.config.teamLeader) { stage = 'action_validation'; throw new Error('仅团队负责人可以派发任务'); }
        if (dispatched >= this.config.maxDispatches) {
          stage = 'final_reply';
          await send(botId, `任务 ${taskId} 已达到派发上限 ${this.config.maxDispatches}。请缩小任务范围后重试。${reports.length ? `\n\n已完成的成员结果\n${reports.map(report => `${report.memberId}\n${report.result}`).join('\n\n')}` : ''}`);
          return;
        }
        const target = this.bots.get(action.targetBotId);
        if (!target || target.id === botId) { stage = 'action_validation'; throw new Error('派发目标无效'); }
        console.info(`[任务 ${taskId}] 派发 ${botId} -> ${target.id} 次数=${dispatched + 1}`);
        stage = 'dispatch_progress_reply';
        await send(botId, `任务 ${taskId} 已派发给 ${target.id}。\n${action.text}`);
        const instruction = JSON.stringify({ originalGoal: message.text, task: action.text, instruction: action.instruction });
        stage = 'member_cli';
        const result = await this.runAi(target, buildPrompt(target, false, this.config.bots, instruction, [], 0));
        if (result.action !== 'reply') { stage = 'action_validation'; throw new Error('成员禁止派发任务'); }
        reports.push({ memberId: target.id, instruction: action.instruction, result: result.text });
        console.info(`[任务 ${taskId}] ${target.id} 结果已交回 CEO 助理`);
      }
    } catch (error) {
      console.error(`[任务 ${taskId}] 处理失败 bot=${botId} stage=${stage} ${failureDetails(error)}`);
      await send(botId, `任务 ${taskId} 处理失败。请检查本地 CLI 登录状态、CLI 版本、调用超时和飞书权限后重试。`);
    } finally {
      this.active--;
      console.info(`[任务 ${taskId}] 结束 bot=${botId}`);
    }
  }
}
