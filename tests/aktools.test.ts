import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { AkTools } from '../src/core/market/aktools.js';
import { answerAnnouncements } from '../src/core/announcements/index.js';

const history = 'stock_zh_a_hist_em';
const tencent = 'stock_zh_a_hist_tx';
const directory = 'stock_info_a_code_name';
const flow = 'stock_fund_flow_individual_hist_em';
const notices = 'stock_individual_notice_report';
const today = '2026-12-21';
const range = { from: '2026-12-18', to: today };
const quote = { 股票代码: '000001', 日期: '2026-12-18T00:00:00.000', 开盘: 9, 最高: 11, 最低: 8, 收盘: 10,
  成交量: 100, 成交额: 100000, 涨跌幅: 0, 涨跌额: 0, 振幅: 30, 换手率: 1 };

type Reply = (name: string, params: URLSearchParams) => unknown;
async function fixture(t: TestContext, reply: Reply, detail?: Reply, timeoutMs = 1500) {
  const calls: URL[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    calls.push(url);
    const name = url.pathname.split('/').at(-1)!;
    if (req.method !== 'GET' || !/^\/api\/(interfaces|public)\/\w+$/.test(url.pathname)) {
      res.writeHead(405).end();
      return;
    }
    const params = name === history ? ['symbol', 'start_date', 'end_date', 'period', 'adjust']
      : name === tencent ? ['symbol', 'start_date', 'end_date', 'adjust']
      : name === 'stock_sector_spot' ? ['indicator'] : name === 'stock_sector_detail' ? ['sector']
      : name === notices ? ['symbol', 'indicator', 'start_date', 'end_date']
      : name === flow ? ['symbol', 'market'] : name === directory || name.endsWith('_name_em') ? []
      : name === 'stock_financial_analysis_indicator_em' ? ['symbol', 'indicator'] : ['symbol'];
    const body = url.pathname.startsWith('/api/public/') ? reply(name, url.searchParams)
      : detail ? detail(name, url.searchParams) : { name, params: params.map(name => ({ name, required: false })) };
    if (body === 'hang') return;
    if (body === 'redirect') return void res.writeHead(302, { location: '/outside' }).end();
    if (typeof body === 'number') return void res.writeHead(body).end('sensitive upstream error');
    res.setHeader('content-type', 'application/json');
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  // UTC 仍是前一天。
  const client = new AkTools({ port: address.port, timeoutMs, now: () => new Date('2026-12-20T18:00:00Z') });
  return { client, calls, data: () => calls.filter(u => u.pathname.startsWith('/api/public/')) };
}

test('checks the catalog and selects the newest available daily bar, not the last row', async t => {
  const { client, calls, data } = await fixture(t, () => [{ ...quote, other: 1 }, { ...quote, 日期: '2026-12-17' }]);
  const [result] = await client.query({ kind: 'quote', targets: ['000001'] });
  assert.equal(result!.status, 'success');
  assert.deepEqual(result!.rows, [{ ...quote, 日期: range.from }]);
  assert.deepEqual(result!.sources, [history]);
  assert.equal(result!.fetchedAt, '2026-12-20T18:00:00.000Z');
  assert.deepEqual(calls.map(u => u.pathname), ['/api/interfaces/' + history, '/api/public/' + history]);
  assert.equal(data()[0]!.searchParams.get('symbol'), '000001');
  assert.equal(data()[0]!.searchParams.get('end_date'), '20261221');
});

test('requests explicit daily bounds and adjustment; filters before truncation', async t => {
  const { client, data } = await fixture(t, () => [{ ...quote, 日期: '2026-12-17' }, quote, { ...quote, 日期: today }]);
  const [result] = await client.query({ kind: 'quote', targets: ['000001'], range, adjust: 'qfq' });
  assert.deepEqual(Object.fromEntries(data()[0]!.searchParams), {
    symbol: '000001', period: 'daily', adjust: 'qfq', start_date: '20261218', end_date: '20261221',
  });
  assert.deepEqual(result!.rows.map(r => r.日期), [today, range.from]);
});

test('rejects unspecified targets, other markets, invalid dates and arbitrary routes without network access', async t => {
  const { client, calls } = await fixture(t, () => []);
  for (const query of [
    { kind: 'quote', targets: [] }, { kind: 'quote', targets: ['  '] }, { kind: 'quote', targets: ['00700'] },
    { kind: 'quote', targets: ['900901'] }, { kind: 'quote', targets: ['000001'], range: { from: today, to: range.from } },
    { kind: 'quote', targets: ['000001'], range: { from: '2025-02-29', to: today } },
    { kind: 'quote', targets: ['000001'], _format: 'csv' }, { kind: '../version', targets: ['000001'] },
  ]) await assert.rejects(client.query(query as never));
  assert.equal(calls.length, 0);
});

test('does not execute a data request if its catalog no longer declares the parameter', async t => {
  const { client, data } = await fixture(t, () => [quote], name => ({ name, params: [] }));
  const [result] = await client.query({ kind: 'quote', targets: ['000001'] });
  assert.equal(result!.status, 'upstream_error');
  assert.equal(result!.reason, 'contract');
  assert.equal(data().length, 0);
});

test('distinguishes empty, null, aliases, wrong security, HTTP and malformed data per stock', async t => {
  const responses = [[], [{ ...quote, 收盘: null, 最新价: 1 }], [{ ...quote, 股票代码: '600519' }],
    403, '{', { data: [quote] }, 'redirect', [quote]];
  const { client, calls } = await fixture(t, () => responses.shift());
  const results = await client.query({ kind: 'quote', range, targets: ['000002','000001','000003','000004','000005','000006','000007','000001'] });
  assert.deepEqual(results.map(r => r.status), ['empty', 'missing_fields', 'upstream_error', 'upstream_error',
    'upstream_error', 'upstream_error', 'upstream_error', 'success']);
  assert.equal(results[3]!.httpStatus, 403);
  assert.equal(results[4]!.reason, 'invalid_json');
  assert.equal(results[5]!.reason, 'contract');
  assert.ok(!calls.some(u => u.pathname === '/outside'));
  assert.doesNotMatch(JSON.stringify(results), /sensitive/);
});

test('timeout is not an empty response', async t => {
  const { client } = await fixture(t, () => 'hang', undefined, 100);
  const [result] = await client.query({ kind: 'quote', targets: ['000001'] });
  assert.equal(result!.status, 'upstream_error');
  assert.equal(result!.reason, 'timeout');
});

test('only looks up names when needed, preserving ambiguity and individual results', async t => {
  const { client, data } = await fixture(t, name => name === directory
    ? [{ code: '000001', name: '平安银行' }, { code: '601318', name: '中国平安' }] : [quote]);
  const results = await client.query({ kind: 'quote', targets: ['平安','平安银行','不存在','000001'] });
  assert.deepEqual(results.map(r => r.status), ['ambiguous','success','empty','success']);
  assert.deepEqual(results[0]!.candidates?.map(s => s.code), ['000001','601318']);
  assert.equal(results[1]!.code, '000001');
  assert.deepEqual(data().map(u => u.pathname.split('/').at(-1)), [directory, history, history]);
});

test('reads individual industry and board snapshots as item/value, constituents only on request', async t => {
  const { client, data } = await fixture(t, name => {
    if (name === 'stock_individual_info_em') return [
      { item: '股票代码', value: '000001' }, { item: '股票简称', value: '平安银行' }, { item: '行业', value: '银行' },
    ];
    if (name === 'stock_board_concept_spot_em') return [
      { item: '最新', value: 11 }, { item: '涨跌幅', value: -1 }, { item: '成交额', value: 0 },
    ];
    if (name === 'stock_board_industry_cons_em') return [{ 代码: '000001', 名称: '平安银行', unrelated: 7 }];
    return 404;
  });
  const [industry] = await client.query({ kind: 'industry', targets: ['000001'] });
  assert.deepEqual(industry!.rows, [{ 股票代码: '000001', 股票简称: '平安银行', 行业: '银行' }]);
  const [board] = await client.query({ kind: 'board', category: 'concept', symbol: '可燃冰', view: 'spot' });
  assert.deepEqual(board!.rows, [{ 最新: 11, 涨跌幅: -1, 成交额: 0 }]);
  assert.equal(data().length, 2);
  assert.equal(data()[1]!.searchParams.get('symbol'), '可燃冰');
  const [members] = await client.query({ kind: 'board', category: 'industry', symbol: 'BK0475', view: 'members' });
  assert.deepEqual(members!.rows, [{ 代码: '000001', 名称: '平安银行' }]);
  assert.equal(data()[2]!.searchParams.get('symbol'), 'BK0475');
});

test('limited industry uses the exact CNInfo A-share profile and rejects a different stock', async t => {
  const { client } = await fixture(t, name => name === 'stock_individual_info_em' ? 429
    : [{ A股代码: '000001', A股简称: '平安银行', 所属行业: '货币金融服务' }]);
  const [a, b] = await client.query({ kind: 'industry', targets: ['000001', '600519'] });
  assert.deepEqual(a!.rows, [{ 股票代码: '000001', 股票简称: '平安银行', 行业: '货币金融服务' }]);
  assert.deepEqual(a!.sources, ['stock_individual_info_em', 'stock_profile_cninfo']);
  assert.equal(b!.reason, 'contract');
});

test('limited named boards use THS breadth and turnover without inventing index values or codes', async t => {
  const { client, data } = await fixture(t, name => name.endsWith('_em') ? 429 : [
    { 项目: '板块涨幅', 值: '-2.23%' }, { 项目: '涨跌家数', 值: '141/938' },
    { 项目: '成交额(亿)', 值: '3725.22' }, { 项目: '昨收', 值: '1173.57' },
  ]);
  const [overview] = await client.query({ kind: 'board', category: 'concept', view: 'overview', symbol: '人工智能' });
  assert.deepEqual(overview!.rows, [{ 板块名称: '人工智能', 涨跌幅: -2.23, 上涨家数: 141, 下跌家数: 938, 成交额: 372522000000 }]);
  assert.deepEqual(overview!.unavailableFields, ['板块代码', '最新价']);
  assert.equal(overview!.sources.at(-1), 'stock_board_concept_info_ths');
  const [spot] = await client.query({ kind: 'board', category: 'industry', view: 'spot', symbol: '银行' });
  assert.equal(spot!.sources.at(-1), 'stock_board_industry_info_ths');
  assert.deepEqual(spot!.unavailableFields, ['最新']);
  assert.equal(data().at(-1)!.searchParams.get('symbol'), '银行');
  const [bk] = await client.query({ kind: 'board', category: 'industry', view: 'spot', symbol: 'BK0475' });
  assert.equal(bk!.httpStatus, 429);
  assert.equal(data().length, 5);
});

test('limited boards reject placeholder numbers and duplicate THS keys', async t => {
  const { client } = await fixture(t, (name, params) => name.endsWith('_em') ? 429 : [
    { 项目: '板块涨幅', 值: '0.00%' }, { 项目: '涨跌家数', 值: '0/2' }, { 项目: '成交额(亿)', 值: '--' },
    ...(params.get('symbol') === '银行' ? [{ 项目: '成交额(亿)', 值: '123' }] : []),
  ]);
  for (const [symbol, reason] of [['银行', 'contract'], ['半导体', 'missing_fields']] as const) {
    const [result] = await client.query({ kind: 'board', category: 'industry', view: 'overview', symbol });
    assert.equal(result!.reason, reason);
  }
});

test('a shared Eastmoney rate limit spares other quote endpoints but leaves notices and recovery available', async t => {
  let limited = true;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { client, data } = await fixture(t, name => {
    if (name === flow) return 429;
    if (name === notices) return [notice(18)];
    if (name === tencent) return [txRow];
    if (name === history) return limited ? 429 : [quote];
    return 404;
  }, name => ({
    name, rate_limit: [history, flow].includes(name) ? 'eastmoney_push2' : null,
    params: ['symbol', 'indicator', 'start_date', 'end_date', 'period', 'adjust', 'market'].map(name => ({ name, required: false })),
  }));
  const targets = ['000001'];
  const [net] = await client.query({ kind: 'flow', measure: 'net', targets });
  assert.equal(net!.httpStatus, 429);
  const [turnover] = await client.query({ kind: 'flow', measure: 'turnover', targets });
  assert.deepEqual(turnover!.rows, [{ 日期: today, 成交额: txRow.amount }]);
  assert.deepEqual(turnover!.sources, [tencent]);
  assert.equal((await client.query({ kind: 'notices', targets, limit: 1 }))[0]!.status, 'success');
  assert.deepEqual(data().map(url => url.pathname.split('/').at(-1)), [flow, tencent, notices]);
  limited = false;
  t.mock.timers.tick(301000);
  assert.equal((await client.query({ kind: 'quote', targets }))[0]!.rows[0]!.收盘, quote.收盘);
  assert.equal(data().at(-1)!.pathname, '/api/public/' + history);
});

test('limited members only use an exact Sina sector and its declared label', async t => {
  const { client, data } = await fixture(t, (name, params) => {
    if (name.endsWith('_em')) return 429;
    if (name === 'stock_sector_spot') return [{ 板块: '白酒概念', label: 'gn_bjgn', 公司家数: 1 }];
    if (name === 'stock_sector_detail' && params.get('sector') === 'gn_bjgn') return [{ code: '600197', name: '伊力特' }];
    return 404;
  });
  const members = (symbol: string) => client.query({ kind: 'board', category: 'concept', view: 'members', symbol });
  const [match] = await members('白酒概念');
  assert.deepEqual(match!.rows, [{ 代码: '600197', 名称: '伊力特' }]);
  assert.equal(data()[1]!.searchParams.get('indicator'), '概念');
  assert.equal((await members('白酒'))[0]!.httpStatus, 429);
  assert.equal(data().filter(u => u.pathname.endsWith('stock_sector_detail')).length, 1);
});

test('flags incomplete Sina member lists instead of presenting them as complete', async t => {
  const { client } = await fixture(t, name => name.endsWith('_em') ? 429
    : name === 'stock_sector_spot' ? [{ 板块: '白酒概念', label: 'gn_bjgn', 公司家数: 2 }]
    : [{ code: '600197', name: '伊力特' }]);
  const [result] = await client.query({ kind: 'board', category: 'concept', view: 'members', symbol: '白酒概念' });
  assert.equal(result!.status, 'truncated');
  assert.deepEqual(result!.rows, [{ 代码: '600197', 名称: '伊力特' }]);
});

test('returns only a named board from the board directory; flags capped constituent results', async t => {
  const { client } = await fixture(t, name => name === 'stock_board_industry_name_em' ? [
    { 板块名称: '银行', 板块代码: 'BK0475', 最新价: 15, 涨跌幅: -1, 上涨家数: 1, 下跌家数: 2 },
    { 板块名称: '其他', 板块代码: 'BK0011' },
  ] : Array.from({ length: 501 }, (_, n) => ({ 代码: String(600000 + n), 名称: '测试' + n })));
  const [snapshot] = await client.query({ kind: 'board', category: 'industry', symbol: '银行', view: 'overview' });
  assert.equal(snapshot!.rows.length, 1);
  assert.equal(snapshot!.rows[0]!.上涨家数, 1);
  const [members] = await client.query({ kind: 'board', category: 'concept', symbol: 'BK0011', view: 'members' });
  assert.equal(members!.status, 'truncated');
  assert.equal(members!.rows.length, 500);
});

const financial = { SECURITY_CODE: '600519', REPORT_DATE: '2024-12-31 00:00:00', NOTICE_DATE: '2025-04-03 00:00:00', CURRENCY: 'CNY' };
test('selects disclosed reports by date, supports explicit year and quarter without substituting periods', async t => {
  const { client, data } = await fixture(t, name => {
    if (name === 'stock_profit_sheet_by_report_em') return [
      { ...financial, OPERATE_INCOME: 10, NETPROFIT: 2, PARENT_NETPROFIT: 1, other: 99 },
      { ...financial, REPORT_DATE: '2026-09-30', NOTICE_DATE: '2026-12-22', NETPROFIT: 77 },
      { ...financial, REPORT_DATE: '2024-09-30', NOTICE_DATE: '2024-10-30', NETPROFIT: 0 },
    ];
    if (name === 'stock_balance_sheet_by_report_em') return [{ ...financial, TOTAL_ASSETS: 4, TOTAL_LIABILITIES: 3, TOTAL_EQUITY: 1 }];
    if (name === 'stock_cash_flow_sheet_by_report_em') return [{ ...financial, NETCASH_OPERATE: 4, NETCASH_INVEST: -2, NETCASH_FINANCE: -1 }];
    return 404;
  });
  const base = { kind: 'report', targets: ['600519'], sheet: 'profit' } as const;
  const ask = (period?: string) => client.query({ ...base, targets: [...base.targets], period, fields: ['NETPROFIT'] });
  const [latest] = await ask();
  assert.equal(latest!.rows[0]!.REPORT_DATE, '2024-12-31');
  assert.equal(latest!.rows[0]!.NOTICE_DATE, '2025-04-03');
  assert.equal(latest!.rows[0]!.NETPROFIT, 2);
  assert.ok(!('other' in latest!.rows[0]!) && !('OPERATE_INCOME' in latest!.rows[0]!));
  assert.equal((await ask('2024-Q3'))[0]!.rows[0]!.NETPROFIT, 0);
  assert.equal((await ask('2024'))[0]!.rows[0]!.NETPROFIT, 2);
  assert.equal((await ask('2023-Q2'))[0]!.status, 'empty');
  for (const sheet of ['balance', 'cashflow'] as const) {
    const [report] = await client.query({ kind: 'report', targets: ['600519'], sheet });
    assert.equal(report!.rows[0]![sheet === 'balance' ? 'TOTAL_ASSETS' : 'NETCASH_OPERATE'], 4);
  }
  assert.ok(data().every(url => url.searchParams.get('symbol') === 'SH600519'));
  await assert.rejects(client.query({ kind: 'report', targets: ['600519'], sheet: 'profit', fields: ['TOTAL_ASSETS'] }));
});

test('uses the indicator endpoint with a market suffix and requires the requested metric', async t => {
  const { client, data } = await fixture(t, () => [{ SECURITY_CODE: '000001', REPORT_DATE: '2026-09-30', ROEJQ: 8, EPSJB: null }]);
  const ask = (field: string) => client.query({ kind: 'report', targets: ['000001'], sheet: 'metrics', fields: [field] });
  assert.equal((await ask('ROEJQ'))[0]!.rows[0]!.ROEJQ, 8);
  assert.equal((await ask('EPSJB'))[0]!.status, 'missing_fields');
  assert.equal(data()[0]!.pathname, '/api/public/stock_financial_analysis_indicator_em');
  assert.deepEqual(Object.fromEntries(data()[0]!.searchParams), { symbol: '000001.SZ', indicator: '按报告期' });
});

const notice = (day: number) => ({
  代码: '000001', 名称: '平安银行', 公告标题: '公告' + day, 公告类型: '财务报告',
  公告日期: '2026-12-' + String(day).padStart(2, '0') + 'T00:00:00.000',
  网址: 'https://data.eastmoney.com/notices/detail/000001/AN' + day + '.html',
});

test('announcement candidates keep source links, keep tomorrow but skip duplicates and later dates before limiting to ten', async t => {
  const { client, data } = await fixture(t, () => [notice(23), notice(22), notice(21), ...Array.from({ length: 12 }, (_, i) => notice(i + 10))]);
  const [result] = await client.query({ kind: 'notices', targets: ['000001'] });
  assert.equal(result!.rows.length, 10);
  assert.equal(result!.rows[0]!.网址, notice(22).网址);
  assert.equal(result!.rows.at(-1)!.公告日期, '2026-12-13');
  assert.equal(data()[0]!.pathname, '/api/public/' + notices);
  assert.equal(data()[0]!.searchParams.get('indicator'), '全部');
  assert.equal(data().length, 1);
});

for (const partialFirst of [true, false]) {
  test('notice URL deduplication prefers the complete record before limiting: partial first=' + partialFirst, async t => {
    const partial = { ...notice(21), 公告类型: null };
    const pair = partialFirst ? [partial, notice(21)] : [notice(21), partial];
    const { client } = await fixture(t, () => [...pair, notice(20), notice(19)]);
    const [result] = await client.query({ kind: 'notices', targets: ['000001'], limit: 2 });
    assert.deepEqual(result!.rows.map(row => [row.公告标题, row.公告类型]), [['公告21', '财务报告'], ['公告20', '财务报告']]);
  });
}

test('a missing stock code never exempts a notice from date filtering', async t => {
  const { client } = await fixture(t, () => [{ ...notice(23), 代码: null }, notice(21)]);
  const [recent] = await client.query({ kind: 'notices', targets: ['000001'], limit: 1 });
  const [dated] = await client.query({ kind: 'notices', targets: ['000001'], range: { from: '2026-12-22', to: '2026-12-22' } });
  assert.equal(dated!.status, 'empty');
  assert.deepEqual(recent!.rows.map(row => row.公告标题), ['公告21']);
});

test('an older mismatched code cannot displace the newest announcement', async t => {
  const { client } = await fixture(t, () => [{ ...notice(18), 代码: '600519' }, notice(21), notice(20)]);
  const [result] = await client.query({ kind: 'notices', targets: ['000001'], limit: 1 });
  assert.deepEqual(result!.rows.map(row => row.公告标题), ['公告21']);
});

test('the newest complete row wins when duplicate URLs have conflicting dates', async t => {
  const { client } = await fixture(t, () => [{ ...notice(18), 网址: notice(21).网址 }, notice(20), notice(21)]);
  const [result] = await client.query({ kind: 'notices', targets: ['000001'], limit: 1 });
  assert.deepEqual(result!.rows.map(row => row.公告标题), ['公告21']);
});

test('a partial notice retains its own title but hides a link for another security', async t => {
  const { client } = await fixture(t, () => [{ ...notice(21), 公告类型: null,
    网址: 'https://data.eastmoney.com/notices/detail/600519/AN21.html' }]);
  const output = await answerAnnouncements({ kind: 'notices', targets: ['000001'], range }, client,
    { async read() { throw new Error('invalid candidate'); } }, async () => '不应生成摘要');
  assert.match(output, /2026-12-21｜公告21/);
  assert.doesNotMatch(output, /600519|东方财富候选来源/);
});

test('the complete notice date determines its rank after replacing a partial duplicate', async t => {
  const partial = { ...notice(19), 公告日期: null };
  const { client } = await fixture(t, () => [partial, notice(21), notice(20), notice(19)]);
  const [result] = await client.query({ kind: 'notices', targets: ['000001'], limit: 2 });
  assert.deepEqual(result!.rows.map(row => row.公告标题), ['公告21', '公告20']);
});

test('a duplicate bearing the wrong code cannot mask the complete notice with the same URL', async t => {
  const { client } = await fixture(t, () => [{ ...notice(21), 代码: '600519' }, notice(21), notice(20)]);
  const [result] = await client.query({ kind: 'notices', targets: ['000001'], limit: 2 });
  assert.deepEqual(result!.rows.map(row => row.公告标题), ['公告21', '公告20']);
});

test('a single incomplete notice still shows the verified fields and the missing field', async t => {
  const partial = { ...notice(21), 公告类型: null };
  const { client } = await fixture(t, () => [partial, partial]);
  const output = await answerAnnouncements({ kind: 'notices', targets: ['000001'], range }, client,
    { async read() { throw new Error('invalid candidate'); } }, async () => '不应生成摘要');
  assert.match(output, /\n### 2026-12-21｜公告21/);
  assert.match(output, /缺失或无效：公告类型/);
  assert.ok(output.includes('[东方财富候选来源](' + partial.网址 + ')'));
  assert.equal(output.match(/候选公告字段不完整/g)?.length, 1);
  assert.doesNotMatch(output, /不应生成摘要|未找到符合条件|查看官方原文/);
});

for (const bad of [{ 公告类型: null }, { 公告日期: '2026-13-01' }, { 代码: '600519' }, { 网址: 'file:///private' }]) {
  test('a malformed notice keeps its slot without blocking other announcements: ' + Object.keys(bad)[0], async t => {
    const { client, data } = await fixture(t, () => [
      notice(21), { ...notice(21), 公告标题: '重复标题' }, { ...notice(20), ...bad }, notice(19), notice(18),
    ]);
    const read: string[] = [];
    const output = await answerAnnouncements({ kind: 'notices', targets: ['000001'], limit: 3 }, client, {
      async read(input, code) {
        const row = input as ReturnType<typeof notice>;
        read.push(row.公告标题);
        return { code, name: row.名称, title: row.公告标题, date: row.公告日期, url: row.网址, body: '正文' };
      },
    }, async article => article.title + '摘要');
    assert.deepEqual(read.toSorted(), ['公告19', '公告21']);
    assert.match(output, /已处理 3\/3 条，已完成 2 条摘要，1 条候选字段不完整/);
    assert.match(output, /公告21摘要.*候选公告字段不完整.*公告19摘要/s);
    if ('代码' in bad) {
      assert.match(output, /股票代码不匹配/);
      assert.doesNotMatch(output, /公告20|AN20\.html/);
    } else {
      assert.match(output, /公告20/);
      assert.ok(output.includes('缺失或无效：' + Object.keys(bad)[0]));
      if ('公告日期' in bad) assert.doesNotMatch(output, /2026-13-01/);
      else assert.match(output, /2026-12-20｜公告20/);
      if ('网址' in bad) assert.doesNotMatch(output, /file:|东方财富候选来源/);
      else assert.ok(output.includes('[东方财富候选来源](' + notice(20).网址 + ')'));
    }
    assert.equal(data().length, 1);
  });
}

test('a 302 stock and an unrelated broken directory entry do not block valid name lookups', async t => {
  const { client, data } = await fixture(t, (name, params) => name === directory
    ? [{ code: '000001', name: '平安银行' }, { code: '302132', name: '中航成飞' }, { code: null, name: '缺代码' }]
    : [{ ...quote, 股票代码: params.get('symbol') }]);
  const results = await client.query({ kind: 'quote', targets: ['平安银行', '中航成飞', '缺代码', '302132'] });
  assert.deepEqual(results.map(r => r.status), ['success', 'success', 'missing_fields', 'success']);
  assert.deepEqual(data().slice(1).map(u => u.searchParams.get('symbol')), ['000001', '302132', '302132']);
});

test('an unmatched notice target is distinct from a stock with no announcements', async t => {
  const { client, data } = await fixture(t, name => name === directory
    ? [{ code: '600519', name: '贵州茅台' }] : []);
  const output = await answerAnnouncements({ kind: 'notices', targets: ['贵州矛台', '贵州茅台'], range }, client,
    { async read() { return assert.fail('no candidates'); } }, async () => assert.fail());
  assert.deepEqual(data().map(url => url.pathname.split('/').at(-1)), [directory, notices]);
  assert.match(output, /贵州矛台\n未匹配到股票.*股票代码/);
  assert.match(output, /600519 贵州茅台\n未找到符合条件的公告/);
  assert.equal(output.match(/未找到符合条件的公告/g)?.length, 1);
});

test('an unusable name directory cannot be reported as no matching stocks', async t => {
  const { client } = await fixture(t, () => [{ code: '600519', name: null }]);
  const [result] = await client.query({ kind: 'quote', targets: ['贵州茅台'] });
  assert.equal(result!.status, 'missing_fields');
});

test('an empty announcement date range requires a successful response', async t => {
  const { client, data } = await fixture(t, () => []);
  const [result] = await client.query({ kind: 'notices', targets: ['000001'], range: { from: '2026-12-22', to: '2026-12-22' } });
  assert.equal(result!.status, 'empty');
  assert.deepEqual(result!.rows, []);
  assert.deepEqual(result!.sources, [notices]);
  assert.equal(result!.httpStatus, undefined);
  assert.equal(data()[0]!.searchParams.get('start_date'), '20261222');
});

for (const path of ['interfaces', 'public']) {
  test('a 404 from ' + path + ' is not an empty announcement date range', async t => {
    const { client } = await fixture(t, () => 404, path === 'interfaces' ? () => 404 : undefined);
    const [result] = await client.query({ kind: 'notices', targets: ['002277'], range });
    assert.equal(result!.status, 'upstream_error');
    assert.equal(result!.httpStatus, 404);
  });
}

test('a date range replaces the default notice count and non-HTTP links are rejected', async t => {
  const { client, data } = await fixture(t, (_, params) => params.get('symbol') === '000001'
    ? Array.from({ length: 16 }, (_, i) => notice(i + 1)) : [{ ...notice(4), 代码: '600519', 网址: 'file:///private' }]);
  const [result, bad] = await client.query({ kind: 'notices', targets: ['000001', '600519'], range: { from: '2026-12-02', to: '2026-12-15' } });
  assert.deepEqual(Object.fromEntries(data()[0]!.searchParams), { symbol: '000001', start_date: '20261202', end_date: '20261215', indicator: '全部' });
  assert.equal(result!.rows.length, 14);
  assert.equal(bad!.status, 'missing_fields');
});

const net = { 日期: today, '主力净流入-净额': -21, '主力净流入-净占比': -1 };
const txRow = { date: today, open: 9, close: 10, high: 11, low: 8, volume: 123400, amount: 987600, turnover: 0.0074 };

test('limited quotes switch to Tencent, keeping adjustment, units and explicit field gaps', async t => {
  const { client, data } = await fixture(t, name => name === history ? 429 : [txRow, { ...txRow, date: '2026-12-17' }]);
  const [result, next] = await client.query({ kind: 'quote', range, targets: ['000001', '600519'], adjust: 'qfq' });
  assert.equal(result!.status, 'success');
  assert.deepEqual(result!.sources, [history, tencent]);
  assert.deepEqual(result!.rows, [{ 股票代码: '000001', 日期: today, 开盘: 9, 收盘: 10, 最高: 11, 最低: 8,
    成交量: 1234, 成交额: 987600, 换手率: 0.74 }]);
  assert.deepEqual(result!.unavailableFields, ['涨跌幅', '涨跌额', '振幅']);
  assert.deepEqual(Object.fromEntries(data()[1]!.searchParams), {
    symbol: 'sz000001', adjust: 'qfq', start_date: '20261218', end_date: '20261221',
  });
  assert.deepEqual(next!.sources, [tencent]);
  assert.equal(data()[2]!.searchParams.get('symbol'), 'sh600519');
});

test('limited daily turnover joins Tencent amount by date without requiring other prices', async t => {
  const { client } = await fixture(t, name => name === flow ? [net] : name === history ? 429
    : [{ date: range.from, amount: 123 }, { date: today, amount: 0 }]);
  const [result] = await client.query({ kind: 'flow', targets: ['000001'], range });
  assert.deepEqual(result!.rows, [{ ...net, 成交额: 0 }]);
  assert.deepEqual(result!.sources, [flow, history, tencent]);
});

test('limited quotes never mask a null Tencent amount or a failed alternate as zero', async t => {
  const { client } = await fixture(t, (name, params) => name === history ? 429
    : params.get('symbol') === 'sz000001' ? [{ ...txRow, amount: null, 成交额: 1 }] : 502);
  const [bad, error] = await client.query({ kind: 'quote', range, targets: ['000001', '600519'] });
  assert.equal(bad!.status, 'missing_fields');
  assert.equal(error!.httpStatus, 502);
});
test('default flow never falls back to the last trading day and only requests the specified measure', async t => {
  const { client, data } = await fixture(t, (_, params) => params.get('market') === 'bj' ? [net] : [{ ...net, 日期: range.from }]);
  const results = await client.query({ kind: 'flow', measure: 'net', targets: ['600519', '000001', '920001'] });
  assert.deepEqual(results.map(r => r.status), ['empty', 'empty', 'success']);
  assert.deepEqual(results[2]!.rows, [net]);
  assert.deepEqual(data().map(u => u.searchParams.get('market')), ['sh', 'sz', 'bj']);
  assert.ok(data().every(u => u.pathname === '/api/public/' + flow));
});

test('joins turnover by date, preserves zero and detects a missing matching bar', async t => {
  const { client } = await fixture(t, (name, params) => name === flow ? [net, { ...net, 日期: range.from, '主力净流入-净额': 0 }]
    : params.get('symbol') === '000001' ? [quote, { ...quote, 日期: today, 成交额: 10 }] : [{ ...quote, 股票代码: '600519' }]);
  const [result, gap] = await client.query({ kind: 'flow', targets: ['000001', '600519'], range });
  assert.deepEqual(result!.sources, [flow, history]);
  assert.deepEqual(result!.rows.map(row => [row.日期, row.成交额, row['主力净流入-净额']]),
    [[today, 10, -21], [range.from, quote.成交额, 0]]);
  assert.equal(gap!.status, 'missing_fields');
});

test('flags history outside the 100-day flow window and gets turnover alone from daily data', async t => {
  const { client, data } = await fixture(t, name => name === flow ? Array.from({ length: 100 }, (_, i) => ({
    ...net, 日期: new Date(Date.UTC(2026, 11, 21 - i)).toISOString().slice(0, 10),
  })) : [quote]);
  const [partial] = await client.query({ kind: 'flow', targets: ['000001'], measure: 'net', range: { from: '2026-01-01', to: today } });
  assert.equal(partial!.status, 'truncated');
  const [turnover] = await client.query({ kind: 'flow', targets: ['000001'], measure: 'turnover', range });
  assert.deepEqual(turnover!.rows, [{ 日期: range.from, 成交额: quote.成交额 }]);
  assert.equal(data().length, 2);
});

test('latest queries start with recent data, extending only when needed without overlap', async t => {
  const { client, data } = await fixture(t, (name, params) => {
    const end = params.get('end_date')!;
    if (name === history) return end === '20261221' ? [] : [{ ...quote, 日期: '2026-11-01' }];
    return end === '20261222' ? [notice(18)] : [{ ...notice(1), 公告日期: '2026-09-01' }];
  });
  const [bar] = await client.query({ kind: 'quote', targets: ['000001'] });
  const [news] = await client.query({ kind: 'notices', targets: ['000001'], limit: 2 });
  assert.equal(bar!.rows[0]!.日期, '2026-11-01');
  assert.deepEqual(news!.rows.map(r => r.公告日期), [range.from, '2026-09-01']);
  assert.deepEqual(data().map(u => u.searchParams.get('end_date')), ['20261221','20261121','20261222','20260923']);
  assert.deepEqual(news!.sources, [notices]);
});

test('a canceled batch never starts a later stock', async t => {
  const cancel = new AbortController();
  const { client, data } = await fixture(t, () => { cancel.abort(); return 'hang'; });
  await assert.rejects(client.query({ kind: 'quote', targets: ['000001', '000002'] }, cancel.signal), { name: 'AbortError' });
  assert.equal(data().length, 1);
});

test('tomorrow-only notices include that day and never backfill from today', async t => {
  const { client, data } = await fixture(t, () => [notice(21), notice(22)]);
  const [result] = await client.query({ kind: 'notices', targets: ['000001'], range: { from: '2026-12-22', to: '2026-12-22' } });
  assert.deepEqual(result!.rows.map(r => r.公告日期), ['2026-12-22']);
  assert.equal(data().length, 1);
});
