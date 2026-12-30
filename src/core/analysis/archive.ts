import { join } from 'node:path';
import { atomicWriteUtf8, serializeByDir } from '../storage/atomic-file.js';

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
    const fileName = `${reportDate}_${code}_${sanitizeArchiveSegment(name)}.md`;
    const reportPath = join(reportDir, fileName);
    await atomicWriteUtf8(reportPath, `${fullMarkdown.trimEnd()}\n`);
    return { reportPath };
  });
}
