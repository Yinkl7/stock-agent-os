import type { BotConfig } from '../app/config.js';
import {
  appendEvidenceToBundle,
  legacySearchOutcome,
  toPriorReports,
  type MemberExecutionOutcome,
} from './dispatch-evidence.js';
import { deliverCeoSynthesis } from './dispatch-synthesis.js';
import {
  localTime,
  needsSearch,
  renderEvidenceBundle,
  renderNews,
  type SearchReport,
} from './news.js';
import {
  buildPrompt,
  CAPABILITY_ALLOWLIST,
  normalizeDispatchCapability,
  type Action,
  type DispatchCapability,
  type EvidenceBundle,
  type PriorMemberReport,
  type Report,
  type RunAi,
  type TaskExecutionResult,
} from './protocol.js';

export type { MemberExecutionOutcome };

export interface DispatchMemberCall {
  targetBot: BotConfig;
  capability: DispatchCapability;
  goal: string;
  taskText: string;
  instruction: string;
  evidence: EvidenceBundle;
  reports: PriorMemberReport[];
  signal: AbortSignal;
  now: number;
  requesterOpenId: string;
  botOwnerOpenId: string | undefined;
  enforceOwner: boolean;
  quotedMessage?: string;
  onProgress?: (detail: string) => void;
}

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
  requesterOpenId?: string;
  botOwnerOpenId?: string;
  enforceOwner?: boolean;
  quotedMessage?: string;
  executeMember?: (call: DispatchMemberCall) => Promise<MemberExecutionOutcome>;
  onEvidence?: (bundle: EvidenceBundle) => void;
  onCandidates?: (stocks: { code: string; name: string }[]) => void;
}

function capabilityProgressLabel(botId: string, capability: DispatchCapability, step: number): string {
  if (botId === 'news-assistant') {
    if (capability === 'a_share_data') return `步骤 ${step}：资讯助手正在查询 AKTools 结构化数据…`;
    if (capability === 'a_share_notices') return `步骤 ${step}：资讯助手正在核对官方公告原文…`;
    if (capability === 'web_search') return `步骤 ${step}：资讯助手正在联网检索公开资讯…`;
    return `步骤 ${step}：资讯助手正在收集公开数据、公告与资讯…`;
  }
  if (botId === 'stock-assistant') {
    if (capability === 'watchlist_review') return `步骤 ${step}：股票助手正在生成自选股盘后复盘…`;
    if (capability === 'stock_deep_analysis') return `步骤 ${step}：股票助手正在执行个股深度分析…`;
    if (capability === 'stock_snapshot') return `步骤 ${step}：股票助手正在拉取基本面快照并分析…`;
    return `步骤 ${step}：股票助手正在依据已核实证据展开研究…`;
  }
  return `任务已派发给 ${botId}。`;
}

export async function runDispatchLoop(ctx: DispatchContext): Promise<TaskExecutionResult> {
  const {
    taskId,
    bot,
    leader,
    bots,
    enabledBots,
    maxDispatches,
    goal,
    now,
    signal,
    useCard,
    runAi,
    finish,
    updateProgress,
    sendText,
    setStage,
    onSearch,
    executeMember,
    onEvidence,
    onCandidates,
    requesterOpenId = '',
    botOwnerOpenId,
    enforceOwner = true,
    quotedMessage,
  } = ctx;
  const botId = bot.id;
  const reports: Report[] = [];
  const bundle: EvidenceBundle = {
    createdAt: `${localTime(now)} 北京时间`,
    items: [],
    gaps: [],
  };
  const seenKeys = new Set<string>();
  const seenGaps = new Set<string>();
  let search: SearchReport | undefined;
  let joint = false;
  let initialInstruction = '';
  let pendingAction: Action | undefined;

  const incomplete = (reason: string) => {
    const hasStructuredEvidence = bundle.items.some(item => item.kind !== 'web_search');
    if (bundle.items.length > 0 && (!search || hasStructuredEvidence)) {
      return finish(`${renderEvidenceBundle(bundle)}\n\n${reason}`);
    }
    return finish(search ? `${renderNews(search)}\n\n${reason}` : reason);
  };

  const progressReporter = (detail: string) => {
    if (useCard) void updateProgress(detail).catch(() => {});
  };

  for (let dispatched = 0; ; dispatched++) {
    signal.throwIfAborted();
    if (!leader) {
      setStage('member_cli');
      const prompt = buildPrompt(bot, false, bots, goal, reports, 0, now, undefined, quotedMessage);
      const response = await runAi(bot, prompt, signal, now, goal);
      signal.throwIfAborted();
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

    const remaining = maxDispatches - dispatched;
    let action: Action;

    if (pendingAction) {
      action = pendingAction;
      pendingAction = undefined;
    } else if (bundle.items.length > 0 && dispatched > 0) {
      return deliverCeoSynthesis({
        taskId,
        bot,
        goal,
        bundle,
        reports,
        search,
        now,
        signal,
        useCard,
        runAi,
        finish,
        updateProgress,
        setStage,
        ...(quotedMessage ? { quotedMessage } : {}),
      });
    } else {
      setStage('ceo_cli');
      const prompt = buildPrompt(bot, true, bots, goal, reports, remaining, now, undefined, quotedMessage);
      const response = await runAi(bot, prompt, signal, now, goal);
      signal.throwIfAborted();
      action = response;

      if (dispatched === 0) {
        initialInstruction = action.instruction;
        const explicitDeepAnalysis = action.action === 'dispatch_task'
          && action.targetBotId === 'stock-assistant'
          && action.capability === 'stock_deep_analysis';
        const explicitJoint = /影响|研判|分析|利好|利空|风险|解读|点评|对比/.test(goal)
          || action.instruction.startsWith('【联合研判】');
        if (!explicitDeepAnalysis && (needsSearch(goal) || action.targetBotId === 'news-assistant')) {
          joint = !/无需分析|不要分析|只查/.test(goal) && explicitJoint;
          if (action.targetBotId !== 'news-assistant') {
            action = {
              action: 'dispatch_task',
              targetBotId: 'news-assistant',
              text: '检索公开资料',
              instruction: '按原问题检索并提供来源',
              capability: 'auto',
            };
          }
        }
      }

      if (action.action === 'reply') {
        await finish(action.text);
        return { status: 'success' };
      }
    }

    if (remaining <= 0) {
      const summary = bundle.items.length > 0 || search
        ? '分析未完成。'
        : reports.map(report => `${report.memberId}\n${report.result}`).join('\n\n');
      await incomplete(`已达到派发上限 ${maxDispatches}。${summary}`);
      return { status: 'failed', summary: '达到派发上限' };
    }

    const target = enabledBots.get(action.targetBotId);
    const isNews = action.targetBotId === 'news-assistant';
    const capability = normalizeDispatchCapability(action.capability);
    const roleAllowlist = CAPABILITY_ALLOWLIST[action.targetBotId];
    if (roleAllowlist && !roleAllowlist.has(capability)) {
      setStage('action_validation');
      throw new Error(`成员 ${action.targetBotId} 不支持能力 ${capability}`);
    }

    if (isNews && (!target || ((capability === 'web_search' || !executeMember) && target.defaultCli !== 'claude'))) {
      await finish('资讯助手不可用，请检查是否启用及 Claude 配置。');
      return { status: 'failed', summary: '资讯助手不可用' };
    }
    if (!target && (bundle.items.length > 0 || search)) {
      await incomplete('股票助手不可用，分析未完成。');
      return { status: 'failed', summary: '股票助手不可用' };
    }
    if (!target || target.id === botId) {
      setStage('action_validation');
      throw new Error('派发目标无效');
    }

    console.info(`[任务 ${taskId}] 派发 ${botId} -> ${target.id} capability=${capability} 次数=${dispatched + 1}`);
    setStage('dispatch_progress_reply');
    const progress = executeMember
      ? capabilityProgressLabel(target.id, capability, dispatched + 1)
      : `任务已派发给 ${target.id}。\n${action.text}`;
    if (useCard) await updateProgress(progress);
    else await sendText(`任务 ${taskId} ${progress}`);
    signal.throwIfAborted();

    setStage(isNews ? 'news_cli' : 'member_cli');
    let outcome: MemberExecutionOutcome;
    if (executeMember) {
      outcome = await executeMember({
        targetBot: target,
        capability,
        goal,
        taskText: action.text,
        instruction: action.instruction,
        evidence: {
          createdAt: bundle.createdAt,
          items: [...bundle.items],
          gaps: [...bundle.gaps],
        },
        reports: toPriorReports(reports),
        signal,
        now,
        requesterOpenId,
        botOwnerOpenId,
        enforceOwner,
        ...(quotedMessage ? { quotedMessage } : {}),
        onProgress: progressReporter,
      });
    } else {
      const payload = {
        originalGoal: goal,
        currentTask: action.text,
        instruction: action.instruction,
        materials: [...bundle.items],
        priorReports: toPriorReports(reports),
        ...(quotedMessage ? { quotedMessage } : {}),
      };
      const memberPrompt = buildPrompt(target, false, bots, goal, [], 0, now, payload, quotedMessage);
      const result = await runAi(target, memberPrompt, signal, now, goal);
      signal.throwIfAborted();
      if (result.action !== 'reply') {
        setStage('action_validation');
        throw new Error('成员禁止派发任务');
      }
      outcome = legacySearchOutcome(result, isNews, now);
    }

    signal.throwIfAborted();
    if (outcome.search) {
      search = outcome.search;
      onSearch(outcome.search);
      console.info(`[任务 ${taskId}] 检索状态=${outcome.search.status}`);
    }
    if (outcome.quickAddStocks?.length) {
      onCandidates?.(outcome.quickAddStocks);
    }

    const updatedBundle = appendEvidenceToBundle(
      bundle,
      seenKeys,
      seenGaps,
      outcome.evidenceItems,
      outcome.gaps,
    );
    if (outcome.evidenceItems.length || outcome.gaps.length) {
      onEvidence?.(updatedBundle);
    }

    reports.push({
      memberId: target.id,
      instruction: action.instruction,
      result: outcome.text,
      ...(outcome.search ? { search: outcome.search } : {}),
    });
    console.info(`[任务 ${taskId}] ${target.id} 结果已交回 CEO 助理 status=${outcome.status}`);

    // State 1：成员执行状态分发
    if (outcome.status === 'failed') {
      if (bundle.items.length > 0 && outcome.evidenceItems.length === 0) {
        await finish(`${renderEvidenceBundle(bundle)}\n\n${outcome.text}`);
      } else {
        await finish(outcome.text);
      }
      return { status: 'failed', summary: outcome.degradedReason || outcome.text };
    }

    if (outcome.status === 'empty' && bundle.items.length === 0) {
      await finish(search ? renderNews(search) : outcome.text);
      return { status: 'success' };
    }

    // State 1A：单步资讯/数据完成即收口，不浪费多余 CEO 调用
    if (!joint && isNews) {
      const onlyLegacyWebSearch = Boolean(search)
        && bundle.items.length > 0
        && bundle.items.every(item => item.kind === 'web_search')
        && outcome.evidenceItems.length === search!.sources.length
        && bundle.gaps.length === (search!.gap ? 1 : 0) + (search!.supplement.length ? 1 : 0);
      await finish(onlyLegacyWebSearch && search ? renderNews(search) : renderEvidenceBundle(bundle));
      return { status: 'success' };
    }

    // State 1B：联合研判直通 stock-assistant，跳过中间空转 CEO 调用
    if (joint && isNews && bundle.items.length > 0 && !reports.some(report => report.memberId === 'stock-assistant')) {
      const stripped = initialInstruction.replace(/^【联合研判】\s*/u, '').trim();
      const analysisInstruction = stripped
        ? `${stripped}；请仅依据本次附带的 [S*]/[D*]/[N*] 客观证据分析原问题，注明引用编号与局限。`
        : '仅依据所附 [S*]/[D*]/[N*] 客观证据分析原问题，逐项标注引用编号，说明局限。';
      pendingAction = {
        action: 'dispatch_task',
        targetBotId: 'stock-assistant',
        text: '依据已核实资料展开分析',
        instruction: analysisInstruction,
        capability: 'auto',
      };
    }
  }
}
