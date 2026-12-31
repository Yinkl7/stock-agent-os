import type { BotConfig } from '../../app/config.js';
import type { CardJson, StockCardEntry } from '../../im/card.js';
import type { CardAction, CardActionResponse, DownloadedResource, FetchedMessage } from '../../im/feishu.js';
import type { IncomingMessage } from '../../im/messages.js';
import type { Stock, StockDataClient } from '../market/types.js';
import type { RunAi } from '../protocol.js';
import type { TaskSessionManager } from '../task-session.js';
import { handleStockCardAction } from './card-actions.js';
import { StockDirectory } from './directory.js';
import { StockImportDraftStore } from './draft-store.js';
import { isStockStatusRefreshCommand } from './events.js';
import { handleNaturalStockRequest, handleStockCommand } from './handler.js';
import { handleStockMediaImport } from './media-import.js';
import { parseNaturalStockIntent } from './parsers.js';
import { StockListStore } from './store.js';

export {
  classifyNoticeEvent,
  classifyNoticeEvents,
  isStockStatusRefreshCommand,
  matchesStockFilter,
  sanitizeStockFilter,
  toStockListCardEntries,
  type StockEventStatus,
  type StockEventType,
} from './events.js';
export { recordWatchlistEventsFromNotices, runWatchlistStatusRefresh } from './status-refresh.js';
export {
  formatStockMetaText,
  formatWatchlistGroupLabel,
  parseStockCostCommandArgs,
  parseStockGroupCommandArgs,
  parseStockNoteCommandArgs,
} from './meta.js';
export {
  StockListStore,
  type WatchlistGroup,
  type WatchlistMetaPatch,
  type WatchlistStock,
} from './store.js';

export class StockModule {
  readonly store: StockListStore;
  private readonly directory: StockDirectory;
  private readonly drafts = new StockImportDraftStore();

  constructor(stockListPath: string, stockData: StockDataClient) {
    this.store = new StockListStore(stockListPath);
    this.directory = new StockDirectory(stockData);
  }

  tryHandleMediaOrQuote(params: {
    bot: BotConfig;
    sessionBotId?: string;
    allowNonImportFallback?: boolean;
    message: IncomingMessage;
    ownerOpenId: string | undefined;
    runAi: RunAi;
    respond: (text: string) => Promise<void>;
    replyCard?: (card: CardJson) => Promise<string>;
    updateCard?: (cardMessageId: string, card: CardJson) => Promise<void>;
    sessions?: TaskSessionManager;
    progressIntervalMs?: number;
    getMessage?: (messageId: string) => Promise<FetchedMessage | undefined>;
    downloadResource?: (messageId: string, fileKey: string, type: 'image' | 'file', maxBytes?: number, signal?: AbortSignal) => Promise<DownloadedResource>;
    acquireSlot?: () => (() => void) | undefined;
    maxConcurrentTasks?: number;
    ocrTimeoutMs?: number;
  }): Promise<boolean> {
    return handleStockMediaImport({
      ...params,
      stocks: this.store,
      directory: this.directory,
      drafts: this.drafts,
    });
  }

  async tryHandleText(params: {
    message: IncomingMessage;
    ownerOpenId: string | undefined;
    respond: (text: string) => Promise<void>;
    replyCard?: (card: CardJson) => Promise<string>;
  }): Promise<boolean> {
    const { message, ownerOpenId, respond, replyCard } = params;
    if (isStockStatusRefreshCommand(message.text)) {
      return false;
    }
    if (message.text.startsWith('/股票')) {
      await handleStockCommand({
        message,
        stocks: this.store,
        directory: this.directory,
        drafts: this.drafts,
        ownerOpenId,
        respond,
        replyCard,
      });
      return true;
    }
    const intent = parseNaturalStockIntent(message.text);
    if (!intent) return false;
    await handleNaturalStockRequest({
      intent,
      message,
      stocks: this.store,
      directory: this.directory,
      drafts: this.drafts,
      ownerOpenId,
      respond,
      replyCard,
    });
    return true;
  }

  handleCardAction(action: CardAction, ownerOpenId: string | undefined): Promise<CardActionResponse | undefined> {
    return handleStockCardAction(action, ownerOpenId, this.store, this.directory, this.drafts);
  }

  async filterQuickAddStocks(
    candidates: Stock[],
    requesterOpenId: string,
    ownerOpenId: string | undefined,
    scheduled: boolean,
    signal?: AbortSignal,
  ): Promise<StockCardEntry[]> {
    if (scheduled || !candidates.length || !ownerOpenId || requesterOpenId !== ownerOpenId) {
      return [];
    }
    const existingCodes = new Set(
      (await this.store.list().catch(() => [])).map(stock => stock.code),
    );
    const result: StockCardEntry[] = [];
    for (const candidate of candidates) {
      if (existingCodes.has(candidate.code)) continue;
      const name = candidate.name.trim() || (await this.directory.lookupName(candidate.code, signal)) || candidate.code;
      result.push({ code: candidate.code, name });
    }
    return result;
  }

  selectQuickActionStocks(
    candidates: Stock[],
    requesterOpenId: string,
    ownerOpenId: string | undefined,
    scheduled: boolean,
  ): StockCardEntry[] {
    if (scheduled || !candidates.length || !ownerOpenId || requesterOpenId !== ownerOpenId) {
      return [];
    }
    const result: StockCardEntry[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const code = candidate.code.trim();
      if (!/^\d{6}$/.test(code) || seen.has(code)) continue;
      seen.add(code);
      result.push({ code, name: candidate.name.trim() });
      if (result.length >= 3) break;
    }
    return result;
  }
}
