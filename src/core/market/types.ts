export interface Stock { code: string; name: string }
export interface StockTarget { code?: string; name: string }
export type RawRow = Record<string, unknown>;

export interface DailyStockFlow {
  code: string;
  name: string;
  price: number;
  changePct: number;
  turnoverRate: number;
  inflowYuan: number;
  outflowYuan: number;
  netFlowYuan: number;
  amountYuan: number;
}

export interface UsDailyQuote {
  symbol: string;
  date: string;
  close: number;
  prevClose?: number;
  change?: number;
  changePct?: number;
  volume?: number;
}

export interface UsMarketSnapshot {
  fetchedAt: string;
  indices: Record<string, UsDailyQuote | undefined>;
  sox?: UsDailyQuote;
  quotes: Record<string, UsDailyQuote | undefined>;
}

export class AkError extends Error {
  constructor(
    readonly reason: 'http' | 'timeout' | 'network' | 'invalid_json' | 'contract' | 'missing_fields',
    readonly httpStatus?: number,
  ) { super(reason); }
}

export type Notice = {
  代码: string;
  名称: string;
  公告标题: string;
  公告类型: string;
  公告日期: string;
  网址: string;
};

export type NoticeSlot =
  | { kind: 'valid'; row: Notice }
  | { kind: 'invalid'; row: Partial<Notice>; reason: 'missing_fields' | 'contract'; fields: string[] };

export interface DateRange {
  from: string;
  to: string;
}

export type AkQuery =
  | { kind: 'industry'; targets: string[] }
  | { kind: 'notices'; targets: string[]; range?: DateRange; limit?: number }
  | { kind: 'flow'; targets: string[]; range?: DateRange; measure?: 'net' | 'turnover' | 'both' }
  | { kind: 'board'; category: 'industry' | 'concept'; symbol: string; view: 'spot' | 'overview' | 'members' }
  | { kind: 'report'; targets: string[]; sheet: 'balance' | 'profit' | 'cashflow' | 'metrics'; period?: string; fields?: string[] }
  | { kind: 'quote'; targets: string[]; range?: DateRange; adjust?: '' | 'qfq' | 'hfq' };

export type AkRow = Record<string, number | string>;

export interface AkResult {
  target: string;
  code?: string;
  name?: string;
  candidates?: Stock[];
  fetchedAt: string;
  sources: string[];
  unavailableFields?: string[];
  rows: AkRow[];
  noticeSlots?: NoticeSlot[];
  status: 'success' | 'empty' | 'ambiguous' | 'unmatched' | 'missing_fields' | 'upstream_error' | 'truncated';
  reason?: AkError['reason'];
  httpStatus?: number;
}

export interface StockDataClient {
  query(query: AkQuery, signal?: AbortSignal): Promise<AkResult[]>;
  listStocks?(signal?: AbortSignal): Promise<Stock[]>;
  listDailyFlows?(signal?: AbortSignal): Promise<DailyStockFlow[]>;
  fetchUsMarketSnapshot?(
    symbols: readonly string[],
    signal?: AbortSignal,
    onProgress?: (done: number, total: number) => void,
  ): Promise<UsMarketSnapshot>;
}
