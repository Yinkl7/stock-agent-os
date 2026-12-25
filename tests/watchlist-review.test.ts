import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildInvocation } from '../src/cli/runner.js';
import { parseConfig } from '../src/app/config.js';
import { AkDailyFlowCache, parseChineseAmount, parsePercentValue, parseThsFlowRow } from '../src/core/market/aktools-flows.js';
import { AkError, type AkQuery, type AkResult, type DailyStockFlow, type RawRow, type StockDataClient } from '../src/core/market/types.js';
import type { Action } from '../src/core/protocol.js';
import {
  buildReviewPrompt,
  buildStockReview,
  extractQuoteBars,
  isSameTradingDay,
  isWatchlistReviewRequest,
  renderWatchlistReviewData,
  summarizeWatchlistReview,
  type QuoteBar,
  type WatchlistStockReview,
} from '../src/core/review/index.js';
import { parseScheduleAddCommand } from '../src/core/schedule/commands.js';
import { ScheduleStore } from '../src/core/schedule/store.js';
import { StockListStore } from '../src/core/stocks/store.js';
import { Team, type RunAi, type TaskCardPorts } from '../src/core/team.js';
import type { CardJson } from '../src/im/card.js';
import type { ReceiveIdType } from '../src/im/feishu.js';

function makeBars(count: number, startClose = 100, startDateMs = Date.parse('2026-12-24T00:00:00Z')): QuoteBar[] {
  const bars: QuoteBar[] = [];
  for (let i = 0; i < count; i++) {
    const date = new Date(startDateMs - i * 86_400_000).toISOString().slice(0, 10);
    const close = startClose - i * 0.5;
    bars.push({
      date,
      open: close - 0.5,
      high: close + 1,
      low: close - 1,
      close,
      volume: 10_000,
      amount: 100_000_000,
      turnoverRate: 1.5,
    });
  }
  return bars;
}

function makeQuoteResult(code: string, bars: QuoteBar[]): AkResult {
  return {
    target: code,
    code,
    fetchedAt: '2026-12-25T07:00:00.000Z',
    sources: ['stock_zh_a_hist_tx'],
    status: 'success',
    rows: bars.map(bar => ({
      股票代码: code,
      日期: bar.date,
      开盘: bar.open ?? bar.close,
      最高: bar.high,
      最低: bar.low,
      收盘: bar.close,
      成交量: bar.volume ?? 1000,
      成交额: bar.amount,
      换手率: bar.turnoverRate,
    })),
  };
}

test('THS fund flow parsers handle unpadded codes, Chinese units, and malformed values', () => {
  assert.equal(parseChineseAmount('7.78亿'), 778_000_000);
  assert.equal(parseChineseAmount('-1040.64万'), -10_406_400);
  assert.equal(parseChineseAmount('5,402.87万'), 54_028_700);
  assert.equal(parseChineseAmount('1234.5元'), 1234.5);
  assert.equal(parseChineseAmount('--'), undefined);
  assert.equal(parseChineseAmount(undefined), undefined);

  assert.equal(parsePercentValue('2.36%'), 2.36);
  assert.equal(parsePercentValue('-20.83%'), -20.83);
  assert.equal(parsePercentValue(1.5), 1.5);
  assert.equal(parsePercentValue('--'), undefined);

  const padded = parseThsFlowRow({
    序号: 811,
    股票代码: 1,
    股票简称: '平安银行',
    最新价: 12.05,
    涨跌幅: '-0.08%',
    换手率: '0.41%',
    流入资金: '4.86亿',
    流出资金: '4.74亿',
    净额: '1210.07万',
    成交额: '9.60亿',
  });
  assert.deepEqual(padded, {
    code: '000001',
    name: '平安银行',
    price: 12.05,
    changePct: -0.08,
    turnoverRate: 0.41,
    inflowYuan: 486_000_000,
    outflowYuan: 474_000_000,
    netFlowYuan: 12_100_700,
    amountYuan: 960_000_000,
  });

  const byd = parseThsFlowRow({
    股票代码: 2594,
    股票简称: '比亚迪',
    最新价: 74.7,
    涨跌幅: '0.62%',
    换手率: '0.56%',
    流入资金: '7.44亿',
    流出资金: '6.90亿',
    净额: '5402.87万',
    成交额: '14.49亿',
  });
  assert.equal(byd?.code, '002594');

  assert.equal(parseThsFlowRow({ 股票代码: 'bad', 股票简称: '测试', 最新价: 10 }), undefined);
  assert.equal(parseThsFlowRow({ 股票代码: 600519, 股票简称: '贵州茅台', 最新价: 0, 涨跌幅: '0%' }), undefined);
});

test('buildStockReview deduplicates same-day & weekend overlap, computes metrics, flags, and fallbacks', () => {
  const ths: DailyStockFlow = {
    code: '600519',
    name: '贵州茅台',
    price: 110,
    changePct: 6.2,
    turnoverRate: 2.1,
    inflowYuan: 200_000_000,
    outflowYuan: 50_000_000,
    netFlowYuan: 150_000_000,
    amountYuan: 300_000_000,
  };

  // Case 1: T-1 bars (no overlap with today='2026-12-25', price differs)
  const tMinus1Bars = makeBars(22, 103, Date.parse('2026-12-24T00:00:00Z'));
  const review1 = buildStockReview({ code: '600519', name: '贵州茅台' }, ths, tMinus1Bars, '2026-12-25');
  assert.equal(review1.source, 'ths_flow');
  assert.equal(review1.dataDate, '2026-12-25');
  assert.equal(review1.volumeRatio5d, 3);
  assert.equal(review1.position20d, 'high');
  assert.ok(review1.change5dPct !== undefined);
  assert.ok(review1.change20dPct !== undefined);
  assert.ok(review1.flags.includes('大涨'));
  assert.ok(review1.flags.includes('明显放量(3.00倍)'));
  assert.ok(review1.flags.includes('近20日新高'));
  assert.ok(review1.flags.includes('资金大幅净流入'));

  // Case 2: Weekend overlap (today is Sunday 2026-12-27, THS and hist_tx both end at Friday 2026-12-25)
  const weekendBars: QuoteBar[] = [
    { date: '2026-12-25', high: 111, low: 105, close: 110, amount: 301_000_000, turnoverRate: 2.1 },
    ...makeBars(22, 103, Date.parse('2026-12-24T00:00:00Z')),
  ];
  assert.equal(isSameTradingDay(weekendBars[0]!, ths, '2026-12-27'), true);
  const reviewWeekend = buildStockReview({ code: '600519', name: '贵州茅台' }, ths, weekendBars, '2026-12-27');
  assert.equal(reviewWeekend.dataDate, '2026-12-25');
  assert.equal(reviewWeekend.volumeRatio5d, 3); // deduplicated Friday from priorBars!

  // Case 3: Quote fallback (e.g. BSE stock absent from THS)
  const fallbackBars = makeBars(8, 20, Date.parse('2026-12-25T00:00:00Z'));
  const reviewFallback = buildStockReview({ code: '830799', name: '艾融软件' }, undefined, fallbackBars, '2026-12-25');
  assert.equal(reviewFallback.source, 'quote_fallback');
  assert.equal(reviewFallback.price, 20);
  assert.equal(reviewFallback.netFlowYuan, undefined);
  assert.ok(Math.abs((reviewFallback.changePct ?? 0) - ((20 - 19.5) / 19.5) * 100) < 1e-6);

  // Case 4: Both missing
  const unavailable = buildStockReview({ code: '000002', name: '万科A' }, undefined, [], '2026-12-25');
  assert.equal(unavailable.source, 'unavailable');

  // Case 5: Summary & rendering
  const summary = summarizeWatchlistReview([review1, reviewFallback, unavailable], '2026-12-25', true, true);
  assert.equal(summary.total, 3);
  assert.equal(summary.covered, 2);
  assert.equal(summary.upCount, 2);
  assert.equal(summary.downCount, 0);
  const rendered = renderWatchlistReviewData(summary);
  assert.match(rendered, /自选股盘后复盘（2026-12-25）/);
  assert.match(rendered, /贵州茅台/);
  assert.match(rendered, /艾融软件/);
  assert.match(rendered, /暂无行情数据（1 只.*万科A/);
  assert.deepEqual(extractQuoteBars(undefined), []);
});

test('isWatchlistReviewRequest matches review intents and excludes single-stock or announcement queries', () => {
  assert.equal(isWatchlistReviewRequest('/复盘'), true);
  assert.equal(isWatchlistReviewRequest('/盘后复盘'), true);
  assert.equal(isWatchlistReviewRequest('/自选复盘'), true);
  assert.equal(isWatchlistReviewRequest('/复盘 一下'), true);
  assert.equal(isWatchlistReviewRequest('复盘'), true);
  assert.equal(isWatchlistReviewRequest('复盘一下'), true);
  assert.equal(isWatchlistReviewRequest('帮我复盘'), true);
  assert.equal(isWatchlistReviewRequest('做个复盘'), true);
  assert.equal(isWatchlistReviewRequest('我今天想做个盘后复盘分析'), true);
  assert.equal(isWatchlistReviewRequest('帮我做个今日盘后复盘'), true);
  assert.equal(isWatchlistReviewRequest('今天清单里的股票表现怎么样'), true);
  assert.equal(isWatchlistReviewRequest('看看自选股今天资金流向'), true);

  assert.equal(isWatchlistReviewRequest('什么是市净率？'), false);
  assert.equal(isWatchlistReviewRequest('分析 600519 走势'), false);
  assert.equal(isWatchlistReviewRequest('复盘 600519'), false);
  assert.equal(isWatchlistReviewRequest('/复盘 茅台'), false);
  assert.equal(isWatchlistReviewRequest('总结自选股方法论'), false);
  assert.equal(isWatchlistReviewRequest('查清单里的公告'), false);
  assert.equal(isWatchlistReviewRequest('/股票列表'), false);
  assert.equal(isWatchlistReviewRequest('/帮助'), false);
  assert.equal(isWatchlistReviewRequest('/定时添加 工作日 15:30 复盘'), false);
});

test('Claude invocation defaults to user setting-sources across all roles while keeping isolation flags', () => {
  for (const botId of ['ceo-assistant', 'stock-assistant', 'news-assistant']) {
    const inv = buildInvocation('claude', '/tmp/schema.json', botId);
    assert.equal(inv.args[inv.args.indexOf('--setting-sources') + 1], 'user');
    assert.equal(inv.args[inv.args.indexOf('--settings') + 1], '{"disableAllHooks":true}');
    assert.ok(inv.args.includes('--strict-mcp-config'));
    assert.ok(inv.args.includes('--disable-slash-commands'));
  }
});

test('AkDailyFlowCache handles 60s TTL, in-flight deduplication, abort isolation, and invalid-contract rows', async () => {
  let calls = 0;
  let nowMs = 1_000_000;
  let resolveSlow: ((rows: RawRow[]) => void) | undefined;
  const sampleRow: RawRow = {
    股票代码: 600519,
    股票简称: '贵州茅台',
    最新价: 1500,
    涨跌幅: '1.00%',
    换手率: '0.20%',
    流入资金: '2亿',
    流出资金: '1亿',
    净额: '1亿',
    成交额: '3亿',
  };

  const cache = new AkDailyFlowCache(async () => {
    calls++;
    if (calls === 1) {
      return await new Promise<RawRow[]>(resolve => { resolveSlow = resolve; });
    }
    if (calls === 2) {
      return [sampleRow];
    }
    return [{ 股票代码: 'bad', 股票简称: '' }];
  });

  const aborted = new AbortController();
  const p1 = cache.load(8080, 5000, () => new Date(nowMs), new Map(), aborted.signal);
  const p2 = cache.load(8080, 5000, () => new Date(nowMs), new Map());
  aborted.abort();
  await assert.rejects(p1, /AbortError|aborted/);
  resolveSlow?.([sampleRow]);
  const r2 = await p2;
  assert.equal(calls, 1);
  assert.equal(r2[0]?.code, '600519');

  // Within 60s TTL -> cached
  nowMs += 30_000;
  const r3 = await cache.load(8080, 5000, () => new Date(nowMs), new Map());
  assert.equal(calls, 1);
  assert.equal(r3[0]?.code, '600519');

  // Expired TTL -> re-fetches
  nowMs += 60_000;
  const r4 = await cache.load(8080, 5000, () => new Date(nowMs), new Map());
  assert.equal(calls, 2);
  assert.equal(r4[0]?.code, '600519');

  // Different port & all-invalid non-empty rows -> AkError('contract')
  await assert.rejects(
    cache.load(8081, 5000, () => new Date(nowMs), new Map()),
    err => err instanceof AkError && err.reason === 'contract',
  );
});

test('summarizeWatchlistReview isolates stale suspended stocks, escapes *ST names, and balances 50-stock prompts', () => {
  const staleSuspended: WatchlistStockReview = {
    code: '300044',
    name: '*ST赛为',
    source: 'quote_fallback',
    dataDate: '2026-12-10',
    price: 0.38,
    changePct: 9.9,
    turnoverRate: 5.0,
    amountYuan: 100_000_000,
    flags: ['涨停/逼近涨停'],
  };
  const activeUp: WatchlistStockReview = {
    code: '600519',
    name: '贵州茅台',
    source: 'ths_flow',
    dataDate: '2026-12-25',
    price: 1530,
    changePct: 2.0,
    turnoverRate: 0.2,
    amountYuan: 3_000_000_000,
    netFlowYuan: 500_000_000,
    flags: ['资金大幅净流入'],
  };
  const activeDown: WatchlistStockReview = {
    code: '002594',
    name: '比亚迪',
    source: 'ths_flow',
    dataDate: '2026-12-25',
    price: 74,
    changePct: -1.0,
    turnoverRate: 0.6,
    amountYuan: 1_500_000_000,
    netFlowYuan: -100_000_000,
    flags: [],
  };

  const summary = summarizeWatchlistReview([staleSuspended, activeUp, activeDown], '2026-12-25', true, true);
  assert.equal(summary.reportDate, '2026-12-25');
  assert.equal(summary.covered, 2);
  assert.equal(summary.staleItems.length, 1);
  assert.equal(summary.staleItems[0]?.code, '300044');
  assert.equal(summary.upCount, 1);
  assert.equal(summary.downCount, 1);
  assert.equal(summary.topGainers[0]?.code, '600519');
  assert.equal(summary.totalAmountYuan, 4_500_000_000);

  const rendered = renderWatchlistReviewData(summary);
  assert.match(rendered, /自选股盘后复盘（2026-12-25）/);
  assert.match(rendered, /覆盖 2\/3 只/);
  assert.match(rendered, /非当日数据（1 只.*\\\*ST赛为/);

  // 50-stock prompt balanced sampling & clean prompt contract
  const fifty: WatchlistStockReview[] = Array.from({ length: 50 }, (_, idx) => ({
    code: String(600000 + idx).padStart(6, '0'),
    name: `标的${idx}`,
    source: 'ths_flow',
    dataDate: '2026-12-25',
    price: 10 + idx,
    changePct: 10 - idx * 0.4,
    turnoverRate: 1.0,
    amountYuan: 100_000_000,
    netFlowYuan: 1_000_000,
    flags: [],
  }));
  const largeSummary = summarizeWatchlistReview(fifty, '2026-12-25', true, true);
  const prompt = buildReviewPrompt({
    id: 'stock-assistant',
    role: '股票助手',
  }, largeSummary, Date.now());
  assert.doesNotMatch(prompt, /\[S1\]/);
  assert.doesNotMatch(prompt, /sources 中的资料/);
  assert.match(prompt, /"omittedCount":10/);
  assert.match(prompt, /"code":"600000"/); // top gainer included
  assert.match(prompt, /"code":"600049"/); // top loser included
});

test('schedule commands and store support watchlist_review schedules', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-sched-'));
  try {
    const config = parseConfig({
      teamLeader: 'ceo-assistant',
      bots: [
        { id: 'ceo-assistant', role: 'CEO', systemPrompt: 'CEO', defaultCli: 'claude', workspace: '.', appIdEnv: 'A', appSecretEnv: 'B' },
        { id: 'stock-assistant', role: '股票', systemPrompt: '股票', defaultCli: 'claude', workspace: '.', appIdEnv: 'C', appSecretEnv: 'D' },
        { id: 'news-assistant', role: '资讯', systemPrompt: '资讯', defaultCli: 'claude', workspace: '.', appIdEnv: 'E', appSecretEnv: 'F' },
      ],
    }, {
      A: 'cli_0000000000000001', B: 's1',
      C: 'cli_0000000000000002', D: 's2',
      E: 'cli_0000000000000003', F: 's3',
    }, root);
    const bots = new Map(config.bots.map(bot => [bot.id, bot]));
    const msg = { messageId: 'm1', chatId: 'oc_1', text: '', senderOpenId: 'ou_owner' };

    const parsed = parseScheduleAddCommand('工作日 15:30 复盘', 'ceo-assistant', msg, 'ou_owner', bots);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.value.taskType, 'watchlist_review');
      assert.equal(parsed.value.botId, 'stock-assistant');
      assert.equal(parsed.value.name, '盘后复盘');
      assert.deepEqual(parsed.value.crons, ['30 15 * * 1-5']);
    }

    const wrongBot = parseScheduleAddCommand('工作日 15:30 --bot news-assistant 盘后复盘', 'ceo-assistant', msg, 'ou_owner', bots);
    assert.equal(wrongBot.ok, false);
    if (!wrongBot.ok) assert.match(wrongBot.error, /仅支持由 stock-assistant/);

    const store = new ScheduleStore(join(root, 'schedules.json'));
    if (parsed.ok) {
      const saved = await store.add(parsed.value);
      assert.equal(saved.taskType, 'watchlist_review');
      const reloaded = await store.get(saved.id);
      assert.equal(reloaded?.taskType, 'watchlist_review');
      assert.equal(reloaded?.botId, 'stock-assistant');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Team handles stock-assistant watchlist review, fallbacks, owner checks, and scheduled execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-team-'));
  try {
    const config = parseConfig({
      teamLeader: 'ceo-assistant',
      bots: [
        { id: 'ceo-assistant', role: 'CEO', systemPrompt: 'CEO', defaultCli: 'claude', workspace: '.', appIdEnv: 'A', appSecretEnv: 'B' },
        { id: 'stock-assistant', role: '股票', systemPrompt: '股票', defaultCli: 'claude', workspace: '.', appIdEnv: 'C', appSecretEnv: 'D' },
        { id: 'news-assistant', role: '资讯', systemPrompt: '资讯', defaultCli: 'claude', workspace: '.', appIdEnv: 'E', appSecretEnv: 'F' },
      ],
    }, {
      A: 'cli_0000000000000001', B: 's1',
      C: 'cli_0000000000000002', D: 's2',
      E: 'cli_0000000000000003', F: 's3',
      OWNER_OPEN_ID: 'ou_owner',
    }, root);

    const stockStore = new StockListStore(config.stockListPath!);
    await stockStore.addMany([
      { code: '600519', name: '贵州茅台' },
      { code: '002594', name: '比亚迪' },
    ]);

    let flowFail = false;
    let aiShouldFail = false;
    const stockData: StockDataClient = {
      async listDailyFlows() {
        if (flowFail) throw new Error('network error');
        return [
          {
            code: '600519', name: '贵州茅台', price: 1534.76, changePct: 1.85, turnoverRate: 0.25,
            inflowYuan: 1_800_000_000, outflowYuan: 1_000_000_000, netFlowYuan: 800_000_000, amountYuan: 3_000_000_000,
          },
          {
            code: '002594', name: '比亚迪', price: 74.7, changePct: -2.1, turnoverRate: 0.85,
            inflowYuan: 500_000_000, outflowYuan: 700_000_000, netFlowYuan: -200_000_000, amountYuan: 1_400_000_000,
          },
        ];
      },
      async query(query: AkQuery) {
        if (query.kind !== 'quote') return [];
        return query.targets.map(code => makeQuoteResult(code, makeBars(22, code === '600519' ? 1506 : 76.3, Date.parse('2026-12-24T00:00:00Z'))));
      },
    };

    const aiCalls: Array<{ botId: string; prompt: string }> = [];
    const runAi: RunAi = async (bot, prompt) => {
      aiCalls.push({ botId: bot.id, prompt });
      if (aiShouldFail) throw new Error('AI 调用超时');
      const reply: Action = {
        action: 'reply',
        text: '今日自选股整体分化，贵州茅台资金净流入居前，比亚迪温和调整。',
        targetBotId: '',
        instruction: '',
      };
      return reply;
    };

    const replies: Array<{ botId: string; text: string }> = [];
    const sentCards: Array<{ botId: string; card: CardJson; receiveId?: string }> = [];
    const updatedCards: Array<{ botId: string; id: string; card: CardJson }> = [];
    let cardSeq = 0;

    const ports: TaskCardPorts = {
      async replyCard(botId, _messageId, card) {
        const id = `om_card_${++cardSeq}`;
        sentCards.push({ botId, card });
        return id;
      },
      async updateCard(botId, cardMessageId, card) {
        updatedCards.push({ botId, id: cardMessageId, card });
      },
      async sendText(botId, _type: ReceiveIdType, _id, text) {
        replies.push({ botId, text });
      },
      async sendCard(botId, _type: ReceiveIdType, receiveId, card) {
        const id = `om_push_${++cardSeq}`;
        sentCards.push({ botId, receiveId, card });
        return id;
      },
    };

    const team = new Team(config, runAi, async (botId, _msgId, text) => {
      replies.push({ botId, text });
    }, ports, stockData);

    // 0. Empty watchlist hint when list is cleared
    await stockStore.remove('600519');
    await stockStore.remove('002594');
    await team.handle('stock-assistant', { messageId: 'm-empty', chatId: 'oc_group', text: '/复盘', senderOpenId: 'ou_owner' });
    assert.match(JSON.stringify(updatedCards.at(-1)?.card ?? {}), /个人股票清单为空/);
    assert.equal(aiCalls.length, 0);
    await stockStore.addMany([
      { code: '600519', name: '贵州茅台' },
      { code: '002594', name: '比亚迪' },
    ]);

    // 1. Non-owner is rejected without running AI
    await team.handle('stock-assistant', { messageId: 'm-guest', chatId: 'oc_group', text: '/复盘', senderOpenId: 'ou_guest' });
    assert.match(replies.at(-1)?.text ?? '', /尚未配置为股票负责人/);
    assert.equal(aiCalls.length, 0);

    // 1b. Non-stock bot guides user cleanly for /复盘 without calling AI
    await team.handle('ceo-assistant', { messageId: 'm-ceo-review', chatId: 'oc_group', text: '/复盘', senderOpenId: 'ou_owner' });
    assert.match(replies.at(-1)?.text ?? '', /由股票助手负责/);
    assert.equal(aiCalls.length, 0);

    // 2. Owner runs natural short "复盘" -> card updates with data table + AI commentary
    await team.handle('stock-assistant', { messageId: 'm-owner', chatId: 'oc_group', text: '复盘', senderOpenId: 'ou_owner' });
    assert.equal(aiCalls.length, 1);
    assert.equal(aiCalls[0]?.botId, 'stock-assistant');
    const finalCardJson = JSON.stringify(updatedCards.at(-1)?.card ?? {});
    assert.match(finalCardJson, /自选股盘后复盘/);
    assert.match(finalCardJson, /贵州茅台/);
    assert.match(finalCardJson, /股票助手复盘点评/);
    assert.match(finalCardJson, /资金净流入居前/);

    // 3. THS fails + AI fails -> gracefully falls back to quote data and preserves data table
    flowFail = true;
    aiShouldFail = true;
    await team.handle('stock-assistant', { messageId: 'm-fallback', chatId: 'oc_group', text: '帮我做个今日盘后复盘', senderOpenId: 'ou_owner' });
    const fallbackCardJson = JSON.stringify(updatedCards.at(-1)?.card ?? {});
    assert.match(fallbackCardJson, /腾讯日线行情（同花顺资金流已降级/);
    assert.match(fallbackCardJson, /AI 复盘点评暂未生成，以上盘后数据已完整核对/);

    // 4. Scheduled watchlist_review run pushes card cleanly
    flowFail = false;
    aiShouldFail = false;
    await team.handle('ceo-assistant', {
      messageId: 'm-sched-add',
      chatId: 'oc_group',
      text: '/定时添加 工作日 15:30 复盘',
      senderOpenId: 'ou_owner',
    });
    const addedReply = replies.at(-1)?.text ?? '';
    const schedId = addedReply.match(/已创建定时任务 ([a-f0-9]+)：/)?.[1];
    assert.ok(schedId, `Expected schedule ID in reply: ${addedReply}`);

    const scheduleStore = new ScheduleStore(config.schedulePath!);
    const schedItem = await scheduleStore.get(schedId!);
    assert.equal(schedItem?.taskType, 'watchlist_review');
    assert.equal(schedItem?.botId, 'stock-assistant');

    const beforePush = sentCards.length;
    await team.handle('ceo-assistant', {
      messageId: 'm-sched-run',
      chatId: 'oc_group',
      text: `/定时执行 ${schedId}`,
      senderOpenId: 'ou_owner',
    });
    // Wait briefly for the async runNow trigger to complete
    for (let i = 0; i < 40; i++) {
      const latest = await scheduleStore.get(schedId!);
      if (latest?.lastStatus) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const afterRun = await scheduleStore.get(schedId!);
    assert.equal(afterRun?.lastStatus, 'success');
    assert.ok(sentCards.length > beforePush);
    assert.equal(sentCards.at(-1)?.botId, 'stock-assistant');
    assert.equal(sentCards.at(-1)?.receiveId, 'oc_group');
    assert.match(JSON.stringify(updatedCards.at(-1)?.card ?? {}), /自选股盘后复盘/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
