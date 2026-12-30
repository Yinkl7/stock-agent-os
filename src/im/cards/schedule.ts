import { escapeFeishuMarkdown, type CardJson } from './shared.js';

export interface ScheduleCardEntry {
  id: string;
  name: string;
  enabled: boolean;
  running: boolean;
  taskDescription: string;
  botId: string;
  targetLabel: string;
  scheduleRule: string;
  nextRunText: string;
  lastRunText?: string;
  recentRunsText?: string;
}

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
        '- 自选股盘后复盘（北京时间）：`/定时添加 工作日 15:30 复盘`',
        '- 美股每日简报（美东时间）：`/定时添加 美东 工作日 20:00 私聊 美股日报`',
        '- 美股盘前检索（美东时间）：`/定时添加 美东 工作日 09:00 私聊 检索 NVDA、AAPL 今日盘前新闻`',
        '- 更多用法：`/定时帮助`',
      ].join('\n'),
    });
  } else {
    entries.forEach((entry, index) => {
      const statusText = entry.running ? '执行中' : entry.enabled ? '已启用' : '已暂停';
      const lines = [
        `**${escapeFeishuMarkdown(entry.name)}** · \`${entry.id}\` · **${statusText}**`,
        `类型：${escapeFeishuMarkdown(entry.taskDescription)}`,
        `执行机器人：\`${entry.botId}\` ｜ 推送目标：${escapeFeishuMarkdown(entry.targetLabel)}`,
        `规则：${escapeFeishuMarkdown(entry.scheduleRule)}`,
        `下次触发：${entry.nextRunText}`,
      ];
      if (entry.lastRunText) {
        lines.push(`上次执行：${escapeFeishuMarkdown(entry.lastRunText)}`);
      }
      if (entry.recentRunsText) {
        lines.push(`最近记录：${escapeFeishuMarkdown(entry.recentRunsText)}`);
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
              text: { tag: 'plain_text', content: entry.enabled ? '暂停' : '启用' },
              type: entry.enabled ? 'default' : 'primary',
              behaviors: [{ type: 'callback', value: { action: 'schedule_toggle', scheduleId: entry.id } }],
            }],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [{
              tag: 'button',
              text: { tag: 'plain_text', content: '立即执行' },
              type: 'default',
              behaviors: [{ type: 'callback', value: { action: 'schedule_run', scheduleId: entry.id } }],
            }],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [{
              tag: 'button',
              text: { tag: 'plain_text', content: '删除' },
              type: 'danger',
              behaviors: [{ type: 'callback', value: { action: 'schedule_delete', scheduleId: entry.id } }],
            }],
          },
        ],
      });
      if (index < entries.length - 1) elements.push({ tag: 'hr' });
    });
    elements.push({
      tag: 'markdown',
      content: '添加示例：`/定时添加 每天 20:00 公告`、`/定时添加 工作日 15:30 复盘` 或 `/定时添加 美东 工作日 20:00 私聊 美股日报`',
    });
  }

  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `定时任务列表：共 ${entries.length} 个` } },
    header: { template: 'indigo', title: { tag: 'plain_text', content: `定时任务列表 · 共 ${entries.length} 个` } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
}
