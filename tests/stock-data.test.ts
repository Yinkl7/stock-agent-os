import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerStockData, parseStockDataRequest } from '../src/core/market/stock-data.js';

const success = (target: string, rows: Record<string, string | number>[]) => ({
  target,
  code: target,
  fetchedAt: '2026-12-22T12:00:00.000Z',
  sources: ['stock_profit_sheet_by_report_em'],
  rows,
  status: 'success' as const,
});

test('parses a profit report request with a code, period and explicit field', () => {
  assert.deepEqual(parseStockDataRequest('查 600519 2024 年报净利润'), {
    kind: 'report',
    targets: ['600519'],
    sheet: 'profit',
    period: '2024',
    fields: ['NETPROFIT'],
  });
});

for (const [goal, target, period, sheet, field] of [
  ['查600519 2024年报归母净利润', '600519', '2024', 'profit', 'PARENT_NETPROFIT'],
  ['查002277 2026年半年报净利润', '002277', '2026-Q2', 'profit', 'NETPROFIT'],
  ['查友阿股份2025年中报营业收入', '友阿股份', '2025-Q2', 'profit', 'OPERATE_INCOME'],
  ['查贵州茅台的2025年一季报营收', '贵州茅台', '2025-Q1', 'profit', 'OPERATE_INCOME'],
  ['查贵州茅台2025年三季报基本每股收益', '贵州茅台', '2025-Q3', 'metrics', 'EPSJB'],
  ['查600519 2025年报每股净资产', '600519', '2025', 'metrics', 'BPS'],
  ['查600519 2025半年报加权净资产收益率', '600519', '2025-Q2', 'metrics', 'ROEJQ'],
] as const) {
  test('identifies the precise period, company and metric: ' + goal, () => {
    assert.deepEqual(parseStockDataRequest(goal), { kind: 'report', targets: [target], period, sheet, fields: [field] });
  });
}

test('parses a Chinese first-quarter report period without treating analysis as a data query', () => {
  assert.deepEqual(parseStockDataRequest('查 600519 2024年第一季度净利润'), {
    kind: 'report',
    targets: ['600519'],
    sheet: 'profit',
    period: '2024-Q1',
    fields: ['NETPROFIT'],
  });
  assert.equal(parseStockDataRequest('分析贵州茅台公告影响'), undefined);
});

test('inline code around a notice request does not create extra stock targets', () => {
  assert.deepEqual(parseStockDataRequest('`查 600519 最近公告`'), { kind: 'notices', targets: ['600519'] });
  assert.deepEqual(parseStockDataRequest('`查询贵州茅台最近公告`'), { kind: 'notices', targets: ['贵州茅台'] });
});

test('parses an announcement request with the default latest ten candidates', () => {
  assert.deepEqual(parseStockDataRequest('查询贵州茅台最近公告'), {
    kind: 'notices',
    targets: ['贵州茅台'],
  });
});

test('parses announcement date ranges without turning dates into stock targets', () => {
  assert.deepEqual(parseStockDataRequest('查贵州茅台2024-01-01至2024-12-31公告'), {
    kind: 'notices',
    targets: ['贵州茅台'],
    range: { from: '2024-01-01', to: '2024-12-31' },
  });
  assert.deepEqual(parseStockDataRequest('查贵州茅台2024-01-01公告'), {
    kind: 'notices',
    targets: ['贵州茅台'],
    range: { from: '2024-01-01', to: '2024-01-01' },
  });
});

test('parses tomorrow and yesterday announcement requests as Shanghai date ranges', () => {
  const tomorrow = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(Date.now() + 86_400_000);
  const yesterday = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(Date.now() - 86_400_000);
  assert.deepEqual(parseStockDataRequest('查贵州茅台今天公告'), {
    kind: 'notices', targets: ['贵州茅台'], range: { from: tomorrow, to: tomorrow },
  });
  assert.deepEqual(parseStockDataRequest('查贵州茅台昨天公告'), {
    kind: 'notices', targets: ['贵州茅台'], range: { from: yesterday, to: yesterday },
  });
});

test('parses Chinese absolute dates and rejects invalid or reversed announcement ranges', () => {
  assert.deepEqual(parseStockDataRequest('查贵州茅台2024年1月1日至2024年12月31日公告'), {
    kind: 'notices', targets: ['贵州茅台'], range: { from: '2024-01-01', to: '2024-12-31' },
  });
  assert.equal(parseStockDataRequest('查贵州茅台2024-99-99公告'), undefined);
  assert.equal(parseStockDataRequest('查贵州茅台2026-12-31至2026-12-01公告'), undefined);
});

test('parses a board members request with an explicit category and symbol', () => {
  assert.deepEqual(parseStockDataRequest('查询白酒概念板块成分股'), {
    kind: 'board',
    category: 'concept',
    symbol: '白酒概念',
    view: 'members',
  });
});

for (const [goal, expected] of [
  ['查002277今天有没有公告', ['002277']],
  ['请帮我查一下友阿股份今天是否有新公告？', ['友阿股份']],
  ['查看贵州茅台和友阿股份今天有哪些公告', ['贵州茅台', '友阿股份']],
  ['002277和贵州茅台今天有没有公告？', ['002277', '贵州茅台']],
  ['查询和而泰今天有没有发布公告', ['和而泰']],
  ['查今天和而泰有没有公告', ['和而泰']],
  ['查002277 和贵州茅台今天发布了哪些公告', ['002277', '贵州茅台']],
] as const) {
  test('extracts only named stocks: ' + goal, () => {
    const tomorrow = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(Date.now() + 86_400_000);
    assert.deepEqual(parseStockDataRequest(goal), {
      kind: 'notices', targets: expected, range: { from: tomorrow, to: tomorrow },
    });
  });
}

for (const [goal, target] of [
  ['查600519所属行业', '600519'],
  ['查贵州茅台所属行业板块', '贵州茅台'],
  ['贵州茅台属于哪个行业？', '贵州茅台'],
  ['请帮我查看友阿股份的行业归属', '友阿股份'],
] as const) {
  test('looks up the stock industry rather than a board: ' + goal, () => {
    assert.deepEqual(parseStockDataRequest(goal), { kind: 'industry', targets: [target] });
  });
}

test('industry classification leaves named boards and general research alone', () => {
  assert.deepEqual(parseStockDataRequest('查白酒行业板块'), {
    kind: 'board', category: 'industry', symbol: '白酒', view: 'overview',
  });
  assert.equal(parseStockDataRequest('查询贵州茅台主营业务和行业背景，附来源'), undefined);
  assert.equal(parseStockDataRequest('分析贵州茅台所属行业的变化'), undefined);
});

test('queries only the requested data domain and renders source, date and fields', async () => {
  const calls: unknown[] = [];
  const text = await answerStockData('查 600519 2024 年报净利润', {
    async query(query) {
      calls.push(query);
      return [success('600519', [{ REPORT_DATE: '2024-12-31', NETPROFIT: 89334728025.9 }])];
    },
  });
  assert.deepEqual(calls, [{ kind: 'report', targets: ['600519'], sheet: 'profit', period: '2024', fields: ['NETPROFIT'] }]);
  assert.match(text, /2024-12-31/);
  assert.match(text, /报告期：2024-12-31/);
  assert.match(text, /89334728025\.9/);
  assert.match(text, /stock_profit_sheet_by_report_em/);
});

test('does not turn an ambiguous or failed result into a successful value', async () => {
  const text = await answerStockData('查贵州茅台最近公告', {
    async query() {
      return [{
        target: '贵州茅台', fetchedAt: '2026-12-22T12:00:00.000Z', sources: ['stock_info_a_code_name'],
        rows: [], status: 'ambiguous' as const,
        candidates: [{ code: '600519', name: '贵州茅台' }, { code: '600520', name: '另一只股票' }],
      }];
    },
  });
  assert.match(text, /匹配不唯一/);
  assert.match(text, /600519 贵州茅台/);
  assert.doesNotMatch(text, /公告标题/);
});

test('labels announcement dates separately from query time', async () => {
  const text = await answerStockData('查 600519 最近公告', {
    async query() {
      return [success('600519', [{ 公告标题: '公告', 公告日期: '2026-12-12', 网址: 'https://example.test/notice' }])];
    },
  });
  assert.match(text, /公告日期：2026-12-12/);
});

test('returns an actionable message when a data request has no stock target', async () => {
  const text = await answerStockData('查询最近公告', { async query() { throw new Error('must not call'); } });
  assert.match(text, /请提供股票代码或名称/);
});

test('latest uses the next Shanghai date over year-end; recent is count-based', t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-30T17:00:00Z'));
  assert.deepEqual(parseStockDataRequest('查002277最新公告'), {
    kind: 'notices', targets: ['002277'], range: { from: '2027-01-01', to: '2027-01-01' },
  });
  assert.deepEqual(parseStockDataRequest('查友阿股份最近 3 条公告'), {
    kind: 'notices', targets: ['友阿股份'], limit: 3,
  });
  assert.deepEqual(parseStockDataRequest('查002277在12月23日的公告'), {
    kind: 'notices', targets: ['002277'], range: { from: '2026-12-23', to: '2026-12-23' },
  });
});

test('the possessive particle before latest is not part of the stock name', () => {
  const query = parseStockDataRequest('查友阿股份的最新公告');
  assert.ok(query?.kind === 'notices');
  assert.deepEqual(query.targets, ['友阿股份']);
});
