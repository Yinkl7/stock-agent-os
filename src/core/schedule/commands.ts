import { defaultBotOwnerEnvName, type BotConfig } from '../../app/config.js';
import type { IncomingMessage } from '../../im/messages.js';
import type { ScheduleItem, ScheduleTaskType, ScheduleUpdatePatch } from './store.js';
import {
  formatDateTimeInZone,
  parseScheduleExpression,
  parseTimezoneToken,
  timezoneLabel,
  type ScheduleTimezone,
} from './time.js';

export const SCHEDULE_HELP = [
  '定时任务命令用法：',
  '- `/定时列表`：查看所有定时任务（附暂停/启用、立即执行、删除按钮）',
  '- `/定时添加 [时区] <周期> [私聊|--dm] [--bot <机器人>] [--name <名称>] <公告|复盘|美股日报|预警|指令>`',
  '- `/定时修改 <id> [时区] [周期] [私聊|--dm|群聊|--group] [--bot <机器人>] [--name <名称>] [公告|复盘|美股日报|预警|指令]`',
  '- `/定时历史 <id>`：查看任务最近 10 次执行记录',
  '- `/定时开启 <id>` / `/定时关闭 <id>` / `/定时删除 <id>` / `/定时执行 <id>`',
  '',
  '示例（支持北京时间 A股 & 美东时间 美股，自动处理夏令时）：',
  '- `/定时添加 每天 20:00 公告`（默认北京时间、news-assistant、推送当前群）',
  '- `/定时添加 工作日 15:30 复盘`（默认北京时间、stock-assistant、盘后推送自选股复盘日报）',
  '- `/定时添加 盘中 每10分钟 私聊 预警`（默认北京时间、交易时段每 10 分钟静默扫描，命中阈值才推送高亮预警）',
  '- `/定时修改 abc123 盘中 每15分钟`（随时调整盘中监听频率，支持 5–60 分钟）',
  '- `/定时添加 美东 工作日 20:00 私聊 美股日报`（美东时间、news-assistant、本地归档并推送美股每日简报）',
  '- `/定时添加 美东 工作日 09:00 私聊 检索 NVDA、AAPL 今日盘前新闻`',
  '- `/定时修改 abc123 工作日 09:30 --name 早盘摘要`',
  '- `/定时添加 北京 0 20 * * 1-5 公告`',
  '- `/定时添加 每 2 小时 公告`',
].join('\n');

export interface ParsedScheduleAdd {
  timezone: ScheduleTimezone;
  expression: string;
  crons: string[];
  taskType: ScheduleTaskType;
  botId: string;
  name: string;
  prompt?: string;
  target: { type: 'chat_id' | 'open_id'; id: string };
}

export interface ScheduleListEntry {
  item: ScheduleItem;
  running: boolean;
  nextRunText: string;
}

const CHINESE_TZ_PREFIXES = ['北京时间', '美东时间', '北京', '美东', '美股', 'A股', 'a股'];
const ASCII_TZ_PATTERN = /^(Asia\/Shanghai|America\/New_York|CST|CN|EST|EDT|ET|US)(?=\s|[^\x00-\x7F])([\s\S]*)$/i;

function consumeLeadingModifier(
  text: string,
  allowTz: boolean,
  mode: 'add' | 'edit' = 'add',
): { kind: 'tz' | 'dm' | 'group' | 'bot' | 'name'; value: string; rest: string } | undefined {
  const trimmed = text.trimStart();
  if (!trimmed) return undefined;
  const dmFlag = /^--dm(?=\s|$)([\s\S]*)$/.exec(trimmed);
  if (dmFlag) return { kind: 'dm', value: 'true', rest: dmFlag[1]!.trimStart() };

  const dmWord = mode === 'edit'
    ? /^私聊(?=\s|$|--)([\s\S]*)$/.exec(trimmed)
    : /^私聊([\s\S]*)$/.exec(trimmed);
  if (dmWord) return { kind: 'dm', value: 'true', rest: dmWord[1]!.trimStart() };

  if (mode === 'edit') {
    const groupFlag = /^--group(?=\s|$)([\s\S]*)$/.exec(trimmed);
    if (groupFlag) return { kind: 'group', value: 'true', rest: groupFlag[1]!.trimStart() };

    const groupWord = /^群聊(?=\s|$|--)([\s\S]*)$/.exec(trimmed);
    if (groupWord) return { kind: 'group', value: 'true', rest: groupWord[1]!.trimStart() };
  }

  const bot = /^--bot\s+(\S+)(?=\s|$)([\s\S]*)$/.exec(trimmed);
  if (bot) return { kind: 'bot', value: bot[1]!, rest: bot[2]!.trimStart() };

  const nameQuoted = /^--name\s+(?:"([^"]+)"|'([^']+)')(?=\s|$)([\s\S]*)$/.exec(trimmed);
  if (nameQuoted) return { kind: 'name', value: (nameQuoted[1] ?? nameQuoted[2])!.trim(), rest: nameQuoted[3]!.trimStart() };

  const namePlain = /^--name\s+(\S+)(?=\s|$)([\s\S]*)$/.exec(trimmed);
  if (namePlain) return { kind: 'name', value: namePlain[1]!, rest: namePlain[2]!.trimStart() };

  if (allowTz) {
    if (mode === 'edit') {
      if (resolveBuiltinTaskType(trimmed)) return undefined;
      if (parseTimezoneToken(trimmed)) return { kind: 'tz', value: trimmed, rest: '' };
    }
    for (const prefix of CHINESE_TZ_PREFIXES) {
      if (!trimmed.startsWith(prefix)) continue;
      const afterPrefix = trimmed.slice(prefix.length);
      const rest = afterPrefix.trimStart();
      if (!rest) continue;
      if (mode === 'add' || /^\s/.test(afterPrefix) || rest.startsWith('--') || Boolean(matchScheduleSegment(rest))) {
        return { kind: 'tz', value: prefix, rest };
      }
    }
    const asciiTz = ASCII_TZ_PATTERN.exec(trimmed);
    if (asciiTz) {
      const rest = asciiTz[2]!.trimStart();
      if (rest && (mode === 'add' || /^\s/.test(asciiTz[2]!) || Boolean(matchScheduleSegment(rest)))) {
        return { kind: 'tz', value: asciiTz[1]!, rest };
      }
    }
  }
  return undefined;
}

function matchScheduleSegment(text: string): { rawSchedule: string; rest: string } | undefined {
  const patterns = [
    /^((?:每天|每日)\s*\d{1,2}[:：﹕]\d{2}(?:\s*[,，、]\s*\d{1,2}[:：﹕]\d{2})*)(?!\d)([\s\S]*)$/,
    /^(工作日\s*\d{1,2}[:：﹕]\d{2}(?:\s*[,，、]\s*\d{1,2}[:：﹕]\d{2})*)(?!\d)([\s\S]*)$/,
    /^(每\s*\d+\s*小时)([\s\S]*)$/,
    /^(盘中\s*每\s*\d+\s*分钟)([\s\S]*)$/,
    /^(每\s*\d+\s*分钟)([\s\S]*)$/,
    /^([\d*,/-]+\s+[\d*,/-]+\s+[\d*,/-]+\s+[\d*,/-]+\s+[\d*,/-]+)(?=\s|[^\x00-\x7F]|$)([\s\S]*)$/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return { rawSchedule: match[1]!, rest: match[2]!.trimStart() };
  }
  return undefined;
}

export function parseScheduleAddCommand(
  rawArgs: string,
  defaultBotId: string,
  message: IncomingMessage,
  ownerOpenId: string,
  bots: ReadonlyMap<string, BotConfig>,
): { ok: true; value: ParsedScheduleAdd } | { ok: false; error: string } {
  let rest = rawArgs.trim();
  if (!rest) return { ok: false, error: SCHEDULE_HELP };

  let timezone: ScheduleTimezone = 'Asia/Shanghai';
  let dm = message.chatType === 'p2p';
  let explicitBot: string | undefined;
  let explicitName: string | undefined;

  const applyModifiers = (allowTz: boolean) => {
    while (true) {
      const mod = consumeLeadingModifier(rest, allowTz);
      if (!mod) break;
      rest = mod.rest;
      if (mod.kind === 'dm') dm = true;
      else if (mod.kind === 'bot') explicitBot = mod.value;
      else if (mod.kind === 'name') explicitName = mod.value;
      else if (mod.kind === 'tz') timezone = parseTimezoneToken(mod.value) ?? timezone;
    }
  };

  applyModifiers(true);
  const matched = matchScheduleSegment(rest);
  if (!matched) {
    return { ok: false, error: `未识别定时规则。\n\n${SCHEDULE_HELP}` };
  }

  let parsedSchedule: { expression: string; crons: string[] };
  try {
    parsedSchedule = parseScheduleExpression(matched.rawSchedule);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '定时规则无效' };
  }

  if (parsedSchedule.crons.length > 24) {
    return { ok: false, error: '单个定时任务最多支持 24 个时间点。' };
  }

  rest = matched.rest;
  applyModifiers(false);
  const payload = rest.trim();
  if (!payload) {
    return { ok: false, error: `请提供任务内容（例如“公告”或要定期执行的指令）。\n\n${SCHEDULE_HELP}` };
  }
  if (explicitName && explicitName.length > 80) {
    return { ok: false, error: '定时任务名称不能超过 80 个字符。' };
  }
  if (payload.length > 4000) {
    return { ok: false, error: '定时指令内容不能超过 4000 个字符。' };
  }

  if (explicitBot && !bots.has(explicitBot)) {
    return { ok: false, error: `未找到已启用的机器人：${explicitBot}` };
  }

  const resolveTargetForBot = (
    targetBotId: string,
  ): { ok: true; target: ParsedScheduleAdd['target'] } | { ok: false; error: string } => {
    if (!dm) return { ok: true, target: { type: 'chat_id', id: message.chatId } };
    return resolveDmTargetForBot(targetBotId, defaultBotId, ownerOpenId, bots, '创建');
  };

  const builtin = resolveBuiltinTaskType(payload);
  if (builtin) {
    const meta = BUILTIN_TASK_META[builtin.taskType];
    const botId = explicitBot ?? meta.requiredBot;
    if (botId !== meta.requiredBot) {
      return { ok: false, error: `${meta.label}定时任务目前仅支持由 ${meta.requiredBot} 执行。` };
    }
    if (!bots.has(botId)) {
      return { ok: false, error: `${meta.label}定时任务需要启用 ${meta.requiredBot} 机器人。` };
    }
    const resolvedTarget = resolveTargetForBot(botId);
    if (!resolvedTarget.ok) return resolvedTarget;
    return {
      ok: true,
      value: {
        timezone,
        expression: parsedSchedule.expression,
        crons: parsedSchedule.crons,
        taskType: builtin.taskType,
        botId,
        name: explicitName || builtin.defaultName,
        target: resolvedTarget.target,
      },
    };
  }

  const botId = explicitBot ?? defaultBotId;
  const resolvedTarget = resolveTargetForBot(botId);
  if (!resolvedTarget.ok) return resolvedTarget;
  const fallbackName = Array.from(payload).slice(0, 24).join('');
  return {
    ok: true,
    value: {
      timezone,
      expression: parsedSchedule.expression,
      crons: parsedSchedule.crons,
      taskType: 'prompt',
      botId,
      name: explicitName || fallbackName,
      prompt: payload,
      target: resolvedTarget.target,
    },
  };
}

const BUILTIN_TASK_META: Record<Exclude<ScheduleTaskType, 'prompt'>, { requiredBot: string; label: string }> = {
  list_announcements: { requiredBot: 'news-assistant', label: '清单公告' },
  watchlist_review: { requiredBot: 'stock-assistant', label: '盘后复盘' },
  us_daily_report: { requiredBot: 'news-assistant', label: '美股日报' },
  watchlist_alert: { requiredBot: 'news-assistant', label: '自选股预警' },
};

function resolveDmTargetForBot(
  targetBotId: string,
  defaultBotId: string,
  ownerOpenId: string,
  bots: ReadonlyMap<string, BotConfig>,
  verb: '创建' | '设置',
): { ok: true; target: ParsedScheduleAdd['target'] } | { ok: false; error: string } {
  const targetOwnerOpenId = bots.get(targetBotId)?.ownerOpenId ?? (targetBotId === defaultBotId ? ownerOpenId : undefined);
  if (targetOwnerOpenId) {
    return { ok: true, target: { type: 'open_id', id: targetOwnerOpenId } };
  }
  return {
    ok: false,
    error: `目标机器人 ${targetBotId} 未配置对应的 OWNER_OPEN_ID（请设置 ${defaultBotOwnerEnvName(targetBotId)} 或 OWNER_OPEN_ID），无法${verb === '创建' ? '创建私聊定时任务' : '设置为私聊定时任务'}。`,
  };
}

function resolveBuiltinTaskType(payload: string): { taskType: Exclude<ScheduleTaskType, 'prompt'>; defaultName: string } | undefined {
  if (/^(?:清单)?(?:股票)?公告$/.test(payload)) return { taskType: 'list_announcements', defaultName: '清单公告' };
  if (/^(?:清单|自选股?|盘后|收盘)?复盘$/.test(payload)) return { taskType: 'watchlist_review', defaultName: '盘后复盘' };
  if (/^(?:每日)?美股(?:日报|简报|资讯日报|盘后日报)$/.test(payload)) return { taskType: 'us_daily_report', defaultName: '美股日报' };
  if (/^(?:自选股?|清单|盘中|行情)?预警$/u.test(payload)) return { taskType: 'watchlist_alert', defaultName: '自选股预警' };
  return undefined;
}

export function parseScheduleEditCommand(
  rawArgs: string,
  existing: ScheduleItem,
  defaultBotId: string,
  message: IncomingMessage,
  ownerOpenId: string,
  bots: ReadonlyMap<string, BotConfig>,
): { ok: true; patch: ScheduleUpdatePatch } | { ok: false; error: string } {
  const trimmed = rawArgs.trim();
  const idMatch = /^(\S+)([\s\S]*)$/.exec(trimmed);
  if (!idMatch || !idMatch[2]!.trim()) {
    return {
      ok: false,
      error: '用法：`/定时修改 <id> [时区] [周期] [私聊|--dm|群聊|--group] [--bot <机器人>] [--name <名称>] [公告|复盘|美股日报|预警|指令]`',
    };
  }
  let rest = idMatch[2]!.trimStart();
  let nextTz: ScheduleTimezone | undefined;
  let dmChoice: boolean | undefined;
  let explicitBot: string | undefined;
  let explicitName: string | undefined;

  const applyEditModifiers = (allowTz: boolean) => {
    while (true) {
      const mod = consumeLeadingModifier(rest, allowTz, 'edit');
      if (!mod) break;
      rest = mod.rest;
      if (mod.kind === 'dm') dmChoice = true;
      else if (mod.kind === 'group') dmChoice = false;
      else if (mod.kind === 'bot') explicitBot = mod.value;
      else if (mod.kind === 'name') explicitName = mod.value;
      else if (mod.kind === 'tz') nextTz = parseTimezoneToken(mod.value) ?? nextTz;
    }
  };

  applyEditModifiers(true);
  const matched = matchScheduleSegment(rest);
  let parsedSchedule: { expression: string; crons: string[] } | undefined;
  if (matched) {
    try {
      parsedSchedule = parseScheduleExpression(matched.rawSchedule);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '定时规则无效' };
    }
    if (parsedSchedule.crons.length > 24) {
      return { ok: false, error: '单个定时任务最多支持 24 个时间点。' };
    }
    rest = matched.rest;
    applyEditModifiers(false);
  }

  const payload = rest.trim();
  if (!nextTz && dmChoice === undefined && !explicitBot && !explicitName && !parsedSchedule && !payload) {
    return { ok: false, error: '请至少指定一项要修改的内容（时区、周期、推送目标、机器人、名称或任务内容）。' };
  }
  if (explicitName && explicitName.length > 80) {
    return { ok: false, error: '定时任务名称不能超过 80 个字符。' };
  }
  if (payload.length > 4000) {
    return { ok: false, error: '定时指令内容不能超过 4000 个字符。' };
  }
  if (explicitBot && !bots.has(explicitBot)) {
    return { ok: false, error: `未找到已启用的机器人：${explicitBot}` };
  }

  let nextTaskType: ScheduleTaskType = existing.taskType;
  let nextPrompt: string | undefined = existing.prompt;
  let finalBotId = explicitBot ?? existing.botId;

  if (payload) {
    const builtin = resolveBuiltinTaskType(payload);
    if (builtin) {
      nextTaskType = builtin.taskType;
      nextPrompt = undefined;
      if (!explicitBot) {
        finalBotId = BUILTIN_TASK_META[builtin.taskType].requiredBot;
      }
    } else {
      nextTaskType = 'prompt';
      nextPrompt = payload;
    }
  }

  if (nextTaskType !== 'prompt') {
    const meta = BUILTIN_TASK_META[nextTaskType];
    if (finalBotId !== meta.requiredBot) {
      return { ok: false, error: `${meta.label}定时任务目前仅支持由 ${meta.requiredBot} 执行。` };
    }
  }
  if (!bots.has(finalBotId)) {
    return { ok: false, error: `定时任务执行机器人 ${finalBotId} 未启用。` };
  }

  let nextTarget = existing.target;
  if (dmChoice === false) {
    if (message.chatType === 'p2p') {
      return { ok: false, error: '请在目标群聊中发送「群聊」参数，以切换为群聊推送。' };
    }
    nextTarget = { type: 'chat_id', id: message.chatId };
  } else if (dmChoice === true || (existing.target.type === 'open_id' && finalBotId !== existing.botId)) {
    const resolvedTarget = resolveDmTargetForBot(finalBotId, defaultBotId, ownerOpenId, bots, '设置');
    if (!resolvedTarget.ok) return resolvedTarget;
    nextTarget = resolvedTarget.target;
  }

  return {
    ok: true,
    patch: {
      ...(explicitName ? { name: explicitName } : {}),
      ...(nextTz ? { timezone: nextTz } : {}),
      ...(parsedSchedule ? { expression: parsedSchedule.expression, crons: parsedSchedule.crons } : {}),
      ...(payload ? { taskType: nextTaskType, ...(nextPrompt ? { prompt: nextPrompt } : {}) } : {}),
      ...(finalBotId !== existing.botId ? { botId: finalBotId } : {}),
      ...(nextTarget !== existing.target ? { target: nextTarget } : {}),
    },
  };
}

export const SCHEDULE_RUN_STATUS_TEXT: Record<NonNullable<ScheduleItem['lastStatus']>, string> = {
  success: '成功',
  failed: '失败',
  cancelled: '已取消',
  skipped: '已跳过',
};

export function formatScheduleHistoryText(item: ScheduleItem): string {
  const records = item.recentRuns?.length
    ? item.recentRuns
    : item.lastRunAt && item.lastStatus
      ? [{ ranAt: item.lastRunAt, status: item.lastStatus, ...(item.lastSummary ? { summary: item.lastSummary } : {}) }]
      : [];
  if (!records.length) {
    return `定时任务 ${item.id}（${item.name}）暂无执行记录。`;
  }
  return [
    `定时任务 ${item.id}（${item.name}）最近 ${records.length} 次执行记录（${timezoneLabel(item.timezone)}）：`,
    ...records.map((rec, index) => {
      const timeText = formatDateTimeInZone(new Date(rec.ranAt), item.timezone);
      const summary = rec.summary ? `（${rec.summary}）` : '';
      return `${index + 1}. ${timeText} · ${SCHEDULE_RUN_STATUS_TEXT[rec.status]}${summary}`;
    }),
  ].join('\n');
}

export function formatScheduleTaskDescription(
  item: Pick<ScheduleItem, 'taskType' | 'prompt'>,
  style: 'short' | 'full' = 'full',
): string {
  if (item.taskType === 'list_announcements') return '清单公告';
  if (item.taskType === 'watchlist_review') return '清单盘后复盘';
  if (item.taskType === 'us_daily_report') return '美股每日简报';
  if (item.taskType === 'watchlist_alert') return '自选股盘中异动预警';
  return style === 'short' ? (item.prompt ?? '') : `自定义指令（${item.prompt ?? ''}）`;
}

export function formatScheduleTextList(entries: ScheduleListEntry[]): string {
  if (!entries.length) return `暂无定时任务。\n\n${SCHEDULE_HELP}`;
  return [
    `当前定时任务共 ${entries.length} 个`,
    ...entries.map(({ item, running, nextRunText }) => {
      const status = running ? '执行中' : item.enabled ? '已启用' : '已暂停';
      const target = item.target.type === 'open_id' ? '私聊' : `群聊 ${item.target.id}`;
      const kind = formatScheduleTaskDescription(item, 'short');
      return `- [${item.id}] ${item.name}（${status}）｜${timezoneLabel(item.timezone)} ${item.expression}｜${item.botId}｜${target}｜下次：${nextRunText}｜内容：${kind}`;
    }),
  ].join('\n');
}
