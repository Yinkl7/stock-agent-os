import type { BotConfig } from '../../app/config.js';
import { A_SHARE_CODE_PATTERN } from '../analysis/index.js';
import type { AnnouncementReaderPort } from '../announcements/index.js';
import type { Stock, StockDataClient } from '../market/types.js';
import { formatLocalDateTime } from '../utils/date.js';
import type {
  DispatchCapability,
  EvidenceBundle,
  EvidenceItem,
  MemberExecutionResult,
  MemberExecutionStatus,
  MemberTaskPayload,
  PriorMemberReport,
  RunAi,
} from '../protocol.js';
import type { StockListStore } from '../stocks/store.js';

export type { MemberExecutionResult, MemberExecutionStatus };

export interface MemberExecutionInput {
  targetBot: BotConfig;
  bots: readonly BotConfig[];
  capability: DispatchCapability;
  goal: string;
  taskText: string;
  instruction: string;
  evidence: EvidenceBundle;
  reports: PriorMemberReport[];
  signal: AbortSignal;
  now: number;
  requesterOpenId: string;
  botOwnerOpenId: string | undefined;
  enforceOwner: boolean;
  stockData: StockDataClient;
  announcementReader: AnnouncementReaderPort;
  stockStore: StockListStore;
  runAi: RunAi;
  reportDir: string;
  announcementConcurrency: number;
  quotedMessage?: string;
  onProgress?: (detail: string) => void;
}

const SUMMARY_MAX_CHARS = 6000;
export const EMPTY_STOCK_STORE = { list: async () => [] } as unknown as StockListStore;

export function formatBeijingTime(ms: number): string {
  return `${formatLocalDateTime(ms)} 北京时间`;
}

export function clipSummary(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= SUMMARY_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, SUMMARY_MAX_CHARS - 1).trimEnd()}…`;
}

export function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const item = raw.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

export function mergeQuickAddStocks(...groups: Array<readonly Stock[] | undefined>): Stock[] | undefined {
  const seen = new Map<string, Stock>();
  for (const group of groups) {
    for (const stock of group ?? []) {
      const code = stock.code?.trim();
      if (!code || !/^\d{6}$/.test(code) || seen.has(code)) continue;
      seen.set(code, { code, name: stock.name?.trim() || code });
    }
  }
  return seen.size ? [...seen.values()] : undefined;
}

export function nextTempId(prefix: 'S' | 'D' | 'N', existing: readonly EvidenceItem[], added: readonly EvidenceItem[]): string {
  const count = [...existing, ...added].filter(item => item.id.startsWith(prefix)).length;
  return `${prefix}${count + 1}`;
}

export function extractValidStockCodes(text: string): string[] {
  return [...new Set(
    [...text.matchAll(/(?<!\d)\d{6}(?!\d)/g)]
      .map(match => match[0])
      .filter(code => A_SHARE_CODE_PATTERN.test(code)),
  )];
}

export function buildPayload(
  input: MemberExecutionInput,
  materials: EvidenceItem[],
  instruction = input.instruction,
): MemberTaskPayload {
  return {
    originalGoal: input.goal,
    currentTask: input.taskText,
    instruction,
    materials,
    priorReports: input.reports,
    ...(input.quotedMessage ? { quotedMessage: input.quotedMessage } : {}),
  };
}
