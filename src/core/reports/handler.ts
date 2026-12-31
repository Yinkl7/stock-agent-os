import { buildReportDetailCard, buildReportListCard, splitMarkdownAnswer, type CardJson } from '../../im/card.js';
import type { CardAction, CardActionResponse } from '../../im/feishu.js';
import type { IncomingMessage } from '../../im/messages.js';
import { checkOwner } from '../stocks/shared.js';
import type { StockListStore } from '../stocks/store.js';
import {
  buildUsWeeklySummary,
  isReportCategory,
  listArchivedReports,
  readArchivedReport,
  REPORT_CATEGORY_LABELS,
  type ReportCategory,
  type ReportDirs,
} from './store.js';

export const REPORT_HELP = [
  '历史归档报告回看支持以下命令（仅限 OWNER_OPEN_ID）：',
  '- 浏览全部：`/报告` 或 `/报告 列表`（卡片支持按分类切换、查看详情与分页）',
  '- 按标的检索：`/报告 600519` 或 `/报告 贵州茅台`（检索该标的的个股分析与多股对比归档）',
  '- 按分类查看：`/报告 复盘`、`/报告 美股`、`/报告 分析`、`/报告 对比`（可附 `YYYY-MM-DD` 日期或 `列表`）',
  '- 美股周报汇总：`/美股周报` 或 `/报告 美股周报`（汇总最近 5 个美股交易日表现、板块轮动频次与每日要点）',
].join('\n');

const REPORT_COMMAND_PATTERN = /^\/(?:报告|历史报告|归档|reports?)(?:\s+([\s\S]*))?$/iu;
const US_WEEKLY_PATTERN = /^\/美股周报(?:\s|$)/u;
const DATE_PATTERN = /\b(\d{4}-\d{2}-\d{2})\b/;
const DETAIL_PAGE_CHARS = 3_000;

export type ReportCommandParseResult =
  | { kind: 'help' }
  | { kind: 'us_weekly' }
  | { kind: 'list'; category?: ReportCategory; query?: string; date?: string; openLatestDirect: boolean };

export function isReportCommand(text: string): boolean {
  const trimmed = text.trim();
  return REPORT_COMMAND_PATTERN.test(trimmed) || US_WEEKLY_PATTERN.test(trimmed);
}

function parseCategoryToken(token: string): ReportCategory | undefined {
  if (/^(?:个股分析|深度分析|分析|analysis)$/i.test(token)) return 'analysis';
  if (/^(?:多股对比|横向对比|对比|compare)$/i.test(token)) return 'compare';
  if (/^(?:盘后复盘|自选复盘|复盘|review)$/i.test(token)) return 'review';
  if (/^(?:美股日报|美股简报|美股|us_daily|us)$/i.test(token)) return 'us_daily';
  return undefined;
}

export function parseReportCommand(text: string): ReportCommandParseResult {
  const trimmed = text.trim();
  if (US_WEEKLY_PATTERN.test(trimmed)) {
    return { kind: 'us_weekly' };
  }
  const match = REPORT_COMMAND_PATTERN.exec(trimmed);
  const rawArgs = (match?.[1] ?? '').trim();
  if (!rawArgs) {
    return { kind: 'list', openLatestDirect: false };
  }
  if (/^(?:帮助|help|\?)$/i.test(rawArgs)) {
    return { kind: 'help' };
  }
  if (/^(?:美股周报|周报|weekly)$/i.test(rawArgs)) {
    return { kind: 'us_weekly' };
  }
  if (/^(?:列表|list|全部|all)$/i.test(rawArgs)) {
    return { kind: 'list', openLatestDirect: false };
  }

  const dateMatch = DATE_PATTERN.exec(rawArgs);
  const date = dateMatch?.[1];
  const withoutDate = rawArgs.replace(DATE_PATTERN, ' ').trim();
  const tokens = withoutDate.split(/\s+/u).filter(Boolean);
  const hasExplicitList = tokens.some(t => /^(?:列表|list)$/i.test(t));
  const filteredTokens = tokens.filter(t => !/^(?:列表|list)$/i.test(t));

  let category: ReportCategory | undefined;
  const queryTokens: string[] = [];
  for (const token of filteredTokens) {
    const parsedCat = !category ? parseCategoryToken(token) : undefined;
    if (parsedCat) {
      category = parsedCat;
    } else {
      queryTokens.push(token);
    }
  }
  const query = queryTokens.join(' ').trim() || undefined;
  const openLatestDirect = !hasExplicitList && (category === 'review' || category === 'us_daily');

  return {
    kind: 'list',
    ...(category ? { category } : {}),
    ...(query ? { query } : {}),
    ...(date ? { date } : {}),
    openLatestDirect,
  };
}

function sanitizeCardDate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(clean) ? clean : undefined;
}

function parsePositivePage(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(1, Math.trunc(raw));
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Math.max(1, Number.parseInt(raw.trim(), 10));
  return 1;
}

function sanitizeCardQuery(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\r\n\t]+/gu, ' ').trim().slice(0, 40);
  return cleaned || undefined;
}

async function buildNameMap(stockStore: StockListStore): Promise<Map<string, string>> {
  const stocks = await stockStore.list().catch(() => []);
  return new Map(stocks.map(s => [s.code, s.name]));
}

export async function handleReportCommand(params: {
  message: IncomingMessage;
  ownerOpenId: string | undefined;
  dirs: ReportDirs;
  stockStore: StockListStore;
  respond: (text: string) => Promise<void>;
  replyCard?: (card: CardJson) => Promise<string>;
}): Promise<void> {
  const { message, ownerOpenId, dirs, stockStore, respond, replyCard } = params;
  if (!await checkOwner(message.senderOpenId, ownerOpenId, respond)) return;

  const parsed = parseReportCommand(message.text);
  if (parsed.kind === 'help') {
    await respond(REPORT_HELP);
    return;
  }

  try {
    if (parsed.kind === 'us_weekly') {
      const weekly = await buildUsWeeklySummary(dirs.usDailyDir);
      if (replyCard) {
        const parts = splitMarkdownAnswer(weekly.markdown, DETAIL_PAGE_CHARS);
        try {
          await replyCard(buildReportDetailCard({
            mode: 'us_weekly',
            title: '美股周度汇总',
            date: weekly.dateRange ?? '暂无归档',
            content: parts[0]!,
            page: 1,
            totalPages: parts.length,
            backCategory: 'us_daily',
          }));
          return;
        } catch {
          console.warn('[飞书] 美股周报卡片发送失败，改用文字回复');
        }
      }
      await respond(weekly.markdown);
      return;
    }

    const nameMap = await buildNameMap(stockStore);
    const entries = await listArchivedReports(dirs, {
      category: parsed.category,
      query: parsed.query,
      date: parsed.date,
      stockNameByCode: nameMap,
    });

    const shouldOpenDirect = entries.length > 0 && (
      parsed.openLatestDirect
      || (Boolean(parsed.query || parsed.date) && entries.length === 1)
    );
    if (shouldOpenDirect) {
      const first = entries[0]!;
      const loaded = await readArchivedReport(dirs, first.category, first.fileName, nameMap);
      if (loaded) {
        const parts = splitMarkdownAnswer(loaded.content, DETAIL_PAGE_CHARS);
        if (replyCard) {
          try {
            await replyCard(buildReportDetailCard({
              mode: 'archive',
              title: loaded.entry.title,
              categoryLabel: REPORT_CATEGORY_LABELS[loaded.entry.category],
              date: loaded.entry.date,
              relPath: loaded.entry.relPath,
              category: loaded.entry.category,
              fileName: loaded.entry.fileName,
              content: parts[0]!,
              page: 1,
              totalPages: parts.length,
              backCategory: parsed.category,
              backQuery: parsed.query,
              backDate: parsed.date,
            }));
            return;
          } catch {
            console.warn('[飞书] 报告详情卡片发送失败，改用文字回复');
          }
        }
        await respond(`${parts[0]}\n\n📄 归档路径：\`${loaded.entry.relPath}\``);
        return;
      }
    }

    if (replyCard) {
      try {
        await replyCard(buildReportListCard({
          entries,
          category: parsed.category,
          query: parsed.query,
          date: parsed.date,
          page: 1,
        }));
        return;
      } catch {
        console.warn('[飞书] 报告列表卡片发送失败，改用文字回复');
      }
    }

    if (!entries.length) {
      await respond('暂无符合条件的已归档报告。可使用 `/分析`、`/对比`、`/复盘` 或 `/美股日报` 生成归档。');
      return;
    }
    const lines = [
      `已归档报告（共 ${entries.length} 份）：`,
      ...entries.slice(0, 15).map(e => `- [${REPORT_CATEGORY_LABELS[e.category]}] ${e.date} ${e.title}（\`${e.relPath}\`）`),
    ];
    await respond(lines.join('\n'));
  } catch (error) {
    console.error(`[历史报告] 查询失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
    await respond('历史报告目录读取失败，请检查归档目录权限或文件格式。');
  }
}

export async function handleReportCardAction(params: {
  action: CardAction;
  ownerOpenId: string | undefined;
  dirs: ReportDirs;
  stockStore: StockListStore;
}): Promise<CardActionResponse | undefined> {
  const { action, ownerOpenId, dirs, stockStore } = params;
  const cardAction = action.value.action;
  if (cardAction !== 'report_list' && cardAction !== 'report_view' && cardAction !== 'report_us_weekly') {
    return undefined;
  }

  if (!ownerOpenId || action.operatorOpenId !== ownerOpenId) {
    return { toast: { type: 'error', content: '只有股票负责人可以查看历史归档报告。' } };
  }

  try {
    if (cardAction === 'report_us_weekly') {
      const weekly = await buildUsWeeklySummary(dirs.usDailyDir);
      const parts = splitMarkdownAnswer(weekly.markdown, DETAIL_PAGE_CHARS);
      const page = Math.min(parsePositivePage(action.value.page), parts.length);
      return {
        toast: { type: 'success', content: '已加载美股周度汇总' },
        card: {
          type: 'raw',
          data: buildReportDetailCard({
            mode: 'us_weekly',
            title: '美股周度汇总',
            date: weekly.dateRange ?? '暂无归档',
            content: parts[page - 1]!,
            page,
            totalPages: parts.length,
            backCategory: 'us_daily',
          }),
        },
      };
    }

    const nameMap = await buildNameMap(stockStore);
    if (cardAction === 'report_list') {
      const category = isReportCategory(action.value.category) ? action.value.category : undefined;
      const query = sanitizeCardQuery(action.value.query);
      const date = sanitizeCardDate(action.value.date);
      const page = parsePositivePage(action.value.page);
      const entries = await listArchivedReports(dirs, {
        category,
        query,
        date,
        stockNameByCode: nameMap,
      });
      return {
        card: {
          type: 'raw',
          data: buildReportListCard({ entries, category, query, date, page }),
        },
      };
    }

    const category = action.value.category;
    const fileName = typeof action.value.fileName === 'string' ? action.value.fileName : '';
    if (!isReportCategory(category) || !fileName) {
      return { toast: { type: 'error', content: '无效的报告标识。' } };
    }
    const loaded = await readArchivedReport(dirs, category, fileName, nameMap);
    if (!loaded) {
      return { toast: { type: 'warning', content: '报告不存在或超出单文件读取限制。' } };
    }
    const parts = splitMarkdownAnswer(loaded.content, DETAIL_PAGE_CHARS);
    const page = Math.min(parsePositivePage(action.value.page), parts.length);
    const backCategory = isReportCategory(action.value.backCategory) ? action.value.backCategory : undefined;
    const backQuery = sanitizeCardQuery(action.value.backQuery);
    const backDate = sanitizeCardDate(action.value.backDate);
    return {
      card: {
        type: 'raw',
        data: buildReportDetailCard({
          mode: 'archive',
          title: loaded.entry.title,
          categoryLabel: REPORT_CATEGORY_LABELS[loaded.entry.category],
          date: loaded.entry.date,
          relPath: loaded.entry.relPath,
          category: loaded.entry.category,
          fileName: loaded.entry.fileName,
          content: parts[page - 1]!,
          page,
          totalPages: parts.length,
          backCategory,
          backQuery,
          backDate,
        }),
      },
    };
  } catch (error) {
    console.error(`[历史报告] 卡片回调处理失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
    return { toast: { type: 'error', content: '历史报告读取失败，请稍后重试。' } };
  }
}
