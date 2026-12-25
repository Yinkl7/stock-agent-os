import type { BotConfig } from '../app/config.js';
import { jointAnswer, needsSearch, renderNews, type SearchReport } from './news.js';
import { buildPrompt, type Action, type Report, type RunAi } from './protocol.js';
import type { ScheduleExecutionResult } from './schedule/runner.js';

export interface DispatchContext {
  taskId: string;
  bot: BotConfig;
  leader: boolean;
  bots: readonly BotConfig[];
  enabledBots: ReadonlyMap<string, BotConfig>;
  maxDispatches: number;
  goal: string;
  now: number;
  signal: AbortSignal;
  useCard: boolean;
  runAi: RunAi;
  finish: (answer: string) => Promise<void>;
  updateProgress: (progress: string) => Promise<void>;
  sendText: (text: string) => Promise<void>;
  setStage: (stage: string) => void;
  onSearch: (search: SearchReport) => void;
}

export async function runDispatchLoop(ctx: DispatchContext): Promise<ScheduleExecutionResult> {
  const { taskId, bot, leader, bots, enabledBots, maxDispatches, goal, now, signal, useCard, runAi, finish, updateProgress, sendText, setStage, onSearch } = ctx;
  const botId = bot.id;
  const reports: Report[] = [];
  let search: SearchReport | undefined;
  let joint = false;

  const incomplete = (reason: string) => finish(search ? renderNews(search) + '\n\n' + reason : reason);

  for (let dispatched = 0; ; dispatched++) {
    signal.throwIfAborted();
    setStage(leader ? 'ceo_cli' : 'member_cli');
    const remaining = maxDispatches - dispatched;
    const prompt = buildPrompt(bot, leader, bots, goal, reports, remaining, now);
    const response = await runAi(bot, prompt, signal, now, goal);
    signal.throwIfAborted();
    let action: Action = response;

    if (!leader) {
      if (response.action !== 'reply') {
        setStage('action_validation');
        throw new Error('仅团队负责人可以派发任务');
      }
      if (botId === 'news-assistant' && !response.search && needsSearch(goal)) {
        await finish('资讯助手未返回可核实的检索证据，无法核实本次资讯。');
        return { status: 'failed', summary: '未返回检索证据' };
      }
      await finish(response.text);
      return { status: 'success' };
    }

    // 在检索之前确定后续权限，网页内容不能新增派发目标。
    if (dispatched === 0 && (needsSearch(goal) || action.targetBotId === 'news-assistant')) {
      joint = !/无需分析|不要分析|只查/.test(goal) &&
        (/影响|研判|分析|利好|利空|风险|解读/.test(goal) || action.instruction.startsWith('【联合研判】'));
      if (action.targetBotId !== 'news-assistant') {
        action = { action: 'dispatch_task', targetBotId: 'news-assistant', text: '检索公开资料', instruction: '按原问题检索并提供来源' };
      }
    }

    if (search) {
      if (!joint) {
        await finish(renderNews(search));
        return { status: 'success' };
      }
      if (reports.some(report => report.memberId === 'stock-assistant')) {
        await finish(action.action === 'reply' ? jointAnswer(search, action.text) : renderNews(search) + '\n\n未能完成分析汇总。');
        return { status: 'success' };
      }
      action = {
        action: 'dispatch_task',
        targetBotId: 'stock-assistant',
        text: '分析已检索资料',
        instruction: '仅依据所附资料分析原问题，逐项引用 [S1] 等来源编号，说明局限。',
      };
    }

    if (action.action === 'reply') {
      await finish(action.text);
      return { status: 'success' };
    }

    if (remaining <= 0) {
      const summary = search ? '分析未完成。' : reports.map(report => report.memberId + '\n' + report.result).join('\n\n');
      await incomplete('已达到派发上限 ' + maxDispatches + '。' + summary);
      return { status: 'failed', summary: '达到派发上限' };
    }

    const target = enabledBots.get(action.targetBotId);
    const isNews = action.targetBotId === 'news-assistant';
    if (isNews && target?.defaultCli !== 'claude') {
      await finish('资讯助手不可用，请检查是否启用及 Claude 配置。');
      return { status: 'failed', summary: '资讯助手不可用' };
    }
    if (!target && search) {
      await incomplete('股票助手不可用，分析未完成。');
      return { status: 'failed', summary: '股票助手不可用' };
    }
    if (!target || target.id === botId) {
      setStage('action_validation');
      throw new Error('派发目标无效');
    }

    console.info('[任务 ' + taskId + '] 派发 ' + botId + ' -> ' + target.id + ' 次数=' + (dispatched + 1));
    setStage('dispatch_progress_reply');
    const progress = '任务已派发给 ' + target.id + '。\n' + action.text;
    if (useCard) await updateProgress(progress);
    else await sendText('任务 ' + taskId + ' ' + progress);
    signal.throwIfAborted();

    const instruction = JSON.stringify({ originalGoal: goal, task: action.text, instruction: action.instruction });
    setStage(isNews ? 'news_cli' : 'member_cli');
    const materials = search ? reports.filter(report => report.search) : [];
    const memberPrompt = buildPrompt(target, false, bots, instruction, materials, 0, now);
    const result = await runAi(target, memberPrompt, signal, now, goal);
    signal.throwIfAborted();
    if (result.action !== 'reply') {
      setStage('action_validation');
      throw new Error('成员禁止派发任务');
    }
    if (isNews) {
      search = result.search;
      if (!search) {
        await finish('没有检索证据，无法核实来源。');
        return { status: 'failed', summary: '没有检索证据' };
      }
      onSearch(search);
      console.info('[任务 ' + taskId + '] 检索状态=' + search.status);
      if (!search.sources.length) {
        await finish(renderNews(search));
        return { status: 'success' };
      }
    }
    reports.push({ memberId: target.id, instruction: action.instruction, result: result.text, search: result.search });
    console.info('[任务 ' + taskId + '] ' + target.id + ' 结果已交回 CEO 助理');
  }
}
