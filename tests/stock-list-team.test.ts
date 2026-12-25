import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '../src/app/config.js';
import { Team, type RunAi } from '../src/core/team.js';
import type { SearchReport } from '../src/core/news.js';
import { StockListStore } from '../src/core/stocks/store.js';
import type { Action } from '../src/core/protocol.js';
import type { AkQuery, AkResult, StockDataClient } from '../src/core/market/types.js';

async function createHarness(ownerOpenId = 'ou_owner', runAi?: RunAi, stockData?: StockDataClient) {
  const root = await mkdtemp(join(tmpdir(), 'stock-list-'));
  const config = parseConfig({
    teamLeader: 'news-assistant',
    bots: [{
      id: 'news-assistant', role: '资讯助手', systemPrompt: '资讯助手', defaultCli: 'codex', workspace: '.',
      appIdEnv: 'APP_ID', appSecretEnv: 'APP_SECRET',
    }],
  }, { APP_ID: 'cli_0000000000000001', APP_SECRET: 'secret', ...(ownerOpenId ? { OWNER_OPEN_ID: ownerOpenId } : {}) }, root);
  let aiCalls = 0;
  const replies: string[] = [];
  const reply: Action = { action: 'reply', text: 'AI 被调用', targetBotId: '', instruction: '' };
  const team = new Team(config, async (...args) => {
    aiCalls++;
    return runAi ? runAi(...args) : reply;
  }, async (_botId, _messageId, text) => { replies.push(text); }, undefined, stockData);
  const send = (text: string, id: string, senderOpenId = 'ou_owner') => team.handle('news-assistant', {
    messageId: id, chatId: 'oc_test', text, senderOpenId,
  });
  return { root, aiCalls: () => aiCalls, replies, send };
}

test('first stock list command creates an empty list without invoking AI', async () => {
  const harness = await createHarness();
  try {
    await harness.send('/股票列表', 'list-empty');

    assert.equal(harness.aiCalls(), 0);
    assert.match(harness.replies.at(-1) ?? '', /清单为空/);
    assert.deepEqual(JSON.parse(await readFile(join(harness.root, 'config', 'stocks', 'owner.json'), 'utf8')), []);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test('owner can add a stock and see it in the persisted list', async () => {
  const harness = await createHarness();
  try {
    await harness.send('/股票添加 603667 五洲新春', 'add-one');
    await harness.send('/股票列表', 'list-one');

    assert.equal(harness.aiCalls(), 0);
    assert.match(harness.replies.at(-2) ?? '', /已添加/);
    assert.match(harness.replies.at(-1) ?? '', /603667.*五洲新春/);
    assert.deepEqual(JSON.parse(await readFile(join(harness.root, 'config', 'stocks', 'owner.json'), 'utf8')), [
      { code: '603667', name: '五洲新春' },
    ]);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test('duplicate stock add reports that the list was unchanged', async () => {
  const harness = await createHarness();
  try {
    await harness.send('/股票添加 603667 五洲新春', 'add-first');
    await harness.send('/股票添加 603667 五洲新春', 'add-duplicate');

    assert.match(harness.replies.at(-1) ?? '', /已在清单中/);
    assert.deepEqual(JSON.parse(await readFile(join(harness.root, 'config', 'stocks', 'owner.json'), 'utf8')), [
      { code: '603667', name: '五洲新春' },
    ]);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test('deleting a missing stock reports that the list was unchanged', async () => {
  const harness = await createHarness();
  try {
    await harness.send('/股票删除 603667', 'delete-missing');

    assert.match(harness.replies.at(-1) ?? '', /没有 603667/);
    assert.deepEqual(JSON.parse(await readFile(join(harness.root, 'config', 'stocks', 'owner.json'), 'utf8')), []);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test('unconfigured sender cannot read the configured owner list', async () => {
  const harness = await createHarness();
  try {
    await harness.send('/股票列表', 'list-other', 'ou_other');

    assert.equal(harness.aiCalls(), 0);
    assert.match(harness.replies.at(-1) ?? '', /尚未配置/);
    await assert.rejects(readFile(join(harness.root, 'config', 'stocks', 'owner.json'), 'utf8'), { code: 'ENOENT' });
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test('stock command without a configured owner gives a safe response', async () => {
  const harness = await createHarness('');
  try {
    await harness.send('/股票列表', 'list-no-owner');

    assert.equal(harness.aiCalls(), 0);
    assert.match(harness.replies.at(-1) ?? '', /负责人尚未配置/);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test('malformed stock command shows usage without invoking AI', async () => {
  const harness = await createHarness('ou_owner', undefined, { async query() { return []; } });
  try {
    await harness.send('/股票添加', 'add-empty');
    assert.match(harness.replies.at(-1) ?? '', /用法/);

    await harness.send('/股票添加 123', 'add-invalid');
    assert.match(harness.replies.at(-1) ?? '', /用法/);

    await harness.send('/股票添加 603667', 'add-offline-code-only');

    assert.equal(harness.aiCalls(), 0);
    assert.match(harness.replies.at(-1) ?? '', /用法/);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test('invalid persisted list is rejected without being overwritten', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stock-list-invalid-'));
  const file = join(root, 'config', 'stocks', 'owner.json');
  const original = '{"unexpected":true}\n';
  try {
    await mkdir(join(root, 'config', 'stocks'), { recursive: true });
    await writeFile(file, original, 'utf8');

    await assert.rejects(new StockListStore(file).list(), /股票清单文件格式无效/);
    assert.equal(await readFile(file, 'utf8'), original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('announcement request without a named stock queries every listed stock through AKTools', async () => {
  const tomorrow = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(Date.now() + 86_400_000);
  const calls: AkQuery[] = [];
  const stockData: StockDataClient = {
    async query(query) {
      calls.push(query);
      if (query.kind !== 'notices') throw new Error('expected notices query');
      return query.targets.map(target => ({
        target,
        code: target,
        name: target === '603667' ? '五洲新春' : '甲公司',
        fetchedAt: '2026-12-22T12:00:00.000Z',
        sources: ['stock_individual_notice_report'],
        rows: target === '603667' ? [{ 公告日期: tomorrow, 公告标题: '五洲新春公告', 网址: 'https://example.test/notice' }] : [],
        status: target === '603667' ? 'success' : 'empty',
      } satisfies AkResult));
    },
  };
  const harness = await createHarness('ou_owner', undefined, stockData);
  try {
    await mkdir(join(harness.root, 'config', 'stocks'), { recursive: true });
    await writeFile(join(harness.root, 'config', 'stocks', 'owner.json'), JSON.stringify([
      { code: '603667', name: '五洲新春' }, { code: '600001', name: '甲公司' },
    ]), 'utf8');
    await harness.send('帮我查公告', 'query-list');

    assert.deepEqual(calls, [
      { kind: 'notices', targets: ['603667'], range: { from: tomorrow, to: tomorrow } },
      { kind: 'notices', targets: ['600001'], range: { from: tomorrow, to: tomorrow } },
    ]);
    assert.equal(harness.aiCalls(), 0);
    assert.match(harness.replies.at(-1) ?? '', /603667.*五洲新春/s);
    assert.match(harness.replies.at(-1) ?? '', /600001.*甲公司/s);
    assert.match(harness.replies.at(-1) ?? '', /候选公告字段不完整/);
    assert.match(harness.replies.at(-1) ?? '', /未找到符合条件的公告/);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test('announcement request naming one listed stock does not query the rest of the list', async () => {
  const calls: AkQuery[] = [];
  const stockData: StockDataClient = {
    async query(query) {
      calls.push(query);
      return [{ target: '603667', code: '603667', name: '五洲新春', fetchedAt: '2026-12-22T12:00:00.000Z', sources: [], rows: [], status: 'empty' }];
    },
  };
  const harness = await createHarness('ou_owner', undefined, stockData);
  try {
    await mkdir(join(harness.root, 'config', 'stocks'), { recursive: true });
    await writeFile(join(harness.root, 'config', 'stocks', 'owner.json'), JSON.stringify([
      { code: '603667', name: '五洲新春' }, { code: '600001', name: '甲公司' },
    ]), 'utf8');
    await harness.send('查五洲新春今天公告', 'query-one');

    const tomorrow = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(Date.now() + 86_400_000);
    assert.deepEqual(calls, [{ kind: 'notices', targets: ['五洲新春'], range: { from: tomorrow, to: tomorrow } }]);
    assert.equal(harness.aiCalls(), 0);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test('failure for one listed stock does not prevent querying the remaining stocks', async () => {
  const calls: AkQuery[] = [];
  const stockData: StockDataClient = {
    async query(query) {
      calls.push(query);
      if (query.kind === 'notices' && query.targets[0] === '603667') throw new Error('AKTools unavailable');
      return [{ target: '600001', code: '600001', name: '甲公司', fetchedAt: '2026-12-22T12:00:00.000Z', sources: [], rows: [], status: 'empty' }];
    },
  };
  const harness = await createHarness('ou_owner', undefined, stockData);
  try {
    await mkdir(join(harness.root, 'config', 'stocks'), { recursive: true });
    await writeFile(join(harness.root, 'config', 'stocks', 'owner.json'), JSON.stringify([
      { code: '603667', name: '五洲新春' }, { code: '600001', name: '甲公司' },
    ]), 'utf8');
    await harness.send('查清单里的公告', 'query-partial-failure');

    assert.equal(calls.length, 2);
    assert.equal(harness.aiCalls(), 0);
    assert.match(harness.replies.at(-1) ?? '', /查询股票：2 只.*有公告：0 只.*无公告：1 只.*查询失败：1 只/s);
    assert.match(harness.replies.at(-1) ?? '', /603667.*查询失败/s);
    assert.match(harness.replies.at(-1) ?? '', /600001.*未找到符合条件的公告/s);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});
