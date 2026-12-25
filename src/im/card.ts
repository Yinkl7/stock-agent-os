export type CardJson = Record<string, unknown>;
export type TaskCardStatus = 'running' | 'success' | 'failed' | 'cancelled';

export interface StockCardEntry {
  code: string;
  name: string;
}

export interface TaskCardOptions {
  title: string;
  status: TaskCardStatus;
  detail: string;
  taskId: string;
  answer?: string;
  durationMs?: number;
  quickAddStocks?: StockCardEntry[];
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

function buildQuickAddElements(stocks?: StockCardEntry[]): Record<string, unknown>[] {
  if (!stocks?.length) return [];
  const unique: StockCardEntry[] = [];
  const seen = new Set<string>();
  for (const stock of stocks) {
    if (!stock.code || seen.has(stock.code)) continue;
    seen.add(stock.code);
    unique.push(stock);
    if (unique.length >= 6) break;
  }
  if (!unique.length) return [];
  const elements: Record<string, unknown>[] = [{ tag: 'hr' }];
  for (let index = 0; index < unique.length; index += 3) {
    const chunk = unique.slice(index, index + 3);
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: chunk.map(stock => ({
        tag: 'column',
        width: 'auto',
        elements: [{
          tag: 'button',
          text: {
            tag: 'plain_text',
            content: stock.name ? `加入清单 ${stock.code} ${stock.name}` : `加入清单 ${stock.code}`,
          },
          type: 'default',
          behaviors: [{ type: 'callback', value: { action: 'stock_quick_add', code: stock.code, name: stock.name } }],
        }],
      })),
    });
  }
  return elements;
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
  } else if (options.status === 'success') {
    elements.push(...buildQuickAddElements(options.quickAddStocks));
  }

  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `${options.title}：${style.label}` } },
    header: { template: style.template, title: { tag: 'plain_text', content: `${options.title} · ${style.label}` } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
}

export function buildAnswerContinuationCard(
  title: string,
  part: number,
  total: number,
  answer: string,
  quickAddStocks?: StockCardEntry[],
): CardJson {
  const elements: Record<string, unknown>[] = [
    { tag: 'markdown', content: escapeFeishuMarkdown(answer) },
    ...buildQuickAddElements(quickAddStocks),
  ];
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `${title}：回答续篇 ${part}/${total}` } },
    header: { template: 'green', title: { tag: 'plain_text', content: `${title} · 回答续篇 ${part}/${total}` } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
}

export function buildStockDataCard(title: string, answer: string, quickAddStocks?: StockCardEntry[]): CardJson {
  const elements: Record<string, unknown>[] = [
    { tag: 'markdown', content: escapeFeishuMarkdown(answer) },
    ...buildQuickAddElements(quickAddStocks),
  ];
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: title } },
    header: { template: 'green', title: { tag: 'plain_text', content: title } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
}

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
        '- 美股资讯检索（美东时间）：`/定时添加 美东 工作日 09:00 私聊 检索 NVDA、AAPL 今日盘前新闻`',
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

export function buildStockListCard(stocks: StockCardEntry[], notice?: string): CardJson {
  const elements: Record<string, unknown>[] = [];
  if (notice) {
    elements.push({ tag: 'markdown', content: `> ${escapeFeishuMarkdown(notice)}` });
    if (stocks.length) elements.push({ tag: 'hr' });
  }
  if (!stocks.length) {
    elements.push({
      tag: 'markdown',
      content: [
        '个人股票清单为空。可通过以下任一方式添加（仅限 A 股）：',
        '- 快捷命令：`/股票添加 贵州茅台 宁德时代` 或 `/股票添加 600519 000858`',
        '- 自然语言：`把比亚迪加入自选清单`',
        '- 自选股截图：私聊直接发送截图，或在群里 `@资讯助手` 并附截图 / 回复截图消息说「导入」',
        '- 文件导入：发送 `.txt` / `.csv` / `.ebk` 自选股导出文件',
      ].join('\n'),
    });
  } else {
    const interactiveLimit = 30;
    const interactive = stocks.slice(0, interactiveLimit);
    const overflow = stocks.slice(interactiveLimit);
    for (const stock of interactive) {
      elements.push({
        tag: 'column_set',
        flex_mode: 'stretch',
        horizontal_spacing: '8px',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 4,
            elements: [{
              tag: 'markdown',
              content: `**\`${stock.code}\`** ${escapeFeishuMarkdown(stock.name)}`,
            }],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [{
              tag: 'button',
              text: { tag: 'plain_text', content: '删除' },
              type: 'danger',
              behaviors: [{ type: 'callback', value: { action: 'stock_remove', code: stock.code } }],
            }],
          },
        ],
      });
    }
    if (overflow.length) {
      elements.push({ tag: 'hr' });
      elements.push({
        tag: 'markdown',
        content: `其余 ${overflow.length} 只（可使用 \`/股票删除 代码\` 删除）：\n`
          + overflow.map(stock => `- \`${stock.code}\` ${escapeFeishuMarkdown(stock.name)}`).join('\n'),
      });
    }
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: '快捷添加：`/股票添加 茅台 宁德时代`，或直接发送自选股截图 / `.txt` / `.csv` / `.ebk` 文件。',
    });
  }

  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `个人股票清单：共 ${stocks.length} 只` } },
    header: { template: 'blue', title: { tag: 'plain_text', content: `个人股票清单 · 共 ${stocks.length} 只` } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
}

export interface StockAmbiguousCardEntry {
  query: string;
  candidates: StockCardEntry[];
  totalMatches?: number;
}

export interface StockDisambiguateCardInput {
  draftId: string;
  resolvedSummary: string[];
  pending: StockAmbiguousCardEntry[];
  unmatched: string[];
  picked: StockCardEntry[];
  status: 'pending' | 'confirming' | 'confirmed' | 'cancelled';
  notice?: string;
}

export function buildStockDisambiguateCard(input: StockDisambiguateCardInput): CardJson {
  const elements: Record<string, unknown>[] = [];
  if (input.notice) {
    elements.push({ tag: 'markdown', content: `> ${escapeFeishuMarkdown(input.notice)}` });
  }
  if (input.resolvedSummary.length) {
    elements.push({
      tag: 'markdown',
      content: input.resolvedSummary.map(line => escapeFeishuMarkdown(line)).join('\n'),
    });
  }
  if (input.picked.length) {
    elements.push({
      tag: 'markdown',
      content: `**已确认添加**：${input.picked.map(item => `\`${item.code}\` ${escapeFeishuMarkdown(item.name)}`).join('、')}`,
    });
  }
  if (input.unmatched.length) {
    elements.push({
      tag: 'markdown',
      content: `**未匹配到股票**：${input.unmatched.map(item => escapeFeishuMarkdown(item)).join('、')}`,
    });
  }

  const current = input.pending[0];
  if (input.status === 'pending' && current) {
    elements.push({ tag: 'hr' });
    const totalHint = current.totalMatches && current.totalMatches > current.candidates.length
      ? `（共匹配 ${current.totalMatches} 只，展示前 ${current.candidates.length} 只）`
      : '';
    elements.push({
      tag: 'markdown',
      content: `以下名称存在多只匹配股票，请选择要加入的 **${escapeFeishuMarkdown(current.query)}**${totalHint}：`,
    });
    for (let index = 0; index < current.candidates.length; index += 2) {
      const chunk = current.candidates.slice(index, index + 2);
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '8px',
        columns: chunk.map(candidate => ({
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: `${candidate.code} ${candidate.name}` },
            type: 'primary',
            behaviors: [{
              type: 'callback',
              value: { action: 'stock_disambiguate_pick', draftId: input.draftId, query: current.query, code: candidate.code },
            }],
          }],
        })),
      });
    }
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '取消剩余选择' },
      type: 'default',
      behaviors: [{ type: 'callback', value: { action: 'stock_draft_cancel', draftId: input.draftId } }],
    });
  }

  const headerTemplate = input.status === 'confirmed' ? 'green' : input.status === 'cancelled' ? 'grey' : 'orange';
  const titleText = input.status === 'confirmed'
    ? '股票添加完成'
    : input.status === 'cancelled'
      ? '股票消歧已取消'
      : '请确认要添加的股票';

  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: titleText } },
    header: { template: headerTemplate, title: { tag: 'plain_text', content: titleText } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
}

export interface StockImportPreviewCardInput {
  draftId: string;
  sourceLabel: string;
  toAdd: StockCardEntry[];
  existing: StockCardEntry[];
  ambiguous: StockAmbiguousCardEntry[];
  unmatched: string[];
  status: 'pending' | 'confirming' | 'confirmed' | 'cancelled';
  notice?: string;
}

const PREVIEW_DISPLAY_LIMIT = 40;

export function buildStockImportPreviewCard(input: StockImportPreviewCardInput): CardJson {
  const elements: Record<string, unknown>[] = [];
  if (input.notice) {
    elements.push({ tag: 'markdown', content: `> ${escapeFeishuMarkdown(input.notice)}` });
  }
  elements.push({
    tag: 'markdown',
    content: `**识别来源**：${escapeFeishuMarkdown(input.sourceLabel)}`,
  });

  if (input.toAdd.length) {
    const shown = input.toAdd.slice(0, PREVIEW_DISPLAY_LIMIT);
    const overflow = input.toAdd.length - shown.length;
    elements.push({
      tag: 'markdown',
      content: `**待新增（${input.toAdd.length} 只）**：\n`
        + shown.map(item => `- \`${item.code}\` ${escapeFeishuMarkdown(item.name)}`).join('\n')
        + (overflow > 0 ? `\n- ...其余 ${overflow} 只已包含在本次导入中` : ''),
    });
  } else {
    elements.push({
      tag: 'markdown',
      content: '**待新增（0 只）**：暂无待写入的新增股票。',
    });
  }

  if (input.existing.length) {
    const shown = input.existing.slice(0, PREVIEW_DISPLAY_LIMIT);
    const overflow = input.existing.length - shown.length;
    elements.push({
      tag: 'markdown',
      content: `**已在清单中（${input.existing.length} 只，自动跳过）**：`
        + shown.map(item => `\`${item.code}\` ${escapeFeishuMarkdown(item.name)}`).join('、')
        + (overflow > 0 ? ` 等共 ${input.existing.length} 只` : ''),
    });
  }

  if (input.ambiguous.length) {
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: `**存在重名/需确认（${input.ambiguous.length} 项）**：${input.status === 'pending' ? '点击对应候选即可加入待新增列表' : ''}`,
    });
    const maxInline = 6;
    input.ambiguous.slice(0, maxInline).forEach(entry => {
      elements.push({
        tag: 'markdown',
        content: `• **${escapeFeishuMarkdown(entry.query)}**`,
      });
      if (input.status === 'pending') {
        for (let index = 0; index < entry.candidates.length; index += 2) {
          const chunk = entry.candidates.slice(index, index + 2);
          elements.push({
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: '8px',
            columns: chunk.map(candidate => ({
              tag: 'column',
              width: 'auto',
              elements: [{
                tag: 'button',
                text: { tag: 'plain_text', content: `${candidate.code} ${candidate.name}` },
                type: 'default',
                behaviors: [{
                  type: 'callback',
                  value: {
                    action: 'stock_import_pick',
                    draftId: input.draftId,
                    query: entry.query,
                    code: candidate.code,
                  },
                }],
              }],
            })),
          });
        }
      }
    });
    if (input.ambiguous.length > maxInline) {
      elements.push({
        tag: 'markdown',
        content: `其余 ${input.ambiguous.length - maxInline} 项重名未在此展开，确认导入当前已匹配股票后可分批补充。`,
      });
    }
  }

  if (input.unmatched.length) {
    elements.push({
      tag: 'markdown',
      content: `**未识别/未匹配（${input.unmatched.length} 项）**：${input.unmatched.map(item => escapeFeishuMarkdown(item)).join('、')}`,
    });
  }

  if (input.status === 'pending') {
    elements.push({ tag: 'hr' });
    const actionColumns: Record<string, unknown>[] = [];
    if (input.toAdd.length) {
      actionColumns.push({
        tag: 'column',
        width: 'auto',
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: `确认导入 ${input.toAdd.length} 只` },
          type: 'primary',
          behaviors: [{ type: 'callback', value: { action: 'stock_import_confirm', draftId: input.draftId } }],
        }],
      });
    }
    actionColumns.push({
      tag: 'column',
      width: 'auto',
      elements: [{
        tag: 'button',
        text: { tag: 'plain_text', content: '取消' },
        type: 'default',
        behaviors: [{ type: 'callback', value: { action: 'stock_import_cancel', draftId: input.draftId } }],
      }],
    });
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: actionColumns,
    });
  }

  const headerTemplate = input.status === 'confirmed' ? 'green' : input.status === 'cancelled' ? 'grey' : 'indigo';
  const titleText = input.status === 'confirmed'
    ? '批量导入已完成'
    : input.status === 'cancelled'
      ? '批量导入已取消'
      : `自选股导入预览 · 待新增 ${input.toAdd.length} 只`;

  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: titleText } },
    header: { template: headerTemplate, title: { tag: 'plain_text', content: titleText } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
}
