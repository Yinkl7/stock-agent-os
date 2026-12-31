import { join } from 'node:path';
import type { Stock } from '../market/types.js';
import { atomicWriteUtf8, serializeByDir } from '../storage/atomic-file.js';

export async function writeStockCompareArchive(
  reportDir: string,
  reportDate: string,
  stocks: readonly Stock[],
  fullMarkdown: string,
): Promise<{ reportPath: string }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) {
    throw new Error(`Invalid report date: ${reportDate}`);
  }
  if (stocks.length < 2 || stocks.some(stock => !/^\d{6}$/.test(stock.code))) {
    throw new Error('Invalid compare stocks for archive');
  }

  return serializeByDir(reportDir, async () => {
    const fileName = `${reportDate}_${stocks.map(stock => stock.code).join('-')}.md`;
    const reportPath = join(reportDir, fileName);
    await atomicWriteUtf8(reportPath, `${fullMarkdown.trimEnd()}\n`);
    return { reportPath };
  });
}
