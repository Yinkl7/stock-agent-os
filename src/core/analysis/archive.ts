import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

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

export function sanitizeArchiveSegment(name: string): string {
  const clean = name.replace(/[^\p{Script=Han}A-Za-z0-9_-]+/gu, '').slice(0, 24);
  return clean || 'stock';
}

export async function writeStockAnalysisArchive(
  reportDir: string,
  reportDate: string,
  code: string,
  name: string,
  fullMarkdown: string,
): Promise<{ reportPath: string }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) {
    throw new Error(`Invalid report date: ${reportDate}`);
  }
  if (!/^\d{6}$/.test(code)) {
    throw new Error(`Invalid stock code: ${code}`);
  }

  return serializeByDir(reportDir, async () => {
    await mkdir(reportDir, { recursive: true });
    const fileName = `${reportDate}_${code}_${sanitizeArchiveSegment(name)}.md`;
    const reportPath = join(reportDir, fileName);
    await atomicWriteUtf8(reportPath, `${fullMarkdown.trimEnd()}\n`);
    return { reportPath };
  });
}
