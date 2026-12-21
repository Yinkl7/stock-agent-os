import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { Config, BotConfig } from './config.js';
import { jointAnswer, needsSearch, renderNews, type SearchReport } from './news.js';
import { buildPrompt, type Action, type AiResult, type Report } from './protocol.js';
import type { IncomingMessage } from '../im/messages.js';
import { buildAnswerContinuationCard, buildTaskCard, splitMarkdownAnswer, type CardJson } from '../im/card.js';
import type { CardAction, CardActionResponse } from '../im/feishu.js';
import { resolveStockTargets, StockListStore } from './stocks.js';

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

export type RunAi = (bot: BotConfig, prompt: string, signal?: AbortSignal, receivedAt?: number, goal?: string) => Promise<AiResult>;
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
  private readonly stocks: StockListStore;
  constructor(private readonly config: Config, private readonly runAi: RunAi, private readonly reply: Reply, private readonly cards?: TaskCardPorts) {
    this.bots = new Map(config.bots.filter(bot => bot.enabled).map(bot => [bot.id, bot]));
    this.stocks = new StockListStore(config.stockListPath ?? resolve('config/stocks/owner.json'));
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
    if (botId === 'news-assistant' && message.text.startsWith('/股票')) {
      await this.handleStockCommand(message);
      return;
    }
    if (botId === 'news-assistant' && /公告/.test(message.text) && this.config.ownerOpenId) {
      if (message.senderOpenId !== this.config.ownerOpenId) {
        await this.reply(botId, message.messageId, '你的 Open ID 尚未配置为股票负责人，无法查询个人股票清单。');
        return;
      }
      await this.handleStockAnnouncements(bot, message);
      return;
    }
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
    const leader = botId === this.config.teamLeader;
    let search: SearchReport | undefined;
    let joint = false;
    const finish = async (answer: string) => {
      controller.signal.throwIfAborted();
      stage = 'final_reply';
      if (!useCard) return send(botId, answer);
      task.terminal = true;
      const parts = splitMarkdownAnswer(answer);
      await this.updateTaskCard(task, 'success', '执行完成', parts[0]);
      for (let i = 1; i < parts.length; i++) {
        await this.cards!.replyCard(botId, task.sourceMessageId, buildAnswerContinuationCard(bot.id, i+1, parts.length, parts[i]!));
      }
    };
    const incomplete = (reason: string) => finish(search ? renderNews(search)+'\n\n'+reason : reason);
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
        controller.signal.throwIfAborted();
        stage = leader ? 'ceo_cli' : 'member_cli';
        const remaining = this.config.maxDispatches - dispatched;
        const prompt = buildPrompt(bot, leader, this.config.bots, message.text, reports, remaining, now);
        const response = await this.runAi(bot, prompt, controller.signal, now, message.text);
        controller.signal.throwIfAborted();
        let action: Action = response;
        if (!leader) {
          if (response.action !== 'reply') { stage = 'action_validation'; throw new Error('仅团队负责人可以派发任务'); }
          if (botId === 'news-assistant' && !response.search && needsSearch(message.text)) {
            await finish('资讯助手未返回可核实的检索证据，无法核实本次资讯。');
          } else await finish(response.text);
          return;
        }
        // 在检索之前确定后续权限，网页内容不能新增派发目标。
        if (dispatched === 0 && (needsSearch(message.text) || action.targetBotId === 'news-assistant')) {
          joint = !/无需分析|不要分析|只查/.test(message.text) &&
            (/影响|研判|分析|利好|利空|风险|解读/.test(message.text) || action.instruction.startsWith('【联合研判】'));
          if (action.targetBotId !== 'news-assistant') {
            action = { action: 'dispatch_task', targetBotId: 'news-assistant', text: '检索公开资料', instruction: '按原问题检索并提供来源' };
          }
        }
        if (search) {
          if (!joint) { await finish(renderNews(search)); return; }
          if (reports.some(r => r.memberId === 'stock-assistant')) {
            await finish(action.action === 'reply' ? jointAnswer(search, action.text) : renderNews(search)+'\n\n未能完成分析汇总。');
            return;
          }
          action = { action: 'dispatch_task', targetBotId: 'stock-assistant', text: '分析已检索资料', instruction: '仅依据所附资料分析原问题，逐项引用 [S1] 等来源编号，说明局限。' };
        }
        if (action.action === 'reply') { await finish(action.text); return; }
        if (remaining <= 0) {
          const summary = search ? '分析未完成。' : reports.map(report => report.memberId+'\n'+report.result).join('\n\n');
          await incomplete('已达到派发上限 '+this.config.maxDispatches+'。'+summary);
          return;
        }
        const target = this.bots.get(action.targetBotId);
        const isNews = action.targetBotId === 'news-assistant';
        if (isNews && target?.defaultCli !== 'claude') { await finish('资讯助手不可用，请检查是否启用及 Claude 配置。'); return; }
        if (!target && search) { await incomplete('股票助手不可用，分析未完成。'); return; }
        if (!target || target.id === botId) { stage = 'action_validation'; throw new Error('派发目标无效'); }
        console.info('[任务 '+taskId+'] 派发 '+botId+' -> '+target.id+' 次数='+(dispatched+1));
        stage = 'dispatch_progress_reply';
        const progress = '任务已派发给 '+target.id+'。\n'+action.text;
        if (useCard) await this.updateTaskCard(task, 'running', progress);
        else await send(botId, '任务 '+taskId+' '+progress);
        controller.signal.throwIfAborted();
        const instruction = JSON.stringify({ originalGoal: message.text, task: action.text, instruction: action.instruction });
        stage = isNews ? 'news_cli' : 'member_cli';
        const materials = search ? reports.filter(r => r.search) : [];
        const memberPrompt = buildPrompt(target, false, this.config.bots, instruction, materials, 0, now);
        const result = await this.runAi(target, memberPrompt, controller.signal, now, message.text);
        controller.signal.throwIfAborted();
        if (result.action !== 'reply') { stage = 'action_validation'; throw new Error('成员禁止派发任务'); }
        if (isNews) {
          search = result.search;
          if (!search) { await finish('没有检索证据，无法核实来源。'); return; }
          console.info('[任务 '+taskId+'] 检索状态='+search.status);
          if (!search.sources.length) { await finish(renderNews(search)); return; }
        }
        reports.push({ memberId: target.id, instruction: action.instruction, result: result.text, search: result.search });
        console.info('[任务 '+taskId+'] '+target.id+' 结果已交回 CEO 助理');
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
      if (stage === 'news_cli' || (botId === 'news-assistant' && stage === 'member_cli')) {
        await finish(error instanceof Error && error.message === 'AI 调用超时' ? '检索超时，请稍后重试。' : '检索失败，请检查 Claude 检索配置或稍后重试。');
        return;
      }
      if (search && (stage === 'member_cli' || stage === 'ceo_cli' || stage === 'action_validation')) {
        await incomplete(stage === 'ceo_cli' ? '汇总失败，请稍后重试。' : '股票分析失败，请稍后重试。');
        return;
      }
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

  private async handleStockCommand(message: IncomingMessage): Promise<void> {
    const respond = (text: string) => this.reply('news-assistant', message.messageId, text);
    if (!this.config.ownerOpenId) { await respond('负责人尚未配置 OWNER_OPEN_ID。'); return; }
    if (message.senderOpenId !== this.config.ownerOpenId) { await respond('你的 Open ID 尚未配置为股票负责人，无法访问个人清单。'); return; }
    const command = message.text.trim();
    try {
      if (command === '/股票列表') {
        const stocks = await this.stocks.list();
        await respond(stocks.length
          ? `当前股票清单共 ${stocks.length} 只\n${stocks.map(stock => `- ${stock.code} ${stock.name}`).join('\n')}`
          : '股票清单为空，可用 /股票添加 <代码> <名称> 添加股票。');
        return;
      }
      const add = /^\/股票添加\s+(\S+)\s+([\s\S]+)$/.exec(command);
      if (add) {
        const code = add[1]!.trim();
        const name = add[2]!.trim();
        if (!code || !name) { await respond('命令用法：/股票添加 <代码> <名称>'); return; }
        const result = await this.stocks.add({ code, name });
        await respond(result === 'added' ? `已添加 ${code} ${name}。` : `股票 ${code} 已在清单中，未重复添加。`);
        return;
      }
      const remove = /^\/股票删除\s+(\S+)$/.exec(command);
      if (remove) {
        const code = remove[1]!.trim();
        const result = await this.stocks.remove(code);
        await respond(result === 'removed' ? `已删除 ${code}。` : `清单中没有 ${code}，未修改。`);
        return;
      }
      await respond('命令用法：/股票列表、/股票添加 <代码> <名称>、/股票删除 <代码>');
    } catch {
      await respond('股票清单读取或保存失败，请检查清单文件。');
    }
  }

  private async handleStockAnnouncements(bot: BotConfig, message: IncomingMessage): Promise<void> {
    const respond = (text: string) => this.reply('news-assistant', message.messageId, text);
    try {
      const stocks = await this.stocks.list();
      const targets = resolveStockTargets(message.text, stocks) ?? stocks;
      if (!targets.length) {
        await respond('股票清单为空，可用 /股票添加 <代码> <名称> 添加股票后再查询公告。');
        return;
      }
      const now = Date.now();
      const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(now);
      const explicitDate = message.text.match(/\d{4}-\d{2}-\d{2}/)?.[0];
      const emptyDateLabel = explicitDate ?? (/昨天|昨日/.test(message.text) ? '昨天' : '今天');
      const blocks: string[] = [];
      for (const target of targets) {
        const stockLabel = target.code ? `${target.code} ${target.name}` : target.name;
        const dateInstruction = /\d{4}-\d{2}-\d{2}|今天|今日|昨天|昨日/.test(message.text)
          ? '' : ` 默认查询北京时间今天（${today}）。`;
        const goal = `${message.text}\n查询股票：${stockLabel}。${dateInstruction}`;
        const prompt = buildPrompt(bot, false, this.config.bots, goal, [], 0, now);
        try {
          const result = await this.runAi(bot, prompt, undefined, now, goal);
          const report = result.search;
          const rendered = report?.status === 'empty' && report.sources.length === 0 && report.supplement.length === 0
            ? `公开检索结果中暂未发现${emptyDateLabel}发布的公告。`
            : report ? renderNews(report) : '本次未返回可核实的公告检索结果。';
          blocks.push(`## ${stockLabel}\n${rendered}`);
        } catch (error) {
          const detail = error instanceof Error && error.message === 'AI 调用超时' ? '查询超时。' : '查询失败。';
          blocks.push(`## ${stockLabel}\n${detail}`);
        }
      }
      await respond(blocks.join('\n\n'));
    } catch {
      await respond('股票清单读取失败，请检查清单文件。');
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
