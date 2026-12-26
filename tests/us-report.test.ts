import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildAgyInvocation, createRunner, decodeAgyStructured } from '../src/cli/runner.js';
import { parseConfig } from '../src/app/config.js';
import { AkUsMarketCache, parseSinaDailyQuote, parseSoxQuote } from '../src/core/market/aktools-us.js';
import { AkError, type RawRow, type StockDataClient, type UsDailyQuote, type UsMarketSnapshot } from '../src/core/market/types.js';
import type { CliProfile } from '../src/core/protocol.js';
import { parseScheduleAddCommand } from '../src/core/schedule/commands.js';
import { ScheduleStore } from '../src/core/schedule/store.js';
import { Team, type RunAi, type TaskCardPorts } from '../src/core/team.js';
import {
  ALL_US_TRACKED_SYMBOLS,
  buildSummaryRow,
  buildUsReportData,
  isUsDailyReportCommand,
  isUsDailyReportRequest,
  renderUsFeishuBrief,
  renderUsFullMarkdown,
  US_SECTORS,
  usNewsJsonSchema,
  writeUsDailyArchive,
  type UsNewsEnrichment,
} from '../src/core/us-report/index.js';
import type { CardJson } from '../src/im/card.js';
import type { ReceiveIdType } from '../src/im/feishu.js';

function makeSnapshot(tradingDate = '2026-12-24'): UsMarketSnapshot {
  const quote = (symbol: string, close: number, changePct: number): UsDailyQuote => {
    const prevClose = close / (1 + changePct / 100);
    return { symbol, date: tradingDate, close, prevClose, change: close - prevClose, changePct };
  };
  const indices: Record<string, UsDailyQuote | undefined> = {
    '.DJI': quote('.DJI', 50539.15, 0.86),
    '.INX': quote('.INX', 7430.93, 0.71),
    '.IXIC': quote('.IXIC', 25187.15, 0.63),
  };
  const quotes: Record<string, UsDailyQuote | undefined> = {};
  const sectorChanges: Record<string, number> = {
    XLC: 1.21, XLRE: 1.19, XLF: 1.04, XLV: 0.96, XLE: 0.88,
    XLB: 0.85, XLU: 0.78, XLP: 0.72, XLI: 0.65, XLY: 0.52, XLK: 0.45, SMH: -0.67,
    MSFT: 1.46, NVDA: 0.72, TSLA: -0.13, NOW: 2.79, ASML: -1.70,
  };
  for (const sym of ALL_US_TRACKED_SYMBOLS) {
    if (sym === 'INTC') {
      quotes[sym] = undefined; // Test missing single ticker tolerance
      continue;
    }
    const chg = sectorChanges[sym] ?? 0.5;
    quotes[sym] = quote(sym, 100 + chg, chg);
  }
  return {
    fetchedAt: '2026-12-26T08:00:00.000Z',
    indices,
    sox: quote('SOX', 9743.25, -0.90),
    quotes,
  };
}

function sampleEnrichment(): UsNewsEnrichment {
  return {
    marketStatusNote: '2026-12-25 圣诞节美股休市，以下为 2026-12-24 平安夜提前收盘数据。',
    vixSummary: '14.82（-5.48%），节前波动率回落',
    majorEvents: Array.from({ length: 10 }, (_, idx) => ({
      title: `重点事件 ${idx + 1}`,
      brief: `事件 ${idx + 1} 简述（涉及 $100 关口 | 分隔测试）`,
      detail: `事件 ${idx + 1} 详细事实描述`,
      impact: `对大盘及科技板块产生影响 ${idx + 1}`,
    })),
    techSummary: '软件与网安领涨，半导体硬件小幅回调。',
    stockDrivers: [
      { symbol: 'NVDA', driver: '顶住芯片限制扰动微幅收红' },
      { symbol: 'NOW', driver: '领涨企业云软件板块' },
    ],
    summaryHighlights: '圣诞休市；标普涨0.71%；NOW领涨软件 | 含竖线测试',
    sources: ['Reuters', 'CNBC'],
  };
}

test('parseSinaDailyQuote, parseSoxQuote, and AkUsMarketCache handle parsing, retries, concurrency bounds, cache, and abort', async () => {
  const sina = parseSinaDailyQuote('NVDA', [
    { date: '2026-12-23T00:00:00.000', close: 100, volume: 1000 },
    { date: '2026-12-24T00:00:00.000', close: 102, volume: 2000 },
  ]);
  assert.equal(sina?.symbol, 'NVDA');
  assert.equal(sina?.date, '2026-12-24');
  assert.equal(sina?.close, 102);
  assert.equal(sina?.prevClose, 100);
  assert.ok(Math.abs((sina?.changePct ?? 0) - 2) < 1e-6);

  const sox = parseSoxQuote([
    { 日期: '2026-12-23T00:00:00.000', 最新值: 9831.26, 涨跌幅: 1.75 },
    { 日期: '2026-12-24T00:00:00.000', 最新值: 9743.25, 涨跌幅: -0.90 },
  ]);
  assert.equal(sox?.symbol, 'SOX');
  assert.equal(sox?.close, 9743.25);
  assert.equal(sox?.changePct, -0.90);

  let active = 0;
  let maxConcurrent = 0;
  let nvdaAttempts = 0;
  let calls = 0;
  const cache = new AkUsMarketCache(async (name, params): Promise<RawRow[]> => {
    calls++;
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    try {
      await new Promise(resolve => setTimeout(resolve, 10));
      if (name === 'index_us_daily_sina') {
        return [
          { date: '2026-12-23', close: 100 },
          { date: '2026-12-24', close: 101 },
        ];
      }
      if (name === 'index_us_sox_em') {
        return [{ 日期: '2026-12-24', 最新值: 9743.25, 涨跌幅: -0.90 }];
      }
      if (params.symbol === 'NVDA') {
        nvdaAttempts++;
        if (nvdaAttempts === 1) throw new Error('transient error');
        return [{ date: '2026-12-23', close: 140 }, { date: '2026-12-24', close: 141.4 }];
      }
      if (params.symbol === 'BAD') {
        throw new Error('persistent failure');
      }
      return [{ date: '2026-12-23', close: 50 }, { date: '2026-12-24', close: 51 }];
    } finally {
      active--;
    }
  });

  let nowMs = 10_000;
  const syms = ['NVDA', 'AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META', 'BAD', 'NVDA']; // duplicate NVDA + permanent fail BAD
  const snap1 = await cache.load(syms, 8080, 5000, () => new Date(nowMs), new Map());
  assert.ok(maxConcurrent <= 5, `Expected concurrency <= 5, got ${maxConcurrent}`);
  assert.equal(snap1.indices['.DJI']?.close, 101);
  assert.equal(snap1.sox?.close, 9743.25);
  assert.equal(snap1.quotes.NVDA?.close, 141.4); // succeeded on retry!
  assert.equal(snap1.quotes.BAD, undefined); // tolerated failure without breaking batch
  const callsAfterFirst = calls;

  // Cached hit within 60s even if duplicate symbols reordered
  nowMs += 30_000;
  const snap2 = await cache.load(['BAD', 'NVDA', 'AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META'], 8080, 5000, () => new Date(nowMs), new Map());
  assert.equal(calls, callsAfterFirst);
  assert.equal(snap2.quotes.NVDA?.close, 141.4);

  // Abort rejection
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(cache.load(['NVDA'], 8080, 5000, () => new Date(nowMs + 70_000), new Map(), ac.signal), /AbortError|aborted/);
});

test('US report builder, Markdown renderers, and idempotent archive handle ranking,休市, $, and SUMMARY.md', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'us-archive-'));
  try {
    const snap = makeSnapshot('2026-12-24');
    const data = buildUsReportData(snap, '2026-12-25', '2026-12-25 20:00（周五）');
    assert.equal(data.tradingDate, '2026-12-24');
    assert.equal(data.isMarketClosedToday, true);
    assert.equal(data.sectors.length, 11);
    assert.equal(data.sectors[0]?.spec.symbol, 'XLC');
    assert.equal(data.sectors.at(-1)?.spec.symbol, 'XLK');
    assert.equal(data.coveredCount, data.totalTracked - 1); // INTC missing

    const enrichment = sampleEnrichment();
    const fullMd = renderUsFullMarkdown(data, enrichment);
    assert.match(fullMd, /# 美股每日资讯与板块涨跌报告（2026-12-25）/);
    assert.match(fullMd, /50,539\.15/);
    assert.match(fullMd, /10\. \*\*重点事件 10\*\*/);
    assert.match(fullMd, /\| 1 \| 通信服务 \(Communication Services\) \| `XLC`/);
    assert.match(fullMd, /英特尔 \(Intel\).*暂无数据/);
    assert.match(fullMd, /NVDA.*顶住芯片限制扰动微幅收红/);

    const brief = renderUsFeishuBrief(data, enrichment, join(dir, '2026-12-25.md'));
    assert.match(brief, /\*\*1\. 三大指数（2026-12-24 收盘）\*\*/);
    assert.match(brief, /10\. \*\*重点事件 10\*\*/);
    assert.match(brief, /领涨前三.*通信服务 `XLC`/);
    assert.match(brief, /\$100 关口/);
    assert.doesNotMatch(brief, /\\\$100/);

    const row1 = buildSummaryRow(data, enrichment, '2026-12-25.md');
    assert.ok(!row1.includes('｜ 含竖线测试') ? false : true);
    await writeUsDailyArchive(dir, '2026-12-25', fullMd, row1);

    // Idempotent overwrite for the same date updates in place without appending duplicate line
    const row2 = buildSummaryRow(data, { ...enrichment, summaryHighlights: '更新后的摘要' }, '2026-12-25.md');
    await writeUsDailyArchive(dir, '2026-12-25', `${fullMd}\n<!-- updated -->`, row2);

    const summaryContent = await readFile(join(dir, 'SUMMARY.md'), 'utf8');
    const matches = summaryContent.split('\n').filter(line => line.startsWith('| 2026-12-25 |'));
    assert.equal(matches.length, 1);
    assert.match(matches[0]!, /更新后的摘要/);

    await assert.rejects(writeUsDailyArchive(dir, '../bad', fullMd, row1), /Invalid report date/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('isUsDailyReportRequest and schedule command parse US daily report triggers cleanly', async () => {
  assert.equal(isUsDailyReportCommand('/美股日报'), true);
  assert.equal(isUsDailyReportCommand('/美股简报'), true);
  assert.equal(isUsDailyReportCommand('/美股日报 一下'), true);
  assert.equal(isUsDailyReportCommand('/美股日报 AAPL'), false);

  assert.equal(isUsDailyReportRequest('/美股日报'), true);
  assert.equal(isUsDailyReportRequest('生成今日美股日报'), true);
  assert.equal(isUsDailyReportRequest('美股每日简报'), true);
  assert.equal(isUsDailyReportRequest('美股 000001'), false);
  assert.equal(isUsDailyReportRequest('/定时添加 美东 工作日 20:00 私聊 美股日报'), false);
  assert.equal(isUsDailyReportRequest('什么是市盈率？'), false);

  const root = await mkdtemp(join(tmpdir(), 'us-sched-'));
  try {
    const config = parseConfig({
      teamLeader: 'ceo-assistant',
      bots: [
        { id: 'ceo-assistant', role: 'CEO', systemPrompt: 'CEO', defaultCli: 'claude', workspace: '.', appIdEnv: 'A', appSecretEnv: 'B' },
        { id: 'news-assistant', role: '资讯', systemPrompt: '资讯', defaultCli: 'claude', workspace: '.', appIdEnv: 'E', appSecretEnv: 'F' },
      ],
    }, {
      A: 'cli_0000000000000001', B: 's1',
      E: 'cli_0000000000000003', F: 's3',
      OWNER_OPEN_ID: 'ou_owner',
    }, root);
    const bots = new Map(config.bots.map(bot => [bot.id, bot]));
    const msg = { messageId: 'm1', chatId: 'oc_1', text: '', senderOpenId: 'ou_owner' };

    const parsed = parseScheduleAddCommand('美东 工作日 20:00 私聊 美股日报', 'ceo-assistant', msg, 'ou_owner', bots);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.value.taskType, 'us_daily_report');
      assert.equal(parsed.value.timezone, 'America/New_York');
      assert.equal(parsed.value.botId, 'news-assistant');
      assert.equal(parsed.value.target.type, 'open_id');
      assert.deepEqual(parsed.value.crons, ['0 20 * * 1-5']);
    }

    const wrongBot = parseScheduleAddCommand('美东 工作日 20:00 --bot ceo-assistant 美股日报', 'ceo-assistant', msg, 'ou_owner', bots);
    assert.equal(wrongBot.ok, false);

    const store = new ScheduleStore(join(root, 'schedules.json'));
    if (parsed.ok) {
      const saved = await store.add(parsed.value);
      assert.equal(saved.taskType, 'us_daily_report');
      const loaded = await store.get(saved.id);
      assert.equal(loaded?.taskType, 'us_daily_report');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Team handles /美股日报 manual trigger, auth, redirect, WebSearch failure fallback, and scheduled push', async () => {
  const root = await mkdtemp(join(tmpdir(), 'us-team-'));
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

    let aiShouldFail = false;
    const aiProfiles: Array<CliProfile | undefined> = [];
    const stockData: StockDataClient = {
      async query() { return []; },
      async fetchUsMarketSnapshot(_symbols, _signal, onProgress) {
        onProgress?.(10, 39);
        onProgress?.(39, 39);
        return makeSnapshot('2026-12-24');
      },
    };

    const enrichment = sampleEnrichment();
    const runAi: RunAi = async (_bot, _prompt, _signal, _at, _goal, profile) => {
      aiProfiles.push(profile);
      if (aiShouldFail) throw new Error('AI 调用超时');
      return {
        action: 'reply',
        text: JSON.stringify(enrichment),
        targetBotId: '',
        instruction: '',
      };
    };

    const replies: Array<{ botId: string; text: string }> = [];
    const sentCards: Array<{ botId: string; card: CardJson; receiveId?: string; receiveType?: ReceiveIdType }> = [];
    const updatedCards: Array<{ botId: string; card: CardJson }> = [];
    let cardSeq = 0;

    const ports: TaskCardPorts = {
      async replyCard(botId, _msgId, card) {
        sentCards.push({ botId, card });
        return `om_card_${++cardSeq}`;
      },
      async updateCard(botId, _cardMsgId, card) {
        updatedCards.push({ botId, card });
      },
      async sendText(botId, _type, _id, text) {
        replies.push({ botId, text });
      },
      async sendCard(botId, receiveType, receiveId, card) {
        sentCards.push({ botId, receiveType, receiveId, card });
        return `om_push_${++cardSeq}`;
      },
    };

    const team = new Team(config, runAi, async (botId, _msgId, text) => {
      replies.push({ botId, text });
    }, ports, stockData);

    // 1. Non-owner denied
    await team.handle('news-assistant', { messageId: 'm-guest', chatId: 'oc_group', text: '/美股日报', senderOpenId: 'ou_guest' });
    assert.match(replies.at(-1)?.text ?? '', /尚未配置为股票负责人/);
    assert.equal(aiProfiles.length, 0);

    // 2. Non-news-assistant redirects cleanly
    await team.handle('ceo-assistant', { messageId: 'm-ceo', chatId: 'oc_group', text: '/美股日报', senderOpenId: 'ou_owner' });
    assert.match(replies.at(-1)?.text ?? '', /由资讯助手负责/);
    assert.equal(aiProfiles.length, 0);

    // 3. Owner runs /美股日报 -> default usReportCli ('agy') uses structured_json + agy + cleanupSession
    await team.handle('news-assistant', { messageId: 'm-run', chatId: 'oc_group', text: '/美股日报', senderOpenId: 'ou_owner' });
    assert.equal(aiProfiles.length, 1);
    assert.equal(aiProfiles[0]?.mode, 'structured_json');
    if (aiProfiles[0]?.mode === 'structured_json') {
      assert.equal(aiProfiles[0].cli, 'agy');
      assert.equal(aiProfiles[0].effort, 'low');
      assert.equal(aiProfiles[0].cleanupSession, true);
    }
    const cardJson = JSON.stringify(updatedCards.at(-1)?.card ?? {});
    assert.match(cardJson, /三大指数/);
    assert.match(cardJson, /重点事件 10/);
    assert.match(cardJson, /reports\/us-daily/);

    // Verify files archived under root/reports/us-daily
    const nyDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(Date.now());
    const savedReport = await readFile(join(root, 'reports', 'us-daily', `${nyDate}.md`), 'utf8');
    const savedSummary = await readFile(join(root, 'reports', 'us-daily', 'SUMMARY.md'), 'utf8');
    assert.match(savedReport, /# 美股每日资讯与板块涨跌报告/);
    assert.match(savedSummary, new RegExp(`\\| ${nyDate} \\|`));

    // 3b. Explicit usReportCli: 'claude' routes to Claude WebSearch + user settings
    const claudeConfig = parseConfig({
      teamLeader: 'ceo-assistant',
      usReportCli: 'claude',
      bots: [
        { id: 'ceo-assistant', role: 'CEO', systemPrompt: 'CEO', defaultCli: 'claude', workspace: '.', appIdEnv: 'A', appSecretEnv: 'B' },
        { id: 'news-assistant', role: '资讯', systemPrompt: '资讯', defaultCli: 'claude', workspace: '.', appIdEnv: 'E', appSecretEnv: 'F' },
      ],
    }, {
      A: 'cli_0000000000000001', B: 's1',
      E: 'cli_0000000000000003', F: 's3',
      OWNER_OPEN_ID: 'ou_owner',
    }, root);
    const claudeTeam = new Team(claudeConfig, runAi, async (botId, _msgId, text) => {
      replies.push({ botId, text });
    }, ports, stockData);
    await claudeTeam.handle('news-assistant', { messageId: 'm-run-claude', chatId: 'oc_group', text: '/美股日报', senderOpenId: 'ou_owner' });
    const claudeProfile = aiProfiles.at(-1);
    assert.equal(claudeProfile?.mode, 'structured_json');
    if (claudeProfile?.mode === 'structured_json') {
      assert.equal(claudeProfile.cli, 'claude');
      assert.deepEqual(claudeProfile.tools, ['WebSearch']);
      assert.equal(claudeProfile.settingSources, 'user');
    }

    // 4. WebSearch fails -> still archives & sends exact market numbers
    aiShouldFail = true;
    await team.handle('news-assistant', { messageId: 'm-fallback', chatId: 'oc_group', text: '美股每日简报', senderOpenId: 'ou_owner' });
    const fallbackCardJson = JSON.stringify(updatedCards.at(-1)?.card ?? {});
    assert.match(fallbackCardJson, /联网资讯检索暂未完成/);
    assert.match(fallbackCardJson, /50,539\.15/);

    // 5. Scheduled us_daily_report pushes DM card to owner
    aiShouldFail = false;
    await team.handle('ceo-assistant', {
      messageId: 'm-sched-add',
      chatId: 'oc_group',
      text: '/定时添加 美东 工作日 20:00 私聊 美股日报',
      senderOpenId: 'ou_owner',
    });
    const schedId = (replies.at(-1)?.text ?? '').match(/已创建定时任务 ([a-f0-9]+)：/)?.[1];
    assert.ok(schedId);

    const beforePush = sentCards.length;
    await team.handle('ceo-assistant', {
      messageId: 'm-sched-run',
      chatId: 'oc_group',
      text: `/定时执行 ${schedId}`,
      senderOpenId: 'ou_owner',
    });
    const scheduleStore = new ScheduleStore(config.schedulePath!);
    for (let i = 0; i < 40; i++) {
      const latest = await scheduleStore.get(schedId!);
      if (latest?.lastStatus) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const afterRun = await scheduleStore.get(schedId!);
    assert.equal(afterRun?.lastStatus, 'success');
    assert.ok(sentCards.length > beforePush);
    assert.equal(sentCards.at(-1)?.botId, 'news-assistant');
    assert.equal(sentCards.at(-1)?.receiveType, 'open_id');
    assert.equal(sentCards.at(-1)?.receiveId, 'ou_owner');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('buildAgyInvocation and decodeAgyStructured enforce sandbox flags and decode output safely', () => {
  const inv = buildAgyInvocation('/tmp/us.schema.json', '检索美股要闻', 'low');
  assert.equal(inv.command, 'agy');
  assert.ok(inv.args.includes('--sandbox'));
  assert.ok(inv.args.includes('--disable-slash-commands'));
  assert.equal(inv.args[inv.args.indexOf('--effort') + 1], 'low');
  assert.equal(inv.args[inv.args.indexOf('--json-schema') + 1], '/tmp/us.schema.json');
  assert.equal(inv.args.at(-1), '--print=检索美股要闻');
  assert.ok(!inv.args.some(arg => /dangerously|yolo|bypass/i.test(arg)));

  const decoded = decodeAgyStructured(JSON.stringify({
    conversation_id: '195c6031-ca12-4c5d-a4d2-71aa3ee796eb',
    status: 'SUCCESS',
    structured_output: { marketStatusNote: '正常交易日', ok: true },
  }));
  assert.equal(decoded.conversationId, '195c6031-ca12-4c5d-a4d2-71aa3ee796eb');
  assert.equal(decoded.action.action, 'reply');
  assert.equal(decoded.action.text, JSON.stringify({ marketStatusNote: '正常交易日', ok: true }));

  assert.throws(() => decodeAgyStructured(JSON.stringify({ status: 'ERROR', structured_output: {} })));
  assert.throws(() => decodeAgyStructured('not-json'));
});

test('per-bot ownerOpenId resolves independently across bots and routes DM schedules to target bot open_id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'per-bot-owner-'));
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
      OWNER_OPEN_ID: 'ou_global_fallback',
      FEISHU_CEO_ASSISTANT_OWNER_OPEN_ID: 'ou_ceo_owner',
      FEISHU_NEWS_ASSISTANT_OWNER_OPEN_ID: 'ou_news_owner',
    }, root);

    assert.equal(config.bots.find(b => b.id === 'ceo-assistant')?.ownerOpenId, 'ou_ceo_owner');
    assert.equal(config.bots.find(b => b.id === 'news-assistant')?.ownerOpenId, 'ou_news_owner');
    assert.equal(config.bots.find(b => b.id === 'stock-assistant')?.ownerOpenId, 'ou_global_fallback');

    const sentCards: Array<{ botId: string; receiveType?: ReceiveIdType; receiveId?: string }> = [];
    const replies: string[] = [];
    let cardSeq = 0;
    const ports: TaskCardPorts = {
      async replyCard() { return `om_card_${++cardSeq}`; },
      async updateCard() {},
      async sendText(_botId, _type, _id, text) { replies.push(text); },
      async sendCard(botId, receiveType, receiveId) {
        sentCards.push({ botId, receiveType, receiveId });
        return `om_push_${++cardSeq}`;
      },
    };
    const stockData: StockDataClient = {
      async query() { return []; },
      async fetchUsMarketSnapshot() { return makeSnapshot('2026-12-24'); },
    };
    const team = new Team(
      config,
      async () => ({ action: 'reply', text: JSON.stringify(sampleEnrichment()), targetBotId: '', instruction: '' }),
      async (_botId, _msgId, text) => { replies.push(text); },
      ports,
      stockData,
    );

    // Owner messages ceo-assistant using ceo's open_id -> creates DM schedule targeting news-assistant's open_id
    await team.handle('ceo-assistant', {
      messageId: 'm-ceo-add',
      chatId: 'oc_group',
      text: '/定时添加 美东 工作日 19:30 私聊 美股日报',
      senderOpenId: 'ou_ceo_owner',
    });
    const schedId = (replies.at(-1) ?? '').match(/已创建定时任务 ([a-f0-9]+)：/)?.[1];
    assert.ok(schedId);

    const store = new ScheduleStore(config.schedulePath!);
    const item = await store.get(schedId!);
    assert.equal(item?.botId, 'news-assistant');
    assert.equal(item?.target.type, 'open_id');
    assert.equal(item?.target.id, 'ou_news_owner');

    await team.handle('ceo-assistant', {
      messageId: 'm-ceo-run',
      chatId: 'oc_group',
      text: `/定时执行 ${schedId}`,
      senderOpenId: 'ou_ceo_owner',
    });
    for (let i = 0; i < 40; i++) {
      const latest = await store.get(schedId!);
      if (latest?.lastStatus) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(sentCards.at(-1)?.botId, 'news-assistant');
    assert.equal(sentCards.at(-1)?.receiveType, 'open_id');
    assert.equal(sentCards.at(-1)?.receiveId, 'ou_news_owner');

    // Cross-bot DM schedule must fail cleanly when target bot has no ownerOpenId (and no global fallback)
    const isolatedConfig = parseConfig({
      teamLeader: 'ceo-assistant',
      bots: [
        { id: 'ceo-assistant', role: 'CEO', systemPrompt: 'CEO', defaultCli: 'claude', workspace: '.', appIdEnv: 'A', appSecretEnv: 'B' },
        { id: 'news-assistant', role: '资讯', systemPrompt: '资讯', defaultCli: 'claude', workspace: '.', appIdEnv: 'E', appSecretEnv: 'F' },
      ],
    }, {
      A: 'cli_0000000000000001', B: 's1',
      E: 'cli_0000000000000003', F: 's3',
      FEISHU_CEO_ASSISTANT_OWNER_OPEN_ID: 'ou_ceo_only',
    }, root);
    const isolatedBots = new Map(isolatedConfig.bots.map(b => [b.id, b]));
    const crossBotDenied = parseScheduleAddCommand(
      '美东 工作日 19:30 私聊 美股日报',
      'ceo-assistant',
      { messageId: 'm-cross', chatId: 'oc_group', text: '', senderOpenId: 'ou_ceo_only' },
      'ou_ceo_only',
      isolatedBots,
    );
    assert.equal(crossBotDenied.ok, false);
    if (!crossBotDenied.ok) {
      assert.match(crossBotDenied.error, /FEISHU_NEWS_ASSISTANT_OWNER_OPEN_ID/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('AkUsMarketCache skips retries on non-transient AkError and aborts remaining fetches when sole caller cancels', async () => {
  const attempts = new Map<string, number>();
  const cache = new AkUsMarketCache(async (name, params, _port, _timeoutMs, _cooldown, signal): Promise<RawRow[]> => {
    const key = name === 'stock_us_hist_sina' ? (params.symbol ?? '') : name;
    attempts.set(key, (attempts.get(key) ?? 0) + 1);
    if (params.symbol === 'RATE') throw new AkError('http', 429);
    if (params.symbol === 'CONTRACT') throw new AkError('contract');
    if (params.symbol === 'NET') {
      if (attempts.get('NET') === 1) throw new AkError('network');
      return [{ date: '2026-12-23', close: 10 }, { date: '2026-12-24', close: 11 }];
    }
    if (name === 'index_us_daily_sina') return [{ date: '2026-12-23', close: 100 }, { date: '2026-12-24', close: 101 }];
    if (name === 'index_us_sox_em') return [{ 日期: '2026-12-24', 最新值: 9000, 涨跌幅: 0.5 }];
    if (signal?.aborted) throw new Error('aborted');
    return [{ date: '2026-12-23', close: 50 }, { date: '2026-12-24', close: 51 }];
  });

  const snap = await cache.load(['RATE', 'CONTRACT', 'NET'], 8080, 5000, () => new Date(10_000), new Map());
  assert.equal(attempts.get('RATE'), 1);
  assert.equal(attempts.get('CONTRACT'), 1);
  assert.equal(attempts.get('NET'), 2);
  assert.equal(snap.quotes.NET?.close, 11);

  const startedAfterAbort: string[] = [];
  let abortedObserved = false;
  const slowCache = new AkUsMarketCache(async (name, params, _port, _timeoutMs, _cooldown, signal): Promise<RawRow[]> => {
    const sym = params.symbol ?? name;
    startedAfterAbort.push(sym);
    await new Promise<void>(resolve => {
      const t = setTimeout(resolve, 40);
      signal?.addEventListener('abort', () => {
        abortedObserved = true;
        clearTimeout(t);
        resolve();
      }, { once: true });
    });
    return [{ date: '2026-12-23', close: 10 }, { date: '2026-12-24', close: 11 }];
  });

  const ac = new AbortController();
  const manySymbols = Array.from({ length: 20 }, (_, i) => `SYM${i}`);
  setTimeout(() => ac.abort(), 15);
  await assert.rejects(
    slowCache.load(manySymbols, 8080, 5000, () => new Date(10_000), new Map(), ac.signal),
    /AbortError|aborted/,
  );
  const firstRunCalls = startedAfterAbort.length;
  assert.equal(abortedObserved, true);
  assert.ok(firstRunCalls < manySymbols.length);

  // Immediately retrying with the same symbols before background cleanup settles must start fresh and succeed
  const recovered = await slowCache.load(manySymbols, 8080, 5000, () => new Date(10_000), new Map());
  assert.equal(recovered.quotes.SYM0?.close, 11);
  assert.equal(recovered.quotes.SYM19?.close, 11);
});

test('bottomSectors avoids overlap on 4-5 sectors and archive handles CRLF SUMMARY.md', async () => {
  const mkPartial = (count: number): UsMarketSnapshot => {
    const quotes: Record<string, UsDailyQuote | undefined> = {};
    for (let i = 0; i < count; i++) {
      const sym = US_SECTORS[i]!.symbol;
      quotes[sym] = { symbol: sym, date: '2026-12-24', close: 100 + i, prevClose: 100, change: i, changePct: count - i };
    }
    return { fetchedAt: '2026-12-26T00:00:00.000Z', indices: {}, quotes };
  };

  for (const count of [4, 5]) {
    const data = buildUsReportData(mkPartial(count), '2026-12-25', '2026-12-25 19:30');
    assert.equal(data.topSectors.length, 3);
    assert.equal(data.bottomSectors.length, count - 3);
    const topSyms = new Set(data.topSectors.map(s => s.spec.symbol));
    assert.equal(data.bottomSectors.some(s => topSyms.has(s.spec.symbol)), false);
  }

  const dir = await mkdtemp(join(tmpdir(), 'us-crlf-'));
  try {
    await writeFile(
      join(dir, 'SUMMARY.md'),
      '# 汇总\r\n\r\n| 日期 |\r\n| --- |\r\n| 2026-12-24 | old |\r\n',
      'utf8',
    );
    await writeUsDailyArchive(dir, '2026-12-24', '# report', '| 2026-12-24 | updated |');
    const content = await readFile(join(dir, 'SUMMARY.md'), 'utf8');
    assert.equal(content.includes('\r'), false);
    assert.equal(content.split('\n').filter(l => l.startsWith('| 2026-12-24 |')).length, 1);
    assert.match(content, /\| 2026-12-24 \| updated \|/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('decodeAgyStructured accepts >16k outputs and createRunner cleans agy sessions on success and failure', async () => {
  const longPayload = 'x'.repeat(17_500);
  const longDecoded = decodeAgyStructured(JSON.stringify({
    conversation_id: '195c6031-ca12-4c5d-a4d2-71aa3ee796eb',
    status: 'SUCCESS',
    structured_output: { large: longPayload },
  }));
  assert.ok(longDecoded.action.text.length > 17_500);
  assert.throws(() => decodeAgyStructured(JSON.stringify({ status: 'SUCCESS' })));

  const root = await mkdtemp(join(tmpdir(), 'agy-cleanup-'));
  try {
    const config = parseConfig({
      teamLeader: 'news-assistant',
      bots: [{ id: 'news-assistant', role: '资讯', systemPrompt: '资讯', defaultCli: 'claude', workspace: '.', appIdEnv: 'E', appSecretEnv: 'F' }],
    }, { E: 'cli_0000000000000003', F: 's3' }, root);
    const bot = config.bots[0]!;
    const cleanedIds: string[] = [];

    const successRunner = createRunner(5000, [], undefined, undefined, {
      buildAgy: () => ({
        command: process.execPath,
        args: ['-e', 'process.stdout.write(JSON.stringify({ status: "SUCCESS", conversation_id: "aaaa1111-2222-3333-4444-555566667777", structured_output: { ok: true } }))'],
      }),
      cleanupAgy: async id => { cleanedIds.push(`ok:${id}`); },
    });
    const res = await successRunner(bot, 'prompt', undefined, Date.now(), 'goal', {
      mode: 'structured_json',
      cli: 'agy',
      jsonSchema: usNewsJsonSchema,
      effort: 'low',
      cleanupSession: true,
    });
    assert.equal(res.text, JSON.stringify({ ok: true }));

    const failRunner = createRunner(5000, [], undefined, undefined, {
      buildAgy: () => ({
        command: process.execPath,
        args: ['-e', 'process.stdout.write(JSON.stringify({ status: "ERROR", conversation_id: "bbbb1111-2222-3333-4444-555566667777" })); process.exit(1)'],
      }),
      cleanupAgy: async id => { cleanedIds.push(`fail:${id}`); },
    });
    await assert.rejects(failRunner(bot, 'prompt', undefined, Date.now(), 'goal', {
      mode: 'structured_json',
      cli: 'agy',
      jsonSchema: usNewsJsonSchema,
      effort: 'low',
      cleanupSession: true,
    }));

    assert.deepEqual(cleanedIds, [
      'ok:aaaa1111-2222-3333-4444-555566667777',
      'fail:bbbb1111-2222-3333-4444-555566667777',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
