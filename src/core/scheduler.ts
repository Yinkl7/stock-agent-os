import type { ScheduleItem, ScheduleRunStatus, ScheduleStore } from './schedule-store.js';
import { nextRunAt } from './schedule-time.js';

export interface ScheduleExecutionResult {
  status: ScheduleRunStatus;
  summary?: string;
}

export interface ScheduleRunnerOptions {
  now?: () => Date;
  maxSleepMs?: number;
}

export class ScheduleRunner {
  private started = false;
  private timer?: ReturnType<typeof setTimeout>;
  private lifecycleQueue = Promise.resolve();
  private readonly nextFire = new Map<string, number>();
  private readonly running = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly now: () => Date;
  private readonly maxSleepMs: number;

  constructor(
    private readonly store: ScheduleStore,
    private readonly execute: (item: ScheduleItem) => Promise<ScheduleExecutionResult>,
    options: ScheduleRunnerOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.maxSleepMs = options.maxSleepMs ?? 30_000;
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycleQueue.then(operation, operation);
    this.lifecycleQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  async start(): Promise<void> {
    this.started = true;
    await this.reload();
  }

  reload(): Promise<void> {
    return this.serialized(async () => {
      if (!this.started) return;
      const current = this.now();
      const items = await this.store.list();
      if (!this.started) return;
      this.nextFire.clear();
      for (const item of items) {
        if (!item.enabled) continue;
        const next = nextRunAt(item.crons, item.timezone, current);
        if (next) this.nextFire.set(item.id, next.getTime());
      }
      this.armTimer();
    });
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.nextFire.clear();
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled([...this.inFlight]);
  }

  tick(): Promise<void> {
    return this.serialized(async () => {
      if (!this.started) return;
      const current = this.now();
      const currentMs = current.getTime();
      let items: ScheduleItem[];
      try {
        items = await this.store.list();
      } catch (error) {
        console.error(`[定时任务] 读取配置失败: ${error instanceof Error ? error.message : '未知错误'}`);
        this.armTimer(this.maxSleepMs);
        return;
      }
      if (!this.started) return;

      for (const item of items) {
        if (!item.enabled) {
          this.nextFire.delete(item.id);
          continue;
        }
        const dueAt = this.nextFire.get(item.id);
        if (dueAt === undefined) {
          const next = nextRunAt(item.crons, item.timezone, current);
          if (next) this.nextFire.set(item.id, next.getTime());
          continue;
        }
        if (dueAt <= currentMs) {
          const next = nextRunAt(item.crons, item.timezone, current);
          if (next) this.nextFire.set(item.id, next.getTime());
          else this.nextFire.delete(item.id);
          void this.launch(item);
        }
      }

      this.armTimer();
    });
  }

  async runNow(id: string): Promise<{ status: 'started' | 'running' | 'missing'; item?: ScheduleItem }> {
    const item = await this.store.get(id);
    if (!item) return { status: 'missing' };
    if (this.running.has(item.id)) return { status: 'running', item };
    void this.launch(item);
    return { status: 'started', item };
  }

  private armTimer(minDelayMs = 0): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.started) return;
    let delay: number;
    if (minDelayMs > 0) {
      delay = Math.min(minDelayMs, this.maxSleepMs);
    } else {
      if (this.nextFire.size === 0) return;
      const earliest = Math.min(...this.nextFire.values());
      delay = Math.max(0, Math.min(earliest - this.now().getTime(), this.maxSleepMs));
    }
    this.timer = setTimeout(() => {
      void this.tick();
    }, delay);
    this.timer.unref();
  }

  private launch(item: ScheduleItem): Promise<void> {
    if (this.running.has(item.id)) {
      console.warn(`[定时任务] 任务 ${item.id} (${item.name}) 上一次仍在执行，跳过本次触发`);
      return this.store.recordRun(item.id, 'skipped', this.now(), '上次任务仍在执行，已跳过').catch(() => {});
    }

    this.running.add(item.id);
    const run = (async () => {
      let result: ScheduleExecutionResult;
      try {
        result = await this.execute(item);
      } catch (error) {
        console.error(`[定时任务] 执行异常 id=${item.id}: ${error instanceof Error ? error.message : '未知错误'}`);
        result = { status: 'failed', summary: '执行异常' };
      } finally {
        this.running.delete(item.id);
      }
      await this.store.recordRun(item.id, result.status, this.now(), result.summary).catch(error => {
        console.error(`[定时任务] 记录执行状态失败 id=${item.id}: ${error instanceof Error ? error.message : '未知错误'}`);
      });
    })().finally(() => {
      this.inFlight.delete(run);
    });

    this.inFlight.add(run);
    return run;
  }
}
