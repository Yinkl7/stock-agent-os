import { z } from 'zod';
const incomingSchema = z.object({
  sender: z.object({ sender_type: z.literal('user'), sender_id: z.object({ open_id: z.string().optional() }).optional() }),
  message: z.object({
    message_id: z.string().min(1), chat_id: z.string().min(1),
    chat_type: z.enum(['group', 'p2p']), message_type: z.enum(['text', 'post']), content: z.string(),
    mentions: z.array(z.object({ key: z.string().min(1), id: z.object({ open_id: z.string().min(1) }) })).optional(),
  }),
});
const textContentSchema = z.object({ text: z.string() });
const postContentSchema = z.object({
  content: z.array(z.array(z.object({ tag: z.string(), text: z.string().optional() }))),
});
export interface IncomingMessage { messageId: string; chatId: string; chatType?: 'group' | 'p2p'; text: string; senderOpenId: string }
export function parseIncoming(event: unknown, botOpenId: string): IncomingMessage | undefined {
  const parsed = incomingSchema.safeParse(event);
  if (!parsed.success) return;
  const message = parsed.data.message;
  const mentions = (message.mentions ?? []).filter(mention => mention.id.open_id === botOpenId);
  if (message.chat_type === 'group' && mentions.length === 0) return;
  try {
    const content: unknown = JSON.parse(message.content);
    const text = message.message_type === 'text'
      ? textContentSchema.parse(content).text
      : postContentSchema.parse(content).content
        .map(paragraph => paragraph.map(element => {
          if (element.tag === 'br') return '\n';
          if (['text', 'a', 'code', 'code_block', 'md'].includes(element.tag)) return element.text ?? '';
          return '';
        }).join(''))
        .filter(Boolean)
        .join('\n')
        .trim();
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
