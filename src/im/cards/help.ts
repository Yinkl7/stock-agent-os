import { escapeFeishuMarkdown, type CardJson } from './shared.js';

export interface HelpCardSection {
  title: string;
  items: string[];
}

export interface HelpCardInput {
  botId: string;
  botRole: string;
  botHint: string;
  sections: HelpCardSection[];
  showQuickButtons?: boolean;
}

export function buildHelpCard(input: HelpCardInput): CardJson {
  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      content: `> **当前机器人**：\`${input.botId}\`（${escapeFeishuMarkdown(input.botRole)}）\n> ${escapeFeishuMarkdown(input.botHint)}`,
    },
    { tag: 'hr' },
  ];

  input.sections.forEach((section, index) => {
    const body = section.items.map(item => `- ${escapeFeishuMarkdown(item)}`).join('\n');
    elements.push({
      tag: 'markdown',
      content: `**${escapeFeishuMarkdown(section.title)}**\n${body}`,
    });
    if (index < input.sections.length - 1) elements.push({ tag: 'hr' });
  });

  elements.push({ tag: 'hr' });
  elements.push({
    tag: 'markdown',
    content: '子主题详情：`/帮助 股票` · `/帮助 定时` · `/帮助 公告`',
  });

  if (input.showQuickButtons !== false) {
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
            text: { tag: 'plain_text', content: '查看股票清单' },
            type: 'primary',
            behaviors: [{ type: 'callback', value: { action: 'help_open_stocks' } }],
          }],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '查看定时任务' },
            type: 'default',
            behaviors: [{ type: 'callback', value: { action: 'help_open_schedules' } }],
          }],
        },
      ],
    });
  }

  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `功能导航 · ${input.botId}` } },
    header: { template: 'wathet', title: { tag: 'plain_text', content: `Stock Agent OS 功能导航 · ${input.botId}` } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
}
