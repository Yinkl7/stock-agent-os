import type { Config } from './config.js';
import type { FeishuBot, OnCardAction, OnMessage } from '../im/feishu.js';
import { Team, type RunAi } from '../core/team.js';

type Connect = (appId: string, appSecret: string, handler: OnMessage, onCardAction?: OnCardAction) => Promise<FeishuBot>;
export async function startTeam(config: Config, connect: Connect, runAi: RunAi, prepareWorkspace: (path: string) => Promise<void>): Promise<{ close(): void; shutdown(timeoutMs?: number): Promise<void> }> {
  const bots = new Map<string, FeishuBot>();
  const connectedMeta = new Map<string, { name: string; connectedAt: number }>();
  let accepting = false;
  let shutdownPromise: Promise<void> | undefined;
  const close = () => {
    accepting = false;
    team.stopScheduler();
    for (const [botId, bot] of bots.entries()) {
      try {
        bot.close();
      } catch (error) {
        console.warn(`[飞书] 关闭机器人 bot=${botId} 失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
      }
    }
    bots.clear();
    connectedMeta.clear();
  };
  const team = new Team(config, runAi, async (botId, messageId, text) => {
    const bot = bots.get(botId);
    if (!bot) throw new Error('机器人尚未就绪');
    await bot.reply(messageId, text);
  }, {
    async replyCard(botId, messageId, card) {
      const bot = bots.get(botId);
      if (!bot) throw new Error('机器人尚未就绪');
      return bot.replyCard(messageId, card);
    },
    async updateCard(botId, cardMessageId, card) {
      const bot = bots.get(botId);
      if (!bot) throw new Error('机器人尚未就绪');
      await bot.updateCard(cardMessageId, card);
    },
    async sendText(botId, receiveIdType, receiveId, text) {
      const bot = bots.get(botId);
      if (!bot?.sendText) throw new Error('机器人尚未就绪或不支持主动消息');
      await bot.sendText(receiveIdType, receiveId, text);
    },
    async sendCard(botId, receiveIdType, receiveId, card) {
      const bot = bots.get(botId);
      if (!bot?.sendCard) throw new Error('机器人尚未就绪或不支持主动卡片');
      return bot.sendCard(receiveIdType, receiveId, card);
    },
    async getMessage(botId, messageId) {
      const bot = bots.get(botId);
      if (!bot?.getMessage) throw new Error('机器人尚未就绪或不支持读取引用消息');
      return bot.getMessage(messageId);
    },
    async downloadResource(botId, messageId, fileKey, type, maxBytes, signal) {
      const bot = bots.get(botId);
      if (!bot?.downloadResource) throw new Error('机器人尚未就绪或不支持下载附件');
      return bot.downloadResource(messageId, fileKey, type, maxBytes, signal);
    },
    getConnectedBots: () => connectedMeta,
  });
  let startingId = '';
  try {
    for (const bot of config.bots) {
      startingId = bot.id;
      await prepareWorkspace(bot.workspace);
      const connection = await connect(bot.appId, bot.appSecret, async message => {
        if (accepting) await team.handle(bot.id, message);
      }, async action => {
        if (!accepting) {
          return { toast: { type: 'warning', content: '服务正在启动或关闭，请稍后再试。' } };
        }
        return team.handleCardAction(bot.id, action);
      });
      bots.set(bot.id, connection);
      connectedMeta.set(bot.id, { name: connection.identity.name, connectedAt: Date.now() });
      console.info(`[飞书] bot=${bot.id} 名称=${connection.identity.name} 已连接`);
    }
    accepting = true;
    await team.startScheduler();
    const shutdown = (timeoutMs = 2_000): Promise<void> => {
      if (shutdownPromise) return shutdownPromise;
      accepting = false;
      shutdownPromise = team.shutdown(timeoutMs).finally(() => {
        close();
      });
      return shutdownPromise;
    };
    return { close, shutdown };
  } catch {
    close();
    throw new Error(`机器人 ${startingId} 启动失败，请检查工作目录、网络、应用凭证、机器人能力和长连接配置。暂不使用的机器人请在 bots.json 中设置 enabled=false。`);
  }
}
