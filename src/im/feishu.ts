import * as Lark from '@larksuiteoapi/node-sdk';
import { z } from 'zod';
import type { IncomingMessage } from './messages.js';
import { describeIncomingEvent, parseIncoming, splitText } from './messages.js';

export interface BotIdentity { openId: string; name: string }
export type OnMessage = (message: IncomingMessage) => Promise<void>;
export interface FeishuBot {
  readonly identity: BotIdentity;
  reply(messageId: string, text: string): Promise<void>;
  close(): void;
}
export interface FeishuPorts {
  fetchIdentity(): Promise<unknown>;
  reply(messageId: string, text: string): Promise<unknown>;
  start(handler: (event: unknown) => void): Promise<void>;
  close(): void;
}
const identitySchema = z.object({ code: z.literal(0), bot: z.object({ open_id: z.string().min(1), app_name: z.string().min(1) }) });
const replySchema = z.object({ code: z.literal(0), data: z.object({ message_id: z.string().min(1) }) });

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

export async function connectFeishu(ports: FeishuPorts, onMessage: OnMessage): Promise<FeishuBot> {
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
    });
    return {
      identity,
      async reply(messageId, text) {
        for (const chunk of splitText(text)) {
          try { replySchema.parse(await ports.reply(messageId, chunk)); }
          catch { throw new Error('飞书回复失败，请检查机器人是否在群内以及发送消息权限'); }
        }
      },
      close: () => ports.close(),
    };
  } catch (error) {
    ports.close();
    console.error(`[飞书启动失败] stage=${stage} error_code=${safeFeishuErrorCode(error)}`);
    throw new Error('飞书连接失败，请检查网络、应用凭证、机器人能力和长连接订阅配置');
  }
}

export function startFeishuBot(appId: string, appSecret: string, onMessage: OnMessage): Promise<FeishuBot> {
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
    start: handler => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('飞书长连接启动超时')), 30000);
      const finish = (error?: Error) => {
        clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      const dispatcher = new Lark.EventDispatcher({ loggerLevel: Lark.LoggerLevel.warn, logger }).register({
        'im.message.receive_v1': handler,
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
  }, onMessage);
}
