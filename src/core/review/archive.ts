import { join } from 'node:path';
import { atomicWriteUtf8, serializeByDir } from '../storage/atomic-file.js';

export async function writeWatchlistReviewArchive(
  reportDir: string,
  reportDate: string,
  fullMarkdown: string,
): Promise<{ reportPath: string }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) {
    throw new Error(`Invalid review archive date: ${reportDate}`);
  }

  return serializeByDir(reportDir, async () => {
    const reportPath = join(reportDir, `${reportDate}.md`);
    await atomicWriteUtf8(reportPath, `${fullMarkdown.trimEnd()}\n`);
    return { reportPath };
  });
}
