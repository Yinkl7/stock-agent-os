import { defaultBotOwnerEnvName, type BotConfig } from '../../app/config.js';
import type { IncomingMessage } from '../../im/messages.js';
import type { ScheduleItem } from './store.js';
import {
  parseScheduleExpression,
  parseTimezoneToken,
  timezoneLabel,
  type ScheduleTimezone,
} from './time.js';

export const SCHEDULE_HELP = [
  '定时任务命令用法：',
  '- `/定时列表`：查看所有定时任务（附暂停/启用、立即执行、删除按钮）',
  '- `/定时添加 [时区] <周期> [私聊|--dm] [--bot <机器人>] [--name <名称>] <公告|复盘|美股日报|指令>`',
  '- `/定时开启 <id>` / `/定时关闭 <id>` / `/定时删除 <id>` / `/定时执行 <id>`',
  '',
  '示例（支持北京时间 A股 & 美东时间 美股，自动处理夏令时）：',
  '- `/定时添加 每天 20:00 公告`（默认北京时间、news-assistant、推送当前群）',
  '- `/定时添加 工作日 15:30 复盘`（默认北京时间、stock-assistant、盘后推送自选股复盘日报）',
  '- `/定时添加 美东 工作日 20:00 私聊 美股日报`（美东时间、news-assistant、本地归档并推送美股每日简报）',
  '- `/定时添加 美东 工作日 09:00 私聊 检索 NVDA、AAPL 今日盘前新闻`',
  '- `/定时添加 北京 0 20 * * 1-5 公告`',
  '- `/定时添加 每 2 小时 公告`',
].join('\n');

export interface ParsedScheduleAdd {
  timezone: ScheduleTimezone;
  expression: string;
  crons: string[];
  taskType: 'list_announcements' | 'watchlist_review' | 'us_daily_report' | 'prompt';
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

function consumeLeadingModifier(text: string, allowTz: boolean): { kind: 'tz' | 'dm' | 'bot' | 'name'; value: string; rest: string } | undefined {
  const trimmed = text.trimStart();
  if (!trimmed) return undefined;
  const dmFlag = /^--dm(?=\s|$)([\s\S]*)$/.exec(trimmed);
  if (dmFlag) return { kind: 'dm', value: 'true', rest: dmFlag[1]!.trimStart() };

  const dmWord = /^私聊([\s\S]*)$/.exec(trimmed);
  if (dmWord) return { kind: 'dm', value: 'true', rest: dmWord[1]!.trimStart() };

  const bot = /^--bot\s+(\S+)(?=\s|$)([\s\S]*)$/.exec(trimmed);
  if (bot) return { kind: 'bot', value: bot[1]!, rest: bot[2]!.trimStart() };

  const nameQuoted = /^--name\s+(?:"([^"]+)"|'([^']+)')(?=\s|$)([\s\S]*)$/.exec(trimmed);
  if (nameQuoted) return { kind: 'name', value: (nameQuoted[1] ?? nameQuoted[2])!.trim(), rest: nameQuoted[3]!.trimStart() };

  const namePlain = /^--name\s+(\S+)(?=\s|$)([\s\S]*)$/.exec(trimmed);
  if (namePlain) return { kind: 'name', value: namePlain[1]!, rest: namePlain[2]!.trimStart() };

  if (allowTz) {
    for (const prefix of CHINESE_TZ_PREFIXES) {
      if (!trimmed.startsWith(prefix)) continue;
      const rest = trimmed.slice(prefix.length).trimStart();
      if (rest) return { kind: 'tz', value: prefix, rest };
    }
    const asciiTz = ASCII_TZ_PATTERN.exec(trimmed);
    if (asciiTz && asciiTz[2]!.trimStart()) {
      return { kind: 'tz', value: asciiTz[1]!, rest: asciiTz[2]!.trimStart() };
    }
  }
  return undefined;
}

function matchScheduleSegment(text: string): { rawSchedule: string; rest: string } | undefined {
  const patterns = [
    /^((?:每天|每日)\s*\d{1,2}[:：﹕]\d{2}(?:\s*[,，、]\s*\d{1,2}[:：﹕]\d{2})*)(?!\d)([\s\S]*)$/,
    /^(工作日\s*\d{1,2}[:：﹕]\d{2}(?:\s*[,，、]\s*\d{1,2}[:：﹕]\d{2})*)(?!\d)([\s\S]*)$/,
    /^(每\s*\d+\s*小时)([\s\S]*)$/,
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
    const targetOwnerOpenId = bots.get(targetBotId)?.ownerOpenId;
    if (targetOwnerOpenId) return { ok: true, target: { type: 'open_id', id: targetOwnerOpenId } };
    if (targetBotId === defaultBotId) return { ok: true, target: { type: 'open_id', id: ownerOpenId } };
    return {
      ok: false,
      error: `目标机器人 ${targetBotId} 未配置对应的 OWNER_OPEN_ID（请设置 ${defaultBotOwnerEnvName(targetBotId)} 或 OWNER_OPEN_ID），无法创建私聊定时任务。`,
    };
  };

  if (/^(?:清单)?(?:股票)?公告$/.test(payload)) {
    const botId = explicitBot ?? 'news-assistant';
    if (botId !== 'news-assistant') {
      return { ok: false, error: '清单公告定时任务目前仅支持由 news-assistant 执行。' };
    }
    if (!bots.has(botId)) {
      return { ok: false, error: '清单公告定时任务需要启用 news-assistant 机器人。' };
    }
    const resolvedTarget = resolveTargetForBot(botId);
    if (!resolvedTarget.ok) return resolvedTarget;
    return {
      ok: true,
      value: {
        timezone,
        expression: parsedSchedule.expression,
        crons: parsedSchedule.crons,
        taskType: 'list_announcements',
        botId,
        name: explicitName || '清单公告',
        target: resolvedTarget.target,
      },
    };
  }

  if (/^(?:清单|自选股?|盘后|收盘)?复盘$/.test(payload)) {
    const botId = explicitBot ?? 'stock-assistant';
    if (botId !== 'stock-assistant') {
      return { ok: false, error: '盘后复盘定时任务目前仅支持由 stock-assistant 执行。' };
    }
    if (!bots.has(botId)) {
      return { ok: false, error: '盘后复盘定时任务需要启用 stock-assistant 机器人。' };
    }
    const resolvedTarget = resolveTargetForBot(botId);
    if (!resolvedTarget.ok) return resolvedTarget;
    return {
      ok: true,
      value: {
        timezone,
        expression: parsedSchedule.expression,
        crons: parsedSchedule.crons,
        taskType: 'watchlist_review',
        botId,
        name: explicitName || '盘后复盘',
        target: resolvedTarget.target,
      },
    };
  }

  if (/^(?:每日)?美股(?:日报|简报|资讯日报|盘后日报)$/.test(payload)) {
    const botId = explicitBot ?? 'news-assistant';
    if (botId !== 'news-assistant') {
      return { ok: false, error: '美股日报定时任务目前仅支持由 news-assistant 执行。' };
    }
    if (!bots.has(botId)) {
      return { ok: false, error: '美股日报定时任务需要启用 news-assistant 机器人。' };
    }
    const resolvedTarget = resolveTargetForBot(botId);
    if (!resolvedTarget.ok) return resolvedTarget;
    return {
      ok: true,
      value: {
        timezone,
        expression: parsedSchedule.expression,
        crons: parsedSchedule.crons,
        taskType: 'us_daily_report',
        botId,
        name: explicitName || '美股日报',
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

export function formatScheduleTaskDescription(
  item: Pick<ScheduleItem, 'taskType' | 'prompt'>,
  style: 'short' | 'full' = 'full',
): string {
  if (item.taskType === 'list_announcements') return '清单公告';
  if (item.taskType === 'watchlist_review') return '清单盘后复盘';
  if (item.taskType === 'us_daily_report') return '美股每日简报';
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
