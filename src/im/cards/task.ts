import {
  buildStockFooterElements,
  escapeFeishuMarkdown,
  splitMarkdownAnswer,
  type CardJson,
  type StockCardEntry,
} from './shared.js';

export type TaskCardStatus = 'running' | 'success' | 'failed' | 'cancelled';

export interface TaskCardOptions {
  title: string;
  status: TaskCardStatus;
  detail: string;
  taskId: string;
  answer?: string;
  durationMs?: number;
  quickAddStocks?: StockCardEntry[];
  quickActionStocks?: StockCardEntry[];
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

function toMarkdownElements(content: string): Record<string, unknown>[] {
  const escaped = escapeFeishuMarkdown(content);
  const chunks = Array.from(escaped).length > 3_500 ? splitMarkdownAnswer(escaped, 3_500) : [escaped];
  return chunks.map(chunk => ({ tag: 'markdown', content: chunk }));
}

export function buildTaskCard(options: TaskCardOptions): CardJson {
  const style = statusStyle[options.status];
  const content = options.status === 'success' ? options.answer ?? options.detail : options.detail;
  const elements: Record<string, unknown>[] = toMarkdownElements(content);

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
    elements.push(...buildStockFooterElements(options.quickAddStocks, options.quickActionStocks));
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
  quickActionStocks?: StockCardEntry[],
): CardJson {
  const elements: Record<string, unknown>[] = [
    ...toMarkdownElements(answer),
    ...buildStockFooterElements(quickAddStocks, quickActionStocks),
  ];
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `${title}：回答续篇 ${part}/${total}` } },
    header: { template: 'green', title: { tag: 'plain_text', content: `${title} · 回答续篇 ${part}/${total}` } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
}

export function buildStockDataCard(
  title: string,
  answer: string,
  quickAddStocks?: StockCardEntry[],
  quickActionStocks?: StockCardEntry[],
): CardJson {
  const elements: Record<string, unknown>[] = [
    ...toMarkdownElements(answer),
    ...buildStockFooterElements(quickAddStocks, quickActionStocks),
  ];
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: title } },
    header: { template: 'green', title: { tag: 'plain_text', content: title } },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
}
