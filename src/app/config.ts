import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const botSchema = z.strictObject({
  id,
  enabled: z.boolean().default(true),
  appIdEnv: envName,
  appSecretEnv: envName,
  ownerOpenIdEnv: envName.optional(),
  defaultCli: z.enum(['claude', 'codex']),
  workspace: z.string().trim().min(1),
  role: z.string().trim().min(1).max(1000),
  systemPrompt: z.string().trim().min(1).max(10000),
});
const configSchema = z.strictObject({
  teamLeader: id,
  maxDispatches: z.number().int().min(1).max(8).default(3),
  maxConcurrentTasks: z.number().int().min(1).max(16).default(4),
  progressIntervalMs: z.number().int().min(100).max(30000).default(3000),
  announcementConcurrency: z.number().int().min(1).max(3).default(2),
  cliTimeoutMs: z.number().int().min(1000).max(600000).default(120000),
  usReportCli: z.enum(['agy', 'claude']).default('agy'),
  bots: z.array(botSchema).min(1).max(20),
});
export type CliId = 'claude' | 'codex';
export type BotConfig = z.infer<typeof botSchema> & { appId: string; appSecret: string; ownerOpenId?: string };
export type Config = Omit<z.infer<typeof configSchema>, 'bots' | 'maxConcurrentTasks' | 'progressIntervalMs' | 'announcementConcurrency' | 'usReportCli'> & {
  maxConcurrentTasks?: number;
  progressIntervalMs?: number;
  announcementConcurrency?: number;
  usReportCli?: 'agy' | 'claude';
  bots: BotConfig[];
  ownerOpenId?: string;
  stockListPath?: string;
  schedulePath?: string;
  usReportDir?: string;
  stockAnalysisDir?: string;
  stockCompareDir?: string;
  watchlistReviewDir?: string;
  usWatchlistPath?: string;
  alertRulesPath?: string;
  alertStatePath?: string;
};

export function defaultBotOwnerEnvName(botId: string): string {
  return `FEISHU_${botId.toUpperCase().replaceAll('-', '_')}_OWNER_OPEN_ID`;
}

export function botCanWebSearch(bot: { id: string; enabled?: boolean; defaultCli?: string }): boolean {
  return bot.id === 'news-assistant' && bot.enabled !== false && bot.defaultCli === 'claude';
}

export function parseConfig(input: unknown, env: NodeJS.ProcessEnv, baseDirectory = process.cwd()): Config {
  const parsed = configSchema.parse(input);
  const ids = new Set<string>();
  const apps = new Set<string>();
  const bots: BotConfig[] = [];
  for (const bot of parsed.bots) {
    if (ids.has(bot.id)) throw new Error(`机器人 id 重复 ${bot.id}`);
    ids.add(bot.id);
    if (!bot.enabled) continue;
    const credential = (name: string): string => {
      const value = env[name]?.trim();
      if (!value || value === 'xxx' || value === 'cli_xxx') throw new Error(`请填写环境变量 ${name}`);
      return value;
    };
    const appId = credential(bot.appIdEnv);
    const appSecret = credential(bot.appSecretEnv);
    if (!/^cli_[0-9a-fA-F]{16}$/.test(appId)) throw new Error(`App ID 格式无效，请检查 ${bot.appIdEnv}`);
    if (apps.has(appId)) throw new Error('启用的机器人 App ID 重复');
    apps.add(appId);
    const ownerEnvName = bot.ownerOpenIdEnv ?? defaultBotOwnerEnvName(bot.id);
    const ownerOpenId = env[ownerEnvName]?.trim() || env.OWNER_OPEN_ID?.trim() || undefined;
    bots.push({
      ...bot,
      appId,
      appSecret,
      ...(ownerOpenId ? { ownerOpenId } : {}),
      workspace: resolve(baseDirectory, bot.workspace),
    });
  }
  if (!bots.some(bot => bot.id === parsed.teamLeader)) throw new Error('teamLeader 必须指向已启用的机器人');
  return {
    ...parsed,
    bots,
    ownerOpenId: env.OWNER_OPEN_ID?.trim() || undefined,
    stockListPath: resolve(baseDirectory, 'config/stocks/owner.json'),
    schedulePath: resolve(baseDirectory, 'config/schedules/owner.json'),
    usReportDir: resolve(baseDirectory, 'reports/us-daily'),
    stockAnalysisDir: resolve(baseDirectory, 'reports/stock-analysis'),
    stockCompareDir: resolve(baseDirectory, 'reports/stock-compare'),
    watchlistReviewDir: resolve(baseDirectory, 'reports/watchlist-review'),
    usWatchlistPath: resolve(baseDirectory, 'config/stocks/us-watchlist.json'),
    alertRulesPath: resolve(baseDirectory, 'config/stocks/alert-rules.json'),
    alertStatePath: resolve(baseDirectory, 'config/stocks/alert-state.json'),
  };
}

export async function loadConfig(env: NodeJS.ProcessEnv, baseDirectory: string): Promise<Config> {
  const configPath = resolve(baseDirectory, env.BOTS_CONFIG ?? 'config/bots.json');
  return parseConfig(JSON.parse(await readFile(configPath, 'utf8')), env, baseDirectory);
}
