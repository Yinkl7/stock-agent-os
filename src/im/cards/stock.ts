import { escapeFeishuMarkdown, type CardJson, type StockCardEntry } from './shared.js';

export interface StockListCardEventBadge {
  label: string;
  date: string;
  isRisk?: boolean;
}

export interface StockListCardEntry extends StockCardEntry {
  groupLabel?: string;
  costPrice?: number;
  note?: string;
  tags?: string[];
  eventBadges?: StockListCardEventBadge[];
}

export interface StockListCardOptions {
  filter?: string;
  totalCount?: number;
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
const STOCK_LIST_PAGE_SIZE = 30;

function formatStockRowMarkdown(stock: StockListCardEntry): string {
  const groupPrefix = stock.groupLabel
    ? `${stock.groupLabel === '持仓' ? '💼' : '👀'}${escapeFeishuMarkdown(stock.groupLabel)} `
    : '';
  const costSuffix = stock.costPrice !== undefined ? ` · 成本 ${stock.costPrice.toFixed(2)}` : '';
  const titleLine = `**\`${stock.code}\`** ${groupPrefix}${escapeFeishuMarkdown(stock.name)}${costSuffix}`;
  const badgeTexts = (stock.eventBadges ?? []).map(badge =>
    `${badge.isRisk ? '⚠️' : '📌'}${escapeFeishuMarkdown(badge.label)}(${escapeFeishuMarkdown(badge.date)})`,
  );
  const tagTexts = (stock.tags ?? []).map(tag => `🏷️${escapeFeishuMarkdown(tag)}`);
  const noteTexts = stock.note ? [`📝${escapeFeishuMarkdown(stock.note)}`] : [];
  const metaParts = [...badgeTexts, ...tagTexts, ...noteTexts];
  if (!metaParts.length) return titleLine;
  return `${titleLine}\n${metaParts.join(' · ')}`;
}

export function buildStockListCard(
  stocks: StockListCardEntry[],
  notice?: string,
  page = 1,
  options?: StockListCardOptions,
): CardJson {
  const filter = options?.filter
    ?.replace(/[\r\n\t\u0000-\u001f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 32) || undefined;
  const totalCount = options?.totalCount ?? stocks.length;
  const elements: Record<string, unknown>[] = [];
  if (notice) {
    elements.push({ tag: 'markdown', content: `> ${escapeFeishuMarkdown(notice)}` });
    if (stocks.length) elements.push({ tag: 'hr' });
  }
  const totalPages = Math.max(1, Math.ceil(stocks.length / STOCK_LIST_PAGE_SIZE));
  const safePage = Math.min(totalPages, Math.max(1, Math.trunc(Number.isFinite(page) ? page : 1)));

  if (!stocks.length) {
    if (filter) {
      elements.push({
        tag: 'markdown',
        content: `未在当前自选股清单（共 ${totalCount} 只）中找到匹配 **${escapeFeishuMarkdown(filter)}** 的股票或状态。`,
      });
      elements.push({
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '8px',
        columns: [{
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '查看全部清单' },
            type: 'default',
            behaviors: [{ type: 'callback', value: { action: 'stock_list_page', page: 1, filter: '' } }],
          }],
        }],
      });
    } else {
      elements.push({
        tag: 'markdown',
        content: [
          '个人股票清单为空。可通过以下任一方式添加（仅限 A 股）：',
          '- 快捷命令：`/股票添加 贵州茅台 宁德时代` 或 `/股票添加 600519 000858`',
          '- 自然语言：`把比亚迪加入自选清单`',
          '- 自选股截图：私聊直接发送截图，或在群里 `@CEO助理` / `@资讯助手` 并附截图 / 回复截图消息说「导入」',
          '- 文件导入：发送 `.txt` / `.csv` / `.ebk` 自选股导出文件',
        ].join('\n'),
      });
    }
  } else {
    const start = (safePage - 1) * STOCK_LIST_PAGE_SIZE;
    const pageStocks = stocks.slice(start, start + STOCK_LIST_PAGE_SIZE);
    for (const stock of pageStocks) {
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
              content: formatStockRowMarkdown(stock),
            }],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [{
              tag: 'button',
              text: { tag: 'plain_text', content: '删除' },
              type: 'danger',
              behaviors: [{
                type: 'callback',
                value: {
                  action: 'stock_remove',
                  code: stock.code,
                  page: safePage,
                  ...(filter ? { filter } : {}),
                },
              }],
            }],
          },
        ],
      });
    }
    if (totalPages > 1) {
      elements.push({ tag: 'hr' });
      const navColumns: Record<string, unknown>[] = [];
      if (safePage > 1) {
        navColumns.push({
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '上一页' },
            type: 'default',
            behaviors: [{
              type: 'callback',
              value: { action: 'stock_list_page', page: safePage - 1, ...(filter ? { filter } : {}) },
            }],
          }],
        });
      }
      navColumns.push({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [{
          tag: 'markdown',
          content: `第 ${safePage} / ${totalPages} 页（当前展示 ${start + 1}–${start + pageStocks.length} / 共 ${stocks.length} 只）`,
        }],
      });
      if (safePage < totalPages) {
        navColumns.push({
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '下一页' },
            type: 'default',
            behaviors: [{
              type: 'callback',
              value: { action: 'stock_list_page', page: safePage + 1, ...(filter ? { filter } : {}) },
            }],
          }],
        });
      }
      elements.push({
        tag: 'column_set',
        flex_mode: 'stretch',
        horizontal_spacing: '8px',
        columns: navColumns,
      });
    }
    elements.push({ tag: 'hr' });
    const footerColumns: Record<string, unknown>[] = [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [{
          tag: 'markdown',
          content: '快捷操作：`/股票添加` · `/股票标签 <代码> +标签` · `/股票列表 回购`',
        }],
      },
      {
        tag: 'column',
        width: 'auto',
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: '刷新状态' },
          type: 'default',
          behaviors: [{ type: 'callback', value: { action: 'stock_refresh_status' } }],
        }],
      },
    ];
    if (filter) {
      footerColumns.push({
        tag: 'column',
        width: 'auto',
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: '查看全部' },
          type: 'default',
          behaviors: [{ type: 'callback', value: { action: 'stock_list_page', page: 1, filter: '' } }],
        }],
      });
    }
    elements.push({
      tag: 'column_set',
      flex_mode: 'stretch',
      horizontal_spacing: '8px',
      columns: footerColumns,
    });
  }

  const titleSuffix = totalPages > 1 ? `（第 ${safePage}/${totalPages} 页）` : '';
  const headerTitle = filter
    ? `个人股票清单 · 筛选「${filter}」（${stocks.length}/${totalCount} 只）${titleSuffix}`
    : `个人股票清单 · 共 ${stocks.length} 只${titleSuffix}`;
  const summaryText = filter
    ? `个人股票清单筛选「${filter}」：${stocks.length}/${totalCount} 只`
    : `个人股票清单：共 ${stocks.length} 只`;
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: summaryText } },
    header: { template: 'blue', title: { tag: 'plain_text', content: headerTitle } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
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
