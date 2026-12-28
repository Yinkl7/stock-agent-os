import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '../src/app/config.js';
import { decodeClaudeStructured } from '../src/cli/runner.js';
import {
  cleanNoticeTitle,
  clearNoticeBodyCache,
  deepReadNotices,
  extractStockAnalysisTargets,
  findMentionedStocksInText,
  hasNaturalStockAnalysisIntent,
  isStockAnalysisCommand,
  NoticeBodyCache,
  parseStockAnalysisAiOutput,
  renderStageOneMarkdown,
  renderUnifiedAnalysisMarkdown,
  resolveAnalysisStock,
  scoreNoticeImportance,
  selectImportantNotices,
  writeStockAnalysisArchive,
  type AnalyzedNoticeInput,
  type NoticeBodyReader,
  type StockAnalysisAiOutput,
} from '../src/core/analysis/index.js';
import {
  AkStockAnalysisCache,
  parseBusinessComposition,
  parseCompanyProfile,
  parseFinancialMetrics,
  parseFundFlows,
  parseMainStockHolderPeriod,
  parseResearchReports,
  parseShareholderCounts,
  parseValuationSnapshot,
} from '../src/core/market/aktools-analysis.js';
import {
  AkError,
  type Notice,
  type NoticeSlot,
  type RawRow,
  type Stock,
  type StockAnalysisSnapshot,
  type StockDataClient,
} from '../src/core/market/types.js';
import { StockListStore } from '../src/core/stocks/store.js';
import { Team, type RunAi, type TaskCardPorts } from '../src/core/team.js';
import type { CardJson } from '../src/im/card.js';
import type { ReceiveIdType } from '../src/im/feishu.js';

function makeTestNotices(count = 10): Notice[] {
  return Array.from({ length: count }, (_, idx) => {
    const day = String(20 - idx).padStart(2, '0');
    const isImportant = idx === 0 || idx === 2 || idx === 4 || idx === 6;
    const title = idx === 0
      ? '2026年第三季度报告'
      : idx === 2
        ? '关于实施2026年中期权益分派的公告'
        : idx === 4
          ? '关于签署重大战略合作合同的公告'
          : idx === 6
            ? '关于收到上海证券交易所监管工作函的公告'
            : `关于召开2026年临时股东大会的通知（${idx + 1}）`;
    return {
      代码: '600519',
      名称: '贵州茅台',
      公告标题: title,
      公告类型: isImportant ? '重大事项' : '会议通知',
      公告日期: `2026-12-${day}`,
      网址: `https://data.eastmoney.com/notices/detail/600519/AN${1000 + idx}.html`,
    };
  });
}

function makeSnapshot(partialError = false): StockAnalysisSnapshot {
  return {
    code: '600519',
    name: '贵州茅台',
    fetchedAt: '2026-12-28T05:00:00.000Z',
    sources: ['stock_profile_cninfo', 'stock_zygc_em', 'stock_value_em', 'stock_gdfx_top_10_em'],
    profile: {
      status: 'ok',
      source: 'stock_profile_cninfo',
      data: {
        companyName: '贵州茅台酒股份有限公司',
        englishName: 'Kweichow Moutai Co., Ltd.',
        code: '600519',
        name: '贵州茅台',
        market: '上交所',
        industry: '酒、饮料和精制茶制造业',
        foundedDate: '1999-11-20',
        listedDate: '2001-08-27',
        registeredAddress: '贵州省仁怀市茅台镇',
        officeAddress: '贵州省仁怀市茅台镇',
        mainBusiness: '贵州茅台酒系列产品的研制、酿造生产、包装和销售。',
        businessScope: '茅台酒系列产品的生产与销售；饮料、食品、包装材料的生产、销售。',
      },
    },
    business: {
      status: 'ok',
      source: 'stock_zygc_em',
      data: {
        reportDate: '2026-09-30',
        items: [
          { category: '按产品分类', name: '茅台酒', revenueYuan: 1129.25e8, revenueRatioPct: 86.22, grossMarginPct: 92.28 },
          { category: '按产品分类', name: '系列酒', revenueYuan: 179.69e8, revenueRatioPct: 13.72, grossMarginPct: 79.1 },
        ],
      },
    },
    valuation: {
      status: 'ok',
      source: 'stock_value_em、stock_fhps_detail_em',
      data: {
        date: '2026-12-25',
        close: 1531.49,
        changePct: 0.31,
        totalMarketCapYuan: 19144.87e8,
        floatMarketCapYuan: 19144.87e8,
        peTtm: 23.3,
        peStatic: 23.26,
        pb: 7.06,
        ps: 10.98,
        dividendPeriod: '2026-09-30',
        dividendPlan: '10派256.00元',
        dividendYieldPct: 1.69,
        exDividendDate: '2026-12-18',
      },
    },
    financials: {
      status: 'ok',
      source: 'stock_financial_analysis_indicator_em',
      data: [
        {
          reportDate: '2026-09-30',
          revenueYuan: 1309e8,
          revenueYoyPct: 1.82,
          netProfitYuan: 644e8,
          netProfitYoyPct: -0.25,
          roePct: 24.47,
          grossMarginPct: 89.58,
          netMarginPct: 50.94,
          debtRatioPct: 11.9,
        },
      ],
    },
    shareholders: {
      status: 'ok',
      source: 'stock_gdfx_top_10_em',
      data: {
        reportDate: '2026-09-30',
        totalRatioPct: 59.17,
        shareholderCount: 278364,
        items: [
          { rank: 1, name: '中国贵州茅台酒厂(集团)有限责任公司', shareType: '流通A股', ratioPct: 54.3, changeText: '678094', changeRatioPct: 0.1 },
          { rank: 2, name: '香港中央结算有限公司', shareType: '流通A股', ratioPct: 4.87, changeText: '-11825397', changeRatioPct: -16.23 },
        ],
      },
    },
    holderCounts: partialError
      ? { status: 'error', reason: '请求超时', source: 'stock_zh_a_gdhs_detail_em' }
      : {
        status: 'ok',
        source: 'stock_zh_a_gdhs_detail_em',
        data: [{ date: '2026-09-30', count: 278364, changePct: -6.09 }],
      },
    fundFlows: {
      status: 'ok',
      source: 'stock_fund_flow_individual_hist_em',
      data: [{ date: '2026-12-25', close: 1531.49, changePct: 0.31, mainNetYuan: -26173632, mainNetPct: -0.83 }],
    },
    researchReports: partialError
      ? { status: 'empty', source: 'stock_research_report_em' }
      : {
        status: 'ok',
        source: 'stock_research_report_em',
        data: [{
          date: '2026-11-19',
          institution: '中邮证券',
          rating: '买入',
          title: '利润略超预期，盈利筑底企稳',
          forecasts: [{ year: '2026', eps: 66.87, pe: 21.57 }],
        }],
      },
  };
}

function sampleAi(): StockAnalysisAiOutput {
  return {
    noticeOverview: '近期公告围绕三季报披露、中期大额现金分红及日常治理展开，经营节奏稳健。',
    noticeSummaries: [
      { index: 1, summary: '披露2026年三季报，营收微增1.82%，盈利能力保持高位。', importance: 'high' },
      { index: 3, summary: '落实中期分红方案，每10股派256元。', importance: 'high' },
    ],
    highlights: ['茅台酒占主营收入86.22%，毛利率仍维持近90%高位。', '前十大股东集中度高，控股股东持股稳步微增。'],
    risks: ['三季度归母净利润同比小幅承压（-0.25%），需关注终端动销。', '近期主力资金呈现净流出。'],
    watchpoints: ['跟踪春节旺季批价变化与系列酒放量节奏。'],
    overallSummary: '贵州茅台具备极高护城河与现金分红回报，短期利润增速放缓但基本面依然稳健。',
  };
}

test('parser extracts single/multiple stock targets, no-space commands, colloquial intents, and avoids macro questions', () => {
  assert.equal(isStockAnalysisCommand('/分析 600519'), true);
  assert.equal(isStockAnalysisCommand('/分析002277'), true);
  assert.equal(isStockAnalysisCommand('/分析友阿股份'), true);
  assert.equal(isStockAnalysisCommand('/深度分析贵州茅台'), true);
  assert.equal(isStockAnalysisCommand('/分析'), true);
  assert.equal(isStockAnalysisCommand('/复盘'), false);

  assert.equal(hasNaturalStockAnalysisIntent('我需要知道贵州茅台的经营业务、公司所在地、成立日期、目前十大股东有哪些、最近十条公告说的什么'), true);
  assert.equal(hasNaturalStockAnalysisIntent('分析下友阿股份'), true);
  assert.equal(hasNaturalStockAnalysisIntent('友阿股份怎么样'), true);
  assert.equal(hasNaturalStockAnalysisIntent('帮我看看 002277'), true);
  assert.equal(hasNaturalStockAnalysisIntent('002277分析'), true);
  assert.equal(hasNaturalStockAnalysisIntent('帮我分析一下美联储降息对大盘的影响'), true);
  assert.equal(hasNaturalStockAnalysisIntent('/分析 600519'), false);
  assert.equal(hasNaturalStockAnalysisIntent('今天自选股盘后复盘'), false);

  assert.deepEqual(
    extractStockAnalysisTargets('我需要知道贵州茅台这支股票的经营业务、公司所在地、成立日期、目前十大股东有哪些、最近十条公告说的什么可以总结一下'),
    ['贵州茅台'],
  );
  assert.deepEqual(extractStockAnalysisTargets('/分析002277'), ['002277']);
  assert.deepEqual(extractStockAnalysisTargets('/分析友阿股份'), ['友阿股份']);
  assert.deepEqual(extractStockAnalysisTargets('分析下友阿股份'), ['友阿股份']);
  assert.deepEqual(extractStockAnalysisTargets('友阿股份怎么样'), ['友阿股份']);
  assert.deepEqual(extractStockAnalysisTargets('帮我分析一下友阿股份最近的表现'), ['友阿股份']);
  assert.deepEqual(extractStockAnalysisTargets('/分析 600519 000858'), ['600519', '000858']);
  assert.deepEqual(extractStockAnalysisTargets('/分析 贵州茅台、五粮液'), ['贵州茅台', '五粮液']);
  assert.deepEqual(extractStockAnalysisTargets('/分析 300750'), ['300750']);

  const stocks: Stock[] = [
    { code: '600519', name: '贵州茅台' },
    { code: '002277', name: '友阿股份' },
    { code: '000858', name: '五粮液' },
    { code: '600000', name: '浦发银行' },
    { code: '600036', name: '招商银行' },
  ];
  assert.deepEqual(findMentionedStocksInText('友阿股份表现怎么样', stocks), [{ code: '002277', name: '友阿股份' }]);
  assert.deepEqual(findMentionedStocksInText('对比一下600519和友阿股份', stocks), [
    { code: '600519', name: '贵州茅台' },
    { code: '002277', name: '友阿股份' },
  ]);
  assert.deepEqual(findMentionedStocksInText('分析一下美联储降息对大盘的影响', stocks), []);
  assert.deepEqual(resolveAnalysisStock(['600519'], stocks), { kind: 'resolved', stock: { code: '600519', name: '贵州茅台' } });
  assert.deepEqual(resolveAnalysisStock(['茅台'], stocks), { kind: 'resolved', stock: { code: '600519', name: '贵州茅台' } });
  assert.equal(resolveAnalysisStock(['银行'], stocks).kind, 'ambiguous');
  assert.equal(resolveAnalysisStock(['600519', '000858'], stocks).kind, 'multiple');
  assert.equal(resolveAnalysisStock(['美联储降息'], stocks).kind, 'unmatched');
});

test('notices selector & deepReadNotices handle ranking, timeout isolation, truncation, and cache', async () => {
  clearNoticeBodyCache();
  const notices = makeTestNotices(10);
  const selected = selectImportantNotices(notices, 4);
  assert.equal(selected.size, 4);
  assert.ok(selected.has(notices[0]!.网址));
  assert.ok(selected.has(notices[2]!.网址));
  assert.ok(selected.has(notices[4]!.网址));
  assert.ok(selected.has(notices[6]!.网址));

  let readCalls = 0;
  const reader: NoticeBodyReader = {
    async read(input, expectedCode, signal) {
      readCalls++;
      const row = input as Notice;
      if (row.网址.endsWith('AN1006.html')) {
        await new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'AbortError')), { once: true });
        });
      }
      return {
        code: expectedCode,
        name: '贵州茅台',
        title: row.公告标题,
        date: row.公告日期,
        url: row.网址,
        body: '公告正文'.repeat(800),
      };
    },
  };

  let nowMs = 1_700_000_000_000;
  const progressEvents: Array<[number, number]> = [];
  const analyzed = await deepReadNotices({
    code: '600519',
    notices,
    reader,
    signal: new AbortController().signal,
    maxDeepRead: 4,
    concurrency: 2,
    perNoticeTimeoutMs: 60,
    now: () => nowMs,
    onProgress: (done, total) => progressEvents.push([done, total]),
  });

  assert.equal(readCalls, 4);
  assert.deepEqual(progressEvents[0], [0, 4]);
  assert.deepEqual(progressEvents.at(-1), [4, 4]);
  assert.equal(analyzed[0]!.readMode, 'full_text');
  assert.ok((analyzed[0]!.excerpt?.length ?? 0) <= 2420);
  assert.equal(analyzed[1]!.readMode, 'title_only');
  assert.equal(analyzed[6]!.readMode, 'read_failed');
  assert.equal(analyzed[6]!.readError, '读取超时');

  // Within 5-minute TTL: cached full_text notices should NOT trigger reader again (only the previous failed one retries)
  nowMs += 60_000;
  await deepReadNotices({
    code: '600519',
    notices,
    reader,
    signal: new AbortController().signal,
    maxDeepRead: 4,
    concurrency: 2,
    perNoticeTimeoutMs: 60,
    now: () => nowMs,
  });
  assert.equal(readCalls, 5);
  clearNoticeBodyCache();

  // P3 #8: substantive guarantee notices outrank legal opinions referencing buybacks
  const legalOpinion = { 公告标题: '关于回购注销限制性股票的法律意见书', 公告类型: '法律意见书' };
  const guaranteeNotice = { 公告标题: '关于为全资子公司提供担保的公告', 公告类型: '提供/对外担保公告' };
  assert.ok(scoreNoticeImportance(guaranteeNotice) > scoreNoticeImportance(legalOpinion));

  // P2 #7: NoticeBodyCache deduplicates concurrent reads of the same notice URL
  const dedupCache = new NoticeBodyCache();
  let concurrentReads = 0;
  const slowReader: NoticeBodyReader = {
    async read(input, expectedCode) {
      concurrentReads++;
      await new Promise(resolve => setTimeout(resolve, 25));
      const row = input as Notice;
      return { code: expectedCode, name: '贵州茅台', title: row.公告标题, date: row.公告日期, url: row.网址, body: '并发共享正文' };
    },
  };
  const singleNoticeList = notices.slice(0, 1);
  const [resA, resB] = await Promise.all([
    deepReadNotices({ code: '600519', notices: singleNoticeList, reader: slowReader, signal: new AbortController().signal, cache: dedupCache }),
    deepReadNotices({ code: '600519', notices: singleNoticeList, reader: slowReader, signal: new AbortController().signal, cache: dedupCache }),
  ]);
  assert.equal(concurrentReads, 1);
  assert.equal(resA[0]?.readMode, 'full_text');
  assert.equal(resB[0]?.readMode, 'full_text');
});

test('AKTools parsers convert units accurately and AkStockAnalysisCache isolates partial failures & caches 5m', async () => {
  const profile = parseCompanyProfile([{
    公司名称: '贵州茅台酒股份有限公司',
    A股代码: '600519',
    A股简称: '贵州茅台',
    注册地址: '贵州省仁怀市茅台镇',
    成立日期: '1999-11-20',
  }], '600519', '贵州茅台');
  assert.equal(profile?.registeredAddress, '贵州省仁怀市茅台镇');
  assert.equal(profile?.foundedDate, '1999-11-20');

  const biz = parseBusinessComposition([
    { 报告日期: '2026-06-30T00:00:00.000', 分类类型: '按产品分类', 主营构成: '茅台酒', 主营收入: 700e8, 收入比例: 0.85, 毛利率: 0.92 },
    { 报告日期: '2026-09-30T00:00:00.000', 分类类型: '按产品分类', 主营构成: '茅台酒', 主营收入: 1129e8, 收入比例: 0.8622, 毛利率: null },
  ], [{ 主营业务: '茅台酒及系列酒' }]);
  assert.equal(biz?.reportDate, '2026-09-30');
  assert.ok(Math.abs((biz?.items[0]?.revenueRatioPct ?? 0) - 86.22) < 1e-6);

  const val = parseValuationSnapshot(
    [{ 数据日期: '2026-12-24', 当日收盘价: 1520 }, { 数据日期: '2026-12-25', 当日收盘价: 1531.49, 'PE(TTM)': 23.3 }],
    [{ 报告期: '2026-09-30', '现金分红-现金分红比例描述': '10派256元', '现金分红-股息率': 0.0169 }],
  );
  assert.equal(val?.close, 1531.49);
  assert.ok(Math.abs((val?.dividendYieldPct ?? 0) - 1.69) < 1e-6);

  const fin = parseFinancialMetrics([
    { REPORT_DATE: '2025-12-31 00:00:00', TOTALOPERATEREVE: 1500e8, ROEJQ: 30 },
    { REPORT_DATE: '2026-09-30 00:00:00', TOTALOPERATEREVE: 1309e8, ROEJQ: 24.47 },
  ]);
  assert.equal(fin[0]?.reportDate, '2026-09-30');
  assert.equal(fin[0]?.roePct, 24.47);

  const mainFallback = parseMainStockHolderPeriod([
    { 截至日期: '2026-09-30', 编号: '1', 股东名称: '茅台集团', 持股数量: 1050, 持股比例: 54.5, 股东总数: 278364 },
    { 截至日期: '2026-09-30', 编号: '2', 股东名称: '新进机构', 持股数量: 200, 持股比例: 2.0 },
    { 截至日期: '2026-06-30', 编号: '1', 股东名称: '茅台集团', 持股数量: 1000, 持股比例: 54.0 },
  ]);
  assert.equal(mainFallback.snapshot?.items[0]?.changeText, '+50');
  assert.equal(mainFallback.snapshot?.items[1]?.changeText, '新进');

  assert.equal(parseShareholderCounts([
    { 股东户数统计截止日: '2025-12-31', '股东户数-本次': 200000 },
    { 股东户数统计截止日: '2026-09-30', '股东户数-本次': 278364 },
  ])[0]?.date, '2026-09-30');

  assert.equal(parseFundFlows([
    { 日期: '2026-12-24', '主力净流入-净额': -1e8 },
    { 日期: '2026-12-25', '主力净流入-净额': 2e8 },
  ])[0]?.mainNetYuan, 2e8);

  const reports = parseResearchReports([{
    日期: '2026-11-19',
    机构: '中邮证券',
    东财评级: '买入',
    报告名称: '点评',
    '2026-盈利预测-收益': 66.87,
    '2026-盈利预测-市盈率': 21.57,
  }]);
  assert.equal(reports[0]?.forecasts[0]?.year, '2026');

  let calls = 0;
  let active = 0;
  let maxActive = 0;
  let profileAttempts = 0;
  let flowAttempts = 0;
  const cache = new AkStockAnalysisCache(async (name): Promise<RawRow[]> => {
    calls++;
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      await new Promise(resolve => setTimeout(resolve, 15));
      if (name === 'stock_zh_a_gdhs_detail_em') throw new AkError('timeout');
      if (name === 'stock_gdfx_top_10_em') throw new AkError('http', 500);
      if (name === 'stock_fund_flow_individual_hist_em') {
        flowAttempts++;
        throw new AkError('http', 429);
      }
      if (name === 'stock_profile_cninfo') {
        profileAttempts++;
        if (profileAttempts === 1) throw new AkError('timeout'); // Transient timeout should retry once and succeed!
        return [{ 公司名称: '贵州茅台酒股份有限公司', A股代码: '600519', A股简称: '贵州茅台', 成立日期: '1999-11-20', 注册地址: '贵州省仁怀市茅台镇' }];
      }
      if (name === 'stock_main_stock_holder') {
        return [{ 截至日期: '2026-09-30', 编号: '1', 股东名称: '茅台集团', 持股数量: 1000, 持股比例: 54.5 }];
      }
      return [];
    } finally {
      active--;
    }
  });

  let nowMs = 1_700_000_000_000;
  const snap1 = await cache.load('600519', '贵州茅台', 8080, 15000, () => new Date(nowMs), new Map());
  assert.ok(maxActive <= 3, `Expected bounded concurrency <= 3, got ${maxActive}`);
  assert.equal(profileAttempts, 2);
  assert.equal(flowAttempts, 1); // HTTP 429 must NOT retry
  assert.equal(snap1.profile.status, 'ok');
  assert.equal(snap1.shareholders.status, 'ok');
  assert.equal(snap1.shareholders.source, 'stock_main_stock_holder');
  assert.equal(snap1.holderCounts.status, 'error');
  assert.equal(snap1.fundFlows.status, 'error');
  assert.equal(snap1.sources.includes('stock_fund_flow_individual_hist_em'), false); // P3 #9: failed endpoints excluded from sources
  const firstCalls = calls;

  nowMs += 60_000;
  await cache.load('600519', '贵州茅台', 8080, 15000, () => new Date(nowMs), new Map());
  assert.equal(calls, firstCalls);

  // P1 #1: All-error snapshot must NOT be cached
  let outagePhase = true;
  let allErrorCalls = 0;
  const outageCache = new AkStockAnalysisCache(async (name): Promise<RawRow[]> => {
    allErrorCalls++;
    if (outagePhase) throw new AkError('network');
    if (name === 'stock_profile_cninfo') {
      return [{ 公司名称: '友阿股份', A股代码: '002277', A股简称: '友阿股份' }];
    }
    return [];
  });
  const failedSnap = await outageCache.load('002277', '友阿股份', 8080, 15000, () => new Date(nowMs), new Map());
  assert.equal(failedSnap.profile.status, 'error');
  const afterOutageCalls = allErrorCalls;
  outagePhase = false;
  const recoveredSnap = await outageCache.load('002277', '友阿股份', 8080, 15000, () => new Date(nowMs + 1_000), new Map());
  assert.ok(allErrorCalls > afterOutageCalls);
  assert.equal(recoveredSnap.profile.status, 'ok');
});

test('renderers and writeStockAnalysisArchive enforce clean titles, readMode badges, fallback labels, and atomic file creation', async () => {
  assert.equal(cleanNoticeTitle('友阿股份:关于批复的公告', '友阿股份'), '关于批复的公告');
  assert.equal(cleanNoticeTitle('关于同意友阿股份的批复', '友阿股份'), '关于同意友阿股份的批复');

  const snapshot = makeSnapshot(true);
  const notices = makeTestNotices(10);
  const stage1 = renderStageOneMarkdown(snapshot, notices, 'ok', { inWatchlist: true });
  assert.ok(stage1.includes('★ 已在自选'));
  assert.ok(stage1.includes('贵州省仁怀市茅台镇'));
  assert.ok(stage1.includes('1999-11-20'));
  assert.ok(stage1.includes('获取失败（请求超时）'));
  assert.ok(stage1.includes('完成后将直接更新到本卡片'));

  const analyzed: AnalyzedNoticeInput[] = notices.map((n, idx) => ({
    index: idx + 1,
    date: n.公告日期,
    type: n.公告类型,
    title: idx === 0 ? `贵州茅台:${n.公告标题}` : n.公告标题,
    url: n.网址,
    important: idx === 0 || idx === 6,
    readMode: idx === 0 ? 'full_text' : idx === 6 ? 'read_failed' : 'title_only',
    ...(idx === 0 ? { excerpt: '三季度净利润增长稳健' } : {}),
    ...(idx === 6 ? { readError: '读取超时' } : {}),
  }));

  const fullCardMd = renderUnifiedAnalysisMarkdown(snapshot, 'ok', analyzed, sampleAi(), {
    inWatchlist: true,
    archiveRelPath: 'reports/stock-analysis/2026-12-28_600519_贵州茅台.md',
  });
  assert.ok(!fullCardMd.includes('贵州茅台:2026年第三季度报告'));
  assert.ok(fullCardMd.includes('**2026年第三季度报告**'));
  assert.ok(fullCardMd.includes('`[已读原文]`'));
  assert.ok(fullCardMd.includes('`[仅标题]`'));
  assert.ok(fullCardMd.includes('`[原文读取失败·仅标题]`'));
  assert.ok(fullCardMd.includes('reports/stock-analysis/2026-12-28_600519_贵州茅台.md'));
  assert.ok(!fullCardMd.includes('⏳'));

  const degradedMd = renderUnifiedAnalysisMarkdown(snapshot, 'ok', analyzed, undefined, {
    aiErrorReason: 'AI 研判超时',
  });
  assert.ok(degradedMd.includes('AI 深度总结本轮已降级（AI 研判超时）'));
  assert.ok(degradedMd.includes('AI 综合研判生成失败（AI 研判超时）'));

  const archiveMd = renderUnifiedAnalysisMarkdown(snapshot, 'ok', analyzed, sampleAi(), {
    inWatchlist: false,
    includeSourceFooter: true,
  });

  const dir = await mkdtemp(join(tmpdir(), 'analysis-archive-'));
  try {
    const { reportPath } = await writeStockAnalysisArchive(dir, '2026-12-28', '600519', '贵州/茅台:*', archiveMd);
    assert.ok(reportPath.endsWith('2026-12-28_600519_贵州茅台.md'));
    const saved = await readFile(reportPath, 'utf8');
    assert.ok(saved.includes('贵州茅台酒股份有限公司'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseStockAnalysisAiOutput and decodeClaudeStructured tolerate over-length fields, extra keys, and result text JSON', () => {
  const tolerant = parseStockAnalysisAiOutput(`\`\`\`json
  {
    "noticeOverview": "${'概'.repeat(700)}",
    "noticeSummaries": [
      { "index": "2", "summary": "${'摘'.repeat(450)}", "importance": "urgent", "extra": true }
    ],
    "highlights": ${JSON.stringify(Array.from({ length: 7 }, (_, i) => `看点${i + 1}:${'长'.repeat(350)}`))},
    "risks": ["风险1", "风险2"],
    "watchpoints": ["跟踪1", "跟踪2", "跟踪3", "跟踪4", "跟踪5"],
    "overallSummary": "${'总'.repeat(1000)}",
    "unknownTopField": "ignored"
  }
  \`\`\``);
  assert.ok(tolerant.noticeOverview.length <= 601);
  assert.equal(tolerant.noticeSummaries[0]?.index, 2);
  assert.equal(tolerant.noticeSummaries[0]?.importance, 'medium');
  assert.ok((tolerant.noticeSummaries[0]?.summary.length ?? 0) <= 401);
  assert.equal(tolerant.highlights.length, 5);
  assert.equal(tolerant.watchpoints.length, 4);
  assert.ok(tolerant.overallSummary.length <= 901);

  const directStructured = decodeClaudeStructured(JSON.stringify({
    type: 'result',
    is_error: false,
    structured_output: { ok: true },
  }));
  assert.equal(directStructured.text, '{"ok":true}');

  const fallbackFenced = decodeClaudeStructured(JSON.stringify({
    type: 'result',
    is_error: false,
    result: '```json\n{"overallSummary":"ok"}\n```',
  }));
  assert.equal(fallbackFenced.text, '{"overallSummary":"ok"}');

  assert.throws(() => decodeClaudeStructured(JSON.stringify({
    type: 'result',
    is_error: false,
    result: 'plain non-json reply',
  })));
  assert.throws(() => decodeClaudeStructured(JSON.stringify({
    type: 'result',
    is_error: true,
    result: '{"overallSummary":"ok"}',
  })));
});

test('Team handles /分析 cross-bot redirect, single-card in-place updates, notice retry, overflow fallback, and cancellation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'team-analysis-'));
  const sentCards: Array<{ botId: string; card: CardJson }> = [];
  const updatedCards: Array<{ botId: string; cardMessageId: string; card: CardJson }> = [];
  const sentTexts: Array<{ botId: string; text: string }> = [];
  let aiCalls = 0;
  let noticeQueryAttempts = 0;

  try {
    const config = parseConfig({
      teamLeader: 'ceo-assistant',
      maxDispatches: 3,
      cliTimeoutMs: 60000,
      bots: [
        { id: 'ceo-assistant', enabled: true, appIdEnv: 'CEO_APP_ID', appSecretEnv: 'CEO_SECRET', defaultCli: 'claude', workspace: 'workspaces/ceo-assistant', role: 'CEO', systemPrompt: 'test' },
        { id: 'stock-assistant', enabled: true, appIdEnv: 'STK_APP_ID', appSecretEnv: 'STK_SECRET', defaultCli: 'claude', workspace: 'workspaces/stock-assistant', role: 'Stock', systemPrompt: 'test' },
        { id: 'news-assistant', enabled: true, appIdEnv: 'NEWS_APP_ID', appSecretEnv: 'NEWS_SECRET', defaultCli: 'claude', workspace: 'workspaces/news-assistant', role: 'News', systemPrompt: 'test' },
      ],
    }, {
      CEO_APP_ID: 'cli_1111111111111111', CEO_SECRET: 's1',
      STK_APP_ID: 'cli_2222222222222222', STK_SECRET: 's2',
      NEWS_APP_ID: 'cli_3333333333333333', NEWS_SECRET: 's3',
      OWNER_OPEN_ID: 'ou_owner',
    }, dir);
    config.stockListPath = join(dir, 'stocks.json');
    config.schedulePath = join(dir, 'schedules.json');
    config.stockAnalysisDir = join(dir, 'reports/stock-analysis');

    const notices = makeTestNotices(10);
    const stockData: StockDataClient = {
      async listStocks() {
        return [{ code: '600519', name: '贵州茅台' }, { code: '000858', name: '五粮液' }];
      },
      async fetchStockAnalysisSnapshot(code) {
        const snap = { ...makeSnapshot(false), code, name: '贵州茅台' };
        if (hugeSummaryMode && snap.business.status === 'ok') {
          snap.business = {
            ...snap.business,
            data: {
              ...snap.business.data,
              items: Array.from({ length: 30 }, (_, idx) => ({
                category: '按产品分类',
                name: `超长主营业务产品线名称测试条目编号${idx + 1}详细描述文本`,
                revenueYuan: 10e8,
                revenueRatioPct: 3.3,
                grossMarginPct: 80,
              })),
            },
          };
        }
        return snap;
      },
      async query(q) {
        if (q.kind === 'notices') {
          noticeQueryAttempts++;
          if (noticeQueryAttempts === 1) {
            return [{
              target: q.targets[0]!,
              code: '600519',
              fetchedAt: new Date().toISOString(),
              sources: ['stock_individual_notice_report'],
              rows: [],
              status: 'upstream_error',
              reason: 'timeout',
            }];
          }
          const slots: NoticeSlot[] = notices.map(row => ({ kind: 'valid', row }));
          return [{
            target: q.targets[0]!,
            code: '600519',
            name: '贵州茅台',
            fetchedAt: new Date().toISOString(),
            sources: ['stock_individual_notice_report'],
            rows: notices,
            noticeSlots: slots,
            status: 'success',
          }];
        }
        return [];
      },
    };

    let hugeSummaryMode = false;
    const runAi: RunAi = async (_bot, prompt) => {
      aiCalls++;
      if (prompt.includes('noticeSummaries') || prompt.includes('stockAnalysis') || prompt.includes('noticeOverview') || prompt.includes('综合研判')) {
        const ai = sampleAi();
        if (hugeSummaryMode) {
          ai.noticeSummaries = Array.from({ length: 10 }, (_, i) => ({
            index: i + 1,
            summary: '超长测试摘要内容'.repeat(35).slice(0, 290),
            importance: 'high' as const,
          }));
          ai.highlights = Array.from({ length: 5 }, () => '核心看点超长段落内容'.repeat(20).slice(0, 230));
          ai.risks = Array.from({ length: 5 }, () => '潜在风险超长段落内容'.repeat(20).slice(0, 230));
          ai.watchpoints = Array.from({ length: 4 }, () => '跟踪要点超长段落内容'.repeat(20).slice(0, 230));
          ai.overallSummary = '超长综合研判'.repeat(80).slice(0, 580);
        }
        return { action: 'reply', text: JSON.stringify(ai), targetBotId: '', instruction: '' };
      }
      return { action: 'reply', text: '普通宏观回答', targetBotId: '', instruction: '' };
    };

    const ports: TaskCardPorts = {
      async replyCard(botId, _messageId, card) {
        sentCards.push({ botId, card });
        return `om_card_${sentCards.length}`;
      },
      async updateCard(botId, cardMessageId, card) {
        updatedCards.push({ botId, cardMessageId, card });
      },
      async sendText(botId, _receiveIdType: ReceiveIdType, _receiveId: string, text: string) {
        sentTexts.push({ botId, text });
      },
    };

    const reader = {
      async read(input: unknown, expectedCode: string) {
        const row = input as Notice;
        return {
          code: expectedCode,
          name: '贵州茅台',
          title: row.公告标题,
          date: row.公告日期,
          url: row.网址,
          body: '报告期内公司实现营业收入1309亿元，现金分红10派256元。',
        };
      },
    };

    const team = new Team(
      config,
      runAi,
      async (botId, _messageId, text) => { sentTexts.push({ botId, text }); },
      ports,
      stockData,
      reader as never,
    );

    // 1) Cross-bot redirect
    await team.handle('news-assistant', {
      messageId: 'm1', chatId: 'c1', chatType: 'p2p', senderOpenId: 'ou_owner', text: '/分析 600519',
    });
    assert.ok(sentTexts.at(-1)?.text.includes('股票助手'));

    // 2) Happy path owner single-card in-place progressive updates (+ notice retry!)
    clearNoticeBodyCache();
    sentCards.length = 0;
    updatedCards.length = 0;
    await team.handle('stock-assistant', {
      messageId: 'm2', chatId: 'c2', chatType: 'p2p', senderOpenId: 'ou_owner', text: '/分析 600519',
    });
    assert.equal(noticeQueryAttempts, 2); // First transient timeout retried and succeeded!
    assert.equal(sentCards.length, 1); // ONLY 1 card created!
    assert.equal(updatedCards.length >= 2, true);
    const stage1Json = JSON.stringify(updatedCards[0]!.card);
    assert.equal(stage1Json.includes('执行中'), true);
    assert.equal(stage1Json.includes('贵州省仁怀市茅台镇'), true);
    assert.equal(stage1Json.includes('最近 10 条公告目录'), true);
    const finalJson = JSON.stringify(updatedCards.at(-1)!.card);
    assert.equal(finalJson.includes('已完成'), true);
    assert.equal(finalJson.includes('1999-11-20'), true);
    assert.equal(finalJson.includes('[已读原文]'), true);
    assert.equal(finalJson.includes('AI 综合研判'), true);
    assert.equal(finalJson.includes('stock_quick_add'), true);

    // 3) Already in watchlist -> NO stock_quick_add button, badge shows ★ 已在自选
    const store = new StockListStore(config.stockListPath);
    await store.add({ code: '600519', name: '贵州茅台' });
    sentCards.length = 0;
    updatedCards.length = 0;
    await team.handle('stock-assistant', {
      messageId: 'm3', chatId: 'c3', chatType: 'group', senderOpenId: 'ou_stranger', text: '分析一下贵州茅台的经营业务和十大股东',
    });
    assert.equal(sentCards.length, 1);
    const groupFinalJson = JSON.stringify(updatedCards.at(-1)!.card);
    assert.equal(groupFinalJson.includes('★ 已在自选'), true);
    assert.equal(groupFinalJson.includes('stock_quick_add'), false);

    // 4) Multiple stocks rejected cleanly
    sentCards.length = 0;
    updatedCards.length = 0;
    await team.handle('stock-assistant', {
      messageId: 'm4', chatId: 'c2', chatType: 'p2p', senderOpenId: 'ou_owner', text: '/分析 600519 000858',
    });
    assert.equal(sentCards.length, 1);
    assert.equal(JSON.stringify(updatedCards.at(-1)?.card).includes('每次仅支持分析 1 只股票'), true);

    // 5) Macro question does NOT get hijacked by stock analysis, while /分析600519 (no space) and colloquial phrases DO route cleanly
    const beforeMacroCalls = aiCalls;
    sentCards.length = 0;
    updatedCards.length = 0;
    await team.handle('stock-assistant', {
      messageId: 'm5', chatId: 'c2', chatType: 'p2p', senderOpenId: 'ou_owner', text: '分析一下美联储降息对大盘的影响',
    });
    assert.equal(aiCalls, beforeMacroCalls + 1);
    assert.equal(JSON.stringify(updatedCards.at(-1)?.card).includes('普通宏观回答'), true);
    assert.equal(JSON.stringify(updatedCards).includes('公司基础档案'), false);

    sentCards.length = 0;
    updatedCards.length = 0;
    await team.handle('stock-assistant', {
      messageId: 'm5num', chatId: 'c2', chatType: 'p2p', senderOpenId: 'ou_owner', text: '分析一下今天成交额突破 100000 万的原因',
    });
    assert.equal(JSON.stringify(updatedCards.at(-1)?.card).includes('普通宏观回答'), true);
    assert.equal(JSON.stringify(updatedCards).includes('公司基础档案'), false);

    sentCards.length = 0;
    updatedCards.length = 0;
    await team.handle('stock-assistant', {
      messageId: 'm5nospace', chatId: 'c2', chatType: 'p2p', senderOpenId: 'ou_owner', text: '/分析600519',
    });
    assert.equal(JSON.stringify(updatedCards.at(-1)?.card).includes('公司基础档案'), true);

    sentCards.length = 0;
    updatedCards.length = 0;
    await team.handle('stock-assistant', {
      messageId: 'm5colloq', chatId: 'c2', chatType: 'p2p', senderOpenId: 'ou_owner', text: '贵州茅台怎么样',
    });
    assert.equal(JSON.stringify(updatedCards.at(-1)?.card).includes('公司基础档案'), true);

    // 6) Overflow (>24KB) triggers continuation card gracefully instead of crashing
    hugeSummaryMode = true;
    sentCards.length = 0;
    updatedCards.length = 0;
    await team.handle('stock-assistant', {
      messageId: 'm5b', chatId: 'c2', chatType: 'p2p', senderOpenId: 'ou_owner', text: '/分析 600519',
    });
    assert.ok(sentCards.length >= 2, 'Expected continuation card(s) when report > 24KB');
    hugeSummaryMode = false;

    // 6b) Transient updateCard failure during Stage 1 updateLiveMarkdown does NOT abort Stage 2 completion
    clearNoticeBodyCache();
    sentCards.length = 0;
    updatedCards.length = 0;
    let updateAttempts = 0;
    const resilientTeam = new Team(
      config,
      runAi,
      async (botId, _messageId, text) => { sentTexts.push({ botId, text }); },
      {
        ...ports,
        async updateCard(botId, cardMessageId, card) {
          updateAttempts++;
          if (updateAttempts === 1) throw new Error('transient feishu timeout');
          updatedCards.push({ botId, cardMessageId, card });
        },
      },
      stockData,
      reader as never,
    );
    await resilientTeam.handle('stock-assistant', {
      messageId: 'm5c', chatId: 'c2', chatType: 'p2p', senderOpenId: 'ou_owner', text: '/分析 600519',
    });
    assert.equal(sentCards.length, 1);
    assert.equal(JSON.stringify(updatedCards.at(-1)?.card).includes('已完成'), true);
    assert.equal(JSON.stringify(updatedCards.at(-1)?.card).includes('AI 综合研判'), true);

    // 6c) First-round AI format error triggers 1 retry and succeeds cleanly
    clearNoticeBodyCache();
    sentCards.length = 0;
    updatedCards.length = 0;
    let formatAttempts = 0;
    const retryTeam = new Team(
      config,
      async () => {
        formatAttempts++;
        if (formatAttempts === 1) {
          return { action: 'reply', text: '{bad json', targetBotId: '', instruction: '' };
        }
        return { action: 'reply', text: JSON.stringify(sampleAi()), targetBotId: '', instruction: '' };
      },
      async (botId, _messageId, text) => { sentTexts.push({ botId, text }); },
      ports,
      stockData,
      reader as never,
    );
    await retryTeam.handle('stock-assistant', {
      messageId: 'm5d', chatId: 'c2', chatType: 'p2p', senderOpenId: 'ou_owner', text: '/分析 600519',
    });
    assert.equal(formatAttempts, 2);
    assert.equal(JSON.stringify(updatedCards.at(-1)?.card).includes('核心看点'), true);
    assert.equal(JSON.stringify(updatedCards.at(-1)?.card).includes('AI 综合研判生成失败'), false);

    // 6d) Card-update failure during finishInPlace falls back to sendText AND closes progress card cleanly
    clearNoticeBodyCache();
    sentCards.length = 0;
    updatedCards.length = 0;
    sentTexts.length = 0;
    const zombieGuardTeam = new Team(
      config,
      runAi,
      async (botId, _messageId, text) => { sentTexts.push({ botId, text }); },
      {
        ...ports,
        async updateCard(botId, cardMessageId, card) {
          if (JSON.stringify(card).includes('核心看点')) {
            throw new Error('card render rejected');
          }
          updatedCards.push({ botId, cardMessageId, card });
        },
      },
      stockData,
      reader as never,
    );
    await zombieGuardTeam.handle('stock-assistant', {
      messageId: 'm5e', chatId: 'c2', chatType: 'p2p', senderOpenId: 'ou_owner', text: '/分析 600519',
    });
    assert.ok(sentTexts.some(item => item.text.includes('核心看点')));
    assert.equal(JSON.stringify(updatedCards.at(-1)?.card).includes('详细内容已改用文字回复'), true);
    assert.equal(JSON.stringify(updatedCards.at(-1)?.card).includes('green'), true);

    // 7) Cancellation during Stage 2 marks the single card cancelled cleanly
    clearNoticeBodyCache();
    sentCards.length = 0;
    updatedCards.length = 0;
    const cancelTeam = new Team(
      config,
      runAi,
      async (botId, _messageId, text) => { sentTexts.push({ botId, text }); },
      ports,
      stockData,
      {
        async read(_input: unknown, _code: string, signal?: AbortSignal) {
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
      } as never,
    );
    const pendingTask = cancelTeam.handle('stock-assistant', {
      messageId: 'm6', chatId: 'c2', chatType: 'p2p', senderOpenId: 'ou_owner', text: '/分析 600519',
    });
    for (let i = 0; i < 40 && updatedCards.length < 1; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(sentCards.length, 1);
    assert.equal(JSON.stringify(updatedCards[0]!.card).includes('公司基础档案'), true);
    const progressCardJson = JSON.stringify(sentCards[0]!.card);
    const taskIdMatch = /"taskId":"([a-f0-9-]+)"/.exec(progressCardJson);
    assert.ok(taskIdMatch?.[1]);
    const cancelResp = await cancelTeam.handleCardAction('stock-assistant', {
      messageId: 'om_card_1',
      operatorOpenId: 'ou_owner',
      value: { action: 'cancel_task', taskId: taskIdMatch[1]! },
    });
    assert.equal(cancelResp?.toast?.type, 'success');
    await pendingTask;
    assert.equal(sentCards.length, 1);
    assert.equal(JSON.stringify(updatedCards.at(-1)?.card).includes('任务已终止'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
