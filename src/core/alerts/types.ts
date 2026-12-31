import type { Stock } from '../market/types.js';

export type AlertNoticeMode = 'high_risk' | 'all' | 'off';
export type AlertScope = 'all' | 'holding';

export interface AlertPriceTarget {
  high?: number;
  low?: number;
}

export interface AlertRulesConfig {
  upPct: number;
  downPct: number;
  adaptiveBoardLimit: boolean;
  chinextUpPct?: number;
  chinextDownPct?: number;
  volumeRatioMin?: number | null;
  fundFlowEnabled: boolean;
  noticeMode: AlertNoticeMode;
  scope: AlertScope;
  priceTargets: Record<string, AlertPriceTarget>;
}

export type AlertSeverity = 'high' | 'medium';

export type AlertKind =
  | 'limit_up'
  | 'limit_down'
  | 'move_up'
  | 'move_down'
  | 'price_high'
  | 'price_low'
  | 'volume_surge'
  | 'flow_in'
  | 'flow_out'
  | 'notice';

export interface AlertHit {
  dedupeKey: string;
  alsoSuppressKeys?: string[];
  code: string;
  name: string;
  boardLabel: string;
  kind: AlertKind;
  severity: AlertSeverity;
  title: string;
  detail: string;
  price?: number;
  changePct?: number;
  noticeUrl?: string;
  noticeDate?: string;
}

export interface AlertTriggeredRecord {
  triggeredAt: string;
  code: string;
  name: string;
  title: string;
  kind: AlertKind;
}

export interface AlertStateData {
  date: string;
  triggeredKeys: Record<string, AlertTriggeredRecord>;
  triggeredNoticeKeys: Record<string, string>;
  lastNoticeCheckAt?: number;
  lastSpotDate?: string;
  lastSpotSnapshots?: Record<string, string>;
}

export interface AlertScheduleSummary {
  id: string;
  name: string;
  enabled: boolean;
  running: boolean;
  expression: string;
  nextRunText: string;
  targetLabel: string;
  lastRunText?: string;
}

export interface AlertScanResult {
  status: 'triggered' | 'clean' | 'empty_watchlist' | 'holiday_skipped' | 'failed';
  alerts: AlertHit[];
  checkedCount: number;
  totalWatchlist: number;
  source: 'tencent_spot' | 'quote_fallback' | 'none';
  noticeChecked: boolean;
  todayTriggeredCount: number;
  summary: string;
  fallbackText: string;
  candidates: Stock[];
}
