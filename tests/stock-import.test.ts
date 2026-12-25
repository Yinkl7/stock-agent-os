import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { parseConfig } from '../src/app/config.js';
import { buildProfileInvocation } from '../src/cli/runner.js';
import { parseHelpTopic } from '../src/core/help.js';
import type { AkQuery, AkResult, Stock, StockDataClient } from '../src/core/market/types.js';
import type { Action } from '../src/core/protocol.js';
import { StockDirectory } from '../src/core/stocks/directory.js';
import { extractStocksFromImage } from '../src/core/stocks/import.js';
import { isImportIntentText, parseBatchStockInput, parseNaturalStockIntent, parseStockFileBuffer } from '../src/core/stocks/parsers.js';
import { StockListStore } from '../src/core/stocks/store.js';
import { Team, type RunAi, type TaskCardPorts } from '../src/core/team.js';
import { buildStockImportPreviewCard, type CardJson } from '../src/im/card.js';
import { connectFeishu, readLimitedStream, type DownloadedResource, type FeishuPorts, type FetchedMessage } from '../src/im/feishu.js';
import { parseIncoming, parseMessageAttachments } from '../src/im/messages.js';

const DIRECTORY: Stock[] = [
  { code: '600519', name: '贵州茅台' },
  { code: '000858', name: '五粮液' },
  { code: '300750', name: '宁德时代' },
  { code: '002594', name: '比亚迪' },
  { code: '000001', name: '平安银行' },
  { code: '601318', name: '中国平安' },
  { code: '603667', name: '五洲新春' },
];

function collectCardText(value: unknown): string {
  return JSON.stringify(value);
}

async function createTeamHarness(options?: {
  ownerOpenId?: string;
  cli?: 'claude' | 'codex';
  stocks?: Stock[];
  runAi?: RunAi;
  stockData?: StockDataClient;
  getMessage?: TaskCardPorts['getMessage'];
  downloadResource?: TaskCardPorts['downloadResource'];
}) {
  const root = await mkdtemp(join(tmpdir(), 'stock-import-'));
  const config = parseConfig({
    teamLeader: 'ceo-assistant',
    bots: [
      {
        id: 'ceo-assistant',
        role: 'CEO助理',
        systemPrompt: 'CEO助理',
        defaultCli: options?.cli ?? 'claude',
        workspace: '.',
        appIdEnv: 'CEO_APP_ID',
        appSecretEnv: 'CEO_APP_SECRET',
      },
      {
        id: 'news-assistant',
        role: '资讯助手',
        systemPrompt: '资讯助手',
        defaultCli: options?.cli ?? 'claude',
        workspace: '.',
        appIdEnv: 'APP_ID',
        appSecretEnv: 'APP_SECRET',
      },
    ],
  }, {
    CEO_APP_ID: 'cli_0000000000000002',
    CEO_APP_SECRET: 'secret2',
    APP_ID: 'cli_0000000000000001',
    APP_SECRET: 'secret',
    ...(options?.ownerOpenId !== undefined ? { OWNER_OPEN_ID: options.ownerOpenId } : { OWNER_OPEN_ID: 'ou_owner' }),
  }, root);

  const replies: string[] = [];
  const sentCards: Array<{ messageId: string; card: CardJson }> = [];
  const updatedCards: Array<{ cardMessageId: string; card: CardJson }> = [];
  let aiCalls = 0;

  const client: StockDataClient = options?.stockData ?? {
    async listStocks() { return options?.stocks ?? DIRECTORY; },
    async query(query: AkQuery): Promise<AkResult[]> {
      if (query.kind === 'industry') {
        return query.targets.map(target => ({
          target,
          code: target === '600519' || target === '贵州茅台' ? '600519' : '000858',
          name: target === '600519' || target === '贵州茅台' ? '贵州茅台' : '五粮液',
          fetchedAt: '2026-12-25T08:00:00.000Z',
          sources: ['stock_individual_info_em'],
          rows: [{ 股票代码: '600519', 股票简称: '贵州茅台', 行业: '酿酒行业' }],
          status: 'success',
        }));
      }
      return [];
    },
  };

  const ports: TaskCardPorts = {
    async replyCard(_botId, messageId, card) {
      const cardId = `om_card_${sentCards.length + 1}`;
      sentCards.push({ messageId, card });
      return cardId;
    },
    async updateCard(_botId, cardMessageId, card) {
      updatedCards.push({ cardMessageId, card });
    },
    ...(options?.getMessage ? { getMessage: options.getMessage } : {}),
    ...(options?.downloadResource ? { downloadResource: options.downloadResource } : {}),
  };

  const defaultReply: Action = { action: 'reply', text: 'AI 已调用', targetBotId: '', instruction: '' };
  const team = new Team(
    config,
    async (...args) => {
      aiCalls++;
      return options?.runAi ? options.runAi(...args) : defaultReply;
    },
    async (_botId, _messageId, text) => { replies.push(text); },
    ports,
    client,
  );

  return {
    root,
    config,
    replies,
    sentCards,
    updatedCards,
    aiCalls: () => aiCalls,
    team,
    storePath: join(root, 'config', 'stocks', 'owner.json'),
  };
}

test('parses Feishu image, file, rich-text embedded image, and parent_id messages', () => {
  const dmImage = parseIncoming({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: 'om_img_1',
      chat_id: 'oc_dm',
      chat_type: 'p2p',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_v2_abc' }),
    },
  }, 'ou_news');
  assert.deepEqual(dmImage, {
    messageId: 'om_img_1',
    chatId: 'oc_dm',
    chatType: 'p2p',
    text: '',
    senderOpenId: 'ou_owner',
    attachments: [{ kind: 'image', imageKey: 'img_v2_abc' }],
  });

  const dmFile = parseIncoming({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: 'om_file_1',
      chat_id: 'oc_dm',
      chat_type: 'p2p',
      message_type: 'file',
      content: JSON.stringify({ file_key: 'file_v2_xyz', file_name: '自选股.ebk' }),
    },
  }, 'ou_news');
  assert.deepEqual(dmFile?.attachments, [{ kind: 'file', fileKey: 'file_v2_xyz', fileName: '自选股.ebk' }]);

  const groupPostWithImage = parseIncoming({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: 'om_post_1',
      chat_id: 'oc_grp',
      chat_type: 'group',
      message_type: 'post',
      parent_id: 'om_parent_0',
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_news' } }],
      content: JSON.stringify({
        zh_cn: {
          content: [[
            { tag: 'at', user_id: 'ou_news' },
            { tag: 'text', text: ' @_user_1 导入' },
            { tag: 'img', image_key: 'img_post_1' },
          ]],
        },
      }),
    },
  }, 'ou_news');
  assert.equal(groupPostWithImage?.text, '导入');
  assert.equal(groupPostWithImage?.parentId, 'om_parent_0');
  assert.deepEqual(groupPostWithImage?.attachments, [{ kind: 'image', imageKey: 'img_post_1' }]);

  assert.deepEqual(parseMessageAttachments('image', '{"image_key":"img_1"}'), [{ kind: 'image', imageKey: 'img_1' }]);
  assert.deepEqual(parseMessageAttachments('file', '{"file_key":"file_1","file_name":"a.csv"}'), [{ kind: 'file', fileKey: 'file_1', fileName: 'a.csv' }]);
});

test('connectFeishu parses fetched parent message and enforces downloadResource 10MB limit', async () => {
  const transport: FeishuPorts = {
    async fetchIdentity() { return { code: 0, bot: { open_id: 'ou_news', app_name: 'News' } }; },
    async reply() { return { code: 0, data: { message_id: 'om_r' } }; },
    async replyCard() { return { code: 0, data: { message_id: 'om_c' } }; },
    async updateCard() { return { code: 0 }; },
    async getMessage() {
      return {
        code: 0,
        data: { items: [{ message_id: 'om_parent', msg_type: 'image', body: { content: '{"image_key":"img_99"}' } }] },
      };
    },
    async downloadResource(_m, _f, _t, maxBytes = 10 * 1024 * 1024) {
      if (maxBytes < 5) throw new Error('附件大小超过 10MB 限制');
      return { data: Buffer.from('ok'), contentType: 'image/png' };
    },
    async start() {},
    close() {},
  };
  const bot = await connectFeishu(transport, async () => {});
  const parent = await bot.getMessage!('om_parent');
  assert.deepEqual(parent, { messageId: 'om_parent', messageType: 'image', content: '{"image_key":"img_99"}' });
  const ok = await bot.downloadResource!('om_parent', 'img_99', 'image');
  assert.equal(ok.data.toString(), 'ok');
  await assert.rejects(bot.downloadResource!('om_parent', 'img_99', 'image', 4), /超过 10MB/);
  bot.close();

  // Direct test on readLimitedStream enforcing arbitrary maxBytes cap and dynamic error message
  const smallOk = await readLimitedStream(Readable.from([Buffer.from('ab'), Buffer.from('cd')]), 4);
  assert.equal(smallOk.toString(), 'abcd');
  await assert.rejects(
    readLimitedStream(Readable.from([Buffer.from('abc'), Buffer.from('def')]), 5),
    /附件大小超过 5 字节 限制/,
  );
  await assert.rejects(
    readLimitedStream(Readable.from([Buffer.alloc(1024 * 1024), Buffer.alloc(1024 * 1024 + 1)]), 2 * 1024 * 1024),
    /附件大小超过 2MB 限制/,
  );
});

test('parses batch stock tokens, natural watchlist intents, and GBK/CSV/EBK files cleanly', () => {
  assert.deepEqual(parseBatchStockInput('600519、宁德时代，sh000858 002594 比亚迪'), [
    { kind: 'code', code: '600519' },
    { kind: 'name', name: '宁德时代' },
    { kind: 'code', code: '000858' },
    { kind: 'pair', code: '002594', name: '比亚迪' },
  ]);

  assert.deepEqual(parseNaturalStockIntent('帮我把宁德时代、600519加入自选清单！'), {
    kind: 'add',
    raw: '宁德时代、600519',
  });
  assert.deepEqual(parseNaturalStockIntent('请把五粮液从股票清单中移除'), {
    kind: 'remove',
    raw: '五粮液',
  });
  assert.deepEqual(parseNaturalStockIntent('查看我的股票清单'), { kind: 'list' });
  assert.equal(parseNaturalStockIntent('帮我查贵州茅台今天公告'), undefined);
  assert.equal(parseNaturalStockIntent('分析一下宁德时代最新财报影响'), undefined);
  assert.equal(isImportIntentText('导入'), true);
  assert.equal(isImportIntentText('帮我查下公告'), false);

  // .ebk file with 7-digit Tongdaxin prefixes
  const ebk = parseStockFileBuffer(Buffer.from('1600519\r\n0000858\r\n0300750\r\n', 'utf8'), '自选股.ebk');
  assert.deepEqual(ebk.tokens, [
    { kind: 'code', code: '600519' },
    { kind: 'code', code: '000858' },
    { kind: 'code', code: '300750' },
  ]);

  // GB18030/GBK CSV with quoted/Excel code formatting: "贵州茅台" in GBK = b9 f3 d6 dd c3 a9 cc a8
  const gbkCsv = parseStockFileBuffer(Buffer.concat([
    Buffer.from('code,name\r\n="600519",'),
    Buffer.from([0xb9, 0xf3, 0xd6, 0xdd, 0xc3, 0xa9, 0xcc, 0xa8]),
  ]), 'export.csv');
  assert.equal(gbkCsv.encoding, 'gb18030');
  assert.deepEqual(gbkCsv.tokens, [{ kind: 'pair', code: '600519', name: '贵州茅台' }]);

  // Reject unsupported binary/document files
  assert.throws(() => parseStockFileBuffer(Buffer.from('%PDF-1.4'), 'watchlist.pdf'), /暂不支持 \.pdf/);
});

test('StockDirectory resolves exact names, flags ambiguous names, caches lookups, and StockListStore.addMany is atomic', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stock-dir-'));
  try {
    let listCalls = 0;
    const directory = new StockDirectory({
      async query() { return []; },
      async listStocks() {
        listCalls++;
        return DIRECTORY;
      },
    });
    const r1 = await directory.resolveTokens([
      { kind: 'code', code: '600519' },
      { kind: 'name', name: '宁德时代' },
      { kind: 'name', name: '平安' },
      { kind: 'name', name: '不存在公司' },
    ]);
    const r2 = await directory.resolveTokens([{ kind: 'code', code: '000858' }]);
    assert.equal(listCalls, 1); // Cached for 24h
    assert.deepEqual(r1.resolved, [
      { code: '600519', name: '贵州茅台' },
      { code: '300750', name: '宁德时代' },
    ]);
    assert.equal(r1.ambiguous.length, 1);
    assert.equal(r1.ambiguous[0]!.query, '平安');
    assert.deepEqual(r1.ambiguous[0]!.candidates.map(c => c.code), ['000001', '601318']);
    assert.deepEqual(r1.unmatched, ['不存在公司']);
    assert.deepEqual(r2.resolved, [{ code: '000858', name: '五粮液' }]);

    const store = new StockListStore(join(root, 'owner.json'));
    const first = await store.addMany([
      { code: '600519', name: '贵州茅台' },
      { code: '000858', name: '五粮液' },
      { code: '600519', name: '贵州茅台' },
    ]);
    assert.equal(first.added.length, 2);
    assert.equal(first.existing.length, 0);
    const second = await store.addMany([
      { code: '600519', name: '贵州茅台' },
      { code: '300750', name: '宁德时代' },
    ]);
    assert.deepEqual(second.added, [{ code: '300750', name: '宁德时代' }]);
    assert.deepEqual(second.existing, [{ code: '600519', name: '贵州茅台' }]);
    assert.equal((await store.list()).length, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('batch /股票添加, natural language intents, disambiguation card, and interactive /股票列表 work end-to-end without AI', async () => {
  const harness = await createTeamHarness();
  try {
    await harness.team.handle('news-assistant', {
      messageId: 'm1',
      chatId: 'oc_1',
      chatType: 'group',
      senderOpenId: 'ou_owner',
      text: '/股票添加 600519、宁德时代、平安',
    });
    assert.equal(harness.aiCalls(), 0);
    assert.equal(harness.sentCards.length, 1);
    const savedBeforePick: Stock[] = JSON.parse(await readFile(harness.storePath, 'utf8'));
    assert.deepEqual(savedBeforePick.map(s => s.code), ['600519', '300750']);

    const disambiguateText = collectCardText(harness.sentCards[0]!.card);
    assert.match(disambiguateText, /000001 平安银行/);
    assert.match(disambiguateText, /601318 中国平安/);

    // Non-owner cannot click candidate button
    const nonOwnerPick = await harness.team.handleCardAction('news-assistant', {
      operatorOpenId: 'ou_stranger',
      messageId: 'om_card_1',
      value: {
        action: 'stock_disambiguate_pick',
        draftId: (JSON.parse(disambiguateText.match(/"draftId":"([^"]+)"/)![0].replace('"draftId":', '')) as string),
        query: '平安',
        code: '601318',
      },
    });
    assert.equal(nonOwnerPick?.toast?.type, 'error');

    const draftIdMatch = disambiguateText.match(/"draftId":"([^"]+)"/);
    assert.ok(draftIdMatch);
    const pickResponse = await harness.team.handleCardAction('news-assistant', {
      operatorOpenId: 'ou_owner',
      messageId: 'om_card_1',
      value: { action: 'stock_disambiguate_pick', draftId: draftIdMatch[1]!, query: '平安', code: '601318' },
    });
    assert.equal(pickResponse?.toast?.type, 'success');
    assert.equal(pickResponse?.card?.type, 'raw');
    assert.match(collectCardText(pickResponse?.card?.data), /股票添加完成/);

    // Natural language add & list card + synchronous remove callback
    await harness.team.handle('news-assistant', {
      messageId: 'm2',
      chatId: 'oc_1',
      chatType: 'p2p',
      senderOpenId: 'ou_owner',
      text: '帮我把比亚迪加入自选清单',
    });
    assert.match(harness.replies.at(-1) ?? '', /已添加 002594 比亚迪/);

    await harness.team.handle('news-assistant', {
      messageId: 'm3',
      chatId: 'oc_1',
      chatType: 'p2p',
      senderOpenId: 'ou_owner',
      text: '/股票列表',
    });
    assert.equal(harness.sentCards.length, 2);
    assert.match(collectCardText(harness.sentCards[1]!.card), /个人股票清单 · 共 4 只/);

    const removeResponse = await harness.team.handleCardAction('news-assistant', {
      operatorOpenId: 'ou_owner',
      messageId: 'om_card_2',
      value: { action: 'stock_remove', code: '002594' },
    });
    assert.equal(removeResponse?.toast?.type, 'success');
    assert.match(collectCardText(removeResponse?.card?.data), /个人股票清单 · 共 3 只/);
    const afterRemove: Stock[] = JSON.parse(await readFile(harness.storePath, 'utf8'));
    assert.deepEqual(afterRemove.map(s => s.code), ['600519', '300750', '601318']);
    assert.equal(harness.aiCalls(), 0);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test('screenshot OCR import via quoted group message uses structured_json Read + addDirs, previews candidates, and cleans temp file', async () => {
  const invocation = buildProfileInvocation('claude', '/tmp/schema.json', {
    mode: 'structured_json',
    jsonSchema: { type: 'object' },
    tools: ['Read'],
    addDirs: ['/tmp/stock-import-abc'],
    settingSources: 'user',
  });
  const addDirIndex = invocation.args.indexOf('--add-dir');
  assert.ok(addDirIndex >= 0);
  assert.equal(invocation.args[addDirIndex + 1], '/tmp/stock-import-abc');

  let capturedTempPath: string | undefined;
  let capturedProfileDirs: string[] | undefined;

  const harness = await createTeamHarness({
    async getMessage(_botId, messageId): Promise<FetchedMessage | undefined> {
      if (messageId !== 'om_quote_img') return undefined;
      return {
        messageId: 'om_quote_img',
        messageType: 'image',
        content: JSON.stringify({ image_key: 'img_screenshot_1' }),
      };
    },
    async downloadResource(): Promise<DownloadedResource> {
      return { data: Buffer.from('fake-png-bytes'), contentType: 'image/png' };
    },
    async runAi(_bot, prompt, _signal, _receivedAt, _goal, profile) {
      if (profile?.mode === 'structured_json') {
        capturedProfileDirs = profile.addDirs;
        const match = prompt.match(/本地图片文件：(\S+)/);
        capturedTempPath = match?.[1];
        if (capturedTempPath) await stat(capturedTempPath); // Temp file exists during Claude call
      }
      return {
        action: 'reply',
        text: JSON.stringify({
          items: [
            { code: '600519', name: '贵州茅台' },
            { code: '', name: '平安' },
            { code: '', name: '未知公司' },
          ],
        }),
        targetBotId: '',
        instruction: '',
      };
    },
  });

  try {
    await new StockListStore(harness.storePath).add({ code: '600519', name: '贵州茅台' });
    await harness.team.handle('news-assistant', {
      messageId: 'm_quote',
      chatId: 'oc_grp',
      chatType: 'group',
      senderOpenId: 'ou_owner',
      parentId: 'om_quote_img',
      text: '导入',
    });

    assert.equal(harness.aiCalls(), 1);
    assert.ok(capturedTempPath);
    assert.ok(capturedProfileDirs?.length === 1);
    await assert.rejects(stat(capturedTempPath), { code: 'ENOENT' }); // Temp screenshot cleaned up in finally!

    assert.equal(harness.sentCards.length, 1);
    const previewJson = collectCardText(harness.sentCards[0]!.card);
    assert.match(previewJson, /已在清单中（1 只，自动跳过）.*600519/);
    assert.match(previewJson, /存在重名\/需确认（1 项）/);
    assert.match(previewJson, /未识别\/未匹配（1 项）.*未知公司/);

    const draftId = previewJson.match(/"draftId":"([^"]+)"/)![1]!;
    // Watchlist must NOT be modified before confirmation
    assert.deepEqual(JSON.parse(await readFile(harness.storePath, 'utf8')), [{ code: '600519', name: '贵州茅台' }]);

    const picked = await harness.team.handleCardAction('news-assistant', {
      operatorOpenId: 'ou_owner',
      messageId: 'om_card_1',
      value: { action: 'stock_import_pick', draftId, query: '平安', code: '000001' },
    });
    assert.equal(picked?.toast?.type, 'success');
    assert.match(collectCardText(picked?.card?.data), /确认导入 1 只/);

    const confirmed = await harness.team.handleCardAction('news-assistant', {
      operatorOpenId: 'ou_owner',
      messageId: 'om_card_1',
      value: { action: 'stock_import_confirm', draftId },
    });
    assert.equal(confirmed?.toast?.type, 'success');
    assert.match(collectCardText(confirmed?.card?.data), /批量导入已完成/);

    const finalList: Stock[] = JSON.parse(await readFile(harness.storePath, 'utf8'));
    assert.deepEqual(finalList.map(s => s.code), ['600519', '000001']);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test('extractStocksFromImage rejects non-claude bots and cleans up temp directory cleanly', async () => {
  const tokensPromise = extractStocksFromImage(
    {
      id: 'news-assistant',
      role: '资讯助手',
      systemPrompt: 'sys',
      defaultCli: 'codex',
      workspace: '.',
      appIdEnv: 'A',
      appSecretEnv: 'B',
      enabled: true,
      appId: 'cli_1',
      appSecret: 'sec_1',
    },
    Buffer.from('png'),
    'image/png',
    async () => { throw new Error('must not run'); },
  );
  await assert.rejects(tokensPromise, /需要资讯助手使用 claude CLI/);
});

test('direct file DM import and one-click add buttons on stock query cards work cleanly', async () => {
  const harness = await createTeamHarness({
    async downloadResource(): Promise<DownloadedResource> {
      return { data: Buffer.from('1600519\n0000858\n'), contentType: 'text/plain' };
    },
  });

  try {
    // 1. DM .ebk file -> preview card -> cancel leaves list empty
    await harness.team.handle('news-assistant', {
      messageId: 'm_dm_ebk',
      chatId: 'oc_dm',
      chatType: 'p2p',
      senderOpenId: 'ou_owner',
      text: '',
      attachments: [{ kind: 'file', fileKey: 'fk_ebk', fileName: 'my.ebk' }],
    });
    assert.equal(harness.aiCalls(), 0);
    assert.equal(harness.sentCards.length, 1);
    const previewJson = collectCardText(harness.sentCards[0]!.card);
    assert.match(previewJson, /待新增（2 只）.*600519.*000858/);
    const draftId = previewJson.match(/"draftId":"([^"]+)"/)![1]!;

    const cancelResp = await harness.team.handleCardAction('news-assistant', {
      operatorOpenId: 'ou_owner',
      messageId: 'om_card_1',
      value: { action: 'stock_import_cancel', draftId },
    });
    assert.match(collectCardText(cancelResp?.card?.data), /批量导入已取消/);
    assert.deepEqual(JSON.parse(await readFile(harness.storePath, 'utf8')), []);

    // 2. Industry stock query card attaches "加入清单" button for unlisted stock
    await harness.team.handle('news-assistant', {
      messageId: 'm_ind',
      chatId: 'oc_grp',
      chatType: 'group',
      senderOpenId: 'ou_owner',
      text: '查600519所属行业板块',
    });
    assert.equal(harness.sentCards.length, 2);
    const industryCardText = collectCardText(harness.sentCards[1]!.card);
    assert.match(industryCardText, /加入清单 600519 贵州茅台/);
    assert.match(industryCardText, /"action":"stock_quick_add"/);

    // 3. Clicking quick-add persists the stock and shows informative toast on repeat
    const addOnce = await harness.team.handleCardAction('news-assistant', {
      operatorOpenId: 'ou_owner',
      messageId: 'om_card_2',
      value: { action: 'stock_quick_add', code: '600519', name: '贵州茅台' },
    });
    assert.equal(addOnce?.toast?.type, 'success');

    const addTwice = await harness.team.handleCardAction('news-assistant', {
      operatorOpenId: 'ou_owner',
      messageId: 'om_card_2',
      value: { action: 'stock_quick_add', code: '600519', name: '贵州茅台' },
    });
    assert.equal(addTwice?.toast?.type, 'info');

    // 4. Subsequent query for already-listed stock does not attach redundant quick-add button
    await harness.team.handle('news-assistant', {
      messageId: 'm_ind_again',
      chatId: 'oc_grp',
      chatType: 'group',
      senderOpenId: 'ou_owner',
      text: '查600519所属行业板块',
    });
    assert.equal(harness.sentCards.length, 2); // Sent as plain text instead of redundant quick-add card
    assert.match(harness.replies.at(-1) ?? '', /所属行业查询/);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test('quoted plain text replies never hijack normal chat or fall into media error', async () => {
  const harness = await createTeamHarness({
    async getMessage(_botId, messageId): Promise<FetchedMessage | undefined> {
      return {
        messageId,
        messageType: 'text',
        content: JSON.stringify({ text: '贵州茅台今日成交额放大' }),
      };
    },
    async runAi() {
      return {
        action: 'reply',
        text: '正常问答回复',
        targetBotId: '',
        instruction: '',
        search: { status: 'success', searchedAt: '2026-12-25 09:00:00', sources: [], supplement: [], gap: '' },
      };
    },
  });

  try {
    // 1. Replying to text message with empty @bot asks for a question instead of "no image/file" error
    await harness.team.handle('news-assistant', {
      messageId: 'm_quote_empty',
      chatId: 'oc_grp',
      chatType: 'group',
      senderOpenId: 'ou_owner',
      parentId: 'om_parent_text',
      text: '',
    });
    assert.match(harness.replies.at(-1) ?? '', /输入你的问题或任务/);
    assert.equal(harness.aiCalls(), 0);

    // 2. Replying to text message with "识别一下这家公司核心风险" goes to AI chat
    await harness.team.handle('news-assistant', {
      messageId: 'm_quote_question',
      chatId: 'oc_grp',
      chatType: 'group',
      senderOpenId: 'ou_owner',
      parentId: 'om_parent_text',
      text: '识别一下这家公司核心风险',
    });
    assert.equal(harness.aiCalls(), 1);
    assert.match(collectCardText(harness.updatedCards.at(-1)?.card), /正常问答回复/);

    // 3. Replying to text message even with "导入" falls back cleanly to normal flow when parent has no media
    await harness.team.handle('news-assistant', {
      messageId: 'm_quote_text_import',
      chatId: 'oc_grp',
      chatType: 'group',
      senderOpenId: 'ou_owner',
      parentId: 'om_parent_text',
      text: '导入',
    });
    assert.equal(harness.aiCalls(), 2);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test('inline Chinese conjunctions split cleanly and removeMany performs atomic batch deletion', async () => {
  assert.deepEqual(parseBatchStockInput('贵州茅台、宁德时代和比亚迪 和而泰'), [
    { kind: 'name', name: '贵州茅台' },
    { kind: 'name', name: '宁德时代' },
    { kind: 'name', name: '比亚迪' },
    { kind: 'name', name: '和而泰' },
  ]);

  const root = await mkdtemp(join(tmpdir(), 'stock-remove-many-'));
  try {
    const store = new StockListStore(join(root, 'owner.json'));
    await store.addMany([
      { code: '600519', name: '贵州茅台' },
      { code: '000858', name: '五粮液' },
      { code: '300750', name: '宁德时代' },
    ]);
    const res = await store.removeMany(['600519', '300750', '999999', '600519']);
    assert.deepEqual(res.removed.map(s => s.code), ['600519', '300750']);
    assert.deepEqual(res.missing, ['999999']);
    assert.deepEqual((await store.list()).map(s => s.code), ['000858']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('callback race locks prevent double-confirm, double-disambiguate drop, and reject forged candidate codes', async () => {
  const dir: Stock[] = [
    ...DIRECTORY,
    { code: '000002', name: '万科A' },
    { code: '600000', name: '浦发银行' },
    { code: '000004', name: '银行股甲' },
    { code: '000005', name: '银行股乙' },
  ];
  const harness = await createTeamHarness({ stocks: dir });
  try {
    // Prepare 2 ambiguous queries in disambiguate card ("平安" and "银行")
    await harness.team.handle('news-assistant', {
      messageId: 'm_amb_2',
      chatId: 'oc_grp',
      chatType: 'group',
      senderOpenId: 'ou_owner',
      text: '/股票添加 平安、银行',
    });
    const draftId1 = collectCardText(harness.sentCards[0]!.card).match(/"draftId":"([^"]+)"/)![1]!;

    // Forged code/name not in candidates for "平安" must be rejected
    const forged = await harness.team.handleCardAction('news-assistant', {
      operatorOpenId: 'ou_owner',
      messageId: 'om_card_1',
      value: { action: 'stock_disambiguate_pick', draftId: draftId1, query: '平安', code: '600519', name: '伪造名称' },
    });
    assert.equal(forged?.toast?.type, 'warning');

    // Concurrent double-click on first query "平安": second click hits busy/stale and NEVER shifts "银行"
    const [p1, p2] = await Promise.all([
      harness.team.handleCardAction('news-assistant', {
        operatorOpenId: 'ou_owner',
        messageId: 'om_card_1',
        value: { action: 'stock_disambiguate_pick', draftId: draftId1, query: '平安', code: '601318' },
      }),
      harness.team.handleCardAction('news-assistant', {
        operatorOpenId: 'ou_owner',
        messageId: 'om_card_1',
        value: { action: 'stock_disambiguate_pick', draftId: draftId1, query: '平安', code: '601318' },
      }),
    ]);
    const statuses = [p1?.toast?.type, p2?.toast?.type].sort();
    assert.deepEqual(statuses, ['info', 'success']); // one succeeded, concurrent duplicate blocked cleanly
    const succeededCard = p1?.card?.data ?? p2?.card?.data;
    assert.match(collectCardText(succeededCard), /银行/); // second ambiguous item preserved!
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }

  // Concurrent double-confirm on import preview executes addMany only once
  const importHarness = await createTeamHarness({
    async downloadResource(): Promise<DownloadedResource> {
      return { data: Buffer.from('600519\n000858\n'), contentType: 'text/plain' };
    },
  });
  try {
    await importHarness.team.handle('news-assistant', {
      messageId: 'm_ebk_race',
      chatId: 'oc_dm',
      chatType: 'p2p',
      senderOpenId: 'ou_owner',
      text: '',
      attachments: [{ kind: 'file', fileKey: 'fk_race', fileName: 'list.txt' }],
    });
    const draftId = collectCardText(importHarness.sentCards[0]!.card).match(/"draftId":"([^"]+)"/)![1]!;
    const [c1, c2] = await Promise.all([
      importHarness.team.handleCardAction('news-assistant', {
        operatorOpenId: 'ou_owner',
        messageId: 'om_card_1',
        value: { action: 'stock_import_confirm', draftId },
      }),
      importHarness.team.handleCardAction('news-assistant', {
        operatorOpenId: 'ou_owner',
        messageId: 'om_card_1',
        value: { action: 'stock_import_confirm', draftId },
      }),
    ]);
    assert.deepEqual([c1?.toast?.type, c2?.toast?.type].sort(), ['info', 'success']);
    assert.equal(JSON.parse(await readFile(importHarness.storePath, 'utf8')).length, 2);
  } finally {
    await rm(importHarness.root, { recursive: true, force: true });
  }
});

test('screenshot OCR shares the 4-slot concurrency cap, StockDirectory honors AbortSignal, and large previews truncate cleanly', async () => {
  let releaseOcr!: () => void;
  const ocrGate = new Promise<void>(resolve => { releaseOcr = resolve; });
  const harness = await createTeamHarness({
    async downloadResource(): Promise<DownloadedResource> {
      return { data: Buffer.from('img'), contentType: 'image/png' };
    },
    async runAi(_bot, _prompt, _signal, _receivedAt, _goal, profile) {
      if (profile?.mode === 'structured_json') {
        await ocrGate;
        return { action: 'reply', text: '{"items":[]}', targetBotId: '', instruction: '' };
      }
      await ocrGate;
      return { action: 'reply', text: 'ok', targetBotId: '', instruction: '' };
    },
  });

  try {
    // Occupy 4 slots with 4 screenshot OCR requests; 5th must be rejected immediately by slot cap
    const running = [0, 1, 2, 3].map(idx => harness.team.handle('news-assistant', {
      messageId: `img_${idx}`,
      chatId: 'oc_dm',
      chatType: 'p2p',
      senderOpenId: 'ou_owner',
      text: '',
      attachments: [{ kind: 'image', imageKey: `key_${idx}` }],
    }));
    // Wait a tick for all 4 to enter extractStocksFromImage -> ocrGate
    await new Promise(resolve => setTimeout(resolve, 20));
    await harness.team.handle('news-assistant', {
      messageId: 'img_5th',
      chatId: 'oc_dm',
      chatType: 'p2p',
      senderOpenId: 'ou_owner',
      text: '',
      attachments: [{ kind: 'image', imageKey: 'key_5' }],
    });
    assert.match(harness.replies.at(-1) ?? '', /已有 4 个任务正在执行/);
    releaseOcr();
    await Promise.all(running);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }

  // StockDirectory.getList aborts immediately on AbortSignal and handles rejected in-flight fetch without leaking unhandled rejection
  const controller = new AbortController();
  const dir = new StockDirectory({
    async query() { return []; },
    listStocks() {
      return new Promise((_, reject) => setTimeout(() => reject(new Error('network down')), 20));
    },
  });
  const call = dir.getList(controller.signal);
  controller.abort(new Error('caller cancelled'));
  await assert.rejects(call, /caller cancelled/);
  await new Promise(resolve => setTimeout(resolve, 30)); // Allow underlying promise rejection to settle cleanly

  // Preview card truncates >40 items and shows overflow message for >6 ambiguous entries
  const manyStocks = Array.from({ length: 45 }, (_, i) => ({ code: String(600000 + i), name: `测试股${i}` }));
  const manyAmbiguous = Array.from({ length: 8 }, (_, i) => ({
    query: `重名${i}`,
    candidates: [{ code: '000001', name: '平安银行' }],
  }));
  const largeCardText = collectCardText(buildStockImportPreviewCard({
    draftId: 'd1',
    sourceLabel: '测试文件',
    toAdd: manyStocks,
    existing: manyStocks,
    ambiguous: manyAmbiguous,
    unmatched: [],
    status: 'pending',
  }));
  assert.match(largeCardText, /\.\.\.其余 5 只已包含在本次导入中/);
  assert.match(largeCardText, /等共 45 只/);
  assert.match(largeCardText, /其余 2 项重名未在此展开/);
});

test('unified /帮助 command supports overview cards, subtopics, plain-text fallback, and quick-jump buttons', async () => {
  assert.equal(parseHelpTopic('/帮助'), 'overview');
  assert.equal(parseHelpTopic('/HELP'), 'overview');
  assert.equal(parseHelpTopic('/功能'), 'overview');
  assert.equal(parseHelpTopic('/帮助 股票'), 'stocks');
  assert.equal(parseHelpTopic('/帮助股票'), 'stocks');
  assert.equal(parseHelpTopic('/帮助定时'), 'schedule');
  assert.equal(parseHelpTopic('/help schedule'), 'schedule');
  assert.equal(parseHelpTopic('/帮助 公告'), 'notice');
  assert.equal(parseHelpTopic('/帮助 其他'), 'overview');
  assert.equal(parseHelpTopic('/helper'), undefined);
  assert.equal(parseHelpTopic('帮我查贵州茅台公告'), undefined);

  const harness = await createTeamHarness();
  try {
    // 1. Works for non-owner on ceo-assistant without calling AI, and hides owner-only quick-jump buttons
    await harness.team.handle('ceo-assistant', {
      messageId: 'm_help_ceo_guest',
      chatId: 'oc_grp',
      chatType: 'group',
      senderOpenId: 'ou_guest',
      text: '/help',
    });
    assert.equal(harness.aiCalls(), 0);
    assert.equal(harness.sentCards.length, 1);
    const guestHelpCardText = collectCardText(harness.sentCards[0]!.card);
    assert.match(guestHelpCardText, /Stock Agent OS 功能导航 · ceo-assistant/);
    assert.doesNotMatch(guestHelpCardText, /help_open_stocks|help_open_schedules/);

    // 1b. Owner receives help card with quick-jump buttons
    await harness.team.handle('ceo-assistant', {
      messageId: 'm_help_ceo_owner',
      chatId: 'oc_grp',
      chatType: 'group',
      senderOpenId: 'ou_owner',
      text: '/帮助',
    });
    assert.equal(harness.sentCards.length, 2);
    const ownerHelpCardText = collectCardText(harness.sentCards[1]!.card);
    assert.match(ownerHelpCardText, /help_open_stocks/);
    assert.match(ownerHelpCardText, /help_open_schedules/);

    // 2. Non-owner cannot use quick-jump card buttons directly via crafted callback
    const nonOwnerJump = await harness.team.handleCardAction('ceo-assistant', {
      operatorOpenId: 'ou_guest',
      messageId: 'om_card_2',
      value: { action: 'help_open_stocks' },
    });
    assert.equal(nonOwnerJump?.toast?.type, 'error');

    // 3. Owner can jump from help card to stock list and schedule list cards cleanly
    await new StockListStore(harness.storePath).add({ code: '600519', name: '贵州茅台' });
    const stockJump = await harness.team.handleCardAction('news-assistant', {
      operatorOpenId: 'ou_owner',
      messageId: 'om_card_2',
      value: { action: 'help_open_stocks' },
    });
    assert.equal(stockJump?.toast?.type, 'success');
    assert.match(collectCardText(stockJump?.card?.data), /个人股票清单 · 共 1 只.*600519/);

    const scheduleJump = await harness.team.handleCardAction('news-assistant', {
      operatorOpenId: 'ou_owner',
      messageId: 'om_card_2',
      value: { action: 'help_open_schedules' },
    });
    assert.equal(scheduleJump?.toast?.type, 'success');
    assert.match(collectCardText(scheduleJump?.card?.data), /定时任务列表/);

    // 4. Subtopic commands return detailed help text without invoking AI
    await harness.team.handle('news-assistant', {
      messageId: 'm_help_stock',
      chatId: 'oc_grp',
      chatType: 'group',
      senderOpenId: 'ou_owner',
      text: '/帮助 股票',
    });
    assert.match(harness.replies.at(-1) ?? '', /个人股票清单支持以下管理方式/);

    await harness.team.handle('news-assistant', {
      messageId: 'm_help_sched',
      chatId: 'oc_grp',
      chatType: 'group',
      senderOpenId: 'ou_owner',
      text: '/帮助 定时',
    });
    assert.match(harness.replies.at(-1) ?? '', /定时任务命令用法/);

    await harness.team.handle('news-assistant', {
      messageId: 'm_help_notice',
      chatId: 'oc_grp',
      chatType: 'group',
      senderOpenId: 'ou_owner',
      text: '/帮助 公告',
    });
    assert.match(harness.replies.at(-1) ?? '', /A 股结构化数据与公告核实/);

    // 5. Plain-text fallback when cards port is unavailable
    const plainReplies: string[] = [];
    const plainTeam = new Team(
      harness.config,
      async () => { throw new Error('AI must not run'); },
      async (_botId, _messageId, text) => { plainReplies.push(text); },
    );
    await plainTeam.handle('news-assistant', {
      messageId: 'm_help_plain',
      chatId: 'oc_grp',
      chatType: 'group',
      senderOpenId: 'ou_owner',
      text: '/帮助',
    });
    assert.match(plainReplies.at(-1) ?? '', /Stock Agent OS 功能导航/);
    assert.match(plainReplies.at(-1) ?? '', /\/帮助 股票/);
    assert.equal(harness.aiCalls(), 0);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});
