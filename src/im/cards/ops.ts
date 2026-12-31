import type { SystemStatusSnapshot } from '../../core/ops/status.js';
import type { ReportCategory, ReportEntry } from '../../core/reports/store.js';
import { formatShanghaiMinute, formatUptime } from '../../core/utils/date.js';
import { escapeFeishuMarkdown, type CardJson } from './shared.js';

const REPORT_LIST_PAGE_SIZE = 8;
const FILTER_ROW_BUTTONS = 3;

const CARD_REPORT_CATEGORY_LABELS: Record<ReportCategory, string> = {
  analysis: '个股深度分析',
  compare: '多股横向对比',
  review: '盘后复盘',
  us_daily: '美股日报',
};

function clipInline(text: string, maxChars = 60): string {
  const clean = text.replace(/[\r\n\t]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function buildSystemStatusCard(snapshot: SystemStatusSnapshot): CardJson {
  const hasCooldown = (snapshot.aktools?.activeCooldowns.length ?? 0) > 0;
  const hasRecentFailure = snapshot.schedules.recent.some(item => item.enabled && item.lastStatus === 'failed');
  const template = snapshot.aktools && !snapshot.aktools.ok
    ? 'red'
    : hasCooldown || hasRecentFailure
      ? 'orange'
      : 'green';

  const statusTag = snapshot.aktools && !snapshot.aktools.ok
    ? '数据源异常'
    : hasCooldown
      ? '接口限流冷却中'
      : hasRecentFailure
        ? '存在失败调度'
        : '运行正常';

  const activeTaskLines = snapshot.concurrency.tasks.length
    ? snapshot.concurrency.tasks.map(task =>
      `  - \`${task.taskId}\` [${escapeFeishuMarkdown(task.botId)}] (${Math.round(task.elapsedMs / 1000)}s) ${escapeFeishuMarkdown(clipInline(task.detail, 55))}`,
    )
    : ['  - 当前无运行中任务'];

  const botLines = snapshot.bots.map(bot => {
    const connBadge = bot.connected
      ? `🟢 在线${bot.connectionName ? `（${escapeFeishuMarkdown(bot.connectionName)}）` : ''}`
      : '🟡 未建立长连接（测试/离线模式）';
    const ownerBadge = bot.hasOwner ? '负责人已配' : '⚠️ 未配负责人';
    return `- \`${bot.id}\` (${bot.defaultCli})：${connBadge} · ${ownerBadge}`;
  });

  const akLine = snapshot.aktools
    ? snapshot.aktools.ok
      ? `- **AKTools** (127.0.0.1:${snapshot.aktools.port})：🟢 可用（探活 ${snapshot.aktools.latencyMs}ms）`
      : `- **AKTools** (127.0.0.1:${snapshot.aktools.port})：🔴 不可用（${escapeFeishuMarkdown(snapshot.aktools.error ?? 'unreachable')}）`
    : '- **AKTools**：未接入健康探针';
  const cooldownLine = snapshot.aktools?.activeCooldowns.length
    ? `- **接口限流冷却**：🟠 ${snapshot.aktools.activeCooldowns.map(c => `\`${escapeFeishuMarkdown(c.group)}\` 剩余 ${c.remainingSec}s`).join(' · ')}`
    : '- **接口限流冷却**：🟢 无冷却';

  const archiveSummary = (['analysis', 'compare', 'review', 'us_daily'] as const)
    .map(cat => {
      const stat = snapshot.archives[cat];
      return `${CARD_REPORT_CATEGORY_LABELS[cat]} **${stat.count}** 份${stat.latestDate ? `(${stat.latestDate})` : ''}`;
    })
    .join(' ｜ ');

  const schedLines = snapshot.schedules.recent.length
    ? snapshot.schedules.recent.map(item => {
      const state = item.running ? '🔄 运行中' : item.enabled ? '✅ 启用' : '⏸️ 暂停';
      const last = item.lastStatus ? ` · 上次 \`${item.lastStatus}\`` : '';
      const parsedRunMs = item.lastRunAt ? Date.parse(item.lastRunAt) : Number.NaN;
      const time = Number.isFinite(parsedRunMs) ? ` (${escapeFeishuMarkdown(formatShanghaiMinute(parsedRunMs).slice(5))})` : '';
      const summary = item.lastSummary ? ` — ${escapeFeishuMarkdown(clipInline(item.lastSummary, 40))}` : '';
      return `  - ${state} **${escapeFeishuMarkdown(item.name)}** [${item.botId}]${last}${time}${summary}`;
    })
    : ['  - 暂无定时任务'];

  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      content: [
        `**1. 服务与并发**（采集于 ${formatShanghaiMinute(snapshot.collectedAt)}）`,
        `- 已运行：**${formatUptime(snapshot.uptimeMs)}** ｜ RSS 内存：**${snapshot.memoryRssMb} MB** ｜ Node \`${snapshot.nodeVersion}\``,
        `- 任务并发占用：**${snapshot.concurrency.active}/${snapshot.concurrency.max}**`,
        ...activeTaskLines,
      ].join('\n'),
    },
    { tag: 'hr' },
    {
      tag: 'markdown',
      content: ['**2. 机器人状态**', ...botLines].join('\n'),
    },
    { tag: 'hr' },
    {
      tag: 'markdown',
      content: ['**3. 数据源与限流**', akLine, cooldownLine].join('\n'),
    },
    { tag: 'hr' },
    {
      tag: 'markdown',
      content: [
        '**4. 自选池与本地归档**',
        `- A 股清单：**${snapshot.watchlists.aShareTotal}** 只（持仓 ${snapshot.watchlists.holdingCount} · 观察 ${snapshot.watchlists.watchCount}） ｜ 美股池：+${snapshot.watchlists.usCustomCount} / -${snapshot.watchlists.usExcludedCount}${snapshot.watchlists.error ? `（${escapeFeishuMarkdown(snapshot.watchlists.error)}）` : ''}`,
        `- 归档：${archiveSummary}`,
      ].join('\n'),
    },
    { tag: 'hr' },
    {
      tag: 'markdown',
      content: [
        `**5. 定时任务**（共 ${snapshot.schedules.total} 个 · 启用 ${snapshot.schedules.enabled} · 运行中 ${snapshot.schedules.running}）`,
        ...schedLines,
      ].join('\n'),
    },
    { tag: 'hr' },
    {
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '刷新状态' },
            type: 'primary',
            behaviors: [{ type: 'callback', value: { action: 'ops_status_refresh' } }],
          }],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '历史报告' },
            type: 'default',
            behaviors: [{ type: 'callback', value: { action: 'report_list', page: 1 } }],
          }],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            text: { tag: 'plain_text', content: '定时任务' },
            type: 'default',
            behaviors: [{ type: 'callback', value: { action: 'help_open_schedules' } }],
          }],
        },
      ],
    },
  ];

  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `系统运维状态 · ${statusTag}` } },
    header: { template, title: { tag: 'plain_text', content: `Stock Agent OS 运维状态 · ${statusTag}` } },
    body: { direction: 'vertical', vertical_spacing: '10px', elements },
  };
}

export function buildReportListCard(input: {
  entries: ReportEntry[];
  category?: ReportCategory;
  query?: string;
  date?: string;
  page?: number;
}): CardJson {
  const total = input.entries.length;
  const totalPages = Math.max(1, Math.ceil(total / REPORT_LIST_PAGE_SIZE));
  const currentPage = Math.min(Math.max(1, input.page ?? 1), totalPages);
  const start = (currentPage - 1) * REPORT_LIST_PAGE_SIZE;
  const pageItems = input.entries.slice(start, start + REPORT_LIST_PAGE_SIZE);

  const filterButtons: Array<{ label: string; actionValue: Record<string, unknown>; active?: boolean }> = [
    { label: '全部', actionValue: { action: 'report_list', page: 1 }, active: !input.category },
    { label: '个股分析', actionValue: { action: 'report_list', category: 'analysis', page: 1 }, active: input.category === 'analysis' },
    { label: '多股对比', actionValue: { action: 'report_list', category: 'compare', page: 1 }, active: input.category === 'compare' },
    { label: '盘后复盘', actionValue: { action: 'report_list', category: 'review', page: 1 }, active: input.category === 'review' },
    { label: '美股日报', actionValue: { action: 'report_list', category: 'us_daily', page: 1 }, active: input.category === 'us_daily' },
    { label: '美股周报', actionValue: { action: 'report_us_weekly', page: 1 } },
  ];

  const filterDescParts: string[] = [];
  if (input.category) filterDescParts.push(`分类：${CARD_REPORT_CATEGORY_LABELS[input.category]}`);
  if (input.query) filterDescParts.push(`关键词：${escapeFeishuMarkdown(input.query)}`);
  if (input.date) filterDescParts.push(`日期：${input.date}`);

  const filterRows: Record<string, unknown>[] = [];
  for (let i = 0; i < filterButtons.length; i += FILTER_ROW_BUTTONS) {
    const chunk = filterButtons.slice(i, i + FILTER_ROW_BUTTONS);
    filterRows.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '6px',
      columns: chunk.map(btn => ({
        tag: 'column',
        width: 'auto',
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: btn.label },
          type: btn.active ? 'primary' : 'default',
          behaviors: [{ type: 'callback', value: btn.actionValue }],
        }],
      })),
    });
  }

  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      content: `共找到 **${total}** 份归档报告${filterDescParts.length ? `（${filterDescParts.join(' · ')}）` : ''}${totalPages > 1 ? ` · 第 ${currentPage}/${totalPages} 页` : ''}`,
    },
    ...filterRows,
    { tag: 'hr' },
  ];

  if (!pageItems.length) {
    elements.push({
      tag: 'markdown',
      content: '当前筛选下暂无归档报告。可尝试 `/分析 600519`、`/对比 贵州茅台 五粮液`、`/复盘` 或 `/美股日报` 生成归档。',
    });
  } else {
    pageItems.forEach((entry, index) => {
      const catLabel = CARD_REPORT_CATEGORY_LABELS[entry.category];
      const kb = Math.max(1, Math.round(entry.sizeBytes / 1024));
      elements.push({
        tag: 'column_set',
        flex_mode: 'bisect',
        horizontal_spacing: '8px',
        columns: [
          {
            tag: 'column',
            width: 'weighted',
            weight: 4,
            elements: [{
              tag: 'markdown',
              content: `\`${entry.date}\` **${escapeFeishuMarkdown(entry.title)}**\n[${catLabel}] · \`${escapeFeishuMarkdown(entry.fileName)}\` (${kb}KB)`,
            }],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [{
              tag: 'button',
              text: { tag: 'plain_text', content: '查看' },
              type: 'default',
              behaviors: [{
                type: 'callback',
                value: {
                  action: 'report_view',
                  category: entry.category,
                  fileName: entry.fileName,
                  page: 1,
                  ...(input.category ? { backCategory: input.category } : {}),
                  ...(input.query ? { backQuery: input.query } : {}),
                  ...(input.date ? { backDate: input.date } : {}),
                },
              }],
            }],
          },
        ],
      });
      if (index < pageItems.length - 1) elements.push({ tag: 'hr' });
    });
  }

  if (totalPages > 1) {
    const pageCols: Record<string, unknown>[] = [];
    if (currentPage > 1) {
      pageCols.push({
        tag: 'column',
        width: 'auto',
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: '上一页' },
          type: 'default',
          behaviors: [{
            type: 'callback',
            value: {
              action: 'report_list',
              ...(input.category ? { category: input.category } : {}),
              ...(input.query ? { query: input.query } : {}),
              ...(input.date ? { date: input.date } : {}),
              page: currentPage - 1,
            },
          }],
        }],
      });
    }
    if (currentPage < totalPages) {
      pageCols.push({
        tag: 'column',
        width: 'auto',
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: '下一页' },
          type: 'default',
          behaviors: [{
            type: 'callback',
            value: {
              action: 'report_list',
              ...(input.category ? { category: input.category } : {}),
              ...(input.query ? { query: input.query } : {}),
              ...(input.date ? { date: input.date } : {}),
              page: currentPage + 1,
            },
          }],
        }],
      });
    }
    if (pageCols.length) {
      elements.push({ tag: 'hr' });
      elements.push({ tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px', columns: pageCols });
    }
  }

  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `历史归档报告 · 共 ${total} 份` } },
    header: { template: 'blue', title: { tag: 'plain_text', content: '历史归档报告目录' } },
    body: { direction: 'vertical', vertical_spacing: '8px', elements },
  };
}

export function buildReportDetailCard(input: {
  mode: 'archive' | 'us_weekly';
  title: string;
  date: string;
  content: string;
  page: number;
  totalPages: number;
  categoryLabel?: string;
  relPath?: string;
  category?: ReportCategory;
  fileName?: string;
  backCategory?: ReportCategory;
  backQuery?: string;
  backDate?: string;
}): CardJson {
  const pageTag = input.totalPages > 1 ? ` · 第 ${input.page}/${input.totalPages} 页` : '';
  const metaParts = [
    ...(input.categoryLabel ? [`分类：${input.categoryLabel}`] : []),
    `日期：${input.date}`,
    ...(input.relPath ? [`路径：\`${escapeFeishuMarkdown(input.relPath)}\``] : []),
  ];

  const navColumns: Record<string, unknown>[] = [];
  if (input.page > 1) {
    navColumns.push({
      tag: 'column',
      width: 'auto',
      elements: [{
        tag: 'button',
        text: { tag: 'plain_text', content: '上一页' },
        type: 'default',
        behaviors: [{
          type: 'callback',
          value: input.mode === 'us_weekly'
            ? { action: 'report_us_weekly', page: input.page - 1 }
            : {
              action: 'report_view',
              category: input.category,
              fileName: input.fileName,
              page: input.page - 1,
              ...(input.backCategory ? { backCategory: input.backCategory } : {}),
              ...(input.backQuery ? { backQuery: input.backQuery } : {}),
              ...(input.backDate ? { backDate: input.backDate } : {}),
            },
        }],
      }],
    });
  }
  if (input.page < input.totalPages) {
    navColumns.push({
      tag: 'column',
      width: 'auto',
      elements: [{
        tag: 'button',
        text: { tag: 'plain_text', content: '下一页' },
        type: 'primary',
        behaviors: [{
          type: 'callback',
          value: input.mode === 'us_weekly'
            ? { action: 'report_us_weekly', page: input.page + 1 }
            : {
              action: 'report_view',
              category: input.category,
              fileName: input.fileName,
              page: input.page + 1,
              ...(input.backCategory ? { backCategory: input.backCategory } : {}),
              ...(input.backQuery ? { backQuery: input.backQuery } : {}),
              ...(input.backDate ? { backDate: input.backDate } : {}),
            },
        }],
      }],
    });
  }
  navColumns.push({
    tag: 'column',
    width: 'auto',
    elements: [{
      tag: 'button',
      text: { tag: 'plain_text', content: '返回列表' },
      type: 'default',
      behaviors: [{
        type: 'callback',
        value: {
          action: 'report_list',
          ...(input.backCategory ? { category: input.backCategory } : {}),
          ...(input.backQuery ? { query: input.backQuery } : {}),
          ...(input.backDate ? { date: input.backDate } : {}),
          page: 1,
        },
      }],
    }],
  });

  const elements: Record<string, unknown>[] = [
    { tag: 'markdown', content: metaParts.join(' ｜ ') },
    { tag: 'hr' },
    { tag: 'markdown', content: escapeFeishuMarkdown(input.content) },
    { tag: 'hr' },
    { tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px', columns: navColumns },
  ];

  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: `${input.title}${pageTag}` } },
    header: { template: 'wathet', title: { tag: 'plain_text', content: `${input.title}${pageTag}` } },
    body: { direction: 'vertical', vertical_spacing: '10px', elements },
  };
}
