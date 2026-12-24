import * as Lark from '@larksuiteoapi/node-sdk';
import { z } from 'zod';
import type { IncomingMessage } from './messages.js';
import { describeIncomingEvent, parseIncoming, splitText } from './messages.js';
import type { CardJson } from './card.js';

export interface BotIdentity { openId: string; name: string }
export type OnMessage = (message: IncomingMessage) => Promise<void>;
export type ReceiveIdType = 'chat_id' | 'open_id';
export interface CardAction { operatorOpenId: string; messageId: string; value: Record<string, unknown> }
export interface CardActionResponse {
  toast?: { type: 'success' | 'info' | 'warning' | 'error'; content: string };
  card?: { type: 'raw'; data: CardJson };
}
export type OnCardAction = (action: CardAction) => Promise<CardActionResponse | undefined>;
export interface FeishuBot {
  readonly identity: BotIdentity;
  reply(messageId: string, text: string): Promise<void>;
  replyCard(messageId: string, card: CardJson): Promise<string>;
  updateCard(messageId: string, card: CardJson): Promise<void>;
  sendText?(receiveIdType: ReceiveIdType, receiveId: string, text: string): Promise<void>;
  sendCard?(receiveIdType: ReceiveIdType, receiveId: string, card: CardJson): Promise<string>;
  close(): void;
}
export interface FeishuPorts {
  fetchIdentity(): Promise<unknown>;
  reply(messageId: string, text: string): Promise<unknown>;
  replyCard(messageId: string, card: CardJson): Promise<unknown>;
  updateCard(messageId: string, card: CardJson): Promise<unknown>;
  sendText?(receiveIdType: ReceiveIdType, receiveId: string, text: string): Promise<unknown>;
  sendCard?(receiveIdType: ReceiveIdType, receiveId: string, card: CardJson): Promise<unknown>;
  start(handler: (event: unknown) => void, onCardAction?: (event: unknown) => CardActionResponse | undefined | Promise<CardActionResponse | undefined>): Promise<void>;
  close(): void;
}
const identitySchema = z.object({ code: z.literal(0), bot: z.object({ open_id: z.string().min(1), app_name: z.string().min(1) }) });
const replySchema = z.object({ code: z.literal(0), data: z.object({ message_id: z.string().min(1) }) });
const cardUpdateSchema = z.object({ code: z.literal(0) });

function parseCardAction(event: unknown): CardAction | undefined {
  const parsed = z.object({
    operator: z.object({ open_id: z.string().min(1) }),
    context: z.object({ open_message_id: z.string().min(1).optional() }).optional(),
    open_message_id: z.string().min(1).optional(),
    action: z.object({ value: z.record(z.string(), z.unknown()) }),
  }).safeParse(event);
  if (!parsed.success) return;
  const messageId = parsed.data.context?.open_message_id ?? parsed.data.open_message_id;
  if (!messageId) return;
  return {
    operatorOpenId: parsed.data.operator.open_id,
    messageId,
    value: parsed.data.action.value,
  };
}

export function safeFeishuErrorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'unavailable';
  const value = error as { code?: unknown; apiCode?: unknown; cause?: { code?: unknown }; response?: { data?: { code?: unknown } }; message?: unknown };
  for (const candidate of [value.code, value.cause?.code]) {
    if (typeof candidate === 'string' && /^[A-Z0-9_-]{1,40}$/.test(candidate)) return candidate;
  }
  for (const candidate of [value.apiCode, value.response?.data?.code]) {
    if (typeof candidate === 'number' && Number.isInteger(candidate)) return String(candidate);
  }
  if (typeof value.message === 'string') {
    const match = value.message.match(/(?:^|[,\s])code:\s*(\d{1,6})(?:[,\s]|$)/);
    if (match) return match[1]!;
  }
  return 'unavailable';
}

export async function connectFeishu(ports: FeishuPorts, onMessage: OnMessage, onCardAction?: OnCardAction): Promise<FeishuBot> {
  let stage = 'identity';
  try {
    const identityResponse = await ports.fetchIdentity();
    const parsedIdentity = identitySchema.safeParse(identityResponse);
    if (!parsedIdentity.success) {
      const apiCode = typeof identityResponse === 'object' && identityResponse !== null && 'code' in identityResponse && typeof identityResponse.code === 'number'
        ? identityResponse.code
        : undefined;
      throw Object.assign(new Error('identity response invalid'), { apiCode });
    }
    const { bot } = parsedIdentity.data;
    stage = 'websocket';
    const identity = { openId: bot.open_id, name: bot.app_name };
    await ports.start(event => {
      const diagnostic = describeIncomingEvent(event, identity.openId);
      if (diagnostic) console.info(diagnostic);
      const message = parseIncoming(event, identity.openId);
      // 立即返回事件 ACK，不让模型推理阻塞长连接事件处理。
      if (message) void Promise.resolve().then(() => onMessage(message)).catch(() => {
        console.error('[飞书] 消息处理失败，请检查本地 CLI 和机器人权限');
      });
    }, async event => {
      const action = parseCardAction(event);
      if (!action || !onCardAction) return undefined;
      try { return await onCardAction(action); }
      catch {
        console.error('[飞书] 卡片操作处理失败');
        return { toast: { type: 'error', content: '操作失败，请稍后重试。' } };
      }
    });
    return {
      identity,
      async reply(messageId, text) {
        for (const chunk of splitText(text)) {
          try { replySchema.parse(await ports.reply(messageId, chunk)); }
          catch { throw new Error('飞书回复失败，请检查机器人是否在群内以及发送消息权限'); }
        }
      },
      async replyCard(messageId, card) {
        try { return replySchema.parse(await ports.replyCard(messageId, card)).data.message_id; }
        catch { throw new Error('飞书卡片发送失败，请检查机器人权限'); }
      },
      async updateCard(messageId, card) {
        try { cardUpdateSchema.parse(await ports.updateCard(messageId, card)); }
        catch { throw new Error('飞书卡片更新失败，请检查机器人权限'); }
      },
      ...(ports.sendText ? {
        async sendText(receiveIdType, receiveId, text) {
          for (const chunk of splitText(text)) {
            try { replySchema.parse(await ports.sendText!(receiveIdType, receiveId, chunk)); }
            catch { throw new Error('飞书主动消息发送失败，请检查机器人是否在群内或可用范围以及发送消息权限'); }
          }
        },
      } : {}),
      ...(ports.sendCard ? {
        async sendCard(receiveIdType, receiveId, card) {
          try { return replySchema.parse(await ports.sendCard!(receiveIdType, receiveId, card)).data.message_id; }
          catch { throw new Error('飞书主动卡片发送失败，请检查机器人权限和可用范围'); }
        },
      } : {}),
      close: () => ports.close(),
    };
  } catch (error) {
    ports.close();
    console.error(`[飞书启动失败] stage=${stage} error_code=${safeFeishuErrorCode(error)}`);
    throw new Error('飞书连接失败，请检查网络、应用凭证、机器人能力和长连接订阅配置');
  }
}

export function startFeishuBot(appId: string, appSecret: string, onMessage: OnMessage, onCardAction?: OnCardAction): Promise<FeishuBot> {
  // SDK 错误对象可能包含请求头和凭证，只输出固定诊断信息。
  const logger: Lark.Logger = {
    error: () => console.error('[飞书 SDK] 请求或连接失败，请检查网络及应用配置'),
    warn: () => console.warn('[飞书 SDK] 连接警告，请检查网络及应用配置'),
    info: () => {}, debug: () => {}, trace: () => {},
  };
  // 当前进程专用于机器人服务，为 SDK 的鉴权与消息请求设置超时。
  Lark.defaultHttpInstance.defaults.timeout = 15000;
  const client = new Lark.Client({ appId, appSecret, loggerLevel: Lark.LoggerLevel.warn, logger });
  let ws: Lark.WSClient | undefined;
  return connectFeishu({
    fetchIdentity: () => client.request({ url: '/open-apis/bot/v3/info', method: 'GET', timeout: 15000 }),
    reply: (messageId, text) => client.im.message.reply({ path: { message_id: messageId }, data: { content: JSON.stringify({ text }), msg_type: 'text' } }),
    replyCard: (messageId, card) => client.im.message.reply({ path: { message_id: messageId }, data: { content: JSON.stringify(card), msg_type: 'interactive' } }),
    updateCard: (messageId, card) => client.im.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card) } }),
    sendText: (receiveIdType, receiveId, text) => client.im.message.create({
      params: { receive_id_type: receiveIdType },
      data: { receive_id: receiveId, msg_type: 'text', content: JSON.stringify({ text }) },
    }),
    sendCard: (receiveIdType, receiveId, card) => client.im.message.create({
      params: { receive_id_type: receiveIdType },
      data: { receive_id: receiveId, msg_type: 'interactive', content: JSON.stringify(card) },
    }),
    start: (handler, cardActionHandler) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('飞书长连接启动超时')), 30000);
      const finish = (error?: Error) => {
        clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      const dispatcher = new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.warn, logger }).register({
        'im.message.receive_v1': handler,
        ...(cardActionHandler ? { 'card.action.trigger': cardActionHandler } : {}),
      });
      ws = new Lark.WSClient({ appId, appSecret, loggerLevel: Lark.LoggerLevel.warn, logger,
        source: 'stock-agent-os', handshakeTimeoutMs: 10000,
        onReady: () => finish(), onError: error => finish(new Error(`飞书长连接启动失败 (${error.name})`)),
        onReconnecting: () => console.warn('[飞书] 长连接正在重连'),
        onReconnected: () => console.info('[飞书] 长连接已恢复'),
      });
      void ws.start({ eventDispatcher: dispatcher }).catch(() => finish(new Error('飞书长连接启动失败')));
    }),
    close: () => ws?.close({ force: true }),
  }, onMessage, onCardAction);
}
