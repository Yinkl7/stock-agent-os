export { writeStockCompareArchive } from './archive.js';
export { runStockCompare, type StockCompareRunResult } from './handler.js';
export { buildCompareStockMetrics, type CompareStockMetrics } from './metrics.js';
export {
  COMPARE_COMMAND_PATTERN,
  extractStockCompareTargets,
  hasNaturalStockCompareIntent,
  hasStockCompareArgs,
  isStockCompareCommand,
  resolveCompareStocks,
  resolveCompareStocksFromText,
  STOCK_COMPARE_USAGE_HINT,
  type StockCompareResolveResult,
} from './parser.js';
export {
  buildStockComparePrompt,
  parseStockCompareAiOutput,
  renderCompareFullMarkdown,
  renderCompareStageOneMarkdown,
  renderCompareTablesMarkdown,
  stockCompareAiJsonSchema,
  stockCompareAiSchema,
  type StockCompareAiOutput,
} from './report.js';
