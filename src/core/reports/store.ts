import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

export type ReportCategory = 'analysis' | 'compare' | 'review' | 'us_daily';

export interface ReportDirs {
  analysisDir: string;
  compareDir: string;
  reviewDir: string;
  usDailyDir: string;
}

export interface ReportEntry {
  category: ReportCategory;
  fileName: string;
  date: string;
  title: string;
  codes: string[];
  relPath: string;
  sizeBytes: number;
}

export const REPORT_CATEGORIES: readonly ReportCategory[] = ['analysis', 'compare', 'review', 'us_daily'];

export const REPORT_CATEGORY_LABELS: Record<ReportCategory, string> = {
  analysis: '个股深度分析',
  compare: '多股横向对比',
  review: '盘后复盘',
  us_daily: '美股日报',
};

const MAX_ARCHIVE_BYTES = 512 * 1024;
const CATEGORY_ORDER: Record<ReportCategory, number> = {
  analysis: 0,
  compare: 1,
  review: 2,
  us_daily: 3,
};

const ANALYSIS_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})_(\d{6})_([\p{Script=Han}A-Za-z0-9_-]{1,32})\.md$/u;
const COMPARE_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})_(\d{6}(?:-\d{6}){1,3})\.md$/;
const DATE_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.md$/;

function dirForCategory(dirs: ReportDirs, category: ReportCategory): string {
  switch (category) {
    case 'analysis': return dirs.analysisDir;
    case 'compare': return dirs.compareDir;
    case 'review': return dirs.reviewDir;
    case 'us_daily': return dirs.usDailyDir;
  }
}

function toDisplayRelPath(fullPath: string): string {
  const rel = relative(process.cwd(), fullPath);
  return rel && !rel.startsWith('..') ? rel : fullPath;
}

export function isReportCategory(value: unknown): value is ReportCategory {
  return value === 'analysis' || value === 'compare' || value === 'review' || value === 'us_daily';
}

export function parseReportFileName(
  category: ReportCategory,
  fileName: string,
  stockNameByCode?: ReadonlyMap<string, string>,
): { date: string; codes: string[]; title: string } | undefined {
  if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    return undefined;
  }
  if (category === 'analysis') {
    const match = ANALYSIS_FILE_PATTERN.exec(fileName);
    if (!match) return undefined;
    const [, date, code, rawName] = match;
    const name = stockNameByCode?.get(code!) ?? rawName!;
    return {
      date: date!,
      codes: [code!],
      title: `${name} (${code!})`,
    };
  }
  if (category === 'compare') {
    const match = COMPARE_FILE_PATTERN.exec(fileName);
    if (!match) return undefined;
    const [, date, joinedCodes] = match;
    const codes = joinedCodes!.split('-');
    const label = codes
      .map(code => {
        const name = stockNameByCode?.get(code);
        return name ? `${name}(${code})` : code;
      })
      .join(' / ');
    return {
      date: date!,
      codes,
      title: `多股对比：${label}`,
    };
  }
  const match = DATE_FILE_PATTERN.exec(fileName);
  if (!match) return undefined;
  const date = match[1]!;
  return {
    date,
    codes: [],
    title: category === 'review' ? `自选股盘后复盘 (${date})` : `美股每日简报 (${date})`,
  };
}

async function readDirSafe(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function matchesReportQuery(
  entry: ReportEntry,
  query: string,
  stockNameByCode?: ReadonlyMap<string, string>,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (entry.fileName.toLowerCase().includes(q) || entry.title.toLowerCase().includes(q)) return true;
  if (entry.codes.some(code => code.toLowerCase().includes(q))) return true;
  if (stockNameByCode) {
    for (const code of entry.codes) {
      const resolved = stockNameByCode.get(code);
      if (resolved && resolved.toLowerCase().includes(q)) return true;
    }
  }
  return false;
}

export async function listArchivedReports(
  dirs: ReportDirs,
  options: {
    category?: ReportCategory;
    query?: string;
    date?: string;
    stockNameByCode?: ReadonlyMap<string, string>;
    limit?: number;
  } = {},
): Promise<ReportEntry[]> {
  const categories = options.category ? [options.category] : REPORT_CATEGORIES;
  const results: ReportEntry[] = [];

  for (const category of categories) {
    const dir = dirForCategory(dirs, category);
    const baseDir = resolve(dir);
    const fileNames = await readDirSafe(baseDir);
    for (const fileName of fileNames) {
      const parsed = parseReportFileName(category, fileName, options.stockNameByCode);
      if (!parsed) continue;
      if (options.date && parsed.date !== options.date) continue;

      const fullPath = resolve(baseDir, fileName);
      if (dirname(fullPath) !== baseDir) continue;
      let fileStat;
      try {
        fileStat = await lstat(fullPath);
      } catch {
        continue;
      }
      if (!fileStat.isFile() || fileStat.size > MAX_ARCHIVE_BYTES) continue;

      const entry: ReportEntry = {
        category,
        fileName,
        date: parsed.date,
        title: parsed.title,
        codes: parsed.codes,
        relPath: toDisplayRelPath(fullPath),
        sizeBytes: fileStat.size,
      };
      if (options.query && !matchesReportQuery(entry, options.query, options.stockNameByCode)) continue;
      results.push(entry);
    }
  }

  results.sort((a, b) =>
    b.date.localeCompare(a.date)
    || CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category]
    || b.fileName.localeCompare(a.fileName),
  );

  return options.limit && options.limit > 0 ? results.slice(0, options.limit) : results;
}

export async function readArchivedReport(
  dirs: ReportDirs,
  category: ReportCategory,
  fileName: string,
  stockNameByCode?: ReadonlyMap<string, string>,
): Promise<{ entry: ReportEntry; content: string } | undefined> {
  const parsed = parseReportFileName(category, fileName, stockNameByCode);
  if (!parsed) return undefined;

  const baseDir = resolve(dirForCategory(dirs, category));
  const fullPath = resolve(baseDir, fileName);
  if (dirname(fullPath) !== baseDir) return undefined;

  let fileStat;
  try {
    fileStat = await lstat(fullPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!fileStat.isFile() || fileStat.size > MAX_ARCHIVE_BYTES) {
    return undefined;
  }

  const content = await readFile(fullPath, 'utf8');
  return {
    entry: {
      category,
      fileName,
      date: parsed.date,
      title: parsed.title,
      codes: parsed.codes,
      relPath: toDisplayRelPath(fullPath),
      sizeBytes: fileStat.size,
    },
    content,
  };
}

export async function summarizeArchiveCounts(
  dirs: ReportDirs,
): Promise<Record<ReportCategory, { count: number; latestDate?: string }>> {
  const out = {
    analysis: { count: 0 },
    compare: { count: 0 },
    review: { count: 0 },
    us_daily: { count: 0 },
  } as Record<ReportCategory, { count: number; latestDate?: string }>;

  await Promise.all(REPORT_CATEGORIES.map(async category => {
    const files = await readDirSafe(resolve(dirForCategory(dirs, category)));
    let count = 0;
    let latestDate: string | undefined;
    for (const fileName of files) {
      const parsed = parseReportFileName(category, fileName);
      if (!parsed) continue;
      count++;
      if (!latestDate || parsed.date > latestDate) latestDate = parsed.date;
    }
    out[category] = latestDate ? { count, latestDate } : { count };
  }));

  return out;
}

interface UsSummaryRow {
  recordDate: string;
  tradingDate: string;
  sp500: string;
  nasdaq: string;
  dow: string;
  xlk: string;
  topSector: string;
  bottomSector: string;
  highlights: string;
}

function parseUsSummaryRows(rawMarkdown: string): UsSummaryRow[] {
  const byDate = new Map<string, UsSummaryRow>();
  for (const line of rawMarkdown.split(/\r?\n/u)) {
    if (!/^\|\s*\d{4}-\d{2}-\d{2}\s*\|/.test(line)) continue;
    const cells = line.split('|').slice(1, -1).map(c => c.trim());
    if (cells.length < 9 || !/^\d{4}-\d{2}-\d{2}$/.test(cells[0]!)) continue;
    byDate.set(cells[0]!, {
      recordDate: cells[0]!,
      tradingDate: cells[1]!,
      sp500: cells[2]!,
      nasdaq: cells[3]!,
      dow: cells[4]!,
      xlk: cells[5]!,
      topSector: cells[6]!,
      bottomSector: cells[7]!,
      highlights: cells[8]!,
    });
  }
  return [...byDate.values()].sort((a, b) => b.recordDate.localeCompare(a.recordDate));
}

function formatSectorFrequency(values: string[]): string {
  const counts = new Map<string, number>();
  for (const raw of values) {
    const clean = raw
      .replace(/[`*]+/g, '')
      .replace(/\s*\([^)]*\)\s*$/u, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean || clean === '暂无数据') continue;
    counts.set(clean, (counts.get(clean) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (!ranked.length) return '暂无统计';
  return ranked.slice(0, 4).map(([name, count]) => `${name}(${count}天)`).join('、');
}

function dedupeRowsByTradingDay(rows: readonly UsSummaryRow[]): UsSummaryRow[] {
  const seenDays = new Set<string>();
  const out: UsSummaryRow[] = [];
  for (const row of rows) {
    const tradingDay = /^(\d{4}-\d{2}-\d{2})/.exec(row.tradingDate)?.[1] ?? row.recordDate;
    if (seenDays.has(tradingDay)) continue;
    seenDays.add(tradingDay);
    out.push(row);
  }
  return out;
}

export async function buildUsWeeklySummary(
  usDailyDir: string,
  limit = 5,
): Promise<{ count: number; dateRange?: string; markdown: string }> {
  const baseDir = resolve(usDailyDir);
  const summaryPath = join(baseDir, 'SUMMARY.md');

  let summaryRows: UsSummaryRow[] = [];
  try {
    const st = await lstat(summaryPath);
    if (st.isFile() && st.size <= MAX_ARCHIVE_BYTES) {
      summaryRows = parseUsSummaryRows(await readFile(summaryPath, 'utf8')).slice(0, limit);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  if (summaryRows.length) {
    const newest = summaryRows[0]!.recordDate;
    const oldest = summaryRows.at(-1)!.recordDate;
    const dateRange = oldest === newest ? newest : `${oldest} ~ ${newest}`;
    const uniqueTradingRows = dedupeRowsByTradingDay(summaryRows);
    const lines: string[] = [
      `**美股近 ${summaryRows.length} 期周度汇总（${dateRange}）**`,
      '',
      '| 记录日 | 交易日 | S&P 500 | Nasdaq | Dow Jones | 科技 `XLK` |',
      '| --- | --- | --- | --- | --- | --- |',
      ...summaryRows.map(row => `| ${row.recordDate} | ${row.tradingDate} | ${row.sp500} | ${row.nasdaq} | ${row.dow} | ${row.xlk} |`),
      '',
      `- **领涨高频板块**：${formatSectorFrequency(uniqueTradingRows.map(r => r.topSector))}`,
      `- **靠后高频板块**：${formatSectorFrequency(uniqueTradingRows.map(r => r.bottomSector))}`,
      '',
      '**逐日核心要点**',
      ...summaryRows.map(row => `- **${row.recordDate}**：${row.highlights}`),
    ];
    return { count: summaryRows.length, dateRange, markdown: lines.join('\n') };
  }

  const files = (await readDirSafe(baseDir))
    .map(fileName => ({ fileName, parsed: parseReportFileName('us_daily', fileName) }))
    .filter((item): item is { fileName: string; parsed: { date: string; codes: string[]; title: string } } => Boolean(item.parsed))
    .sort((a, b) => b.parsed.date.localeCompare(a.parsed.date))
    .slice(0, limit);

  if (!files.length) {
    return {
      count: 0,
      markdown: '暂无已归档的美股日报，请先发送 `/美股日报` 生成归档后再查看。',
    };
  }

  const lines: string[] = [`**美股近 ${files.length} 期日报归档索引**`, ''];
  for (const item of files) {
    let note = '已归档';
    try {
      const fullPath = join(baseDir, item.fileName);
      const st = await lstat(fullPath);
      if (st.isFile() && st.size <= MAX_ARCHIVE_BYTES) {
        const text = await readFile(fullPath, 'utf8');
        const statusLine = text.match(/^-\s+\*\*交易日与休市说明\*\*[：:]\s*(.+)$/m)?.[1]?.trim();
        if (statusLine) note = statusLine.slice(0, 100);
      }
    } catch {
      // ignore read failure for individual summary line
    }
    lines.push(`- **${item.parsed.date}**（\`${item.fileName}\`）：${note}`);
  }
  const dateRange = files.at(-1)!.parsed.date === files[0]!.parsed.date
    ? files[0]!.parsed.date
    : `${files.at(-1)!.parsed.date} ~ ${files[0]!.parsed.date}`;
  return { count: files.length, dateRange, markdown: lines.join('\n') };
}
