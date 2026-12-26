import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const SUMMARY_HEADER = [
  '# 美股每日资讯与板块涨跌汇总台账',
  '',
  '> 每个美股交易日盘后自动归档更新，也可通过 `/美股日报` 手动生成。',
  '',
  '| 日期（记录日） | 美股交易日 | S&P 500 | Nasdaq | Dow Jones | 科技板块 (`XLK`) | 领涨板块 | 垫底板块 | 核心要点 | 日报链接 |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
];

const writeQueues = new Map<string, Promise<void>>();

async function atomicWriteUtf8(targetPath: string, content: string): Promise<void> {
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  await writeFile(tempPath, content, 'utf8');
  try {
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function serializeByDir<T>(reportDir: string, work: () => Promise<T>): Promise<T> {
  const key = resolve(reportDir);
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(work);
  const tail = next.then(() => undefined, () => undefined);
  writeQueues.set(key, tail);
  void tail.finally(() => {
    if (writeQueues.get(key) === tail) {
      writeQueues.delete(key);
    }
  });
  return next;
}

export async function writeUsDailyArchive(
  reportDir: string,
  reportDate: string,
  fullMarkdown: string,
  summaryRow: string,
): Promise<{ reportPath: string; summaryPath: string }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) {
    throw new Error(`Invalid report date: ${reportDate}`);
  }

  return serializeByDir(reportDir, async () => {
    await mkdir(reportDir, { recursive: true });
    const reportPath = join(reportDir, `${reportDate}.md`);
    const summaryPath = join(reportDir, 'SUMMARY.md');

    await atomicWriteUtf8(reportPath, `${fullMarkdown.trimEnd()}\n`);

    let existingSummary = '';
    try {
      existingSummary = await readFile(summaryPath, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw error;
    }

    const rowPrefix = `| ${reportDate} |`;
    let nextSummary: string;
    if (!existingSummary.trim()) {
      nextSummary = `${[...SUMMARY_HEADER, summaryRow].join('\n')}\n`;
    } else {
      const lines = existingSummary.trimEnd().split(/\r?\n/);
      const existingIdx = lines.findIndex(line => line.startsWith(rowPrefix));
      if (existingIdx >= 0) {
        lines[existingIdx] = summaryRow;
      } else {
        lines.push(summaryRow);
      }
      nextSummary = `${lines.join('\n')}\n`;
    }

    await atomicWriteUtf8(summaryPath, nextSummary);
    return { reportPath, summaryPath };
  });
}
