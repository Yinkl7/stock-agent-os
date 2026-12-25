import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { parseConfig } from '../src/app/config.js';
import { Team } from '../src/core/team.js';
import { buildInvocation, createRunner } from '../src/cli/runner.js';
import type { CardJson } from '../src/im/card.js';
import type { AkQuery, AkResult } from '../src/core/market/types.js';
import { AnnouncementReader, answerAnnouncements } from '../src/core/announcements/index.js';

const candidate: AkResult = {
  target: '600519', code: '600519', name: '贵州茅台',
  fetchedAt: '2026-12-22T12:00:00.000Z', sources: ['stock_individual_notice_report'],
  rows: [{
    代码: '600519', 名称: '贵州茅台', 公告标题: '贵州茅台董事会决议公告', 公告类型: '董事会公告',
    公告日期: '2026-12-12', 网址: 'https://data.eastmoney.com/notices/detail/600519.html',
  }], status: 'success',
};

function response(body: unknown, contentType = 'application/json') {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status: 200, headers: { 'content-type': contentType },
  });
}

function textPdf(text: string): Uint8Array {
  const chinese = /\p{Script=Han}/u.test(text);
  const token = chinese ? '<' + Buffer.from(text, 'utf16le').swap16().toString('hex') + '>' : '(' + text + ')';
  const content = 'BT /F1 12 Tf 72 720 Td ' + token + ' Tj ET';
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 2400 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >> endobj',
    `4 0 obj << /Length ${content.length} >> stream\n${content}\nendstream endobj`,
    ...(chinese ? [
      '5 0 obj << /Type /Font /Subtype /Type0 /BaseFont /SimSun /Encoding /UniGB-UCS2-H /DescendantFonts [6 0 R] >> endobj',
      '6 0 obj << /Type /Font /Subtype /CIDFontType2 /BaseFont /SimSun /FontDescriptor 7 0 R /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> >> endobj',
      '7 0 obj << /Type /FontDescriptor /FontName /SimSun /Flags 4 /FontBBox [0 -200 1000 900] /Ascent 900 /Descent -200 /CapHeight 750 /ItalicAngle 0 /StemV 80 >> endobj',
    ] : ['5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj']),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const object of objects) { offsets.push(Buffer.byteLength(pdf)); pdf += `${object}\n`; }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new Uint8Array(Buffer.from(pdf, 'latin1'));
}

const noticeMessage = { messageId: 'm', chatId: 'c', senderOpenId: 'u', text: '查 600519 最近公告' };
function noticeCards() {
  const config = parseConfig({
    teamLeader: 'news-assistant', cliTimeoutMs: 1000,
    bots: [{ id: 'news-assistant', role: '资讯助手', systemPrompt: '资讯助手', defaultCli: 'claude', workspace: '.', appIdEnv: 'ID', appSecretEnv: 'SECRET' }],
  }, { ID: 'cli_0000000000000001', SECRET: 'secret' });
  const cards: string[] = [];
  const ports = {
    async replyCard(_bot: string, _message: string, card: CardJson) { cards.push(JSON.stringify(card)); return 'card'; },
    async updateCard(_bot: string, _message: string, card: CardJson) { cards.push(JSON.stringify(card)); },
  };
  return { config, cards, ports };
}

test('announcement card acknowledges before AKTools and cancels in-flight work', async () => {
  const { config, cards, ports } = noticeCards();
  let onStarted!: (signal?: AbortSignal) => void;
  const started = new Promise<AbortSignal | undefined>(resolve => { onStarted = resolve; });
  const team = new Team(config, async () => assert.fail(), async () => {}, ports, {
    async query(_query, signal) {
      onStarted(signal);
      if (signal) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return [{ ...candidate, status: 'empty', rows: [] }];
    },
  });
  const pending = team.handle('news-assistant', noticeMessage);
  const signal = await started;
  assert.match(cards[0] ?? '', /正在查询公告/);
  const taskId = JSON.parse(cards[0]!).body.elements.at(-1).behaviors[0].value.taskId;
  await team.handleCardAction('news-assistant', { operatorOpenId: 'u', messageId: 'card', value: { action: 'cancel_task', taskId } });
  await pending;
  assert.equal(signal?.aborted, true);
  assert.match(cards.at(-1)!, /已取消/);
});

for (const failure of ['initial', 'update', 'continuation']) {
  test('announcement falls back to text for unsent results on card failure: ' + failure, async () => {
    const { config, cards, ports } = noticeCards();
    const texts: string[] = [];
    const url = 'https://static.cninfo.com.cn/finalpage/test.PDF';
    const team = new Team(config, async () => ({ action: 'reply', text: '首段摘要' + '文'.repeat(4050) + '末段摘要', targetBotId: '', instruction: '' }),
      async (_bot, _message, text) => { texts.push(text); }, {
        async replyCard(bot, message, card) {
          if (failure === 'initial' || (cards.length && failure === 'continuation')) throw new Error('发送卡片失败');
          return ports.replyCard(bot, message, card);
        },
        async updateCard(bot, message, card) {
          if (failure === 'update') throw new Error('更新卡片失败');
          return ports.updateCard(bot, message, card);
        },
      }, { async query() { return [candidate]; } }, {
        async read() { return { code: '600519', name: '贵州茅台', title: '决议', date: '2026-12-12', url, body: '正文' }; },
      });
    await team.handle('news-assistant', noticeMessage);
    if (failure === 'initial') assert.match(texts[0]!, /正在查询公告/);
    assert.equal([...cards, ...texts].join('').match(/首段摘要/g)?.length, 1);
    assert.match(texts.at(-1) ?? '', /末段摘要/);
    assert.ok(texts.at(-1)?.includes(url));
  });
}

test('one matching announcement shows 1/1 in the final card after date filtering and deduplication', async () => {
  const { config, cards, ports } = noticeCards();
  const row = candidate.rows[0]!;
  const rows = [{ ...row, 公告日期: '2026-12-11' }, { ...row, 公告类型: '' }, row,
    { ...row, 公告标题: '同一网址的另一种标题' }, ...Array(10).fill(row)];
  let reads = 0;
  const team = new Team(config, async () => ({ action: 'reply', text: '决议摘要', targetBotId: '', instruction: '' }),
    async () => assert.fail(), ports, { async query() { return [{ ...candidate, rows }]; } }, {
      async read() {
        reads++;
        return { code: '600519', name: '贵州茅台', title: '决议', date: '2026-12-12', url: 'https://www.cninfo.com.cn/', body: '正文' };
      },
    });
  await team.handle('news-assistant', { ...noticeMessage, text: '查600519 2026-12-12公告' });
  assert.equal(reads, 1);
  assert.match(cards.at(-1)!, /已处理 1\/1 条/);
  assert.doesNotMatch(cards.join(''), /1\/10|仅展示最近|2026-12-11/);
});

test('progress counts processed announcements separately from successful summaries and failures', async () => {
  const rows = ['读取失败', '生成失败', '成功', '超出上限'].map((公告标题, i) => ({ ...candidate.rows[0]!, 公告标题, 网址: 'https://data.eastmoney.com/' + i }));
  const updates: string[] = [];
  const output = await answerAnnouncements({ kind: 'notices', targets: ['600519'], limit: 3 }, {
    async query() { return [{ ...candidate, rows }]; },
  }, { async read(input) {
    const title = (input as typeof rows[number]).公告标题;
    if (title === '读取失败') throw new Error('no PDF');
    return { code: '600519', name: '贵州茅台', title, date: '2026-12-12', url: 'https://www.cninfo.com.cn/', body: '正文' };
  } }, async article => {
    if (article.title === '生成失败') throw new Error('no summary');
    return '有效摘要';
  }, undefined, detail => updates.push(detail));
  assert.deepEqual(updates.map(text => text.match(/已处理 (\d+\/\d+) 条/)?.[1]), ['0/3', '1/3', '2/3', '3/3']);
  for (const text of [updates.at(-1)!, output]) {
    assert.match(text, /已处理 3\/3 条/);
    assert.match(text, /已完成 1 条摘要/);
    assert.match(text, /1 条正文读取失败/);
    assert.match(text, /1 条摘要生成失败/);
    assert.doesNotMatch(text, /超出上限/);
  }
});

test('announcement deadline stops Claude and returns earlier summaries without trying more candidates', async () => {
  const { config, cards, ports } = noticeCards();
  config.cliTimeoutMs = 1500;
  let calls = 0;
  const rows = [1, 2, 3, 4, 5].map(n => ({ ...candidate.rows[0], 公告标题: '公告' + n, 网址: 'https://data.eastmoney.com/' + n }));
  const team = new Team(config, async (_bot, _prompt, signal) => {
    if (++calls === 1) return { action: 'reply', text: '第一份摘要', targetBotId: '', instruction: '' };
    if (signal) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    throw new Error('中止');
  }, async () => {}, ports, { async query() { return [{ ...candidate, rows }]; } }, {
    async read() { return { code: '600519', name: '贵州茅台', title: '决议', date: '2026-12-12', url: 'https://www.cninfo.com.cn/', body: '公告正文' }; },
  });
  await team.handle('news-assistant', noticeMessage);
  assert.equal(calls, 3); // 一条完成，默认两条在途，超时后不再启动下一条。
  assert.ok(cards.slice(1, -1).some(card => card.includes('已处理 1/5 条')));
  assert.ok(cards.slice(1, -1).some(card => card.includes('第一份摘要') && card.includes('查看官方原文')));
  assert.match(cards.at(-1)!, /第一份摘要/);
  assert.match(cards.at(-1)!, /超时/);
});

test('announcement CLI uses the configured user provider without enabling workspace settings or tools', () => {
  const { args } = buildInvocation('claude', 'schema.json', 'announcement-summarizer');
  assert.ok(!args.includes('--json-schema'));
  assert.ok(buildInvocation('claude', 'schema.json', 'news-assistant').args.includes('--json-schema'));
  assert.ok(buildInvocation('claude', 'schema.json', 'ceo').args.includes('--json-schema'));
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.deepEqual(JSON.parse(args[args.indexOf('--mcp-config') + 1]!), { mcpServers: {} });
  assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]!).disableAllHooks, true);
});

test('announcement concurrency defaults to two and cannot exceed three', () => {
  assert.equal(noticeCards().config.announcementConcurrency, 2);
  const input = { teamLeader: 'news-assistant', announcementConcurrency: 3,
    bots: [{ id: 'news-assistant', role: '资讯助手', systemPrompt: '资讯助手', defaultCli: 'claude', workspace: '.', appIdEnv: 'ID', appSecretEnv: 'SECRET' }] };
  const env = { ID: 'cli_0000000000000001', SECRET: 'secret' };
  assert.equal(parseConfig(input, env).announcementConcurrency, 3);
  assert.throws(() => parseConfig({ ...input, announcementConcurrency: 4 }, env));
});

test('announcement summaries run with at most three concurrent readers', async () => {
  let active = 0;
  let peak = 0;
  const rows = Array.from({ length: 5 }, (_, index) => ({
    ...candidate.rows[0]!, 公告标题: '公告' + (index + 1), 网址: 'https://data.eastmoney.com/' + index,
  }));
  const output = await answerAnnouncements({ kind: 'notices', targets: ['600519'], limit: 5 }, {
    async query() { return [{ ...candidate, rows }]; },
  }, { async read(input) {
    const title = String((input as Record<string, unknown>).公告标题);
    return { code: '600519', name: '贵州茅台', title, date: '2026-12-12',
      url: 'https://static.cninfo.com.cn/' + title + '.PDF', body: '公告正文' };
  } }, async article => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, article.title === '公告1' ? 30 : 5));
    active--;
    return '摘要：' + article.title;
  }, undefined, undefined, 3);
  assert.equal(peak, 3);
  assert.deepEqual(output.match(/摘要：公告\d/g), rows.map(row => '摘要：' + row.公告标题));
  assert.equal((output.match(/\[查看官方原文\]/g) ?? []).length, 5);
});

test('only announcement summaries accept plain Claude results and reject errors or empty text', async () => {
  const bot = { ...noticeCards().config.bots[0]!, id: 'announcement-summarizer' };
  const run = createRunner(3000, [], undefined, () => ({ command: process.execPath,
    args: ['-e', 'process.stdin.pipe(process.stdout)'] }));
  const reply = { type: 'result', subtype: 'success', is_error: false, result: ' 决议通过。 ' };
  assert.deepEqual(await run(bot, JSON.stringify(reply)), {
    action: 'reply', text: '决议通过。', targetBotId: '', instruction: '',
  });
  for (const invalid of [{ result: ' ' }, { is_error: true }, { subtype: 'error_max_turns' }]) {
    await assert.rejects(run(bot, JSON.stringify({ ...reply, ...invalid })), /格式无效/);
  }
  await assert.rejects(run({ ...bot, id: 'ceo' }, JSON.stringify(reply)), /格式无效/);
});

test('a successful but empty Claude summary is retried once with the same input', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'empty-summary-'));
  try {
    const bot = { ...noticeCards().config.bots[0]!, id: 'announcement-summarizer', workspace: directory };
    const run = createRunner(3000, [], undefined, () => ({ command: process.execPath, args: ['-e', `
      const fs = require('node:fs');
      const input = fs.readFileSync(0, 'utf8');
      fs.appendFileSync('attempts', 'x');
      const result = fs.statSync('attempts').size === 2 ? input : '';
      console.log(JSON.stringify({type: 'result', subtype: 'success', is_error: false, result}));
    `] }));
    assert.equal((await run(bot, '公告摘要')).text, '公告摘要');
    await assert.rejects(run(bot, '再试'), /格式无效/);
    assert.equal((await stat(join(directory, 'attempts'))).size, 4);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('one summary failure keeps its official link and continues within the requested notice count', async () => {
  const rows = [1, 2, 3].map(n => ({ ...candidate.rows[0], 公告标题: '公告' + n, 网址: 'https://data.eastmoney.com/' + n }));
  const output = await answerAnnouncements({ kind: 'notices', targets: ['600519'], limit: 2 }, {
    async query() { return [{ ...candidate, rows }]; },
  }, { async read(input) {
    const title = String((input as Record<string, unknown>).公告标题);
    return { code: '600519', name: '贵州茅台', title, date: '2026-12-12',
      url: 'https://static.cninfo.com.cn/' + title.slice(-1) + '.PDF', body: '正文' };
  } }, async article => {
    if (article.title === '公告1') throw new Error('internal detail');
    return '摘要：' + article.title;
  });
  assert.match(output, /公告1\nClaude 摘要生成失败/);
  assert.ok(output.includes('https://static.cninfo.com.cn/1.PDF'));
  assert.match(output, /摘要：公告2/);
  assert.match(output, /已完成 1 条摘要/);
  assert.doesNotMatch(output, /公告3|internal detail|东方财富/);
});

test('CLI authentication failure preserves the verified link and stops repeated summary attempts', async () => {
  let calls = 0;
  const output = await answerAnnouncements({ kind: 'notices', targets: ['600519'] }, {
    async query() { return [{ ...candidate, rows: [candidate.rows[0]!, { ...candidate.rows[0], 公告标题: '第二条', 网址: 'https://data.eastmoney.com/2' }] }]; },
  }, { async read(input) {
    if ((input as Record<string, unknown>).公告标题 === '第二条') await new Promise(resolve => setImmediate(resolve));
    return { code: '600519', name: '贵州茅台', title: '决议', date: '2026-12-12', url: 'https://static.cninfo.com.cn/fixture.PDF', body: '已提取正文' };
  } },
  async () => { calls++; throw new Error('AI CLI 异常退出，退出码 1 stderr_category=empty output_category=authentication output_subtype=success output_detail=login_required'); });
  assert.equal(calls, 1);
  assert.match(output, /Claude.*认证/);
  assert.match(output, /已处理 1\/2 条，已完成 0 条摘要，1 条摘要生成失败/);
  assert.ok(output.includes('https://static.cninfo.com.cn/fixture.PDF'));
  assert.doesNotMatch(output, /正文读取失败|候选已查完|东方财富/);
});

test('without a PDF, matching CNInfo HTML is never fetched or summarized', async () => {
  const previousFetch = globalThis.fetch;
  const requested: string[] = [];
  const requestSignals: AbortSignal[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    requested.push(url.href);
    if (init?.signal instanceof AbortSignal) requestSignals.push(init.signal);
    if (url.pathname === '/new/information/topSearch/query') {
      return response([{ code: '600519', orgId: 'gssh0600519', category: 'A股', type: 'shj' }]);
    }
    if (url.pathname === '/new/hisAnnouncement/query') {
      return response({ announcements: [{
        secCode: '600519', secName: '贵州茅台', orgId: 'gssh0600519', announcementId: '1234567890',
        announcementTitle: '贵州茅台董事会决议公告', announcementTime: Date.parse('2026-12-12T00:00:00+08:00'),
      }], hasMore: false });
    }
    if (url.pathname === '/new/disclosure/detail') {
      return response('<html><head><title>贵州茅台董事会决议公告</title></head><body><main><nav>历史公告</nav><article>董事会审议通过年度经营计划，公告披露了会议日期、表决事项和后续安排。议案全文请见附件。<footer>网站备案信息</footer></article></main></body></html>', 'text/html');
    }
    return new Response('unexpected URL', { status: 404 });
  };

  const config = parseConfig({
    teamLeader: 'news-assistant',
    bots: [{ id: 'news-assistant', role: '资讯助手', systemPrompt: '资讯助手', defaultCli: 'claude', workspace: '.', appIdEnv: 'APP_ID', appSecretEnv: 'APP_SECRET' }],
  }, { APP_ID: 'cli_0000000000000001', APP_SECRET: 'secret' });
  const calls: Array<{ botId: string; prompt: string }> = [];
  const replies: string[] = [];
  const team = new Team(config, async (bot, prompt) => {
    calls.push({ botId: bot.id, prompt });
    return { action: 'reply', text: '董事会审议通过年度经营计划，并披露会议日期、表决事项及后续安排。', targetBotId: '', instruction: '' };
  }, async (_bot, _message, text) => { replies.push(text); }, undefined, {
    async query(query: AkQuery) {
      assert.deepEqual(query, { kind: 'notices', targets: ['600519'], limit: 10 });
      return [candidate];
    },
  });

  try {
    await team.handle('news-assistant', { messageId: 'notice-1', chatId: 'c1', senderOpenId: 'u1', text: '查 600519 最近公告' });
  } finally {
    globalThis.fetch = previousFetch;
  }

  assert.equal(calls.length, 0);
  assert.match(replies[0] ?? '', /未核实/);
  assert.match(replies[0] ?? '', /东方财富候选来源/);
  assert.ok(!requested.some(url => url.includes('/new/disclosure/detail')));
  assert.ok(requested.some(url => url.includes('/new/hisAnnouncement/query')));
  assert.ok(requestSignals.length > 0, 'official HTTP requests use a timeout signal');
});

test('notice reader rejects a redirect outside the official host allowlist', async () => {
  const previousFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    requested.push(url.href);
    if (url.pathname === '/new/information/topSearch/query') {
      return response([{ code: '600519', orgId: 'gssh0600519', category: 'A股', type: 'shj' }]);
    }
    return new Response(null, {
      status: 302,
      headers: { location: 'https://attacker.example/collect' },
    });
  };

  let output = '';
  try {
    output = await answerAnnouncements({ kind: 'notices', targets: ['600519'] }, {
      async query() { return [candidate]; },
    }, new AnnouncementReader(), async article => article.body);
  } finally {
    globalThis.fetch = previousFetch;
  }

  assert.match(output, /巨潮资讯暂不可用/);
  assert.ok(requested.every(url => !url.startsWith('https://attacker.example/')));
});

test('notice query extracts text from the official PDF attachment before asking Claude to summarize', async () => {
  const previousFetch = globalThis.fetch;
  const calls: string[] = [];
  const pdf = textPdf('证券代码：600519 The board approved the annual operating plan and disclosed the vote result.');
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.href);
    if (url.pathname === '/new/information/topSearch/query') {
      return response([{ code: '600519', orgId: 'gssh0600519', category: 'A股', type: 'shj' }]);
    }
    if (url.pathname === '/new/hisAnnouncement/query') {
      return response({ announcements: [{
        secCode: '600519', secName: '贵州茅台', orgId: 'gssh0600519', announcementId: '1234567890',
        announcementTitle: '贵州茅台董事会决议公告', announcementTime: Date.parse('2026-12-12T00:00:00+08:00'),
        adjunctUrl: 'finalpage/2026-12-12/1234567890.PDF', adjunctType: 'PDF',
      }], hasMore: false });
    }
    if (url.pathname === '/new/disclosure/detail') {
      return response('<html><body>当前页面加载失败，请刷新后再试。如有疑问，请联系客服。</body></html>', 'text/html');
    }
    if (url.hostname === 'static.cninfo.com.cn') {
      return new Response(Buffer.from(pdf), { status: 200, headers: { 'content-type': 'application/pdf' } });
    }
    return new Response('unexpected URL', { status: 404 });
  };

  const config = parseConfig({
    teamLeader: 'news-assistant',
    bots: [{ id: 'news-assistant', role: '资讯助手', systemPrompt: '资讯助手', defaultCli: 'claude', workspace: '.', appIdEnv: 'APP_ID', appSecretEnv: 'APP_SECRET' }],
  }, { APP_ID: 'cli_0000000000000001', APP_SECRET: 'secret' });
  const prompts: string[] = [];
  const replies: string[] = [];
  const team = new Team(config, async (_bot, prompt) => {
    prompts.push(prompt);
    return { action: 'reply', text: 'The board approved the annual operating plan and disclosed the vote result.', targetBotId: '', instruction: '' };
  }, async (_bot, _message, text) => { replies.push(text); }, undefined, {
    async query() { return [candidate]; },
  });

  try {
    await team.handle('news-assistant', { messageId: 'notice-pdf', chatId: 'c1', senderOpenId: 'u1', text: '查 600519 最近公告' });
  } finally {
    globalThis.fetch = previousFetch;
  }

  assert.ok(calls.some(url => url.startsWith('https://static.cninfo.com.cn/')));
  assert.ok(!calls.some(url => url.includes('/new/disclosure/detail')));
  assert.match(prompts[0] ?? '', /The board approved the annual operating plan/);
  assert.match(prompts[0] ?? '', /纯文本/);
  assert.match(prompts[0] ?? '', /100.{1,3}150 个中文字符/);
  assert.match(replies[0] ?? '', /The board approved the annual operating plan/);
});

const officialText = '贵州茅台董事会决议公告 贵州茅台董事会审议通过年度经营计划，公告披露了会议日期、表决事项和后续安排。';

test('PDF extraction also works when launched from a module-mode Node command', async () => {
  const pdf = Buffer.from(textPdf('股票代码：600519 The board approved the annual plan and disclosed the vote result.')).toString('base64');
  const program = `
    import {pdfArticle} from './src/core/announcements/pdf.ts';
    const article = await pdfArticle('600519', '贵州茅台', '公告', '2026-12-12',
      new URL('https://static.cninfo.com.cn/finalpage/123.PDF'), new Uint8Array(Buffer.from('${pdf}', 'base64')));
    process.stdout.write(article.body);
  `;
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', program]);
  assert.match(stdout, /The board approved the annual plan/);
});

test('cancelling PDF extraction rejects the read and leaves the main event loop responsive', async t => {
  const controller = new AbortController();
  const reason = new Error('cancel PDF extraction');
  let timerRan = false;
  const pdf = textPdf('The board approved the annual plan. '.repeat(20_000));
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.pathname.endsWith('/topSearch/query')) return response([{ code: '600519', orgId: 'org' }]);
    if (url.pathname.endsWith('/hisAnnouncement/query')) return response({ announcements: [{
      secCode: '600519', secName: '贵州茅台', orgId: 'org', announcementId: '123',
      announcementTitle: '贵州茅台董事会决议公告', announcementTime: Date.parse('2026-12-12T00:00:00+08:00'),
      adjunctUrl: 'finalpage/2026-12-12/123.PDF', adjunctType: 'PDF',
    }] });
    if (url.hostname === 'static.cninfo.com.cn') {
      setTimeout(() => { timerRan = true; controller.abort(reason); }, 20);
      return new Response(Buffer.from(pdf));
    }
    throw new Error('unexpected URL');
  });
  const started = Date.now();
  await assert.rejects(new AnnouncementReader().read(candidate.rows[0], '600519', controller.signal), error => error === reason);
  assert.equal(timerRan, true);
  assert.ok(Date.now() - started < 1500, 'cancellation must interrupt extraction promptly');
});

for (const scenario of ['failed company lookup', 'failed notice lookup', 'HTML attachment'] as const) {
  test('unavailable PDF metadata never triggers a summary or HTML request: ' + scenario, async t => {
    const requested: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: URL) => {
      requested.push(url.href);
      if (url.pathname.endsWith('/topSearch/query')) return Response.json([{ code: '600519', orgId: 'org' }],
        { status: scenario === 'failed company lookup' ? 502 : 200 });
      if (url.pathname.endsWith('/hisAnnouncement/query')) return Response.json({ announcements: [{
        secCode: '600519', secName: '贵州茅台', orgId: 'org', announcementId: '123',
        announcementTitle: '贵州茅台董事会决议公告', announcementTime: Date.parse('2026-12-12T00:00:00+08:00'),
        adjunctUrl: 'finalpage/2026-12-12/123.html', adjunctType: 'HTML',
      }] }, { status: scenario === 'failed notice lookup' ? 503 : 200 });
      if (url.hostname === 'query.sse.com.cn') return response({ result: [] });
      throw new Error('unexpected URL');
    });
    let summaries = 0;
    const output = await answerAnnouncements({ kind: 'notices', targets: ['600519'] },
      { async query() { return [candidate]; } }, new AnnouncementReader(), async () => { summaries++; return '错误摘要'; });
    assert.equal(summaries, 0);
    assert.match(output, /未核实/);
    assert.ok(!requested.some(url => url.includes('/new/disclosure/detail') || url.endsWith('.html')));
  });
}

test('a failed read never links to another security in the candidate URL', async () => {
  const row = { ...candidate.rows[0], 网址: 'https://data.eastmoney.com/notices/detail/002277/AN123.html' };
  const output = await answerAnnouncements({ kind: 'notices', targets: ['600519'] },
    { async query() { return [{ ...candidate, rows: [row] }]; } },
    { async read() { throw new Error('no article'); } }, async () => '不应生成摘要');
  assert.match(output, /未核实/);
  assert.doesNotMatch(output, /002277|东方财富候选来源/);
});

test('CNInfo without a PDF falls through to the exchange PDF for the summary', async t => {
  const title = '贵州茅台董事会决议公告';
  const path = '/disclosure/listedinfo/announcement/c/new/2026-12-12/notice.pdf';
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.pathname.endsWith('/topSearch/query')) return response([{ code: '600519', orgId: 'org' }]);
    if (url.pathname.endsWith('/hisAnnouncement/query')) return response({ announcements: [{
      secCode: '600519', secName: '贵州茅台', orgId: 'org', announcementId: '123',
      announcementTitle: title, announcementTime: Date.parse('2026-12-12T00:00:00+08:00'),
    }] });
    if (url.hostname === 'query.sse.com.cn') return response({ result: [{ TITLE: title, SECURITY_CODE: '600519', URL: path }] });
    if (url.hostname === 'static.sse.com.cn' && url.pathname === path) return new Response(Buffer.from(textPdf(officialText)));
    throw new Error('unexpected URL');
  });
  const output = await answerAnnouncements({ kind: 'notices', targets: ['600519'] },
    { async query() { return [candidate]; } }, new AnnouncementReader(), async article => article.body);
  assert.match(output, /董事会审议通过年度经营计划/);
  assert.ok(output.includes('https://static.sse.com.cn' + path));
  assert.doesNotMatch(output, /加载中|下载完整公告/);
});

test('600519: match the issuer-prefixed title and read the attachment instead of CNInfo template text', async t => {
  const title = '贵州茅台2026年中期权益分派实施公告';
  const pdf = textPdf('贵州茅台酒股份有限公司 2026年中期权益分派实施公告 The company disclosed the dividend payment schedule and record date.');
  t.mock.method(globalThis, 'fetch', async (input: URL, init?: RequestInit) => {
    if (input.pathname.endsWith('/topSearch/query')) return response([{ code: '600519', orgId: 'gssh0600519' }]);
    if (input.pathname.endsWith('/hisAnnouncement/query')) {
      const params = new URLSearchParams(String(init?.body));
      if (params.get('searchkey')?.includes(':')) return response({ announcements: null });
      return response({ announcements: [{ secCode: '600519', secName: '贵州茅台', orgId: 'gssh0600519',
        announcementId: '1225720858', announcementTime: 1797004800000, announcementTitle: title,
        adjunctUrl: 'finalpage/2026-12-12/1225720858.PDF', adjunctType: 'PDF' }] });
    }
    if (input.pathname.endsWith('/detail')) return response('<body>{{month}} {{date}} {{ stockName }} 查看原文 下载公告</body>', 'text/html');
    if (input.pathname.endsWith('/1225720858.PDF')) return new Response(Buffer.from(pdf));
    return response({ result: [] });
  });
  const reader = new AnnouncementReader();
  const row = { ...candidate.rows[0], 公告标题: '贵州茅台:' + title };
  const article = await reader.read(row, '600519');
  assert.match(article.body, /dividend payment schedule/);
  assert.equal(article.url, 'https://static.cninfo.com.cn/finalpage/2026-12-12/1225720858.PDF');
  await assert.rejects(reader.read({ ...row, 公告标题: '其他公司：' + title }, '600519'), /official_match_not_found/);
});

test('notice query uses the listed exchange when CNInfo has no unique match', async () => {
  const previousFetch = globalThis.fetch;
  const requested: string[] = [];
  const pdf = textPdf('证券代码：000001 The bank disclosed its investor meeting record and answered questions about operations.');
  const szseCandidate: AkResult = {
    ...candidate, target: '000001', code: '000001', name: '平安银行', rows: [{
      代码: '000001', 名称: '平安银行', 公告标题: '平安银行投资者活动记录表', 公告类型: '投资者关系',
      公告日期: '2026-12-15', 网址: 'https://data.eastmoney.com/notices/detail/000001.html',
    }],
  };
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    requested.push(url.href);
    if (url.pathname === '/new/information/topSearch/query') {
      return response([{ code: '000001', orgId: 'gssz0000001', category: 'A股', type: 'sz' }]);
    }
    if (url.pathname === '/new/hisAnnouncement/query') return response({ announcements: [], hasMore: false });
    if (url.pathname === '/api/disc/announcement/annList') {
      return response({ announceCount: 1, data: [{
        id: 'fixture', title: '平安银行：平安银行投资者活动记录表', publishTime: '2026-12-15 00:00:00',
        attachPath: '/disc/disk03/finalpage/2026-12-15/fixture.PDF', attachFormat: 'PDF',
        secCode: ['000001'], secName: ['平安银行'],
      }] });
    }
    if (url.hostname === 'disc.static.szse.cn') return new Response(Buffer.from(pdf), { status: 200, headers: { 'content-type': 'application/pdf' } });
    return new Response('unexpected URL', { status: 404 });
  };
  const config = parseConfig({
    teamLeader: 'news-assistant',
    bots: [{ id: 'news-assistant', role: '资讯助手', systemPrompt: '资讯助手', defaultCli: 'claude', workspace: '.', appIdEnv: 'APP_ID', appSecretEnv: 'APP_SECRET' }],
  }, { APP_ID: 'cli_0000000000000001', APP_SECRET: 'secret' });
  const replies: string[] = [];
  const team = new Team(config, async () => ({ action: 'reply', text: 'The bank disclosed the investor meeting record and operational answers.', targetBotId: '', instruction: '' }),
    async (_bot, _message, text) => { replies.push(text); }, undefined, { async query() { return [szseCandidate]; } });

  try {
    await team.handle('news-assistant', { messageId: 'notice-szse', chatId: 'c1', senderOpenId: 'u1', text: '查 000001 最近公告' });
  } finally {
    globalThis.fetch = previousFetch;
  }

  assert.ok(requested.some(url => url.startsWith('https://www.szse.cn/api/disc/announcement/annList')));
  assert.ok(requested.some(url => url.startsWith('https://disc.static.szse.cn/')));
  assert.match(replies[0] ?? '', /查看官方原文/);
  assert.match(replies[0] ?? '', /disc\.static\.szse\.cn/);
});

test('Shanghai notice query checks the exchange announcement listing after CNInfo misses', async () => {
  const previousFetch = globalThis.fetch;
  const requested: string[] = [];
  const pdf = textPdf('证券代码：600519 The company announced a dividend plan and its implementation schedule.');
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    requested.push(url.href);
    if (url.pathname === '/new/information/topSearch/query') {
      return response([{ code: '600519', orgId: 'gssh0600519', category: 'A股', type: 'shj' }]);
    }
    if (url.pathname === '/new/hisAnnouncement/query') return response({ announcements: [], hasMore: false });
    if (url.pathname === '/security/stock/queryCompanyBulletinNew.do') {
      return response({ result: [{
        TITLE: '贵州茅台分红实施公告', SECURITY_CODE: '600519',
        URL: '/disclosure/listedinfo/announcement/c/new/2026-12-12/600519_dividend.PDF',
      }] });
    }
    if (url.hostname === 'static.sse.com.cn') return new Response(Buffer.from(pdf), { status: 200, headers: { 'content-type': 'application/pdf' } });
    return new Response('unexpected URL', { status: 404 });
  };
  const config = parseConfig({
    teamLeader: 'news-assistant',
    bots: [{ id: 'news-assistant', role: '资讯助手', systemPrompt: '资讯助手', defaultCli: 'claude', workspace: '.', appIdEnv: 'APP_ID', appSecretEnv: 'APP_SECRET' }],
  }, { APP_ID: 'cli_0000000000000001', APP_SECRET: 'secret' });
  const replies: string[] = [];
  const shCandidate: AkResult = { ...candidate, rows: [{
    代码: '600519', 名称: '贵州茅台', 公告标题: '贵州茅台分红实施公告', 公告类型: '权益分派',
    公告日期: '2026-12-12', 网址: String(candidate.rows[0]!.网址),
  }] };
  const team = new Team(config, async () => ({ action: 'reply', text: 'The company announced a dividend plan and its implementation schedule.', targetBotId: '', instruction: '' }),
    async (_bot, _message, text) => { replies.push(text); }, undefined, { async query() { return [shCandidate]; } });

  try {
    await team.handle('news-assistant', { messageId: 'notice-sse', chatId: 'c1', senderOpenId: 'u1', text: '查 600519 最近公告' });
  } finally {
    globalThis.fetch = previousFetch;
  }

  assert.ok(requested.some(url => url.startsWith('https://query.sse.com.cn/security/stock/queryCompanyBulletinNew.do')));
  assert.ok(requested.some(url => url.startsWith('https://static.sse.com.cn/disclosure/listedinfo/announcement/c/new/')));
  assert.match(replies[0] ?? '', /查看官方原文/);
  assert.match(replies[0] ?? '', /static\.sse\.com\.cn/);
});

test('unreadable candidates occupy their slots among the latest ten', async () => {
  let requestedLimit: number | undefined;
  const rows = Array.from({ length: 14 }, (_, index) => ({
    代码: '600519', 名称: '贵州茅台', 公告标题: `公告${String(index + 1).padStart(2, '0')}`,
    公告类型: '定期报告', 公告日期: `2026-12-${String(12 - index).padStart(2, '0')}`,
    网址: `https://data.eastmoney.com/notices/detail/${index + 1}.html`,
  }));
  const reader = new AnnouncementReader();
  reader.read = async input => {
    const title = String((input as Record<string, unknown>).公告标题);
    if (title === '公告01' || title === '公告02') throw new Error('fixture unreadable');
    return { code: '600519', name: '贵州茅台', title, date: String((input as Record<string, unknown>).公告日期),
      url: `https://www.cninfo.com.cn/new/disclosure/detail?id=${encodeURIComponent(title)}`, body: '正文内容足够长，用于生成事实摘要。' };
  };
  const output = await answerAnnouncements({ kind: 'notices', targets: ['600519'] }, {
    async query(query) {
      if (query.kind === 'notices') requestedLimit = query.limit;
      return [{ ...candidate, rows }];
    },
  }, reader, async article => `已核实：${article.title}`);

  assert.equal(requestedLimit, 10);
  assert.equal((output.match(/\[查看官方原文\]/g) ?? []).length, 8);
  assert.match(output, /公告01.*未核实.*公告10/s);
  assert.doesNotMatch(output, /公告11/);
});

test('stock-list announcement query reads and summarizes each listed stock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'announcement-list-'));
  const stockListPath = join(directory, 'owner.json');
  const previousFetch = globalThis.fetch;
  const queryTargets: string[][] = [];
  const prompts: string[] = [];
  const replies: string[] = [];
  const tomorrow = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(Date.now() + 86_400_000);
  const listings = [
    { code: '300065', name: '海兰信', orgId: 'gssz3000065', title: '海兰信董事会决议公告', body: '海兰信董事会审议通过了年度经营计划并披露会议安排。' },
    { code: '002277', name: '友阿股份', orgId: 'gssz002277', title: '友阿股份股东大会决议公告', body: '友阿股份股东大会表决通过了公告所列议案。' },
  ];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/new/information/topSearch/query') {
      const code = new URLSearchParams(String(init?.body ?? '')).get('keyWord') ?? '';
      const item = listings.find(row => row.code === code)!;
      return response([{ code: item.code, orgId: item.orgId, category: 'A股', type: 'sz' }]);
    }
    if (url.pathname === '/new/hisAnnouncement/query') {
      const params = new URLSearchParams(String(init?.body ?? ''));
      const code = params.get('stock')?.split(',')[0] ?? '';
      const item = listings.find(row => row.code === code)!;
      return response({ announcements: [{
        secCode: item.code, secName: item.name, orgId: item.orgId, announcementId: item.code,
        announcementTitle: item.title, announcementTime: Date.parse(`${tomorrow}T00:00:00+08:00`),
        adjunctUrl: `finalpage/${tomorrow}/${item.code}.PDF`, adjunctType: 'PDF',
      }], hasMore: false });
    }
    if (url.hostname === 'static.cninfo.com.cn') {
      const item = listings.find(row => url.pathname.endsWith('/' + row.code + '.PDF'))!;
      return new Response(Buffer.from(textPdf(item.title + ' ' + item.body)));
    }
    return new Response('unexpected URL', { status: 404 });
  };
  try {
    await writeFile(stockListPath, JSON.stringify(listings.map(({ code, name }) => ({ code, name }))));
    const config = parseConfig({
      teamLeader: 'news-assistant',
      bots: [{ id: 'news-assistant', role: '资讯助手', systemPrompt: '资讯助手', defaultCli: 'claude', workspace: '.', appIdEnv: 'APP_ID', appSecretEnv: 'APP_SECRET' }],
    }, { APP_ID: 'cli_0000000000000001', APP_SECRET: 'secret', OWNER_OPEN_ID: 'u1' });
    config.stockListPath = stockListPath;
    const team = new Team(config, async (_bot, prompt) => {
      prompts.push(prompt);
      return { action: 'reply', text: '依据已读取正文整理的公告摘要。', targetBotId: '', instruction: '' };
    }, async (_bot, _message, text) => { replies.push(text); }, undefined, {
      async query(query: AkQuery) {
        if (query.kind !== 'notices') throw new Error('expected notice query');
        queryTargets.push(query.targets);
        return query.targets.map(code => {
          const item = listings.find(row => row.code === code)!;
          return { ...candidate, target: code, code, name: item.name, rows: [{
            代码: code, 名称: item.name, 公告标题: item.title, 公告类型: '公司公告', 公告日期: tomorrow,
            网址: `https://data.eastmoney.com/notices/detail/${code}.html`,
          }] };
        });
      },
    });
    await team.handle('news-assistant', { messageId: 'notice-list', chatId: 'c1', senderOpenId: 'u1', text: '查清单里的公告' });
  } finally {
    globalThis.fetch = previousFetch;
    await rm(directory, { recursive: true, force: true });
  }

  assert.deepEqual(queryTargets, [['300065'], ['002277']]);
  assert.equal(prompts.length, 2);
  assert.ok(replies[0]?.includes('公告日期：' + tomorrow));
  assert.match(replies[0] ?? '', /查询股票：2 只.*有公告：2 只.*无公告：0 只.*查询失败：0 只/s);
  assert.match(replies[0] ?? '', /海兰信董事会决议公告/);
  assert.match(replies[0] ?? '', /友阿股份股东大会决议公告/);
  assert.equal((replies[0]?.match(/查看官方原文/g) ?? []).length, 2);
});

test('date-range notice query ignores candidates outside the requested range', async () => {
  const readTitles: string[] = [];
  const reader = new AnnouncementReader();
  reader.read = async input => {
    const row = input as Record<string, string>;
    readTitles.push(row.公告标题!);
    return { code: '600519', name: '贵州茅台', title: row.公告标题!, date: row.公告日期!,
      url: 'https://www.cninfo.com.cn/new/disclosure/detail?id=inside', body: '官方正文内容超过最低长度，用于验证日期过滤。' };
  };
  const rows = [
    { ...candidate.rows[0]!, 公告标题: '范围外公告', 公告日期: '2026-12-10' },
    { ...candidate.rows[0]!, 公告标题: '范围内公告', 公告日期: '2026-12-12' },
  ];
  const output = await answerAnnouncements({ kind: 'notices', targets: ['600519'], range: { from: '2026-12-11', to: '2026-12-13' } },
    { async query() { return [{ ...candidate, rows }]; } }, reader, async article => article.title);

  assert.deepEqual(readTitles, ['范围内公告']);
  assert.match(output, /范围内公告/);
  assert.doesNotMatch(output, /范围外公告/);
});

test('successful empty notice results explain that zero announcements were verified', async () => {
  const output = await answerAnnouncements({ kind: 'notices', targets: ['600519'] }, {
    async query() { return [{ ...candidate, rows: [] }]; },
  }, new AnnouncementReader(), async article => article.title);

  assert.match(output, /共核实 0 条公告/);
});

test('no expansion when all recent candidates are unreadable', async () => {
  const requestedLimits: number[] = [];
  const rows = Array.from({ length: 60 }, (_, index) => ({
    代码: '600519', 名称: '贵州茅台', 公告标题: `公告${String(index + 1).padStart(2, '0')}`,
    公告类型: '定期报告', 公告日期: '2026-12-20',
    网址: `https://data.eastmoney.com/notices/detail/${index + 1}.html`,
  }));
  const reader = new AnnouncementReader();
  reader.read = async input => {
    const row = input as Record<string, string>;
    const index = Number(row.公告标题!.slice(2));
    if (index <= 50) throw new Error('fixture unreadable');
    return { code: '600519', name: '贵州茅台', title: row.公告标题!, date: row.公告日期!,
      url: `https://www.cninfo.com.cn/new/disclosure/detail?id=${index}`, body: '已核实的官方公告正文内容。' };
  };
  const output = await answerAnnouncements({ kind: 'notices', targets: ['600519'] }, {
    async query(query) {
      if (query.kind !== 'notices') throw new Error('expected notices query');
      requestedLimits.push(query.limit ?? 0);
      return [{ ...candidate, rows: rows.slice(0, query.limit) }];
    },
  }, reader, async article => `已核实 ${article.title}`);

  assert.deepEqual(requestedLimits, [10]);
  assert.doesNotMatch(output, /公告11|查看官方原文/);
  assert.equal((output.match(/未核实：/g) ?? []).length, 10);
});

test('chunked official PDF above the byte limit is rejected before full buffering', async () => {
  const previousFetch = globalThis.fetch;
  const oversized = new Uint8Array(15_000_001).fill(65);
  let cancelled = false;
  let pulls = 0;
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    if (url.pathname === '/new/information/topSearch/query') {
      return response([{ code: '600519', orgId: 'gssh0600519', category: 'A股', type: 'shj' }]);
    }
    if (url.pathname === '/new/hisAnnouncement/query') {
      return response({ announcements: [{ secCode: '600519', secName: '贵州茅台', orgId: 'gssh0600519', announcementId: '1234567890',
        announcementTitle: '贵州茅台董事会决议公告', announcementTime: Date.parse('2026-12-12T00:00:00+08:00'),
        adjunctUrl: 'finalpage/2026-12-12/1234567890.PDF', adjunctType: 'PDF' }], hasMore: false });
    }
    if (url.hostname === 'static.cninfo.com.cn') {
      return new Response(new ReadableStream({
        pull(controller) { if (pulls++ === 0) controller.enqueue(oversized); else controller.close(); },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }), {
        status: 200, headers: { 'content-type': 'application/pdf' },
      });
    }
    return new Response('unexpected URL', { status: 404 });
  };
  let output = '';
  try {
    output = await answerAnnouncements({ kind: 'notices', targets: ['600519'] }, {
      async query() { return [candidate]; },
    }, new AnnouncementReader(), async article => article.body);
  } finally { globalThis.fetch = previousFetch; }

  assert.match(output, /官方 PDF 正文无法提取/);
  assert.match(output, /东方财富候选来源/);
  assert.equal(cancelled, true);
});

test('multi-stock announcement results keep success, empty and upstream failure separate', async () => {
  const reader = new AnnouncementReader();
  reader.read = async input => {
    const row = input as Record<string, string>;
    return { code: '600519', name: '贵州茅台', title: row.公告标题!, date: row.公告日期!,
      url: 'https://www.cninfo.com.cn/new/disclosure/detail?id=verified', body: '公告正文足够长，能够用于事实摘要处理。' };
  };
  const output = await answerAnnouncements({ kind: 'notices', targets: ['600519', '000001', '000002'] }, {
    async query() { return [
      { ...candidate, target: '600519', code: '600519' },
      { ...candidate, target: '000001', code: '000001', name: '平安银行', status: 'empty', rows: [] },
      { ...candidate, target: '000002', code: '000002', name: '万科A', status: 'upstream_error', reason: 'http', rows: [] },
    ]; },
  }, reader, async article => `摘要：${article.title}`);

  assert.match(output, /600519 贵州茅台[\s\S]*摘要：贵州茅台董事会决议公告/);
  assert.match(output, /000001 平安银行[\s\S]*未找到符合条件的公告/);
  assert.match(output, /000002 万科A[\s\S]*候选查询失败：上游服务异常/);
});

test('watchlist counts only successful empty responses as no notices and explains each failure', async () => {
  const failures = new Map([['000001', 404], ['000002', 429], ['000003', 502], ['000004', 0]]);
  const targets = [...failures.keys(), '002277'];
  const output = await answerAnnouncements({ kind: 'notices', targets }, {
    async query(query) {
      assert.ok(query.kind === 'notices');
      const target = query.targets[0]!;
      const httpStatus = failures.get(target);
      const base = { target, code: target, sources: [], rows: [], fetchedAt: candidate.fetchedAt };
      if (httpStatus === undefined) return [{ ...base, status: 'empty' }];
      if (!httpStatus) return [{ ...base, status: 'upstream_error', reason: 'timeout' }];
      return [{ ...base, status: 'upstream_error', reason: 'http', httpStatus }];
    },
  }, new AnnouncementReader(), async () => assert.fail(), undefined, undefined, 2, new Map(targets.map(code => [code, code])));
  assert.match(output, /无公告：1 只\n查询失败：4 只/);
  assert.match(output, /000001.*\n候选查询失败：.*404/);
  assert.match(output, /000002.*\n候选查询失败：接口限流.*429/);
  assert.match(output, /000003.*\n候选查询失败：上游服务异常.*502/);
  assert.match(output, /000004.*\n候选查询失败：查询超时/);
});

const youa = {
  代码: '002277', 名称: '友阿股份', 公告日期: '2026-12-23', 公告类型: '审核结果',
  公告标题: '关于同意友阿股份重大资产重组注册的批复',
  网址: 'https://data.eastmoney.com/notices/detail/002277/AN202612231833040773.html',
};
const approvalHeader = '中国证券监督管理委员会 证监许可〔2026〕3711号 关于同意湖南友谊阿波罗商业股份有限公司发行股份购买资产并募集配套资金注册的批复';
const youaBody = approvalHeader + ' 经审核，同意你公司发行股份购买资产的注册申请。';
const eastDetail = {
  notice_content: approvalHeader + ' 详情接口的文字不能用于生成摘要。',
  art_code: 'AN202612231833040773', security: [{ short_name: '友阿股份', stock: '002277' }],
  notice_date: '2026-12-23 00:00:00', notice_title: youa.公告标题, attach_type: '0',
  attach_url_web: 'https://pdf.dfcfw.com/pdf/H2_AN202612231833040773_1.pdf?1798041887000.pdf',
};

test('SZSE title matching preserves numeric meaning while allowing full-width formatting', async t => {
  const row = { ...youa, 公告标题: '友阿股份:关于增持1.5%股份的公告' };
  let amount = '15%';
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.hostname === 'www.szse.cn') return response({ data: [{
      title: '友阿股份：关于增持' + amount + '股份的公告', publishTime: row.公告日期,
      secCode: [row.代码], secName: [row.名称], attachPath: '/disc/notice.pdf',
    }] });
    if (url.hostname === 'disc.static.szse.cn') {
      downloads++;
      return new Response(Buffer.from(textPdf('证券代码：002277 本次增持占公司总股本的百分之一点五，相关股份已经完成登记。')));
    }
    throw new Error('unavailable');
  });
  const reader = new AnnouncementReader();
  for (amount of ['15%', '1.5', '-1.5%', '1-5%']) {
    await assert.rejects(reader.read(row, row.代码), amount);
  }
  assert.equal(downloads, 0);
  amount = ' １．５％ ';
  assert.match((await reader.read(row, row.代码)).body, /完成登记/);
});

const longTitle = '关于公司发行股份购买资产并募集配套资金获得批准的公告';
for (const [scenario, title, body] of [
  ['another issuer', longTitle, '证券代码：600519 证券简称：贵州茅台 贵州茅台酒股份有限公司中期权益分派实施公告'],
  ['generic title only', '年度报告', '其他公司年度报告 公司已完成本年度经营目标并按要求披露财务数据。'],
  ['generic title with year', '2026年年度报告摘要', '其他公司2026年年度报告摘要 公司已完成本年度经营目标并按要求披露财务数据。'],
  ['wrong issuer with same generic title', '友阿股份董事会决议公告', '贵州茅台董事会决议公告 董事会决定按计划办理全部登记手续。'],
  ['wrong issuer with same long title suffix', '友阿股份2026年中期权益分派实施公告',
    '贵州茅台酒股份有限公司2026年中期权益分派实施公告 本公司董事会决定按计划实施中期分红。'],
  ['matching title only quoted in prose', longTitle, '另一家公司披露了经营计划。请另行查阅' + longTitle + ' 详细说明参见关联交易文件及附件。'],
  ['different report edition', '3-1独立财务顾问报告(注册稿)(湖南友谊阿波罗商业股份有限公司)',
    '关于湖南友谊阿波罗商业股份有限公司独立财务顾问报告（草案） 经调查，现将本次收购项目的核查情况列示如下。'],
  ['conflicting short name', longTitle, '证券简称：贵州茅台 ' + longTitle + ' 本次收购已获得有关部门的正式批准。'],
  ['unrelated heading with matching code', '董事会决议公告', '证券代码：002277 关于持股变动的公告 持股变动已完成登记并通报全体股东。'],
  ['different resolution with matching code', '董事会决议公告', '证券代码：002277 股东大会决议公告 本次会议通过了公告所列全部议案。'],
  ['code after name', longTitle, '证券简称：贵州茅台 证券代码：600519 关于中期权益分派的公告 本公司拟实施中期分红方案。'],
  ['masthead alone', longTitle, '证券代码：002277 证券简称：友阿股份 公告编号：2026-031'],
  ['different numeric heading', '关于增持1.5%股份的公告', '证券代码：002277 关于增持15%股份的公告 本次增持已完成股份登记手续。'],
  ['full issuer and title only', '友阿股份关于增持的公告', '证券代码：002277 湖南友谊阿波罗商业股份有限公司关于增持的公告'],
  ['title alone', longTitle, longTitle],
  ['issuer and title', longTitle, '友阿股份：' + longTitle],
  ['code and title', longTitle, '股票代码：002277 ' + longTitle],
  ['masthead and title', '关于增持的公告', '证券代码：002277 证券简称：友阿股份 公告编号：2026-031 关于增持的公告'],
] as const) {
  test('an unusable PDF falls through to the next source: ' + scenario, async t => {
    const row = { ...youa, 公告标题: title };
    t.mock.method(globalThis, 'fetch', async (url: URL) => {
      if (url.hostname === 'www.szse.cn') return response({ data: [{
        title: '友阿股份：' + title, publishTime: row.公告日期,
        secCode: [row.代码], secName: [row.名称], attachPath: '/disc/test.PDF',
      }] });
      if (url.hostname === 'disc.static.szse.cn') return new Response(Buffer.from(textPdf('证券代码：002277 公司已取得注册批复，相关股份将按计划完成登记。')));
      if (url.hostname === 'np-cnotice-wap.eastmoney.com') return response({ data: { ...eastDetail, notice_title: title } });
      if (url.href === eastDetail.attach_url_web) return new Response(Buffer.from(textPdf(body)));
      throw new Error('unavailable');
    });
    const article = await new AnnouncementReader().read(row, row.代码);
    assert.equal(article.url, 'https://disc.static.szse.cn/disc/test.PDF');
    assert.match(article.body, /已取得注册批复/);
  });
}

for (const [title, header] of [
  [longTitle, longTitle],
  ['3-1独立财务顾问报告(注册稿)(湖南友谊阿波罗商业股份有限公司)',
    '西部证券股份有限公司 关于 湖南友谊阿波罗商业股份有限公司 发行股份购买资产之 独立财务顾问报告（注册稿）'],
] as const) {
  test('a distinctive heading identifies a PDF without a stock code: ' + title, async t => {
    t.mock.method(globalThis, 'fetch', async (url: URL) => {
      if (url.hostname === 'www.szse.cn') return response({ data: [{
        title, publishTime: youa.公告日期, secCode: [youa.代码], secName: [youa.名称], attachPath: '/disc/test.PDF',
      }] });
      if (url.hostname === 'disc.static.szse.cn') return new Response(Buffer.from(textPdf(header + ' 公司已取得注册批复，相关股份将按计划完成登记。')));
      throw new Error('unavailable');
    });
    const article = await new AnnouncementReader().read({ ...youa, 公告标题: title }, youa.代码);
    assert.match(article.body, /已取得注册批复/);
  });
}

test('PDF without matching issuer or title evidence is rejected even when it contains prose', async t => {
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.pathname.endsWith('/topSearch/query')) return response([{ code: '600519', orgId: 'org' }]);
    if (url.pathname.endsWith('/hisAnnouncement/query')) return response({ announcements: [{
      secCode: '600519', secName: '贵州茅台', orgId: 'org', announcementId: '123',
      announcementTitle: candidate.rows[0]!.公告标题, announcementTime: Date.parse('2026-12-12T00:00:00+08:00'),
      adjunctUrl: 'finalpage/fixture.PDF', adjunctType: 'PDF',
    }] });
    if (url.hostname === 'static.cninfo.com.cn') {
      return new Response(Buffer.from(textPdf('This unrelated company disclosed a different business transaction and financial plan.')));
    }
    throw new Error('unavailable');
  });
  let summaries = 0;
  const output = await answerAnnouncements({ kind: 'notices', targets: ['600519'] },
    { async query() { return [candidate]; } }, new AnnouncementReader(), async () => { summaries++; return '错误摘要'; });
  assert.equal(summaries, 0);
  assert.match(output, /未核实/);
  assert.doesNotMatch(output, /查看官方原文/);
});

for (const [reason, body] of [
  ['different issuer', youaBody.replace('湖南友谊阿波罗', '其他')],
  ['different approval number', youaBody.replace('3711', '3712')],
  ['heading without prose', approvalHeader],
  ['heading and addressee only', approvalHeader + ' 湖南友谊阿波罗商业股份有限公司：'],
] as const) {
  test('regulatory reprint rejects ' + reason, async t => {
    t.mock.method(globalThis, 'fetch', async (url: URL) => {
      if (url.hostname === 'np-cnotice-wap.eastmoney.com') return response({ data: eastDetail });
      if (url.href === eastDetail.attach_url_web) return new Response(Buffer.from(textPdf(body)));
      throw new Error('unavailable');
    });
    await assert.rejects(new AnnouncementReader().read(youa, '002277'), /reprint_unreadable/);
  });
}

test('CNInfo timeout falls through to an exchange PDF with UniGB Chinese text', async t => {
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.hostname === 'www.cninfo.com.cn') throw new Error('timeout');
    if (url.hostname === 'www.szse.cn') return response({ data: [{
      title: youa.公告标题, publishTime: '2026-12-23 16:00:00', secCode: ['000001', '002277'], secName: ['平安银行', '友阿股份'],
      attachPath: '/disc/fixture.pdf',
    }] });
    if (url.hostname === 'disc.static.szse.cn') return new Response(Buffer.from(textPdf('证券代码：002277 ' + youaBody)));
    throw new Error('unexpected request');
  });
  const article = await new AnnouncementReader().read(youa, '002277');
  assert.equal(article.name, '友阿股份');
  assert.match(article.body, /中国证券监督管理委员会/);
  assert.equal(article.url, 'https://disc.static.szse.cn/disc/fixture.pdf');
});

test('a failed SZSE lookup cannot authorize an attachment even when the JSON matches', async t => {
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.hostname === 'www.szse.cn') return Response.json({ data: [{
      title: youa.公告标题, publishTime: '2026-12-23', secCode: ['002277'], secName: ['友阿股份'],
      attachPath: '/disc/fixture.pdf',
    }] }, { status: 502 });
    if (url.hostname === 'disc.static.szse.cn') downloads++;
    throw new Error('unavailable');
  });
  await assert.rejects(new AnnouncementReader().read(youa, '002277'));
  assert.equal(downloads, 0);
});

test('SZSE does not read a PDF when the matched code has no unambiguous name', async t => {
  let downloads = 0;
  let secCode = ['000001', '002277'];
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.hostname === 'www.szse.cn') return response({ data: [{
      title: youa.公告标题, publishTime: '2026-12-23', secCode, secName: ['平安银行'],
      attachPath: '/disc/fixture.pdf',
    }] });
    if (url.hostname === 'disc.static.szse.cn') downloads++;
    throw new Error('unavailable');
  });
  const reader = new AnnouncementReader();
  for (secCode of [['000001', '002277'], ['002277', '000001'], ['002277', '002277']]) {
    await assert.rejects(reader.read(youa, '002277'));
  }
  assert.equal(downloads, 0);
});

const youaListing = {
  secCode: '002277', secName: '友阿股份', orgId: 'org', announcementId: '123',
  announcementTitle: youa.公告标题, announcementTime: Date.parse('2026-12-23T00:00:00+08:00'),
  adjunctUrl: 'finalpage/2026-12-23/123.PDF', adjunctType: 'PDF',
};
const youaClient = {
  async query() { return [{ ...candidate, code: '002277', target: '002277', name: '友阿股份', rows: [youa] }]; },
};

test('Eastmoney summaries do not display an unverified source link', async t => {
  const calls: URL[] = [];
  let release!: () => void;
  const lookup = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    calls.push(url);
    if (url.pathname.endsWith('/topSearch/query')) return response([{ code: '002277', orgId: 'org' }]);
    if (url.pathname.endsWith('/hisAnnouncement/query')) {
      await lookup;
      return response({ announcements: [youaListing] });
    }
    if (url.hostname === 'np-cnotice-wap.eastmoney.com') return response({ data: eastDetail });
    if (url.href === eastDetail.attach_url_web) return new Response(Buffer.from(textPdf(youaBody)));
    throw new Error('unexpected request');
  });
  const { config } = noticeCards();
  const prompts: string[] = [], replies: string[] = [];
  const team = new Team(config, async (_bot, prompt) => {
    prompts.push(prompt);
    release();
    return { action: 'reply', text: JSON.stringify({ summary: '摘要：已取得批复' }), targetBotId: '', instruction: '' };
  }, async (_bot, _message, text) => { replies.push(text); }, undefined, youaClient);
  const result = team.handle('news-assistant', { ...noticeMessage, text: '查002277最近公告' });
  await new Promise(resolve => setImmediate(resolve));
  const startedTogether = calls.some(u => u.hostname === 'www.cninfo.com.cn') && calls.some(u => u.hostname === 'np-cnotice-wap.eastmoney.com');
  if (!startedTogether) release();
  await result;
  assert.ok(calls.some(u => u.hostname === 'np-cnotice-wap.eastmoney.com'));
  assert.ok(!calls.some(u => u.hostname === 'static.cninfo.com.cn' || u.hostname === 'www.szse.cn'));
  assert.equal(calls.find(u => u.pathname === '/api/content/ann/rich')?.searchParams.get('art_code'), eastDetail.art_code);
  assert.ok(prompts[0]?.includes(eastDetail.attach_url_web));
  assert.match(prompts[0]!, /中国证券监督管理委员会/);
  assert.match(prompts[0]!, /经审核/);
  assert.doesNotMatch(prompts[0]!, /详情接口的文字/);
  assert.doesNotMatch(prompts[0]!, /官方原文/);
  assert.match(replies[0]!, /摘要：已取得批复/);
  assert.doesNotMatch(replies[0]!, /"summary"/);
  assert.match(replies[0]!, /东方财富转载/);
  assert.match(replies[0]!, /正文来源：东方财富转载/);
  assert.doesNotMatch(replies[0]!, /https?:\/\//);
});

test('missing, ambiguous or unsafe CNInfo matches do not expose PDF links', async t => {
  let announcements: (typeof youaListing)[] = [];
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.pathname.endsWith('/topSearch/query')) return response([{ code: '002277', orgId: 'org' }]);
    if (url.pathname.endsWith('/hisAnnouncement/query')) return response({ announcements });
    if (url.hostname === 'np-cnotice-wap.eastmoney.com') return response({ data: eastDetail });
    if (url.href === eastDetail.attach_url_web) return new Response(Buffer.from(textPdf(youaBody)));
    requests.push(url.href);
    throw new Error('unexpected request');
  });
  for (announcements of [[], [youaListing, { ...youaListing, announcementId: '456' }],
    [{ ...youaListing, announcementTime: youaListing.announcementTime + 86400000 }],
    [{ ...youaListing, announcementTitle: '关于收到批复的公告' }],
    [{ ...youaListing, adjunctUrl: 'http://static.cninfo.com.cn/finalpage/123.PDF' }],
    [{ ...youaListing, adjunctUrl: 'finalpage/123.html' }]]) {
    const result = await answerAnnouncements({ kind: 'notices', targets: ['002277'] }, youaClient,
      new AnnouncementReader(), async () => '摘要：已取得批复');
    assert.match(result, /摘要：已取得批复/);
    assert.match(result, /正文来源：东方财富转载/);
    assert.doesNotMatch(result, /https?:\/\//);
    assert.doesNotMatch(result, /cninfo|\.html/);
  }
  assert.deepEqual(requests, []);
});

test('a stalled CNInfo lookup is cancelled without losing the Eastmoney summary', async t => {
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async (url: URL, init?: RequestInit) => {
    if (url.hostname === 'np-cnotice-wap.eastmoney.com') return response({ data: eastDetail });
    if (url.href === eastDetail.attach_url_web) return new Response(Buffer.from(textPdf(youaBody)));
    if (url.hostname === 'www.cninfo.com.cn') return new Promise<Response>((_, reject) => {
      init!.signal!.addEventListener('abort', () => { cancelled = true; reject(init!.signal!.reason); }, { once: true });
    });
    throw new Error('unexpected request');
  });
  const result = await answerAnnouncements({ kind: 'notices', targets: ['002277'] }, youaClient,
    new AnnouncementReader(), async () => '摘要：已取得批复', AbortSignal.timeout(6000));
  assert.ok(cancelled);
  assert.match(result, /摘要：已取得批复/);
  assert.match(result, /正文来源：东方财富转载/);
  assert.doesNotMatch(result, /https?:\/\//);
});

test('a mismatched Eastmoney response reuses the CNInfo match to read the official PDF once', async t => {
  const calls: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    calls.push(url);
    if (url.hostname === 'np-cnotice-wap.eastmoney.com') return response({ data: { ...eastDetail, art_code: 'AN000' } });
    if (url.pathname.endsWith('/topSearch/query')) return response([{ code: '002277', orgId: 'org' }]);
    if (url.pathname.endsWith('/hisAnnouncement/query')) return response({ announcements: [youaListing] });
    if (url.hostname === 'static.cninfo.com.cn') return new Response(Buffer.from(textPdf('证券代码：002277 ' + youaBody)));
    throw new Error('unexpected request');
  });
  const article = await new AnnouncementReader().read(youa, youa.代码);
  assert.match(article.body, /经审核/);
  assert.equal(article.url, 'https://static.cninfo.com.cn/' + youaListing.adjunctUrl);
  assert.equal(article.source, undefined);
  assert.deepEqual(calls.map(u => u.hostname).sort(), ['np-cnotice-wap.eastmoney.com', 'static.cninfo.com.cn', 'www.cninfo.com.cn', 'www.cninfo.com.cn']);
});

test('unmatched or unsafe reprints never fetch an attachment; digit-only PDFs never reach Claude', async t => {
  const { notice_content: _content, ...metadataOnly } = eastDetail;
  let detail = metadataOnly;
  const files: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    if (url.hostname === 'www.cninfo.com.cn') return response([]);
    if (url.hostname === 'www.szse.cn') return response({ data: [] });
    if (url.hostname === 'np-cnotice-wap.eastmoney.com') return response({ data: detail });
    files.push(url.href);
    return new Response(Buffer.from(textPdf('2026 12345 67890 67891 3711 002277 99999')));
  });
  const reader = new AnnouncementReader();
  for (const mismatch of [
    { art_code: 'AN000' }, { notice_title: '另一份公告' }, { notice_date: '2026-12-24 00:00:00' },
    { security: [{ short_name: '友阿股份', stock: '002278' }] },
    { security: [{ short_name: '其他公司', stock: '002277' }] }, { attach_type: '1' },
    { attach_url_web: 'https://example.test/file.pdf' }, { attach_url_web: 'https://pdf.dfcfw.com/pdf/H2_AN000_1.pdf' },
  ]) {
    detail = { ...eastDetail, ...mismatch };
    await assert.rejects(reader.read(youa, '002277'));
  }
  assert.deepEqual(files, []);
  detail = metadataOnly;
  let summaries = 0;
  const output = await answerAnnouncements({ kind: 'notices', targets: ['002277'] }, {
    async query() { return [{ ...candidate, code: '002277', rows: [youa] }]; },
  }, reader, async () => { summaries++; return '错误摘要'; });
  assert.deepEqual(files, [eastDetail.attach_url_web]);
  assert.equal(summaries, 0);
  assert.match(output, /东方财富.*正文/);
});
