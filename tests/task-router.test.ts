import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StockDataClient } from '../src/core/market/types.js';
import type { ScheduleItem } from '../src/core/schedule/store.js';
import {
  crossBotCommandRedirect,
  resolveScheduledTaskInput,
  resolveTaskRoute,
  taskPresentation,
  type RunnableTask,
} from '../src/core/task-router.js';

const mockStockData: StockDataClient = {
  async query() {
    return [];
  },
  async listStocks() {
    return [
      { code: '600519', name: '贵州茅台' },
      { code: '002277', name: '友阿股份' },
      { code: '600000', name: '浦发银行' },
      { code: '600036', name: '招商银行' },
    ];
  },
};

test('crossBotCommandRedirect enforces single-bot ownership for review, us-report, and analysis commands', () => {
  assert.equal(crossBotCommandRedirect('stock-assistant', '/复盘'), undefined);
  assert.ok(crossBotCommandRedirect('news-assistant', '/复盘')?.includes('股票助手'));
  assert.ok(crossBotCommandRedirect('ceo-assistant', '/复盘')?.includes('股票助手'));

  assert.equal(crossBotCommandRedirect('news-assistant', '/美股日报'), undefined);
  assert.ok(crossBotCommandRedirect('stock-assistant', '/美股日报')?.includes('资讯助手'));
  assert.ok(crossBotCommandRedirect('ceo-assistant', '/美股日报')?.includes('资讯助手'));

  assert.equal(crossBotCommandRedirect('stock-assistant', '/分析 600519'), undefined);
  assert.equal(crossBotCommandRedirect('stock-assistant', '/分析002277'), undefined);
  assert.ok(crossBotCommandRedirect('news-assistant', '/分析 600519')?.includes('股票助手'));
  assert.ok(crossBotCommandRedirect('ceo-assistant', '/深度分析 贵州茅台')?.includes('股票助手'));
});

test('resolveScheduledTaskInput maps all four schedule task types accurately', () => {
  const base: Omit<ScheduleItem, 'taskType' | 'prompt'> = {
    id: 'abc123',
    name: '测试任务',
    botId: 'news-assistant',
    enabled: true,
    timezone: 'Asia/Shanghai',
    expression: '每天 20:00',
    crons: ['0 20 * * *'],
    createdAt: '2026-12-28T00:00:00.000Z',
    target: { type: 'open_id', id: 'ou_owner' },
  };

  assert.deepEqual(resolveScheduledTaskInput({ ...base, taskType: 'list_announcements' }), {
    goal: '查清单里的公告',
    forceKind: 'list_announcements',
  });
  assert.deepEqual(resolveScheduledTaskInput({ ...base, botId: 'stock-assistant', taskType: 'watchlist_review' }), {
    goal: '盘后复盘',
    forceKind: 'watchlist_review',
  });
  assert.deepEqual(resolveScheduledTaskInput({ ...base, taskType: 'us_daily_report' }), {
    goal: '美股日报',
    forceKind: 'us_daily_report',
  });
  assert.deepEqual(resolveScheduledTaskInput({ ...base, taskType: 'prompt', prompt: '检索 NVDA 新闻' }), {
    goal: '检索 NVDA 新闻',
  });
});

test('resolveTaskRoute handles precedence, owner checks, and natural-language stock analysis fallback cleanly', async () => {
  // Precedence & permissions on news-assistant
  assert.deepEqual(
    await resolveTaskRoute({
      botId: 'news-assistant',
      goal: '/美股日报',
      requesterOpenId: 'ou_owner',
      botOwnerOpenId: 'ou_owner',
      enforceOwner: true,
      stockData: mockStockData,
    }),
    { kind: 'us_daily_report' },
  );

  const nonOwnerUs = await resolveTaskRoute({
    botId: 'news-assistant',
    goal: '/美股日报',
    requesterOpenId: 'ou_other',
    botOwnerOpenId: 'ou_owner',
    enforceOwner: true,
    stockData: mockStockData,
  });
  assert.equal(nonOwnerUs.kind, 'rejected');

  assert.deepEqual(
    await resolveTaskRoute({
      botId: 'news-assistant',
      goal: '查 600519 2025 年报净利润',
      requesterOpenId: 'ou_other',
      botOwnerOpenId: 'ou_owner',
      enforceOwner: true,
      stockData: mockStockData,
    }),
    { kind: 'stock_lookup' },
  );

  const directNotice = await resolveTaskRoute({
    botId: 'news-assistant',
    goal: '查 600519 最近公告',
    requesterOpenId: 'ou_other',
    botOwnerOpenId: 'ou_owner',
    enforceOwner: true,
    stockData: mockStockData,
  });
  assert.equal(directNotice.kind, 'direct_notice');

  const rejectedListNotice = await resolveTaskRoute({
    botId: 'news-assistant',
    goal: '查清单里的公告',
    requesterOpenId: 'ou_other',
    botOwnerOpenId: 'ou_owner',
    enforceOwner: true,
    stockData: mockStockData,
  });
  assert.equal(rejectedListNotice.kind, 'rejected');

  // Scheduled task bypasses enforceOwner when owner checks disabled
  assert.deepEqual(
    await resolveTaskRoute({
      botId: 'news-assistant',
      goal: '查清单里的公告',
      requesterOpenId: 'ou_owner',
      botOwnerOpenId: 'ou_owner',
      enforceOwner: false,
      forceKind: 'list_announcements',
      stockData: mockStockData,
    }),
    { kind: 'list_notice' },
  );

  const invalidNoticeHint = await resolveTaskRoute({
    botId: 'news-assistant',
    goal: '查今天最新的公告',
    requesterOpenId: 'ou_owner',
    botOwnerOpenId: undefined,
    enforceOwner: true,
    stockData: mockStockData,
  });
  assert.deepEqual(invalidNoticeHint, {
    kind: 'rejected',
    message: '请提供股票代码或名称后再查询公告。',
    summary: '请提供股票代码或名称后再查询公告。',
  });

  const invalidNoticeRange = await resolveTaskRoute({
    botId: 'news-assistant',
    goal: '查 600519 最近 0 条公告',
    requesterOpenId: 'ou_owner',
    botOwnerOpenId: undefined,
    enforceOwner: true,
    stockData: mockStockData,
  });
  assert.deepEqual(invalidNoticeRange, {
    kind: 'rejected',
    message: '请检查公告日期或条数。',
    summary: '请检查公告日期或条数。',
  });

  // stock-assistant routing: review vs stock_analysis vs dispatch
  assert.deepEqual(
    await resolveTaskRoute({
      botId: 'stock-assistant',
      goal: '盘后复盘',
      requesterOpenId: 'ou_owner',
      botOwnerOpenId: 'ou_owner',
      enforceOwner: true,
      stockData: mockStockData,
    }),
    { kind: 'watchlist_review' },
  );

  const naturalResolved = await resolveTaskRoute({
    botId: 'stock-assistant',
    goal: '友阿股份怎么样',
    requesterOpenId: 'ou_other',
    botOwnerOpenId: 'ou_owner',
    enforceOwner: true,
    stockData: mockStockData,
  });
  assert.deepEqual(naturalResolved, {
    kind: 'stock_analysis',
    preResolvedStock: { code: '002277', name: '友阿股份' },
  });

  const macroQuestion = await resolveTaskRoute({
    botId: 'stock-assistant',
    goal: '分析一下今天成交额突破 100000 万的原因',
    requesterOpenId: 'ou_owner',
    botOwnerOpenId: 'ou_owner',
    enforceOwner: true,
    stockData: mockStockData,
  });
  assert.deepEqual(macroQuestion, { kind: 'dispatch' });

  // Directory unavailable fallback: valid A-share code routes to stock_analysis, arbitrary 6 digits stay dispatch
  const noDirClient: StockDataClient = {
    async query() {
      return [];
    },
    async listStocks() {
      throw new Error('offline');
    },
  };
  assert.deepEqual(
    await resolveTaskRoute({
      botId: 'stock-assistant',
      goal: '分析一下 002277',
      requesterOpenId: 'ou_owner',
      botOwnerOpenId: 'ou_owner',
      enforceOwner: true,
      stockData: noDirClient,
    }),
    { kind: 'stock_analysis', preResolvedStock: undefined },
  );
  assert.deepEqual(
    await resolveTaskRoute({
      botId: 'stock-assistant',
      goal: '分析一下 100000 万成交额',
      requesterOpenId: 'ou_owner',
      botOwnerOpenId: 'ou_owner',
      enforceOwner: true,
      stockData: noDirClient,
    }),
    { kind: 'dispatch' },
  );
});

test('taskPresentation returns expected card flags for every RunnableTask kind', () => {
  const tasks: RunnableTask[] = [
    { kind: 'stock_lookup' },
    { kind: 'watchlist_review' },
    { kind: 'us_daily_report' },
    { kind: 'stock_analysis' },
    { kind: 'direct_notice', query: { kind: 'notices', targets: ['600519'], limit: 10 } },
    { kind: 'list_notice' },
    { kind: 'dispatch' },
  ];
  const byKind = new Map(tasks.map(task => [task.kind, taskPresentation(task, false)]));
  assert.equal(byKind.get('stock_lookup')?.allowCard, false);
  assert.equal(byKind.get('stock_analysis')?.fallbackOnCardError, true);
  assert.equal(byKind.get('dispatch')?.sendTextAckWhenNoCard, true);
  assert.equal(taskPresentation({ kind: 'dispatch' }, true).fallbackOnCardError, true);
});
