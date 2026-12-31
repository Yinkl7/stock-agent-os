import { z } from 'zod';
const incomingSchema = z.object({
  sender: z.object({ sender_type: z.literal('user'), sender_id: z.object({ open_id: z.string().optional() }).optional() }),
  message: z.object({
    message_id: z.string().min(1), chat_id: z.string().min(1),
    chat_type: z.enum(['group', 'p2p']), message_type: z.enum(['text', 'post', 'image', 'file']), content: z.string(),
    parent_id: z.string().min(1).optional(),
    mentions: z.array(z.object({ key: z.string().min(1), id: z.object({ open_id: z.string().min(1) }) })).optional(),
  }),
});
const textContentSchema = z.object({ text: z.string() });
const imageContentSchema = z.object({ image_key: z.string().min(1) });
const fileContentSchema = z.object({ file_key: z.string().min(1), file_name: z.string().optional() });
const postElementSchema = z.object({ tag: z.string(), text: z.string().optional(), image_key: z.string().optional() });
const postBodySchema = z.object({ content: z.array(z.array(postElementSchema)) });

export type IncomingAttachment =
  | { kind: 'image'; imageKey: string }
  | { kind: 'file'; fileKey: string; fileName?: string };

export interface IncomingMessage {
  messageId: string;
  chatId: string;
  chatType?: 'group' | 'p2p';
  text: string;
  senderOpenId: string;
  parentId?: string;
  attachments?: IncomingAttachment[];
}

export const MAX_REPLY_CONTEXT_CHARS = 2_000;

function unwrapLocalizedPost(content: unknown): unknown {
  if (typeof content !== 'object' || content === null) return content;
  const obj = content as Record<string, unknown>;
  if ('content' in obj && Array.isArray(obj.content)) return obj;
  if ('zh_cn' in obj) return obj.zh_cn;
  for (const value of Object.values(obj)) {
    if (typeof value === 'object' && value !== null && 'content' in value) return value;
  }
  return content;
}

function parsePostBody(content: unknown) {
  const direct = postBodySchema.safeParse(content);
  if (direct.success) return direct.data;
  const unwrapped = unwrapLocalizedPost(content);
  if (unwrapped !== content) {
    const candidate = postBodySchema.safeParse(unwrapped);
    if (candidate.success) return candidate.data;
  }
  throw new Error('invalid post content');
}

const INLINE_ROW_TAGS = new Set(['text', 'a', 'md', 'br', 'at', 'img', 'button', 'action']);
const SKIP_CARD_TAGS = new Set(['button', 'action', 'img']);

function pushCardTextChunk(out: string[], value: string, budget: { remaining: number }): void {
  const trimmed = value.trim();
  if (!trimmed || budget.remaining <= 0) return;
  const chars = Array.from(trimmed);
  if (chars.length <= budget.remaining) {
    out.push(trimmed);
    budget.remaining -= chars.length;
  } else {
    out.push(chars.slice(0, budget.remaining).join(''));
    budget.remaining = 0;
  }
}

function collectInlineRowText(row: unknown[]): string {
  const parts: string[] = [];
  for (const item of row) {
    if (typeof item !== 'object' || item === null) continue;
    const el = item as Record<string, unknown>;
    const tag = typeof el.tag === 'string' ? el.tag : '';
    if (SKIP_CARD_TAGS.has(tag)) continue;
    if (tag === 'br') {
      parts.push('\n');
      continue;
    }
    if (typeof el.text === 'string') {
      parts.push(el.text);
    } else if (typeof el.content === 'string') {
      parts.push(el.content);
    }
  }
  return parts.join('').replace(/[ \t]+\n/g, '\n').trim();
}

function collectCardNodeText(node: unknown, out: string[], budget: { remaining: number }, depth = 0): void {
  if (budget.remaining <= 0 || depth > 12 || node === null || node === undefined) return;
  if (Array.isArray(node)) {
    const isInlineRow = node.length > 0 && node.every(item => (
      typeof item === 'object'
      && item !== null
      && 'tag' in item
      && typeof (item as { tag?: unknown }).tag === 'string'
      && INLINE_ROW_TAGS.has((item as { tag: string }).tag)
    ));
    if (isInlineRow) {
      pushCardTextChunk(out, collectInlineRowText(node), budget);
      return;
    }
    for (const item of node) {
      if (budget.remaining <= 0) return;
      collectCardNodeText(item, out, budget, depth + 1);
    }
    return;
  }
  if (typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  const tag = typeof obj.tag === 'string' ? obj.tag : '';
  if (tag === 'button' || tag === 'action') return;
  if (typeof obj.title === 'string') {
    pushCardTextChunk(out, obj.title, budget);
  }
  if (typeof obj.content === 'string' && (!tag || ['markdown', 'lark_md', 'plain_text', 'div'].includes(tag))) {
    pushCardTextChunk(out, obj.content, budget);
  }
  if (typeof obj.text === 'string' && (!tag || ['text', 'a', 'md', 'plain_text', 'lark_md', 'div'].includes(tag))) {
    pushCardTextChunk(out, obj.text, budget);
  }
  if (obj.header && typeof obj.header === 'object') {
    const header = obj.header as Record<string, unknown>;
    if (header.title && typeof header.title === 'object') {
      const titleContent = (header.title as Record<string, unknown>).content;
      if (typeof titleContent === 'string') {
        pushCardTextChunk(out, titleContent, budget);
      }
    }
  }
  for (const key of ['body', 'elements', 'columns', 'fields', 'text', 'title', 'extra']) {
    if (budget.remaining <= 0) return;
    if (key in obj && typeof obj[key] === 'object') collectCardNodeText(obj[key], out, budget, depth + 1);
  }
}

export function extractFetchedMessageText(
  messageType: string,
  contentJson: string,
  maxChars = MAX_REPLY_CONTEXT_CHARS,
): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contentJson);
  } catch {
    return undefined;
  }
  let rawText = '';
  if (messageType === 'text') {
    const res = textContentSchema.safeParse(parsed);
    if (!res.success) return undefined;
    rawText = res.data.text.replace(/<at\b[^>]*>(?:[\s\S]*?<\/at>)?/gi, ' ');
  } else if (messageType === 'post') {
    try {
      const unwrapped = unwrapLocalizedPost(parsed);
      const title = typeof unwrapped === 'object' && unwrapped !== null && 'title' in unwrapped
        && typeof (unwrapped as { title?: unknown }).title === 'string'
        ? (unwrapped as { title: string }).title.trim()
        : '';
      const bodyText = extractPostText(parsePostBody(parsed));
      rawText = [title, bodyText].filter(Boolean).join('\n');
    } catch {
      return undefined;
    }
  } else if (messageType === 'interactive') {
    const chunks: string[] = [];
    collectCardNodeText(parsed, chunks, { remaining: maxChars + 256 });
    rawText = chunks.join('\n\n');
  } else {
    return undefined;
  }

  const normalized = rawText
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!normalized) return undefined;
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, maxChars).join('').trimEnd()}…（引用内容已截断）`;
}

function extractPostText(body: z.infer<typeof postBodySchema>): string {
  return body.content
    .map(paragraph => paragraph.map(element => {
      if (element.tag === 'br') return '\n';
      if (['text', 'a', 'code', 'code_block', 'md'].includes(element.tag)) return element.text ?? '';
      return '';
    }).join(''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

function extractPostAttachments(body: z.infer<typeof postBodySchema>): IncomingAttachment[] {
  const attachments: IncomingAttachment[] = [];
  for (const paragraph of body.content) {
    for (const element of paragraph) {
      if (element.tag === 'img' && element.image_key?.trim()) {
        attachments.push({ kind: 'image', imageKey: element.image_key.trim() });
      }
    }
  }
  return attachments;
}

function extractAttachmentsFromParsed(messageType: string, content: unknown): IncomingAttachment[] {
  if (messageType === 'image') {
    const parsed = imageContentSchema.parse(content);
    return [{ kind: 'image', imageKey: parsed.image_key }];
  }
  if (messageType === 'file') {
    const parsed = fileContentSchema.parse(content);
    return [{
      kind: 'file',
      fileKey: parsed.file_key,
      ...(parsed.file_name?.trim() ? { fileName: parsed.file_name.trim() } : {}),
    }];
  }
  if (messageType === 'post') {
    return extractPostAttachments(parsePostBody(content));
  }
  return [];
}

export function parseMessageAttachments(messageType: string, contentJson: string): IncomingAttachment[] {
  try {
    return extractAttachmentsFromParsed(messageType, JSON.parse(contentJson));
  } catch {
    return [];
  }
}

export function parseIncoming(event: unknown, botOpenId: string): IncomingMessage | undefined {
  const parsed = incomingSchema.safeParse(event);
  if (!parsed.success) return;
  const message = parsed.data.message;
  const mentions = (message.mentions ?? []).filter(mention => mention.id.open_id === botOpenId);
  if (message.chat_type === 'group' && mentions.length === 0) return;
  try {
    const content: unknown = JSON.parse(message.content);
    let text = '';
    if (message.message_type === 'text') {
      text = textContentSchema.parse(content).text;
    } else if (message.message_type === 'post') {
      text = extractPostText(parsePostBody(content));
    }
    const attachments = extractAttachmentsFromParsed(message.message_type, content);
    let question = text;
    for (const mention of mentions) {
      const escaped = mention.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      question = question.replace(new RegExp(`${escaped}(?![a-zA-Z0-9_])`, 'g'), '');
    }
    return {
      messageId: message.message_id,
      chatId: message.chat_id,
      chatType: message.chat_type,
      text: question.trim(),
      senderOpenId: parsed.data.sender.sender_id?.open_id ?? '',
      ...(message.parent_id ? { parentId: message.parent_id } : {}),
      ...(attachments.length ? { attachments } : {}),
    };
  } catch { return; }
}
export function splitText(text: string): string[] {
  const characters = Array.from(text);
  const chunks: string[] = [];
  for (let index = 0; index < characters.length; index += 1500) chunks.push(characters.slice(index, index + 1500).join(''));
  return chunks;
}

/** 仅输出定位飞书事件所需的元数据，不包含用户问题正文。 */
export function describeIncomingEvent(event: unknown, botOpenId: string): string | undefined {
  const eventSchema = z.object({
    sender: z.object({
      sender_type: z.string().optional(),
      sender_id: z.object({ open_id: z.string().optional() }).optional(),
    }).optional(),
    message: z.object({
      message_id: z.string().optional(),
      chat_id: z.string().optional(),
      message_type: z.string().optional(),
      mentions: z.array(z.object({ id: z.object({ open_id: z.string().optional() }).optional() })).optional(),
    }).optional(),
  }).safeParse(event);
  if (!eventSchema.success) return;
  const value = eventSchema.data;
  const mentioned = value.message?.mentions?.some(mention => mention.id?.open_id === botOpenId) ?? false;
  return [
    '[飞书事件]',
    `sender_open_id=${value.sender?.sender_id?.open_id ?? 'undefined'}`,
    `sender_type=${value.sender?.sender_type ?? 'undefined'}`,
    `chat_id=${value.message?.chat_id ?? 'undefined'}`,
    `message_id=${value.message?.message_id ?? 'undefined'}`,
    `message_type=${value.message?.message_type ?? 'undefined'}`,
    `mentioned_current_bot=${mentioned}`,
  ].join(' ');
}
