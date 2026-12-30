import type { BotConfig } from '../../app/config.js';
import { buildScheduleListCard, type CardJson, type ScheduleCardEntry } from '../../im/card.js';
import type { CardAction, CardActionResponse } from '../../im/feishu.js';
import type { IncomingMessage } from '../../im/messages.js';
import {
  formatScheduleHistoryText,
  formatScheduleTaskDescription,
  formatScheduleTextList,
  parseScheduleAddCommand,
  parseScheduleEditCommand,
  SCHEDULE_HELP,
  SCHEDULE_RUN_STATUS_TEXT,
  type ScheduleListEntry,
} from './commands.js';
import type { ScheduleRunner } from './runner.js';
import type { ScheduleItem, ScheduleStore } from './store.js';
import { formatDateTimeInZone, formatNextRunDisplay, nextRunAt, timezoneLabel } from './time.js';

function toScheduleCardEntry(entry: ScheduleListEntry): ScheduleCardEntry {
  const { item, running, nextRunText } = entry;
  let lastRunText: string | undefined;
  if (item.lastRunAt && item.lastStatus) {
    const lastAt = formatDateTimeInZone(new Date(item.lastRunAt), item.timezone);
    const summary = item.lastSummary ? `（${item.lastSummary}）` : '';
    lastRunText = `${lastAt} · ${SCHEDULE_RUN_STATUS_TEXT[item.lastStatus]}${summary}`;
  }
  const recentRunsText = item.recentRuns && item.recentRuns.length > 1
    ? item.recentRuns.slice(0, 5).map(rec =>
      `${formatDateTimeInZone(new Date(rec.ranAt), item.timezone).slice(5)} ${SCHEDULE_RUN_STATUS_TEXT[rec.status]}`,
    ).join(' ｜ ')
    : undefined;
  return {
    id: item.id,
    name: item.name,
    enabled: item.enabled,
    running,
    taskDescription: formatScheduleTaskDescription(item, 'full'),
    botId: item.botId,
    targetLabel: item.target.type === 'open_id'
      ? '私聊负责人'
      : `群聊 (${item.target.id.length > 10 ? '...' + item.target.id.slice(-6) : item.target.id})`,
    scheduleRule: `${timezoneLabel(item.timezone)} · ${item.expression}`,
    nextRunText,
    ...(lastRunText ? { lastRunText } : {}),
    ...(recentRunsText ? { recentRunsText } : {}),
  };
}

export async function buildScheduleEntries(store: ScheduleStore, runner: ScheduleRunner): Promise<ScheduleListEntry[]> {
  const items = await store.list();
  const now = new Date();
  return items.map(item => ({
    item,
    running: runner.isRunning(item.id),
    nextRunText: item.enabled
      ? formatNextRunDisplay(nextRunAt(item.crons, item.timezone, now), item.timezone)
      : '已暂停',
  }));
}

export async function buildScheduleListCardForStore(
  store: ScheduleStore,
  runner: ScheduleRunner,
  notice?: string,
): Promise<CardJson> {
  const entries = await buildScheduleEntries(store, runner);
  return buildScheduleListCard(entries.map(toScheduleCardEntry), notice);
}

export async function handleScheduleCommand(params: {
  botId: string;
  message: IncomingMessage;
  ownerOpenId: string | undefined;
  bots: ReadonlyMap<string, BotConfig>;
  store: ScheduleStore;
  runner: ScheduleRunner;
  respond: (text: string) => Promise<void>;
  replyCard?: (card: CardJson) => Promise<string>;
}): Promise<void> {
  const { botId, message, ownerOpenId, bots, store, runner, respond, replyCard } = params;
  if (!ownerOpenId) {
    await respond('负责人尚未配置 OWNER_OPEN_ID。');
    return;
  }
  if (message.senderOpenId !== ownerOpenId) {
    await respond('你的 Open ID 尚未配置为股票负责人，无法管理定时任务。');
    return;
  }
  const command = message.text.trim();
  try {
    if (command === '/定时' || command === '/定时帮助') {
      await respond(SCHEDULE_HELP);
      return;
    }
    if (command === '/定时列表') {
      const entries = await buildScheduleEntries(store, runner);
      if (replyCard) {
        try {
          await replyCard(buildScheduleListCard(entries.map(toScheduleCardEntry)));
          return;
        } catch {
          console.warn('[飞书] 定时任务列表卡片发送失败，改用文字回复');
        }
      }
      await respond(formatScheduleTextList(entries));
      return;
    }
    const add = /^\/定时添加\s*([\s\S]*)$/.exec(command);
    if (add) {
      const parsed = parseScheduleAddCommand(add[1] ?? '', botId, message, ownerOpenId, bots);
      if (!parsed.ok) {
        await respond(parsed.error);
        return;
      }
      const created = await store.add(parsed.value);
      await runner.reload();
      const nextText = formatNextRunDisplay(nextRunAt(created.crons, created.timezone, new Date()), created.timezone);
      const targetText = created.target.type === 'open_id' ? '私聊负责人' : `当前群聊 (${created.target.id})`;
      const typeText = formatScheduleTaskDescription(created, 'full');
      await respond([
        `已创建定时任务 ${created.id}：${created.name}`,
        `类型：${typeText}`,
        `执行机器人：${created.botId}`,
        `规则：${timezoneLabel(created.timezone)} · ${created.expression}`,
        `下次触发：${nextText}`,
        `推送目标：${targetText}`,
      ].join('\n'));
      return;
    }
    const editMatch = /^\/定时修改(?:\s+([\s\S]*))?$/.exec(command);
    if (editMatch) {
      const args = (editMatch[1] ?? '').trim();
      const idToken = /^(\S+)/.exec(args)?.[1];
      if (!idToken) {
        await respond('用法：`/定时修改 <id> [时区] [周期] [私聊|--dm|群聊|--group] [--bot <机器人>] [--name <名称>] [公告|复盘|美股日报|指令]`');
        return;
      }
      const existing = await store.get(idToken);
      if (!existing) {
        await respond(`未找到定时任务 ${idToken}。`);
        return;
      }
      const parsed = parseScheduleEditCommand(args, existing, botId, message, ownerOpenId, bots);
      if (!parsed.ok) {
        await respond(parsed.error);
        return;
      }
      const updated = await store.update(existing.id, parsed.patch);
      if (!updated) {
        await respond(`未找到定时任务 ${existing.id}。`);
        return;
      }
      await runner.reload();
      const nextText = updated.enabled
        ? formatNextRunDisplay(nextRunAt(updated.crons, updated.timezone, new Date()), updated.timezone)
        : '已暂停';
      const targetText = updated.target.type === 'open_id' ? '私聊负责人' : `群聊 (${updated.target.id})`;
      const typeText = formatScheduleTaskDescription(updated, 'full');
      await respond([
        `已更新定时任务 ${updated.id}：${updated.name}`,
        `类型：${typeText}`,
        `执行机器人：${updated.botId}`,
        `规则：${timezoneLabel(updated.timezone)} · ${updated.expression}`,
        `下次触发：${nextText}`,
        `推送目标：${targetText}`,
      ].join('\n'));
      return;
    }
    const historyMatch = /^\/定时历史\s+(\S+)$/.exec(command);
    if (historyMatch) {
      const id = historyMatch[1]!.trim();
      const item = await store.get(id);
      if (!item) {
        await respond(`未找到定时任务 ${id}。`);
        return;
      }
      await respond(formatScheduleHistoryText(item));
      return;
    }
    const toggleMatch = /^\/定时(开启|启用|关闭|暂停)\s+(\S+)$/.exec(command);
    if (toggleMatch) {
      const enable = toggleMatch[1] === '开启' || toggleMatch[1] === '启用';
      const id = toggleMatch[2]!.trim();
      const updated = await store.setEnabled(id, enable);
      if (!updated) {
        await respond(`未找到定时任务 ${id}。`);
        return;
      }
      await runner.reload();
      const nextText = updated.enabled
        ? formatNextRunDisplay(nextRunAt(updated.crons, updated.timezone, new Date()), updated.timezone)
        : '已暂停';
      await respond(`已${enable ? '启用' : '暂停'}定时任务 ${updated.id}（${updated.name}）。下次触发：${nextText}`);
      return;
    }
    const removeMatch = /^\/定时删除\s+(\S+)$/.exec(command);
    if (removeMatch) {
      const id = removeMatch[1]!.trim();
      const removed = await store.remove(id);
      if (!removed) {
        await respond(`未找到定时任务 ${id}。`);
        return;
      }
      await runner.reload();
      await respond(`已删除定时任务 ${removed.id}（${removed.name}）。`);
      return;
    }
    const runMatch = /^\/定时执行\s+(\S+)$/.exec(command);
    if (runMatch) {
      const id = runMatch[1]!.trim();
      const { status, item } = await runner.runNow(id);
      const label = item ? `${item.id}（${item.name}）` : id;
      if (status === 'missing') await respond(`未找到定时任务 ${id}。`);
      else if (status === 'running') await respond(`定时任务 ${label} 正在执行中，请勿重复触发。`);
      else await respond(`已触发定时任务 ${label}，结果将推送到预设目标。`);
      return;
    }
    await respond(SCHEDULE_HELP);
  } catch (error) {
    await respond(error instanceof Error && (error.message.includes('定时任务配置') || error.message.includes('数量已达上限'))
      ? error.message
      : '定时任务读取或保存失败，请检查配置文件。');
  }
}

export async function handleScheduleCardAction(
  action: CardAction,
  ownerOpenId: string | undefined,
  store: ScheduleStore,
  runner: ScheduleRunner,
): Promise<CardActionResponse | undefined> {
  const cardAction = action.value.action;
  if (cardAction !== 'schedule_toggle' && cardAction !== 'schedule_run' && cardAction !== 'schedule_delete') {
    return undefined;
  }
  if (!ownerOpenId || action.operatorOpenId !== ownerOpenId) {
    return { toast: { type: 'error', content: '只有股票负责人可以管理定时任务。' } };
  }
  const scheduleId = typeof action.value.scheduleId === 'string' ? action.value.scheduleId : '';
  if (!scheduleId) return { toast: { type: 'error', content: '无效的定时任务标识。' } };

  let toast: CardActionResponse['toast'];
  let notice: string | undefined;
  if (cardAction === 'schedule_toggle') {
    const updated = await store.toggle(scheduleId);
    if (!updated) {
      toast = { type: 'warning', content: '定时任务不存在或已被删除。' };
      notice = `定时任务 \`${scheduleId}\` 不存在或已被删除。`;
    } else {
      await runner.reload();
      const stateText = updated.enabled ? '已启用' : '已暂停';
      toast = { type: 'success', content: `${stateText} ${updated.name}` };
      notice = `${stateText}「${updated.name}」（\`${updated.id}\`）`;
    }
  } else if (cardAction === 'schedule_run') {
    const { status, item } = await runner.runNow(scheduleId);
    const label = item ? `「${item.name}」（\`${item.id}\`）` : `「\`${scheduleId}\`」`;
    if (status === 'missing') {
      toast = { type: 'warning', content: '定时任务不存在或已被删除。' };
      notice = `定时任务 \`${scheduleId}\` 不存在或已被删除。`;
    } else if (status === 'running') {
      toast = { type: 'info', content: '任务正在执行中，请稍候。' };
      notice = `定时任务${label}正在执行中。`;
    } else {
      toast = { type: 'success', content: `已触发 ${item?.name ?? scheduleId}` };
      notice = `已触发立即执行${label}。`;
    }
  } else {
    const removed = await store.remove(scheduleId);
    if (!removed) {
      toast = { type: 'warning', content: '定时任务不存在或已被删除。' };
      notice = `定时任务 \`${scheduleId}\` 不存在或已被删除。`;
    } else {
      await runner.reload();
      toast = { type: 'success', content: `已删除 ${removed.name}` };
      notice = `已删除「${removed.name}」（\`${removed.id}\`）`;
    }
  }

  const card = await buildScheduleListCardForStore(store, runner, notice).catch(error => {
    console.warn(`[飞书] 卡片操作后刷新定时列表失败: ${error instanceof Error ? error.message : '未知错误'}`);
    return undefined;
  });
  if (card) {
    return { toast, card: { type: 'raw', data: card } };
  }
  return { toast };
}
