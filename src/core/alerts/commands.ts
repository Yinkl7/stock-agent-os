import { defaultBotOwnerEnvName, type BotConfig } from '../../app/config.js';
import { buildAlertStatusCard, type CardJson } from '../../im/card.js';
import type { CardAction, CardActionResponse } from '../../im/feishu.js';
import type { IncomingMessage } from '../../im/messages.js';
import { SCHEDULE_RUN_STATUS_TEXT } from '../schedule/commands.js';
import type { ScheduleRunner } from '../schedule/runner.js';
import type { ScheduleItem, ScheduleStore } from '../schedule/store.js';
import {
  formatDateTimeInZone,
  formatNextRunDisplay,
  nextRunAt,
  parseScheduleExpression,
} from '../schedule/time.js';
import { normalizeStockName } from '../stocks/directory.js';
import { normalizeAShareCode } from '../stocks/parsers.js';
import { checkOwner, formatStockTags } from '../stocks/shared.js';
import type { StockListStore, WatchlistStock } from '../stocks/store.js';
import { formatShanghaiDate } from '../utils/date.js';
import {
  parseAlertFrequencyArgs,
  parseAlertPriceArgs,
  parseAlertSettingsArgs,
} from './parsers.js';
import {
  formatAlertAdaptivePreview,
  type AlertRulesStore,
  type AlertStateStore,
} from './store.js';
import type { AlertRulesConfig, AlertScheduleSummary } from './types.js';

export const ALERT_HELP = [
  '自选股盘中异动预警用法（发送给 CEO 助理或资讯助手，仅限股票负责人）：',
  '- 查看面板：`/预警` 或 `/预警状态`（查看当前规则、盘中定时监听、目标价、今日已触发记录，并附「立即检测」按钮）',
  '- 立即检测：`/预警检测`（手动全量扫描自选股实时行情与公告；不受 60 分钟公告节流限制）',
  '- 盘中监听与调频：`/预警频率 10分钟`（首次自动创建盘中定时任务；后续发 `/预警频率 15分钟` 或 `/定时修改 <id> 盘中 每15分钟` 即可改频，支持 5–60 分钟；也支持 `/预警频率 开启|暂停` 或 `/定时添加 盘中 每10分钟 私聊 预警`）',
  '- 阈值设置：`/预警设置 涨幅 5 跌幅 5 双创涨幅 10 自适应 开 放量 2.0 资金 开 公告 高危 范围 全部`（也支持 `/预警设置 重置`）',
  '- 到价提醒：`/预警价格 600519 上限 1650 下限 1450`、`/预警价格 600519 清空` 或 `/预警价格` 查看已设目标',
  '',
  '板块涨跌停自适应说明：开启自适应后，按基准阈值自动放大/缩小（主板 10% 对应 ±5%；300/688 创业/科创板 20% 对应 ±10% 并含 ST；北交 30% 对应 ±15%；主板 ST 5% 对应 ±3.5%）。盘中定时扫描无异动时完全静默，仅在首次命中或升档至逼近涨跌停时推送。',
].join('\n');

export function isAlertScanCommand(text: string): boolean {
  return /^\/预警(?:检测|扫描)(?:\s|$)/u.test(text.trim());
}

export function isAlertCommand(text: string): boolean {
  return /^\/预警/u.test(text.trim());
}

function formatAlertTargetLabel(target: ScheduleItem['target']): string {
  if (target.type === 'open_id') return '私聊负责人';
  const shortId = target.id.length > 10 ? `...${target.id.slice(-6)}` : target.id;
  return `群聊 (${shortId})`;
}

function buildScheduleSummaries(items: readonly ScheduleItem[], runner: ScheduleRunner, nowDate: Date): AlertScheduleSummary[] {
  return items
    .filter(item => item.taskType === 'watchlist_alert')
    .map(item => {
      let lastRunText: string | undefined;
      if (item.lastRunAt && item.lastStatus) {
        const at = formatDateTimeInZone(new Date(item.lastRunAt), item.timezone).slice(5);
        lastRunText = `${at} ${SCHEDULE_RUN_STATUS_TEXT[item.lastStatus]}`;
      }
      return {
        id: item.id,
        name: item.name,
        enabled: item.enabled,
        running: runner.isRunning(item.id),
        expression: item.expression,
        nextRunText: item.enabled
          ? formatNextRunDisplay(nextRunAt(item.crons, item.timezone, nowDate), item.timezone)
          : '已暂停',
        targetLabel: formatAlertTargetLabel(item.target),
        ...(lastRunText ? { lastRunText } : {}),
      };
    });
}

async function buildStatusPayload(params: {
  stockStore: StockListStore;
  rulesStore: AlertRulesStore;
  stateStore: AlertStateStore;
  scheduleStore: ScheduleStore;
  scheduler: ScheduleRunner;
  now: number;
  notice?: string;
}): Promise<{
  rules: AlertRulesConfig;
  schedules: AlertScheduleSummary[];
  watchlistByCode: Map<string, string>;
  todayTriggered: Awaited<ReturnType<AlertStateStore['getTodayTriggered']>>;
  card: CardJson;
}> {
  const { stockStore, rulesStore, stateStore, scheduleStore, scheduler, now, notice } = params;
  const today = formatShanghaiDate(now);
  const [stocks, rules, todayTriggered, allSchedules] = await Promise.all([
    stockStore.list(),
    rulesStore.get(),
    stateStore.getTodayTriggered(today),
    scheduleStore.list(),
  ]);
  const watchlistByCode = new Map(stocks.map(s => [s.code, s.name]));
  const schedules = buildScheduleSummaries(allSchedules, scheduler, new Date(now));
  const card = buildAlertStatusCard({
    rules,
    schedules,
    watchlistByCode,
    todayTriggered,
    now,
    adaptivePreview: formatAlertAdaptivePreview(rules),
    ...(notice ? { notice } : {}),
  });
  return { rules, schedules, watchlistByCode, todayTriggered, card };
}

function formatStatusFallbackText(
  rules: AlertRulesConfig,
  schedules: AlertScheduleSummary[],
  watchlistByCode: ReadonlyMap<string, string>,
  todayCount: number,
): string {
  const lines = [
    `自选股异动预警规则：${formatAlertAdaptivePreview(rules)}`,
    `放量阈值：${rules.volumeRatioMin ? `量比 ≥ ${rules.volumeRatioMin.toFixed(1)}` : '关闭'} ｜ 主力资金：${rules.fundFlowEnabled ? '开启' : '关闭'} ｜ 公告：${rules.noticeMode} ｜ 范围：${rules.scope === 'holding' ? '仅持仓' : '全部自选'}`,
  ];
  if (schedules.length) {
    lines.push('盘中定时监听：' + schedules.map(s => `[${s.id}] ${s.expression}（${s.enabled ? '开启' : '暂停'}，下次 ${s.nextRunText}）`).join('；'));
  } else {
    lines.push('盘中定时监听：未开启（发 `/预警频率 10分钟 私聊` 可一键开启）');
  }
  const targetEntries = Object.entries(rules.priceTargets);
  if (targetEntries.length) {
    lines.push('到价目标：' + targetEntries.map(([code, t]) => {
      const name = watchlistByCode.get(code) ?? code;
      const parts = [t.high !== undefined ? `上${t.high}` : '', t.low !== undefined ? `下${t.low}` : ''].filter(Boolean).join('/');
      return `${code}${name}(${parts})`;
    }).join('、'));
  }
  lines.push(`今日已触发记录：${todayCount} 条`);
  return lines.join('\n');
}

async function applyAlertFrequencyUpdate(params: {
  rawArgs: string;
  botId: string;
  message: IncomingMessage;
  ownerOpenId: string;
  bots: ReadonlyMap<string, BotConfig>;
  scheduleStore: ScheduleStore;
  scheduler: ScheduleRunner;
}): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
  const { rawArgs, botId, message, ownerOpenId, bots, scheduleStore, scheduler } = params;
  const parsed = parseAlertFrequencyArgs(rawArgs);
  if (parsed.kind === 'empty') {
    return {
      ok: false,
      message: '用法：`/预警频率 <5-60>分钟 [私聊|群聊]` 或 `/预警频率 开启|暂停`（例如：`/预警频率 10分钟 私聊`、`/预警频率 15分钟`）。',
    };
  }
  if (parsed.kind === 'invalid') {
    return { ok: false, message: parsed.message };
  }

  const allSchedules = await scheduleStore.list();
  const alertSchedules = allSchedules.filter(item => item.taskType === 'watchlist_alert');

  if (parsed.kind === 'toggle') {
    if (!alertSchedules.length) {
      return { ok: false, message: '当前尚未配置盘中预警定时任务，请先发送 `/预警频率 10分钟 私聊` 创建。' };
    }
    if (alertSchedules.length > 1) {
      const verb = parsed.enable ? '开启' : '关闭';
      return {
        ok: false,
        message: [
          `当前有 ${alertSchedules.length} 个预警定时任务，请指定任务 ID 操作：`,
          ...alertSchedules.map(s => `- \`${s.id}\` ${s.name}（${s.expression} · ${s.enabled ? '已开启' : '已暂停'}）：\`/定时${verb} ${s.id}\``),
        ].join('\n'),
      };
    }
    const target = alertSchedules[0]!;
    const updated = await scheduleStore.setEnabled(target.id, parsed.enable);
    await scheduler.reload();
    if (!updated) {
      return { ok: false, message: `未找到定时任务 ${target.id}。` };
    }
    const nextText = updated.enabled
      ? formatNextRunDisplay(nextRunAt(updated.crons, updated.timezone, new Date()), updated.timezone)
      : '已暂停';
    return {
      ok: true,
      message: `已${parsed.enable ? '开启' : '暂停'}盘中预警任务 \`${updated.id}\`（${updated.expression}）。下次检测：${nextText}`,
    };
  }

  if (parsed.explicitTarget === 'group' && message.chatType === 'p2p') {
    return { ok: false, message: '请在目标群聊中发送「群聊」参数，以切换为群聊推送。' };
  }

  let parsedSchedule: { expression: string; crons: string[] };
  try {
    parsedSchedule = parseScheduleExpression(`盘中 每 ${parsed.intervalMinutes} 分钟`);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : '盘中频率无效，须为 5–60 的整数。',
    };
  }

  if (!alertSchedules.length) {
    const requiredBot = 'news-assistant';
    if (!bots.has(requiredBot)) {
      return { ok: false, message: `自选股预警定时任务需要启用 ${requiredBot} 机器人。` };
    }
    const useDm = parsed.explicitTarget ? parsed.explicitTarget === 'dm' : message.chatType === 'p2p';
    let target: { type: 'chat_id' | 'open_id'; id: string };
    if (useDm) {
      const targetOwner = bots.get(requiredBot)?.ownerOpenId ?? (requiredBot === botId ? ownerOpenId : undefined);
      if (!targetOwner) {
        return {
          ok: false,
          message: `目标机器人 ${requiredBot} 未配置 ${defaultBotOwnerEnvName(requiredBot)} 或 OWNER_OPEN_ID，无法创建私聊预警任务。`,
        };
      }
      target = { type: 'open_id', id: targetOwner };
    } else {
      target = { type: 'chat_id', id: message.chatId };
    }

    const created = await scheduleStore.add({
      name: '自选股预警',
      timezone: 'Asia/Shanghai',
      expression: parsedSchedule.expression,
      crons: parsedSchedule.crons,
      taskType: 'watchlist_alert',
      botId: requiredBot,
      target,
    });
    await scheduler.reload();
    const nextText = formatNextRunDisplay(nextRunAt(created.crons, created.timezone, new Date()), created.timezone);
    const targetText = created.target.type === 'open_id' ? '私聊负责人' : `当前群聊 (${created.target.id})`;
    return {
      ok: true,
      message: [
        `已创建盘中自选股预警定时任务 \`${created.id}\`（${created.expression}）`,
        `推送目标：${targetText}（无异动完全静默，触发阈值即推送）`,
        `下次检测：${nextText}`,
        `后续随时可发 \`/预警频率 <N>分钟\` 或 \`/定时修改 ${created.id} 盘中 每<N>分钟\` 调整频率。`,
      ].join('\n'),
    };
  }

  const targetItem = alertSchedules.length === 1
    ? alertSchedules[0]!
    : alertSchedules.filter(item => item.enabled).length === 1
      ? alertSchedules.find(item => item.enabled)!
      : undefined;

  if (!targetItem) {
    return {
      ok: false,
      message: [
        `当前有多个预警定时任务，请使用 \`/定时修改 <id> 盘中 每${parsed.intervalMinutes}分钟\` 指定要修改的任务：`,
        ...alertSchedules.map(s => `- \`${s.id}\` ${s.name}（${s.expression} · ${s.enabled ? '已开启' : '已暂停'}）`),
      ].join('\n'),
    };
  }

  let nextTarget = targetItem.target;
  if (parsed.explicitTarget === 'group') {
    nextTarget = { type: 'chat_id', id: message.chatId };
  } else if (parsed.explicitTarget === 'dm') {
    const targetOwner = bots.get(targetItem.botId)?.ownerOpenId ?? ownerOpenId;
    if (!targetOwner) {
      return {
        ok: false,
        message: `目标机器人 ${targetItem.botId} 未配置对应的 OWNER_OPEN_ID，无法切换为私聊推送。`,
      };
    }
    nextTarget = { type: 'open_id', id: targetOwner };
  }

  const updated = await scheduleStore.update(targetItem.id, {
    timezone: 'Asia/Shanghai',
    expression: parsedSchedule.expression,
    crons: parsedSchedule.crons,
    ...(nextTarget !== targetItem.target ? { target: nextTarget } : {}),
  });
  await scheduler.reload();
  if (!updated) {
    return { ok: false, message: `未找到定时任务 ${targetItem.id}。` };
  }
  const nextText = updated.enabled
    ? formatNextRunDisplay(nextRunAt(updated.crons, updated.timezone, new Date()), updated.timezone)
    : '已暂停';
  const targetSuffix = parsed.explicitTarget ? `，推送目标：${formatAlertTargetLabel(updated.target)}` : '';
  return {
    ok: true,
    message: `已将盘中预警任务 \`${updated.id}\` 监听频率修改为：**${updated.expression}**${targetSuffix}（${updated.enabled ? `下次检测：${nextText}` : '当前已暂停，可发 `/预警频率 开启` 恢复'}）。`,
  };
}

async function handleAlertSettingsCommand(params: {
  rawArgs: string;
  botId: string;
  message: IncomingMessage;
  ownerOpenId: string;
  bots: ReadonlyMap<string, BotConfig>;
  rulesStore: AlertRulesStore;
  scheduleStore: ScheduleStore;
  scheduler: ScheduleRunner;
  respond: (text: string) => Promise<void>;
}): Promise<void> {
  const { rawArgs, botId, message, ownerOpenId, bots, rulesStore, scheduleStore, scheduler, respond } = params;
  const parsed = parseAlertSettingsArgs(rawArgs);
  if (parsed.kind === 'empty') {
    await respond([
      '用法：`/预警设置 <参数...>`（支持一次设置多项）',
      '- `涨幅 <0.5~30>` / `跌幅 <0.5~30>`（主板基准，默认 5 / 5）',
      '- `自适应 开|关`（默认开：300/688 按 2 倍、北交 3 倍、主板 ST 0.7 倍缩放）',
      '- `双创涨幅 <0.5~30|自动>` / `双创跌幅 <0.5~30|自动>`（覆盖 300/688 独立阈值）',
      '- `放量 <1.2~20|开|关>`（默认量比 2.0）',
      '- `资金 开|关`（主力净流 ≥1000万且占比 ≥15%）',
      '- `公告 高危|全部|关`（默认高危）',
      '- `范围 全部|持仓`（默认全部）',
      '- `频率 <5~60>分钟` 或 `/预警设置 重置`',
    ].join('\n'));
    return;
  }
  if (parsed.kind === 'invalid') {
    await respond(parsed.message);
    return;
  }
  if (parsed.kind === 'reset') {
    const reset = await rulesStore.resetRules();
    await respond(`已恢复默认预警阈值（主板基准 +${reset.upPct}% / ${reset.downPct}%，板块自适应：开启，放量 ≥ ${reset.volumeRatioMin?.toFixed(1)} 倍，资金：开启，公告：高危，范围：全部；个股目标价保持不变）。`);
    return;
  }

  let freqMsg: string | undefined;
  if (parsed.frequencyArgs !== undefined) {
    const freqRes = await applyAlertFrequencyUpdate({
      rawArgs: parsed.frequencyArgs,
      botId,
      message,
      ownerOpenId,
      bots,
      scheduleStore,
      scheduler,
    });
    if (!freqRes.ok) {
      await respond(freqRes.message);
      return;
    }
    freqMsg = freqRes.message;
  }

  if (parsed.changes.length > 0) {
    await rulesStore.updateRules(parsed.patch);
  }
  const sections: string[] = [];
  if (parsed.changes.length > 0) {
    sections.push(`已更新自选股预警规则：\n- ${parsed.changes.join('\n- ')}`);
  }
  if (freqMsg) {
    sections.push(freqMsg);
  }
  await respond(sections.join('\n\n'));
}

async function resolveWatchlistTarget(
  rawTarget: string,
  stockStore: StockListStore,
  respond: (text: string) => Promise<void>,
): Promise<WatchlistStock | undefined> {
  const current = await stockStore.list();
  const target = rawTarget.trim();
  const normalizedCode = normalizeAShareCode(target) ?? target;
  const key = normalizeStockName(target);
  const exact = current.filter(item => item.code === normalizedCode || normalizeStockName(item.name) === key);
  const matches = exact.length ? exact : current.filter(item => normalizeStockName(item.name).includes(key));
  if (!matches.length) {
    await respond(`自选股清单中未找到「${rawTarget}」，请先用 \`/股票添加\` 加入清单后再设置到价目标。`);
    return undefined;
  }
  if (matches.length > 1) {
    await respond(`${rawTarget} 在清单中匹配到多只股票，请指定 6 位代码：${formatStockTags(matches)}`);
    return undefined;
  }
  return matches[0]!;
}

async function handleAlertPriceCommand(params: {
  rawArgs: string;
  stockStore: StockListStore;
  rulesStore: AlertRulesStore;
  respond: (text: string) => Promise<void>;
}): Promise<void> {
  const { rawArgs, stockStore, rulesStore, respond } = params;
  const parsed = parseAlertPriceArgs(rawArgs);
  if (parsed.kind === 'invalid') {
    await respond(parsed.message);
    return;
  }
  if (parsed.kind === 'list_all') {
    const [rules, stocks] = await Promise.all([rulesStore.get(), stockStore.list()]);
    const nameMap = new Map(stocks.map(s => [s.code, s.name]));
    const entries = Object.entries(rules.priceTargets).sort(([a], [b]) => a.localeCompare(b));
    if (!entries.length) {
      await respond('当前暂未设置个股到价目标。\n用法：`/预警价格 <代码或名称> 上限 <价格> 下限 <价格>`（如 `/预警价格 600519 上限 1650 下限 1450`，或 `/预警价格 600519 清空`）。');
      return;
    }
    const lines = entries.map(([code, t]) => {
      const name = nameMap.get(code) ?? '';
      const parts: string[] = [];
      if (t.high !== undefined) parts.push(`上限 ≥ ${t.high.toFixed(2)}`);
      if (t.low !== undefined) parts.push(`下限 ≤ ${t.low.toFixed(2)}`);
      return `- ${code}${name ? ` ${name}` : ''}：${parts.join(' ｜ ')}`;
    });
    await respond(`当前个股到价目标（${entries.length} 只）：\n${lines.join('\n')}`);
    return;
  }

  const stock = await resolveWatchlistTarget(parsed.target, stockStore, respond);
  if (!stock) return;

  if (parsed.kind === 'query') {
    const rules = await rulesStore.get();
    const t = rules.priceTargets[stock.code];
    if (!t || (t.high === undefined && t.low === undefined)) {
      await respond(`${stock.code} ${stock.name} 暂未设置到价目标。用法：\`/预警价格 ${stock.code} 上限 1650 下限 1450\``);
      return;
    }
    const parts: string[] = [];
    if (t.high !== undefined) parts.push(`上限 ≥ ${t.high.toFixed(2)}`);
    if (t.low !== undefined) parts.push(`下限 ≤ ${t.low.toFixed(2)}`);
    await respond(`${stock.code} ${stock.name} 到价目标：${parts.join(' ｜ ')}`);
    return;
  }

  if (parsed.kind === 'clear') {
    await rulesStore.clearPriceTarget(stock.code);
    await respond(`已清空 ${stock.code} ${stock.name} 的到价目标。`);
    return;
  }

  try {
    const { target } = await rulesStore.setPriceTarget(stock.code, parsed.patch);
    if (!target) {
      await respond(`已清空 ${stock.code} ${stock.name} 的到价目标。`);
      return;
    }
    const parts: string[] = [];
    if (target.high !== undefined) parts.push(`上限 ≥ ${target.high.toFixed(2)}`);
    if (target.low !== undefined) parts.push(`下限 ≤ ${target.low.toFixed(2)}`);
    await respond(`已更新 ${stock.code} ${stock.name} 到价目标：${parts.join(' ｜ ')}。`);
  } catch (error) {
    await respond(error instanceof Error ? error.message : '到价目标保存失败，请检查上下限设置。');
  }
}

export async function handleAlertCommand(params: {
  botId: string;
  message: IncomingMessage;
  ownerOpenId: string | undefined;
  bots: ReadonlyMap<string, BotConfig>;
  stockStore: StockListStore;
  rulesStore: AlertRulesStore;
  stateStore: AlertStateStore;
  scheduleStore: ScheduleStore;
  scheduler: ScheduleRunner;
  respond: (text: string) => Promise<void>;
  replyCard?: (card: CardJson) => Promise<string>;
}): Promise<void> {
  const {
    botId,
    message,
    ownerOpenId,
    bots,
    stockStore,
    rulesStore,
    stateStore,
    scheduleStore,
    scheduler,
    respond,
    replyCard,
  } = params;
  if (!await checkOwner(message.senderOpenId, ownerOpenId, respond)) return;

  const command = message.text.trim();
  try {
    if (command === '/预警帮助') {
      await respond(ALERT_HELP);
      return;
    }

    if (/^\/预警(?:状态|规则)?$/u.test(command)) {
      const payload = await buildStatusPayload({
        stockStore,
        rulesStore,
        stateStore,
        scheduleStore,
        scheduler,
        now: Date.now(),
      });
      if (replyCard) {
        try {
          await replyCard(payload.card);
          return;
        } catch {
          console.warn('[飞书] 预警状态卡片发送失败，改用文字回复');
        }
      }
      await respond(formatStatusFallbackText(
        payload.rules,
        payload.schedules,
        payload.watchlistByCode,
        payload.todayTriggered.length,
      ));
      return;
    }

    const freqMatch = /^\/预警频率(?:\s+([\s\S]*))?$/u.exec(command);
    if (freqMatch) {
      const res = await applyAlertFrequencyUpdate({
        rawArgs: freqMatch[1] ?? '',
        botId,
        message,
        ownerOpenId: ownerOpenId!,
        bots,
        scheduleStore,
        scheduler,
      });
      await respond(res.message);
      return;
    }

    const setMatch = /^\/预警设置(?:\s+([\s\S]*))?$/u.exec(command);
    if (setMatch) {
      await handleAlertSettingsCommand({
        rawArgs: setMatch[1] ?? '',
        botId,
        message,
        ownerOpenId: ownerOpenId!,
        bots,
        rulesStore,
        scheduleStore,
        scheduler,
        respond,
      });
      return;
    }

    const priceMatch = /^\/预警价格(?:\s+([\s\S]*))?$/u.exec(command);
    if (priceMatch) {
      await handleAlertPriceCommand({
        rawArgs: priceMatch[1] ?? '',
        stockStore,
        rulesStore,
        respond,
      });
      return;
    }

    await respond(ALERT_HELP);
  } catch (error) {
    console.error(`[预警命令] 处理失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
    await respond('预警配置读取或保存失败，请检查配置文件。');
  }
}

export async function handleAlertCardAction(params: {
  action: CardAction;
  ownerOpenId: string | undefined;
  stockStore: StockListStore;
  rulesStore: AlertRulesStore;
  stateStore: AlertStateStore;
  scheduleStore: ScheduleStore;
  scheduler: ScheduleRunner;
}): Promise<CardActionResponse | undefined> {
  if (params.action.value.action !== 'alert_refresh_card') return undefined;
  if (!params.ownerOpenId || params.action.operatorOpenId !== params.ownerOpenId) {
    return { toast: { type: 'error', content: '只有股票负责人可以查看或刷新预警面板。' } };
  }
  try {
    const payload = await buildStatusPayload({
      stockStore: params.stockStore,
      rulesStore: params.rulesStore,
      stateStore: params.stateStore,
      scheduleStore: params.scheduleStore,
      scheduler: params.scheduler,
      now: Date.now(),
      notice: '已刷新最新预警规则与触发状态。',
    });
    return {
      toast: { type: 'success', content: '预警面板已刷新' },
      card: { type: 'raw', data: payload.card },
    };
  } catch (error) {
    console.error(`[预警面板] 刷新失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
    return { toast: { type: 'error', content: '预警面板刷新失败，请稍后重试。' } };
  }
}
