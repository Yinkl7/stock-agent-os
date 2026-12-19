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
