import { z } from 'zod';
import { resolveASharePriceLimit, type ASharePriceLimitRule } from '../market/a-share-rules.js';
import { JsonStore } from '../storage/json-store.js';
import type {
  AlertHit,
  AlertRulesConfig,
  AlertStateData,
  AlertTriggeredRecord,
} from './types.js';

export const DEFAULT_ALERT_RULES: AlertRulesConfig = {
  upPct: 5,
  downPct: -5,
  adaptiveBoardLimit: true,
  volumeRatioMin: 2.0,
  fundFlowEnabled: true,
  noticeMode: 'high_risk',
  scope: 'all',
  priceTargets: {},
};

const MAX_TARGET_PRICE = 100_000;
const NOTICE_DEDUPE_RETENTION_DAYS = 7;

const priceTargetSchema = z.strictObject({
  high: z.number().finite().positive().max(MAX_TARGET_PRICE).optional(),
  low: z.number().finite().positive().max(MAX_TARGET_PRICE).optional(),
}).superRefine((value, ctx) => {
  if (value.high !== undefined && value.low !== undefined && value.low >= value.high) {
    ctx.addIssue({ code: 'custom', message: '下限价必须小于上限价' });
  }
});

const rulesSchema = z.strictObject({
  upPct: z.number().finite().min(0.5).max(30).default(DEFAULT_ALERT_RULES.upPct),
  downPct: z.number().finite().min(-30).max(-0.5).default(DEFAULT_ALERT_RULES.downPct),
  adaptiveBoardLimit: z.boolean().default(true),
  chinextUpPct: z.number().finite().min(0.5).max(30).optional(),
  chinextDownPct: z.number().finite().min(-30).max(-0.5).optional(),
  volumeRatioMin: z.number().finite().min(1.2).max(20).nullable().optional(),
  fundFlowEnabled: z.boolean().default(true),
  noticeMode: z.enum(['high_risk', 'all', 'off']).default('high_risk'),
  scope: z.enum(['all', 'holding']).default('all'),
  priceTargets: z.record(z.string().regex(/^\d{6}$/), priceTargetSchema).default({}),
});

const alertKindEnum = z.enum([
  'limit_up',
  'limit_down',
  'move_up',
  'move_down',
  'price_high',
  'price_low',
  'volume_surge',
  'flow_in',
  'flow_out',
  'notice',
]);

const triggeredRecordSchema = z.strictObject({
  triggeredAt: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
  title: z.string().min(1),
  kind: alertKindEnum,
});

const stateSchema = z.strictObject({
  date: z.string().default(''),
  triggeredKeys: z.record(z.string(), triggeredRecordSchema).default({}),
  triggeredNoticeKeys: z.record(z.string(), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).default({}),
  lastNoticeCheckAt: z.number().finite().optional(),
  lastSpotDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  lastSpotSnapshots: z.record(z.string(), z.string()).optional(),
});

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

export function roundAlertPrice(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function resolveEffectiveMoveThresholds(
  rule: ASharePriceLimitRule,
  config: Pick<AlertRulesConfig, 'upPct' | 'downPct' | 'adaptiveBoardLimit' | 'chinextUpPct' | 'chinextDownPct'>,
): { upPct: number; downPct: number; nearLimitUpPct: number; nearLimitDownPct: number } {
  let rawUp: number;
  let rawDown: number;
  if (!config.adaptiveBoardLimit) {
    rawUp = config.upPct;
    rawDown = config.downPct;
  } else if (rule.board === 'chinext_star') {
    rawUp = config.chinextUpPct ?? roundOneDecimal(config.upPct * 2);
    rawDown = config.chinextDownPct ?? roundOneDecimal(config.downPct * 2);
  } else {
    rawUp = roundOneDecimal(config.upPct * rule.multiplier);
    rawDown = roundOneDecimal(config.downPct * rule.multiplier);
  }

  return {
    upPct: Math.min(rawUp, rule.nearLimitPct),
    downPct: Math.max(rawDown, -rule.nearLimitPct),
    nearLimitUpPct: rule.nearLimitPct,
    nearLimitDownPct: -rule.nearLimitPct,
  };
}

export function formatAlertAdaptivePreview(
  config: Pick<AlertRulesConfig, 'upPct' | 'downPct' | 'adaptiveBoardLimit' | 'chinextUpPct' | 'chinextDownPct'>,
): string {
  if (!config.adaptiveBoardLimit) {
    return `固定阈值（各板块统一 +${config.upPct}% / ${config.downPct}%）`;
  }
  const main = resolveEffectiveMoveThresholds(resolveASharePriceLimit('600519', '贵州茅台'), config);
  const chinext = resolveEffectiveMoveThresholds(resolveASharePriceLimit('300750', '宁德时代'), config);
  const bse = resolveEffectiveMoveThresholds(resolveASharePriceLimit('830799', '艾融软件'), config);
  const st = resolveEffectiveMoveThresholds(resolveASharePriceLimit('600001', '*ST测试'), config);
  return `板块自适应已开启（主板 +${main.upPct}%/${main.downPct}% ｜ 300/688 +${chinext.upPct}%/${chinext.downPct}% ｜ 北交 +${bse.upPct}%/${bse.downPct}% ｜ ST +${st.upPct}%/${st.downPct}%）`;
}

export interface AlertRulesPatch {
  upPct?: number;
  downPct?: number;
  adaptiveBoardLimit?: boolean;
  chinextUpPct?: number | null;
  chinextDownPct?: number | null;
  volumeRatioMin?: number | null;
  fundFlowEnabled?: boolean;
  noticeMode?: AlertRulesConfig['noticeMode'];
  scope?: AlertRulesConfig['scope'];
}

export class AlertRulesStore {
  private readonly store: JsonStore<AlertRulesConfig>;

  constructor(filePath: string) {
    this.store = new JsonStore<AlertRulesConfig>({
      filePath,
      createIfMissing: false,
      emptyValue: { ...DEFAULT_ALERT_RULES, priceTargets: {} },
      invalidFormatMessage: '预警规则配置文件格式无效',
      parse: raw => {
        const parsed = rulesSchema.parse(raw);
        return {
          ...parsed,
          volumeRatioMin: parsed.volumeRatioMin === undefined ? DEFAULT_ALERT_RULES.volumeRatioMin : parsed.volumeRatioMin,
        };
      },
    });
  }

  get(): Promise<AlertRulesConfig> {
    return this.store.read();
  }

  updateRules(patch: AlertRulesPatch): Promise<AlertRulesConfig> {
    return this.store.update(current => {
      const next: Record<string, unknown> = {
        ...current,
        ...(patch.upPct !== undefined ? { upPct: roundOneDecimal(patch.upPct) } : {}),
        ...(patch.downPct !== undefined ? { downPct: roundOneDecimal(patch.downPct) } : {}),
        ...(patch.adaptiveBoardLimit !== undefined ? { adaptiveBoardLimit: patch.adaptiveBoardLimit } : {}),
        ...(patch.volumeRatioMin !== undefined ? { volumeRatioMin: patch.volumeRatioMin === null ? null : roundOneDecimal(patch.volumeRatioMin) } : {}),
        ...(patch.fundFlowEnabled !== undefined ? { fundFlowEnabled: patch.fundFlowEnabled } : {}),
        ...(patch.noticeMode !== undefined ? { noticeMode: patch.noticeMode } : {}),
        ...(patch.scope !== undefined ? { scope: patch.scope } : {}),
      };
      if (patch.chinextUpPct === null) delete next.chinextUpPct;
      else if (patch.chinextUpPct !== undefined) next.chinextUpPct = roundOneDecimal(patch.chinextUpPct);
      if (patch.chinextDownPct === null) delete next.chinextDownPct;
      else if (patch.chinextDownPct !== undefined) next.chinextDownPct = roundOneDecimal(patch.chinextDownPct);

      const validated = rulesSchema.parse(next);
      const normalized: AlertRulesConfig = {
        ...validated,
        volumeRatioMin: validated.volumeRatioMin === undefined ? DEFAULT_ALERT_RULES.volumeRatioMin : validated.volumeRatioMin,
      };
      return { next: normalized, result: normalized };
    });
  }

  resetRules(): Promise<AlertRulesConfig> {
    return this.store.update(current => {
      const normalized: AlertRulesConfig = {
        ...DEFAULT_ALERT_RULES,
        priceTargets: { ...current.priceTargets },
      };
      return { next: normalized, result: normalized };
    });
  }

  setPriceTarget(
    code: string,
    patch: { high?: number | null; low?: number | null },
  ): Promise<{ rules: AlertRulesConfig; target: { high?: number; low?: number } | undefined }> {
    const cleanCode = code.trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      throw new Error('无效的 6 位 A 股代码');
    }
    return this.store.update(current => {
      const prev = current.priceTargets[cleanCode] ?? {};
      const nextHigh = patch.high === null
        ? undefined
        : patch.high !== undefined
          ? roundAlertPrice(patch.high)
          : prev.high;
      const nextLow = patch.low === null
        ? undefined
        : patch.low !== undefined
          ? roundAlertPrice(patch.low)
          : prev.low;

      if (nextHigh !== undefined && nextLow !== undefined && nextLow >= nextHigh) {
        throw new Error(`下限价（${nextLow}）必须小于上限价（${nextHigh}）。`);
      }

      const nextTargets = { ...current.priceTargets };
      let target: { high?: number; low?: number } | undefined;
      if (nextHigh === undefined && nextLow === undefined) {
        delete nextTargets[cleanCode];
      } else {
        target = {
          ...(nextHigh !== undefined ? { high: nextHigh } : {}),
          ...(nextLow !== undefined ? { low: nextLow } : {}),
        };
        nextTargets[cleanCode] = target;
      }

      const validated = rulesSchema.parse({ ...current, priceTargets: nextTargets });
      const normalized: AlertRulesConfig = {
        ...validated,
        volumeRatioMin: validated.volumeRatioMin === undefined ? DEFAULT_ALERT_RULES.volumeRatioMin : validated.volumeRatioMin,
      };
      return { next: normalized, result: { rules: normalized, target } };
    });
  }

  clearPriceTarget(code: string): Promise<AlertRulesConfig> {
    return this.setPriceTarget(code, { high: null, low: null }).then(res => res.rules);
  }
}

function dayNumber(isoDate: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return undefined;
  const parsed = Date.parse(`${isoDate}T00:00:00.000Z`);
  return Number.isFinite(parsed) ? Math.floor(parsed / 86_400_000) : undefined;
}

function dedupeTriggeredRecords(records: Record<string, AlertTriggeredRecord>): AlertTriggeredRecord[] {
  const seen = new Set<string>();
  const list: AlertTriggeredRecord[] = [];
  for (const record of Object.values(records)) {
    const uid = `${record.triggeredAt}:${record.code}:${record.kind}:${record.title}`;
    if (seen.has(uid)) continue;
    seen.add(uid);
    list.push(record);
  }
  return list.sort((a, b) => b.triggeredAt.localeCompare(a.triggeredAt));
}

export function countTriggeredRecords(records: Record<string, AlertTriggeredRecord>): number {
  return dedupeTriggeredRecords(records).length;
}

export class AlertStateStore {
  private readonly store: JsonStore<AlertStateData>;

  constructor(filePath: string) {
    this.store = new JsonStore<AlertStateData>({
      filePath,
      createIfMissing: false,
      emptyValue: { date: '', triggeredKeys: {}, triggeredNoticeKeys: {} },
      invalidFormatMessage: '预警状态文件格式无效',
      parse: raw => stateSchema.parse(raw),
    });
  }

  get(): Promise<AlertStateData> {
    return this.store.read();
  }

  async getTodayTriggered(today: string): Promise<AlertTriggeredRecord[]> {
    const state = await this.store.read();
    if (state.date !== today) return [];
    return dedupeTriggeredRecords(state.triggeredKeys);
  }

  commitScan(params: {
    today: string;
    now: number;
    hits: AlertHit[];
    spotSnapshots?: Record<string, string>;
    noticeChecked: boolean;
    holidayUnchanged?: boolean;
  }): Promise<{ newHits: AlertHit[]; todayTriggeredCount: number }> {
    const { today, now, hits, spotSnapshots, noticeChecked, holidayUnchanged = false } = params;
    const todayNum = dayNumber(today);
    const nowIso = new Date(now).toISOString();

    return this.store.update(current => {
      const dateChanged = current.date !== today;
      const nextTriggeredKeys: Record<string, AlertTriggeredRecord> = dateChanged
        ? {}
        : { ...current.triggeredKeys };

      const nextNoticeKeys: Record<string, string> = {};
      for (const [key, recordedDate] of Object.entries(current.triggeredNoticeKeys)) {
        const recNum = dayNumber(recordedDate);
        if (todayNum === undefined || recNum === undefined || todayNum - recNum <= NOTICE_DEDUPE_RETENTION_DAYS) {
          nextNoticeKeys[key] = recordedDate;
        }
      }

      const newHits: AlertHit[] = [];
      for (const hit of hits) {
        if (hit.kind === 'notice') {
          if (Object.hasOwn(nextNoticeKeys, hit.dedupeKey)) continue;
          nextNoticeKeys[hit.dedupeKey] = today;
          nextTriggeredKeys[hit.dedupeKey] = {
            triggeredAt: nowIso,
            code: hit.code,
            name: hit.name,
            title: hit.title,
            kind: hit.kind,
          };
          newHits.push(hit);
          continue;
        }
        if (Object.hasOwn(nextTriggeredKeys, hit.dedupeKey)) continue;
        const record: AlertTriggeredRecord = {
          triggeredAt: nowIso,
          code: hit.code,
          name: hit.name,
          title: hit.title,
          kind: hit.kind,
        };
        nextTriggeredKeys[hit.dedupeKey] = record;
        for (const suppressKey of hit.alsoSuppressKeys ?? []) {
          if (!Object.hasOwn(nextTriggeredKeys, suppressKey)) {
            nextTriggeredKeys[suppressKey] = record;
          }
        }
        newHits.push(hit);
      }

      const nextLastNoticeCheckAt = noticeChecked ? now : current.lastNoticeCheckAt;
      const hasFreshSpotSnapshots = !holidayUnchanged && spotSnapshots && Object.keys(spotSnapshots).length > 0;
      const nextLastSpotSnapshots = hasFreshSpotSnapshots ? spotSnapshots : current.lastSpotSnapshots;
      const nextLastSpotDate = hasFreshSpotSnapshots
        ? today
        : current.lastSpotDate ?? (current.lastSpotSnapshots && /^\d{4}-\d{2}-\d{2}$/.test(current.date) ? current.date : undefined);

      const nextState: AlertStateData = {
        date: today,
        triggeredKeys: nextTriggeredKeys,
        triggeredNoticeKeys: nextNoticeKeys,
        ...(nextLastNoticeCheckAt !== undefined ? { lastNoticeCheckAt: nextLastNoticeCheckAt } : {}),
        ...(nextLastSpotDate ? { lastSpotDate: nextLastSpotDate } : {}),
        ...(nextLastSpotSnapshots !== undefined ? { lastSpotSnapshots: nextLastSpotSnapshots } : {}),
      };

      const todayTriggeredCount = dedupeTriggeredRecords(nextTriggeredKeys).length;

      return {
        next: nextState,
        result: { newHits, todayTriggeredCount },
      };
    });
  }
}
