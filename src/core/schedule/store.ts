import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { TaskExecutionStatus } from '../protocol.js';
import { JsonStore } from '../storage/json-store.js';
import { parseScheduleExpression, type ScheduleTimezone } from './time.js';

export const MAX_SCHEDULES = 30;
export const MAX_RECENT_RUNS = 10;
export type ScheduleTaskType = 'list_announcements' | 'watchlist_review' | 'us_daily_report' | 'watchlist_alert' | 'prompt';
export type ScheduleRunStatus = TaskExecutionStatus;

const scheduleTargetSchema = z.strictObject({
  type: z.enum(['chat_id', 'open_id']),
  id: z.string().trim().min(1),
});
export type ScheduleTarget = z.infer<typeof scheduleTargetSchema>;

const scheduleRunRecordSchema = z.strictObject({
  ranAt: z.string().min(1),
  status: z.enum(['success', 'failed', 'cancelled', 'skipped']),
  summary: z.string().max(200).optional(),
});
export type ScheduleRunRecord = z.infer<typeof scheduleRunRecordSchema>;

const scheduleItemSchema = z.strictObject({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean(),
  timezone: z.enum(['Asia/Shanghai', 'America/New_York']),
  expression: z.string().trim().min(1).max(120),
  crons: z.array(z.string().trim().min(1)).min(1).max(24),
  taskType: z.enum(['list_announcements', 'watchlist_review', 'us_daily_report', 'watchlist_alert', 'prompt']),
  botId: z.string().trim().min(1),
  prompt: z.string().trim().min(1).max(4000).optional(),
  target: scheduleTargetSchema,
  createdAt: z.string().min(1),
  lastRunAt: z.string().min(1).optional(),
  lastStatus: z.enum(['success', 'failed', 'cancelled', 'skipped']).optional(),
  lastSummary: z.string().max(200).optional(),
  recentRuns: z.array(scheduleRunRecordSchema).max(MAX_RECENT_RUNS).optional(),
}).superRefine((item, ctx) => {
  if (item.taskType === 'prompt' && !item.prompt) {
    ctx.addIssue({ code: 'custom', message: '自定义指令任务必须包含 prompt' });
  }
  for (const cron of item.crons) {
    try {
      parseScheduleExpression(cron);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : 'Cron 无效' });
    }
  }
});

const scheduleListSchema = z.array(scheduleItemSchema);

export type ScheduleItem = z.infer<typeof scheduleItemSchema>;

export interface NewScheduleInput {
  name: string;
  enabled?: boolean;
  timezone: ScheduleTimezone;
  expression: string;
  crons: string[];
  taskType: ScheduleTaskType;
  botId: string;
  prompt?: string;
  target: ScheduleTarget;
}

export interface ScheduleUpdatePatch {
  name?: string;
  timezone?: ScheduleTimezone;
  expression?: string;
  crons?: string[];
  taskType?: ScheduleTaskType;
  botId?: string;
  prompt?: string;
  target?: ScheduleTarget;
}

export class ScheduleStore {
  private readonly store: JsonStore<ScheduleItem[]>;

  constructor(filePath: string) {
    this.store = new JsonStore<ScheduleItem[]>({
      filePath,
      createIfMissing: false,
      emptyValue: [],
      invalidFormatMessage: '定时任务配置文件格式无效',
      parse(value) {
        const parsed = scheduleListSchema.parse(value);
        if (new Set(parsed.map(item => item.id)).size !== parsed.length) {
          throw new Error('duplicate schedule id');
        }
        return parsed;
      },
    });
  }

  list(): Promise<ScheduleItem[]> {
    return this.store.read();
  }

  async get(id: string): Promise<ScheduleItem | undefined> {
    const items = await this.store.read();
    return items.find(item => item.id === id.trim());
  }

  add(input: NewScheduleInput): Promise<ScheduleItem> {
    return this.store.update(items => {
      if (items.length >= MAX_SCHEDULES) {
        throw new Error(`定时任务数量已达上限（${MAX_SCHEDULES} 个），请先删除不需要的任务。`);
      }
      const existingIds = new Set(items.map(item => item.id));
      let id = randomUUID().slice(0, 6);
      while (existingIds.has(id)) id = randomUUID().slice(0, 6);
      const item = scheduleItemSchema.parse({
        id,
        name: input.name.trim(),
        enabled: input.enabled ?? true,
        timezone: input.timezone,
        expression: input.expression,
        crons: input.crons,
        taskType: input.taskType,
        botId: input.botId,
        ...(input.prompt ? { prompt: input.prompt.trim() } : {}),
        target: input.target,
        createdAt: new Date().toISOString(),
      });
      return { next: [...items, item], result: item };
    });
  }

  remove(id: string): Promise<ScheduleItem | undefined> {
    return this.store.update(items => {
      const index = items.findIndex(item => item.id === id.trim());
      if (index < 0) return { result: undefined };
      const next = items.slice();
      const [removed] = next.splice(index, 1);
      return { next, result: removed };
    });
  }

  setEnabled(id: string, enabled: boolean): Promise<ScheduleItem | undefined> {
    return this.store.update(items => {
      const index = items.findIndex(item => item.id === id.trim());
      if (index < 0) return { result: undefined };
      const next = items.slice();
      const updated = { ...items[index]!, enabled };
      next[index] = updated;
      return { next, result: updated };
    });
  }

  toggle(id: string): Promise<ScheduleItem | undefined> {
    return this.store.update(items => {
      const index = items.findIndex(item => item.id === id.trim());
      if (index < 0) return { result: undefined };
      const next = items.slice();
      const updated = { ...items[index]!, enabled: !items[index]!.enabled };
      next[index] = updated;
      return { next, result: updated };
    });
  }

  recordRun(id: string, status: ScheduleRunStatus, ranAt: Date, summary?: string): Promise<void> {
    return this.store.update(items => {
      const index = items.findIndex(item => item.id === id.trim());
      if (index < 0) return { result: undefined };
      const { lastSummary: _prev, ...rest } = items[index]!;
      const trimmedSummary = summary ? summary.trim().slice(0, 200) : undefined;
      const ranAtIso = ranAt.toISOString();
      const newRecord: ScheduleRunRecord = {
        ranAt: ranAtIso,
        status,
        ...(trimmedSummary ? { summary: trimmedSummary } : {}),
      };
      const recentRuns = [newRecord, ...(rest.recentRuns ?? [])].slice(0, MAX_RECENT_RUNS);
      const next = items.slice();
      next[index] = {
        ...rest,
        lastRunAt: ranAtIso,
        lastStatus: status,
        ...(trimmedSummary ? { lastSummary: trimmedSummary } : {}),
        recentRuns,
      };
      return { next, result: undefined };
    });
  }

  update(id: string, patch: ScheduleUpdatePatch): Promise<ScheduleItem | undefined> {
    return this.store.update(items => {
      const index = items.findIndex(item => item.id === id.trim());
      if (index < 0) return { result: undefined };
      const current = items[index]!;
      const nextTaskType = patch.taskType ?? current.taskType;
      const nextPrompt = nextTaskType === 'prompt'
        ? (patch.prompt ?? current.prompt)?.trim()
        : undefined;
      const { prompt: _oldPrompt, ...base } = current;
      const updated = scheduleItemSchema.parse({
        ...base,
        name: (patch.name ?? current.name).trim(),
        timezone: patch.timezone ?? current.timezone,
        expression: patch.expression ?? current.expression,
        crons: patch.crons ?? current.crons,
        taskType: nextTaskType,
        botId: patch.botId ?? current.botId,
        target: patch.target ?? current.target,
        ...(nextPrompt ? { prompt: nextPrompt } : {}),
      });
      const next = items.slice();
      next[index] = updated;
      return { next, result: updated };
    });
  }
}
