import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { parseScheduleExpression, type ScheduleTimezone } from './schedule-time.js';

export const MAX_SCHEDULES = 30;

export type ScheduleTaskType = 'list_announcements' | 'prompt';
export type ScheduleRunStatus = 'success' | 'failed' | 'cancelled' | 'skipped';

const scheduleTargetSchema = z.strictObject({
  type: z.enum(['chat_id', 'open_id']),
  id: z.string().trim().min(1),
});
export type ScheduleTarget = z.infer<typeof scheduleTargetSchema>;

const scheduleItemSchema = z.strictObject({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean(),
  timezone: z.enum(['Asia/Shanghai', 'America/New_York']),
  expression: z.string().trim().min(1).max(120),
  crons: z.array(z.string().trim().min(1)).min(1).max(24),
  taskType: z.enum(['list_announcements', 'prompt']),
  botId: z.string().trim().min(1),
  prompt: z.string().trim().min(1).max(4000).optional(),
  target: scheduleTargetSchema,
  createdAt: z.string().min(1),
  lastRunAt: z.string().min(1).optional(),
  lastStatus: z.enum(['success', 'failed', 'cancelled', 'skipped']).optional(),
  lastSummary: z.string().max(200).optional(),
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

export class ScheduleStore {
  private queue = Promise.resolve();

  constructor(private readonly filePath: string) {}

  private async serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async readIfExists(): Promise<ScheduleItem[]> {
    let text: string;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
        return [];
      }
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error('定时任务配置文件格式无效');
    }
    const parsed = scheduleListSchema.safeParse(value);
    if (!parsed.success || new Set(parsed.data.map(item => item.id)).size !== parsed.data.length) {
      throw new Error('定时任务配置文件格式无效');
    }
    return parsed.data;
  }

  private async write(items: ScheduleItem[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmpPath, JSON.stringify(items, null, 2) + '\n', 'utf8');
      await rename(tmpPath, this.filePath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  list(): Promise<ScheduleItem[]> {
    return this.serialized(() => this.readIfExists());
  }

  get(id: string): Promise<ScheduleItem | undefined> {
    return this.serialized(async () => {
      const items = await this.readIfExists();
      return items.find(item => item.id === id.trim());
    });
  }

  add(input: NewScheduleInput): Promise<ScheduleItem> {
    return this.serialized(async () => {
      const items = await this.readIfExists();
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
      await this.write([...items, item]);
      return item;
    });
  }

  remove(id: string): Promise<ScheduleItem | undefined> {
    return this.serialized(async () => {
      const items = await this.readIfExists();
      const index = items.findIndex(item => item.id === id.trim());
      if (index < 0) return undefined;
      const [removed] = items.splice(index, 1);
      await this.write(items);
      return removed;
    });
  }

  setEnabled(id: string, enabled: boolean): Promise<ScheduleItem | undefined> {
    return this.serialized(async () => {
      const items = await this.readIfExists();
      const index = items.findIndex(item => item.id === id.trim());
      if (index < 0) return undefined;
      const updated = { ...items[index]!, enabled };
      items[index] = updated;
      await this.write(items);
      return updated;
    });
  }

  toggle(id: string): Promise<ScheduleItem | undefined> {
    return this.serialized(async () => {
      const items = await this.readIfExists();
      const index = items.findIndex(item => item.id === id.trim());
      if (index < 0) return undefined;
      const updated = { ...items[index]!, enabled: !items[index]!.enabled };
      items[index] = updated;
      await this.write(items);
      return updated;
    });
  }

  recordRun(id: string, status: ScheduleRunStatus, ranAt: Date, summary?: string): Promise<void> {
    return this.serialized(async () => {
      const items = await this.readIfExists();
      const index = items.findIndex(item => item.id === id.trim());
      if (index < 0) return;
      const { lastSummary: _prev, ...rest } = items[index]!;
      const trimmedSummary = summary ? summary.trim().slice(0, 200) : undefined;
      items[index] = {
        ...rest,
        lastRunAt: ranAt.toISOString(),
        lastStatus: status,
        ...(trimmedSummary ? { lastSummary: trimmedSummary } : {}),
      };
      await this.write(items);
    });
  }
}
