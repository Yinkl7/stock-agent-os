import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '../src/app/config.js';
import { Team } from '../src/core/team.js';
import type { AkQuery, AkResult } from '../src/core/market/types.js';

function config() {
  return parseConfig({
    teamLeader: 'news-assistant',
    bots: [{ id: 'news-assistant', role: '资讯助手', systemPrompt: '资讯助手', defaultCli: 'codex', workspace: '.', appIdEnv: 'APP_ID', appSecretEnv: 'APP_SECRET' }],
  }, { APP_ID: 'cli_0000000000000001', APP_SECRET: 'secret' });
}

function ownerConfig() {
  return parseConfig({
    teamLeader: 'news-assistant',
    bots: [{ id: 'news-assistant', role: '资讯助手', systemPrompt: '资讯助手', defaultCli: 'codex', workspace: '.', appIdEnv: 'APP_ID', appSecretEnv: 'APP_SECRET' }],
  }, { APP_ID: 'cli_0000000000000001', APP_SECRET: 'secret', OWNER_OPEN_ID: 'u1' });
}

function result(target: string): AkResult {
  return { target, code: target, fetchedAt: '2026-12-22T12:00:00.000Z', sources: ['fixture'], rows: [{ 日期: '2026-12-21', 收盘: 10 }], status: 'success' };
}

test('mixed AKTools and announcement requests share four slots and release them after errors', async () => {
  const calls: string[] = [];
  const replies = new Map<string, string>();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const team = new Team(config(), async () => assert.fail(), async (_bot, id, text) => { replies.set(id, text); }, undefined, {
    async query(query) {
      calls.push(query.kind);
      await gate;
      if (query.kind === 'report') throw new Error('unavailable');
      return [];
    },
  });
  const send = (messageId: string, text: string) => team.handle('news-assistant', { messageId, text, chatId: 'c', senderOpenId: 'u' });
  const tasks = ['查白酒板块', '查600519财报', '查002277所属行业', '查600519最近公告'];
  const pending = tasks.map((text, i) => send('first' + i, text));
  const extra = tasks.map((text, i) => send('extra' + i, text));
  release();
  await Promise.all([...pending, ...extra]);
  assert.deepEqual(calls.sort(), ['board', 'industry', 'notices', 'report']);
  for (const index of tasks.keys()) assert.match(replies.get('extra' + index)!, /已有 4 个任务/);
  assert.match(replies.get('first1')!, /数据查询失败/);
  await Promise.all(tasks.map((text, i) => send('after' + i, text)));
  assert.equal(calls.length, 8);
});

test('news assistant answers a direct stock data request without invoking the AI runner', async () => {
  const calls: AkQuery[] = [];
  const replies: string[] = [];
  const team = new Team(config(), async () => { throw new Error('AI must not run'); }, async (_bot, _message, text) => { replies.push(text); }, undefined, {
    async query(query) { calls.push(query); const target = query.kind === 'board' ? query.symbol : query.targets[0]!; return [result(target)]; },
  });

  await team.handle('news-assistant', { messageId: 'm1', chatId: 'c1', senderOpenId: 'u1', text: '查 600519 2024 年报净利润' });

  assert.deepEqual(calls, [{ kind: 'report', targets: ['600519'], sheet: 'profit', period: '2024', fields: ['NETPROFIT'] }]);
  assert.match(replies[0] ?? '', /财报查询/);
  assert.match(replies[0] ?? '', /fixture/);
});

test('announcement candidates from a direct request use the data client before the stock list flow', async () => {
  const calls: AkQuery[] = [];
  const replies: string[] = [];
  const team = new Team(config(), async () => { throw new Error('AI must not run'); }, async (_bot, _message, text) => { replies.push(text); }, undefined, {
    async query(query) { calls.push(query); const target = query.kind === 'board' ? query.symbol : query.targets[0]!; return [result(target)]; },
  });

  await team.handle('news-assistant', { messageId: 'm2', chatId: 'c1', senderOpenId: 'u1', text: '查 600519 最近公告' });

  assert.deepEqual(calls, [{ kind: 'notices', targets: ['600519'], limit: 10 }]);
  assert.match(replies[0] ?? '', /公告查询/);
});

test('bare notice requests query the named stock without requiring a watchlist or a search', async () => {
  const queries: AkQuery[] = [];
  let searches = 0;
  const team = new Team(config(), async () => { searches++; throw new Error('unexpected search'); },
    async () => {}, undefined, { async query(query) { queries.push(query); return []; } });
  const send = (text: string) => team.handle('news-assistant', { messageId: text, chatId: 'c', senderOpenId: 'u', text });
  const tomorrow = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(Date.now() + 86_400_000);
  await send('002277最新公告');
  await send('友阿股份最近 3 条公告');
  await send('600519 2026-12-12 公告');
  assert.equal(searches, 0);
  assert.deepEqual(queries, [
    { kind: 'notices', targets: ['002277'], range: { from: tomorrow, to: tomorrow } },
    { kind: 'notices', targets: ['友阿股份'], limit: 3 },
    { kind: 'notices', targets: ['600519'], range: { from: '2026-12-12', to: '2026-12-12' } },
  ]);
});

test('a stock name containing a keyword never expands a notice query to the whole list', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'stock-agent-os-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configured = ownerConfig();
  configured.stockListPath = join(directory, 'owner.json');
  await writeFile(configured.stockListPath, JSON.stringify([
    { code: '603881', name: '数据港' }, { code: '600519', name: '贵州茅台' }, { code: '300532', name: '今天国际' },
  ]));
  const queries: AkQuery[] = [];
  const team = new Team(configured, async () => assert.fail(), async () => {}, undefined, {
    async query(query) { queries.push(query); return []; },
  });
  const send = (text: string) => team.handle('news-assistant', { messageId: text, chatId: 'c', senderOpenId: 'u1', text });
  await send('数据港最新公告');
  await send('查清单里的今天国际最近3条公告');
  const tomorrow = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(Date.now() + 86_400_000);
  assert.deepEqual(queries, [
    { kind: 'notices', targets: ['数据港'], range: { from: tomorrow, to: tomorrow } },
    { kind: 'notices', targets: ['300532'], limit: 3 },
  ]);
});

for (const [text, target, options] of [
  ['今天国际最近3条公告', '今天国际', { limit: 3 }],
  ['今天国际2026-12-1公告', '今天国际', { range: { from: '2026-12-01', to: '2026-12-01' } }],
  ['查今天国际的公告', '今天国际', { limit: 10 }],
  ['002277最新公告有哪些？', '002277', { range: { from: '2026-12-24', to: '2026-12-24' } }],
  ['002277最新公告！', '002277', { range: { from: '2026-12-24', to: '2026-12-24' } }],
  ['002277 2026-12-1 公告', '002277', { range: { from: '2026-12-01', to: '2026-12-01' } }],
  ['数据港2026-2-1至2026-2-3公告', '数据港', { range: { from: '2026-02-01', to: '2026-02-03' } }],
] as const) {
  test('notice phrasing preserves the named stock and requested period: ' + text, async t => {
    t.mock.method(Date, 'now', () => Date.parse('2026-12-23T12:00:00Z'));
    const queries: AkQuery[] = [];
    let searches = 0;
    const team = new Team(config(), async () => { searches++; throw new Error('unexpected search'); },
      async () => {}, undefined, { async query(query) { queries.push(query); return []; } });
    await team.handle('news-assistant', { messageId: text, chatId: 'c', senderOpenId: 'u', text });
    assert.equal(searches, 0);
    assert.deepEqual(queries, [{ kind: 'notices', targets: [target], ...options }]);
  });
}

test('invalid or incomplete notice requests without an owner never fall through to news search', async () => {
  const replies: string[] = [];
  let calls = 0;
  const team = new Team(config(), async () => { calls++; throw new Error('unexpected search'); },
    async (_bot, _id, text) => { replies.push(text); }, undefined, {
      async query() { calls++; return []; },
    });
  for (const text of ['查600519 2026-02-30 公告', '002277最近0条公告', '查最近公告', '002277 2026-2-30 公告', '002277最近-1条公告']) {
    await team.handle('news-assistant', { messageId: text, chatId: 'c', senderOpenId: 'u', text });
  }
  assert.equal(calls, 0);
  assert.match(replies[0]!, /日期/);
  assert.match(replies[1]!, /条数/);
  assert.match(replies[2]!, /股票代码或名称/);
  assert.match(replies[3]!, /日期/);
  assert.match(replies[4]!, /条数/);
});

test('an owner direct announcement query uses AKTools before the legacy stock list flow', async () => {
  const calls: AkQuery[] = [];
  const replies: string[] = [];
  const team = new Team(ownerConfig(), async () => { throw new Error('AI must not run'); }, async (_bot, _message, text) => { replies.push(text); }, undefined, {
    async query(query) { calls.push(query); return [result(query.kind === 'board' ? query.symbol : query.targets[0]!)]; },
  });

  await team.handle('news-assistant', { messageId: 'm-owner', chatId: 'c1', senderOpenId: 'u1', text: '查 600519 最近公告' });

  assert.deepEqual(calls, [{ kind: 'notices', targets: ['600519'], limit: 10 }]);
  assert.match(replies[0] ?? '', /公告查询/);
});

test('an owner named announcement query without a date or recent keyword uses the named target', async () => {
  const calls: AkQuery[] = [];
  const replies: string[] = [];
  const team = new Team(ownerConfig(), async () => { throw new Error('AI must not run'); }, async (_bot, _message, text) => { replies.push(text); }, undefined, {
    async query(query) { calls.push(query); return [result(query.kind === 'board' ? query.symbol : query.targets[0]!)]; },
  });

  await team.handle('news-assistant', { messageId: 'm-owner-name', chatId: 'c1', senderOpenId: 'u1', text: '查询贵州茅台公告' });

  assert.deepEqual(calls, [{ kind: 'notices', targets: ['贵州茅台'], limit: 10 }]);
  assert.match(replies[0] ?? '', /公告查询/);
});

test('an owner named announcement range uses AKTools before the legacy stock list flow', async () => {
  const calls: AkQuery[] = [];
  const replies: string[] = [];
  const team = new Team(ownerConfig(), async () => { throw new Error('AI must not run'); }, async (_bot, _message, text) => { replies.push(text); }, undefined, {
    async query(query) { calls.push(query); return [result(query.kind === 'board' ? query.symbol : query.targets[0]!)]; },
  });

  await team.handle('news-assistant', { messageId: 'm-owner-range', chatId: 'c1', senderOpenId: 'u1', text: '查贵州茅台2024-01-01至2024-12-31公告' });

  assert.deepEqual(calls, [{ kind: 'notices', targets: ['贵州茅台'], range: { from: '2024-01-01', to: '2024-12-31' } }]);
  assert.match(replies[0] ?? '', /公告查询/);
  assert.match(replies[0] ?? '', /候选公告字段不完整/);
});

test('news assistant answers a board members request through the data client', async () => {
  const calls: AkQuery[] = [];
  const replies: string[] = [];
  const team = new Team(config(), async () => { throw new Error('AI must not run'); }, async (_bot, _message, text) => { replies.push(text); }, undefined, {
    async query(query) { calls.push(query); return [result(query.kind === 'board' ? query.symbol : query.targets[0]!)]; },
  });

  await team.handle('news-assistant', { messageId: 'm3', chatId: 'c1', senderOpenId: 'u1', text: '查询白酒概念板块成分股' });

  assert.deepEqual(calls, [{ kind: 'board', category: 'concept', symbol: '白酒概念', view: 'members' }]);
  assert.match(replies[0] ?? '', /板块信息查询/);
});


test('the assistant asks for a code on ambiguous announcements and leaves other results intact', async () => {
  const calls: AkQuery[] = [];
  const replies: string[] = [];
  let aiCalls = 0;
  const team = new Team(ownerConfig(), async () => { aiCalls++; throw new Error('unexpected AI'); },
    async (_bot, _message, text) => { replies.push(text); }, undefined, {
      async query(query) {
        calls.push(query);
        return [
          { target: '平安', status: 'ambiguous', sources: ['stock_info_a_code_name'], fetchedAt: result('x').fetchedAt,
            candidates: [{ code: '000001', name: '平安银行' }, { code: '601318', name: '中国平安' }], rows: [] },
          { ...result('002277'), status: 'empty', rows: [] },
        ];
      },
    });
  await team.handle('news-assistant', { messageId: 'amb', chatId: 'c1', senderOpenId: 'u1', text: '查002277、平安最近公告' });
  assert.deepEqual(calls, [{ kind: 'notices', targets: ['002277', '平安'], limit: 10 }]);
  const answer = replies.at(-1)!;
  assert.match(answer, /请.*股票代码/);
  assert.match(answer, /000001 平安银行/);
  assert.match(answer, /601318 中国平安/);
  assert.match(answer, /002277.*未找到符合条件的公告/s);
  assert.doesNotMatch(answer, /ambiguous|查询失败/);
  assert.equal(aiCalls, 0);
});

test('the assistant identifies an industry lookup and shows the matching code and industry', async () => {
  const calls: AkQuery[] = [];
  const replies: string[] = [];
  const team = new Team(config(), async () => assert.fail(), async (_bot, _message, text) => { replies.push(text); }, undefined, {
    async query(query) {
      calls.push(query);
      return [{ ...result('600519'), name: '贵州茅台', rows: [{ 股票代码: '600519', 股票简称: '贵州茅台', 行业: '酿酒行业' }] }];
    },
  });
  await team.handle('news-assistant', { messageId: 'industry', chatId: 'c1', senderOpenId: 'u1', text: '查贵州茅台所属行业板块' });
  assert.deepEqual(calls, [{ kind: 'industry', targets: ['贵州茅台'] }]);
  assert.match(replies[0]!, /所属行业.*600519.*酿酒行业/s);
});

test('a partial watchlist name never expands to unrelated holdings or selects a match automatically', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stock-agent-os-'));
  const configured = ownerConfig();
  configured.stockListPath = join(directory, 'owner.json');
  const calls: AkQuery[] = [], replies: string[] = [];
  try {
    await writeFile(configured.stockListPath, JSON.stringify([
      { code: '601318', name: '中国平安' }, { code: '000001', name: '平安银行' }, { code: '002277', name: '友阿股份' },
    ]));
    const team = new Team(configured, async () => assert.fail(), async (_bot, _id, text) => { replies.push(text); }, undefined, {
      async query(query) { calls.push(query); return []; },
    });
    const message = { chatId: 'c1', senderOpenId: 'u1' };
    await team.handle('news-assistant', { ...message, messageId: 'choose', text: '查清单里的平安今天有没有公告' });
    assert.match(replies.at(-1)!, /请.*股票代码/);
    assert.match(replies.at(-1)!, /601318 中国平安/);
    assert.match(replies.at(-1)!, /000001 平安银行/);
    assert.doesNotMatch(replies.at(-1)!, /002277/);
    await team.handle('news-assistant', { ...message, messageId: 'miss', text: '查清单里的茅台最近公告' });
    assert.match(replies.at(-1)!, /清单.*未匹配.*茅台/);
    assert.deepEqual(calls, []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('owner stock-list announcement query uses AKTools for every listed stock without invoking Claude', async () => {
  const tomorrow = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(Date.now() + 86_400_000);
  const directory = await mkdtemp(join(tmpdir(), 'stock-agent-os-'));
  const stockListPath = join(directory, 'owner.json');
  await writeFile(stockListPath, JSON.stringify([
    { code: '300065', name: '海兰信' },
    { code: '002277', name: '友阿股份' },
  ]));
  const configured = ownerConfig();
  configured.stockListPath = stockListPath;
  const calls: AkQuery[] = [];
  const replies: string[] = [];
  try {
    const team = new Team(configured, async () => { throw new Error('Claude must not run'); }, async (_bot, _message, text) => { replies.push(text); }, undefined, {
      async query(query) {
        calls.push(query);
        if (query.kind !== 'notices') throw new Error('expected notices query');
        return query.targets.map(target => ({ ...result(target), code: target, name: target === '300065' ? '海兰信' : '友阿股份', rows: [{ 公告日期: tomorrow, 公告标题: `${target}公告`, 网址: `https://example.test/${target}` }] }));
      },
    });

    await team.handle('news-assistant', { messageId: 'm-list-notices', chatId: 'c1', senderOpenId: 'u1', text: '查清单里的公告' });

    assert.deepEqual(calls, [
      { kind: 'notices', targets: ['300065'], range: { from: tomorrow, to: tomorrow } },
      { kind: 'notices', targets: ['002277'], range: { from: tomorrow, to: tomorrow } },
    ]);
    assert.match(replies[0] ?? '', /300065 海兰信/);
    assert.match(replies[0] ?? '', /002277 友阿股份/);
    assert.match(replies[0] ?? '', /公告查询/);
    assert.match(replies[0] ?? '', /候选公告字段不完整/);
    calls.length = 0;
    await team.handle('news-assistant', { messageId: 'm-list-question', chatId: 'c1', senderOpenId: 'u1', text: '查今天有没有公告' });
    assert.deepEqual(calls.map(query => query.kind === 'notices' && query.targets), [['300065'], ['002277']]);
    calls.length = 0;
    await team.handle('news-assistant', { messageId: 'm-list-partial', chatId: 'c1', senderOpenId: 'u1', text: '查清单里的友阿今天有没有公告' });
    assert.deepEqual(calls.map(query => query.kind === 'notices' && query.targets), [['002277']]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
