import type { ScheduleItem } from '../core/schedule-store.js';
import { formatDateTimeInZone, timezoneLabel } from '../core/schedule-time.js';

export type CardJson = Record<string, unknown>;
export type TaskCardStatus = 'running' | 'success' | 'failed' | 'cancelled';

export interface TaskCardOptions {
  title: string;
  status: TaskCardStatus;
  detail: string;
  taskId: string;
  answer?: string;
  durationMs?: number;
}

export function splitMarkdownAnswer(answer: string, maxLength = 4_000): string[] {
  const chunks: string[] = [];
  let remaining = answer;
  let continuingCodeBlock = false;

  while (Array.from(remaining).length > maxLength) {
    const characters = Array.from(remaining);
    const candidate = characters.slice(0, maxLength).join('');
    const boundary = (text: string): number => {
      const index = candidate.lastIndexOf(text);
      return index < 0 ? -1 : Array.from(candidate.slice(0, index)).length;
    };
    let splitAt = boundary('\n\n');
    if (splitAt < maxLength * 0.5) splitAt = boundary('\n');
    if (splitAt < maxLength * 0.5) splitAt = maxLength;

    const part = characters.slice(0, splitAt).join('').trimEnd();
    remaining = characters.slice(splitAt).join('').trimStart();
    const chunkContent: string = continuingCodeBlock ? `\`\`\`\n${part}` : part;
    continuingCodeBlock = (chunkContent.match(/^\`\`\`/gm)?.length ?? 0) % 2 === 1;
    chunks.push(continuingCodeBlock ? `${chunkContent}\n\`\`\`` : chunkContent);
  }

  if (remaining || chunks.length === 0) {
    const content = continuingCodeBlock ? `\`\`\`\n${remaining}` : remaining;
    const open = (content.match(/^\`\`\`/gm)?.length ?? 0) % 2 === 1;
    chunks.push(open ? `${content}\n\`\`\`` : content);
  }
  return chunks;
}

function escapeFeishuMarkdown(value: string): string {
  return value.replace(/<(?=\/?[A-Za-z][^>]*>)/g, '<&zwj;');
}

const statusStyle: Record<TaskCardStatus, { label: string; template: string }> = {
  running: { label: '执行中', template: 'blue' },
  success: { label: '已完成', template: 'green' },
  failed: { label: '执行失败', template: 'red' },
  cancelled: { label: '已取消', template: 'grey' },
};

function formatDuration(durationMs: number): string {
  const seconds = Math.max(1, Math.round(durationMs / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return remainingSeconds ? `${minutes} 分 ${remainingSeconds} 秒` : `${minutes} 分钟`;
}

export function buildTaskCard(options: TaskCardOptions): CardJson {
  const style = statusStyle[options.status];
  const content = escapeFeishuMarkdown(options.status === 'success' ? options.answer ?? options.detail : options.detail);
  const elements: Record<string, unknown>[] = [{ tag: 'markdown', content }];

  if (options.durationMs !== undefined) {
    const label = options.status === 'running' ? '执行了' : '耗时';
    elements.push({ tag: 'markdown', content: `**${label} ${formatDuration(options.durationMs)}**` });
  }
  if (options.status === 'running') {
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '终止执行' },
      type: 'danger',
      behaviors: [{ type: 'callback', value: { action: 'cancel_task', taskId: options.taskId } }],
    });
  }

  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `${options.title}：${style.label}` } },
    header: { template: style.template, title: { tag: 'plain_text', content: `${options.title} · ${style.label}` } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
}

export function buildAnswerContinuationCard(title: string, part: number, total: number, answer: string): CardJson {
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `${title}：回答续篇 ${part}/${total}` } },
    header: { template: 'green', title: { tag: 'plain_text', content: `${title} · 回答续篇 ${part}/${total}` } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements: [{ tag: 'markdown', content: escapeFeishuMarkdown(answer) }] },
  };
}

export interface ScheduleCardEntry {
  item: ScheduleItem;
  nextRunText: string;
  running: boolean;
}

const runStatusText: Record<NonNullable<ScheduleItem['lastStatus']>, string> = {
  success: '成功',
  failed: '失败',
  cancelled: '已取消',
  skipped: '已跳过',
};

export function buildScheduleListCard(entries: ScheduleCardEntry[], notice?: string): CardJson {
  const elements: Record<string, unknown>[] = [];
  if (notice) {
    elements.push({ tag: 'markdown', content: `> ${escapeFeishuMarkdown(notice)}` });
    if (entries.length) elements.push({ tag: 'hr' });
  }
  if (!entries.length) {
    elements.push({
      tag: 'markdown',
      content: [
        '暂无定时任务。可使用以下命令创建：',
        '- A 股清单公告（北京时间）：`/定时添加 每天 20:00 公告`',
        '- 美股资讯检索（美东时间）：`/定时添加 美东 工作日 09:00 私聊 检索 NVDA、AAPL 今日盘前新闻`',
        '- 更多用法：`/定时帮助`',
      ].join('\n'),
    });
  } else {
    entries.forEach((entry, index) => {
      const { item, nextRunText, running } = entry;
      const statusText = running ? '执行中' : item.enabled ? '已启用' : '已暂停';
      const typeText = item.taskType === 'list_announcements'
        ? '清单公告'
        : `自定义指令（${escapeFeishuMarkdown(item.prompt ?? '')}）`;
      const targetText = item.target.type === 'open_id'
        ? '私聊负责人'
        : `群聊 (${item.target.id.length > 10 ? '...' + item.target.id.slice(-6) : item.target.id})`;
      const lines = [
        `**${escapeFeishuMarkdown(item.name)}** · \`${item.id}\` · **${statusText}**`,
        `类型：${typeText}`,
        `执行机器人：\`${item.botId}\` ｜ 推送目标：${targetText}`,
        `规则：${timezoneLabel(item.timezone)} · \`${escapeFeishuMarkdown(item.expression)}\``,
        `下次触发：${nextRunText}`,
      ];
      if (item.lastRunAt && item.lastStatus) {
        const lastAt = formatDateTimeInZone(new Date(item.lastRunAt), item.timezone);
        const summary = item.lastSummary ? `（${escapeFeishuMarkdown(item.lastSummary)}）` : '';
        lines.push(`上次执行：${lastAt} · ${runStatusText[item.lastStatus]}${summary}`);
      }
      elements.push({ tag: 'markdown', content: lines.join('\n') });
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '8px',
        columns: [
          {
            tag: 'column',
            width: 'auto',
            elements: [{
              tag: 'button',
              text: { tag: 'plain_text', content: item.enabled ? '暂停' : '启用' },
              type: item.enabled ? 'default' : 'primary',
              behaviors: [{ type: 'callback', value: { action: 'schedule_toggle', scheduleId: item.id } }],
            }],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [{
              tag: 'button',
              text: { tag: 'plain_text', content: '立即执行' },
              type: 'default',
              behaviors: [{ type: 'callback', value: { action: 'schedule_run', scheduleId: item.id } }],
            }],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [{
              tag: 'button',
              text: { tag: 'plain_text', content: '删除' },
              type: 'danger',
              behaviors: [{ type: 'callback', value: { action: 'schedule_delete', scheduleId: item.id } }],
            }],
          },
        ],
      });
      if (index < entries.length - 1) elements.push({ tag: 'hr' });
    });
    elements.push({
      tag: 'markdown',
      content: '添加示例：`/定时添加 每天 20:00 公告` 或 `/定时添加 美东 工作日 09:00 私聊 查询 NVDA 盘前资讯`',
    });
  }

  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `定时任务列表：共 ${entries.length} 个` } },
    header: { template: 'indigo', title: { tag: 'plain_text', content: `定时任务列表 · 共 ${entries.length} 个` } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
}
