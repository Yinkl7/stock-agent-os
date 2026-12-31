import type { BotConfig } from '../../app/config.js';
import { buildSystemStatusCard, type CardJson } from '../../im/card.js';
import type { CardAction, CardActionResponse } from '../../im/feishu.js';
import type { IncomingMessage } from '../../im/messages.js';
import type { AkToolsHealthSnapshot, StockDataClient } from '../market/types.js';
import {
  REPORT_CATEGORY_LABELS,
  summarizeArchiveCounts,
  type ReportCategory,
  type ReportDirs,
} from '../reports/store.js';
import type { ScheduleRunner } from '../schedule/runner.js';
import type { ScheduleStore } from '../schedule/store.js';
import { checkOwner } from '../stocks/shared.js';
import type { StockListStore } from '../stocks/store.js';
import type { ActiveTaskSummary } from '../task-session.js';
import type { UsWatchlistStore } from '../us-report/watchlist-store.js';
import { formatShanghaiMinute, formatUptime } from '../utils/date.js';

export { formatUptime };

const STATUS_COMMAND_PATTERN = /^\/(?:状态|系统状态|运维状态|status)(?:\s+(?:刷新|详情))?$/iu;

export interface SystemStatusSnapshot {
  collectedAt: number;
  uptimeMs: number;
  nodeVersion: string;
  memoryRssMb: number;
  bots: Array<{
    id: string;
    role: string;
    defaultCli: string;
    connected: boolean;
    connectionName?: string;
    hasOwner: boolean;
  }>;
  aktools?: AkToolsHealthSnapshot;
  concurrency: {
    active: number;
    max: number;
    tasks: ActiveTaskSummary[];
  };
  watchlists: {
    aShareTotal: number;
    holdingCount: number;
    watchCount: number;
    usCustomCount: number;
    usExcludedCount: number;
    error?: string;
  };
  archives: Record<ReportCategory, { count: number; latestDate?: string }>;
  schedules: {
    total: number;
    enabled: number;
    running: number;
    recent: Array<{
      id: string;
      name: string;
      botId: string;
      enabled: boolean;
      running: boolean;
      lastStatus?: string;
      lastRunAt?: string;
      lastSummary?: string;
    }>;
  };
}

export function isSystemStatusCommand(text: string): boolean {
  return STATUS_COMMAND_PATTERN.test(text.trim());
}

export interface CollectSystemStatusParams {
  now?: number;
  startedAt: number;
  bots: ReadonlyMap<string, BotConfig>;
  connectedBots?: ReadonlyMap<string, { name: string; connectedAt: number }>;
  ownerOpenIdFor: (botId: string) => string | undefined;
  activeCount: number;
  maxConcurrentTasks: number;
  activeTasks: ActiveTaskSummary[];
  stockData: StockDataClient;
  stockStore: StockListStore;
  usWatchlistStore: UsWatchlistStore;
  scheduleStore: ScheduleStore;
  scheduler: ScheduleRunner;
  reportDirs: ReportDirs;
}

export async function collectSystemStatus(params: CollectSystemStatusParams): Promise<SystemStatusSnapshot> {
  const collectedAt = params.now ?? Date.now();
  const botConfigs = [...params.bots.values()];
  const bots = botConfigs.map(bot => {
    const conn = params.connectedBots?.get(bot.id);
    return {
      id: bot.id,
      role: bot.role,
      defaultCli: bot.defaultCli,
      connected: Boolean(conn),
      ...(conn?.name ? { connectionName: conn.name } : {}),
      hasOwner: Boolean(params.ownerOpenIdFor(bot.id)),
    };
  });

  const [akRes, aShareRes, usRes, schedRes, archivesRes] = await Promise.allSettled([
    params.stockData.checkHealth ? params.stockData.checkHealth(AbortSignal.timeout(3_000)) : Promise.resolve(undefined),
    params.stockStore.list(),
    params.usWatchlistStore.load(),
    params.scheduleStore.list(),
    summarizeArchiveCounts(params.reportDirs),
  ]);

  let aktools: AkToolsHealthSnapshot | undefined;
  if (akRes.status === 'fulfilled') {
    aktools = akRes.value;
  } else if (params.stockData.checkHealth) {
    const rawPort = Number(process.env.AKTOOLS_PORT ?? 8080);
    const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 8080;
    const isTimeout = akRes.reason instanceof Error && akRes.reason.name === 'TimeoutError';
    aktools = {
      ok: false,
      port,
      latencyMs: 0,
      error: isTimeout ? 'timeout' : 'probe_failed',
      activeCooldowns: [],
    };
  }

  let watchlists: SystemStatusSnapshot['watchlists'];
  if (aShareRes.status === 'fulfilled' && usRes.status === 'fulfilled') {
    const stocks = aShareRes.value;
    watchlists = {
      aShareTotal: stocks.length,
      holdingCount: stocks.filter(s => s.group === 'holding').length,
      watchCount: stocks.filter(s => s.group === 'watch').length,
      usCustomCount: usRes.value.customStocks.length,
      usExcludedCount: usRes.value.excludedSymbols.length,
    };
  } else {
    watchlists = {
      aShareTotal: aShareRes.status === 'fulfilled' ? aShareRes.value.length : 0,
      holdingCount: aShareRes.status === 'fulfilled' ? aShareRes.value.filter(s => s.group === 'holding').length : 0,
      watchCount: aShareRes.status === 'fulfilled' ? aShareRes.value.filter(s => s.group === 'watch').length : 0,
      usCustomCount: usRes.status === 'fulfilled' ? usRes.value.customStocks.length : 0,
      usExcludedCount: usRes.status === 'fulfilled' ? usRes.value.excludedSymbols.length : 0,
      error: '部分清单读取失败',
    };
  }

  const archives = archivesRes.status === 'fulfilled'
    ? archivesRes.value
    : { analysis: { count: 0 }, compare: { count: 0 }, review: { count: 0 }, us_daily: { count: 0 } };

  const schedItems = schedRes.status === 'fulfilled' ? schedRes.value : [];
  const runningCount = schedItems.filter(item => params.scheduler.isRunning(item.id)).length;
  const recent = schedItems
    .slice()
    .sort((a, b) => {
      if (Boolean(a.lastRunAt) !== Boolean(b.lastRunAt)) {
        return a.lastRunAt ? -1 : 1;
      }
      return (b.lastRunAt ?? b.createdAt).localeCompare(a.lastRunAt ?? a.createdAt);
    })
    .slice(0, 5)
    .map(item => ({
      id: item.id,
      name: item.name,
      botId: item.botId,
      enabled: item.enabled,
      running: params.scheduler.isRunning(item.id),
      ...(item.lastStatus ? { lastStatus: item.lastStatus } : {}),
      ...(item.lastRunAt ? { lastRunAt: item.lastRunAt } : {}),
      ...(item.lastSummary ? { lastSummary: item.lastSummary } : {}),
    }));

  return {
    collectedAt,
    uptimeMs: Math.max(0, collectedAt - params.startedAt),
    nodeVersion: process.version,
    memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    bots,
    ...(aktools ? { aktools } : {}),
    concurrency: {
      active: params.activeCount,
      max: params.maxConcurrentTasks,
      tasks: params.activeTasks,
    },
    watchlists,
    archives,
    schedules: {
      total: schedItems.length,
      enabled: schedItems.filter(i => i.enabled).length,
      running: runningCount,
      recent,
    },
  };
}

export function renderSystemStatusText(snapshot: SystemStatusSnapshot): string {
  const lines: string[] = [
    `Stock Agent OS 运行状态（${formatShanghaiMinute(snapshot.collectedAt)}）`,
    `- 运行与并发：已运行 ${formatUptime(snapshot.uptimeMs)} ｜ RSS ${snapshot.memoryRssMb} MB ｜ ${snapshot.nodeVersion} ｜ 并发 ${snapshot.concurrency.active}/${snapshot.concurrency.max}`,
    `- 机器人：${snapshot.bots.map(b => `${b.id}[${b.connected ? '在线' : '未记录连接'}/${b.defaultCli}]`).join(' · ')}`,
  ];
  if (snapshot.aktools) {
    const ak = snapshot.aktools;
    const cool = ak.activeCooldowns.length
      ? ` ｜ 冷却中：${ak.activeCooldowns.map(c => `${c.group}(${c.remainingSec}s)`).join('、')}`
      : ' ｜ 无限流冷却';
    lines.push(`- AKTools(${ak.port})：${ak.ok ? `正常 (${ak.latencyMs}ms)` : `异常 (${ak.error ?? 'unreachable'})`}${cool}`);
  }
  lines.push(
    `- 自选池：A 股 ${snapshot.watchlists.aShareTotal} 只（持仓 ${snapshot.watchlists.holdingCount} / 观察 ${snapshot.watchlists.watchCount}）｜ 美股自定义 +${snapshot.watchlists.usCustomCount} / 屏蔽 -${snapshot.watchlists.usExcludedCount}`,
    `- 归档报告：${(['analysis', 'compare', 'review', 'us_daily'] as const).map(k => `${REPORT_CATEGORY_LABELS[k]} ${snapshot.archives[k].count} 份`).join(' ｜ ')}`,
    `- 定时任务：共 ${snapshot.schedules.total} 个（启用 ${snapshot.schedules.enabled} / 运行中 ${snapshot.schedules.running}）`,
  );
  return lines.join('\n');
}

export async function handleSystemStatusCommand(params: {
  message: IncomingMessage;
  ownerOpenId: string | undefined;
  collect: () => Promise<SystemStatusSnapshot>;
  respond: (text: string) => Promise<void>;
  replyCard?: (card: CardJson) => Promise<string>;
}): Promise<void> {
  if (!await checkOwner(params.message.senderOpenId, params.ownerOpenId, params.respond)) return;
  try {
    const snapshot = await params.collect();
    if (params.replyCard) {
      try {
        await params.replyCard(buildSystemStatusCard(snapshot));
        return;
      } catch {
        console.warn('[飞书] 系统状态卡片发送失败，改用文字回复');
      }
    }
    await params.respond(renderSystemStatusText(snapshot));
  } catch (error) {
    console.error(`[系统状态] 采集失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
    await params.respond('系统状态采集失败，请检查运行日志。');
  }
}

export async function handleSystemStatusCardAction(params: {
  action: CardAction;
  ownerOpenId: string | undefined;
  collect: () => Promise<SystemStatusSnapshot>;
}): Promise<CardActionResponse | undefined> {
  if (params.action.value.action !== 'ops_status_refresh') return undefined;
  if (!params.ownerOpenId || params.action.operatorOpenId !== params.ownerOpenId) {
    return { toast: { type: 'error', content: '只有股票负责人可以查看或刷新系统运维状态。' } };
  }
  try {
    const snapshot = await params.collect();
    return {
      toast: { type: 'success', content: '系统状态已刷新' },
      card: { type: 'raw', data: buildSystemStatusCard(snapshot) },
    };
  } catch (error) {
    console.error(`[系统状态] 刷新失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
    return { toast: { type: 'error', content: '系统状态刷新失败，请稍后重试。' } };
  }
}
