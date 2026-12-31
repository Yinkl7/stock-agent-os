export interface UsNamedSymbol {
  symbol: string;
  label: string;
  shortName: string;
}

export interface UsTechGroupSpec {
  id: 'mega_cap' | 'semis' | 'software' | 'custom';
  title: string;
  stocks: readonly UsNamedSymbol[];
}

export const US_INDICES: readonly UsNamedSymbol[] = [
  { symbol: '.DJI', label: '道琼斯工业平均指数 (Dow Jones)', shortName: '道指 (Dow Jones)' },
  { symbol: '.INX', label: '标普 500 指数 (S&P 500)', shortName: '标普 500 (S&P 500)' },
  { symbol: '.IXIC', label: '纳斯达克综合指数 (Nasdaq Composite)', shortName: '纳指 (Nasdaq)' },
];

export const US_SECTORS: readonly UsNamedSymbol[] = [
  { symbol: 'XLK', label: '信息技术 (Technology)', shortName: '信息技术' },
  { symbol: 'XLC', label: '通信服务 (Communication Services)', shortName: '通信服务' },
  { symbol: 'XLY', label: '可选消费 (Consumer Discretionary)', shortName: '可选消费' },
  { symbol: 'XLP', label: '日常消费 (Consumer Staples)', shortName: '日常消费' },
  { symbol: 'XLF', label: '金融 (Financials)', shortName: '金融' },
  { symbol: 'XLV', label: '医疗保健 (Health Care)', shortName: '医疗保健' },
  { symbol: 'XLI', label: '工业 (Industrials)', shortName: '工业' },
  { symbol: 'XLE', label: '能源 (Energy)', shortName: '能源' },
  { symbol: 'XLB', label: '材料 (Materials)', shortName: '材料' },
  { symbol: 'XLU', label: '公用事业 (Utilities)', shortName: '公用事业' },
  { symbol: 'XLRE', label: '房地产 (Real Estate)', shortName: '房地产' },
];

export const US_SEMICONDUCTOR_ETF: UsNamedSymbol = {
  symbol: 'SMH',
  label: 'VanEck 半导体 ETF (SMH)',
  shortName: 'SMH',
};

export const US_TECH_GROUPS: readonly UsTechGroupSpec[] = [
  {
    id: 'mega_cap',
    title: '科技巨头与流媒体（Mega-Cap Tech & Streaming）',
    stocks: [
      { symbol: 'NVDA', label: '英伟达 (NVIDIA)', shortName: '英伟达 (NVIDIA)' },
      { symbol: 'AAPL', label: '苹果 (Apple)', shortName: '苹果 (Apple)' },
      { symbol: 'MSFT', label: '微软 (Microsoft)', shortName: '微软 (Microsoft)' },
      { symbol: 'GOOGL', label: '谷歌 (Alphabet)', shortName: '谷歌 (Alphabet)' },
      { symbol: 'AMZN', label: '亚马逊 (Amazon)', shortName: '亚马逊 (Amazon)' },
      { symbol: 'META', label: 'Meta 平台 (Meta)', shortName: 'Meta 平台 (Meta)' },
      { symbol: 'TSLA', label: '特斯拉 (Tesla)', shortName: '特斯拉 (Tesla)' },
      { symbol: 'NFLX', label: '奈飞 (Netflix)', shortName: '奈飞 (Netflix)' },
    ],
  },
  {
    id: 'semis',
    title: '半导体与算力硬件（Semiconductors & Hardware）',
    stocks: [
      { symbol: 'AVGO', label: '博通 (Broadcom)', shortName: '博通 (Broadcom)' },
      { symbol: 'AMD', label: '超威半导体 (AMD)', shortName: '超威半导体 (AMD)' },
      { symbol: 'TSM', label: '台积电 (TSMC)', shortName: '台积电 (TSMC)' },
      { symbol: 'ASML', label: '阿斯麦 (ASML)', shortName: '阿斯麦 (ASML)' },
      { symbol: 'MU', label: '美光科技 (Micron)', shortName: '美光科技 (Micron)' },
      { symbol: 'QCOM', label: '高通 (Qualcomm)', shortName: '高通 (Qualcomm)' },
      { symbol: 'INTC', label: '英特尔 (Intel)', shortName: '英特尔 (Intel)' },
      { symbol: 'ARM', label: '安谋科技 (Arm)', shortName: '安谋科技 (Arm)' },
    ],
  },
  {
    id: 'software',
    title: '云软件 / AI 应用与网络安全（Software & Cybersecurity）',
    stocks: [
      { symbol: 'ORCL', label: '甲骨文 (Oracle)', shortName: '甲骨文 (Oracle)' },
      { symbol: 'CRM', label: '赛富时 (Salesforce)', shortName: '赛富时 (Salesforce)' },
      { symbol: 'PLTR', label: '帕兰提尔 (Palantir)', shortName: '帕兰提尔 (Palantir)' },
      { symbol: 'NOW', label: 'ServiceNow (ServiceNow)', shortName: 'ServiceNow (ServiceNow)' },
      { symbol: 'ADBE', label: '奥多比 (Adobe)', shortName: '奥多比 (Adobe)' },
      { symbol: 'CRWD', label: '众击 (CrowdStrike)', shortName: '众击 (CrowdStrike)' },
      { symbol: 'PANW', label: '派拓网络 (Palo Alto Networks)', shortName: '派拓网络 (Palo Alto Networks)' },
    ],
  },
];

export function resolveTrackedUsSymbols(techGroups: readonly UsTechGroupSpec[] = US_TECH_GROUPS): string[] {
  return [
    ...new Set([
      ...US_SECTORS.map(item => item.symbol),
      US_SEMICONDUCTOR_ETF.symbol,
      ...techGroups.flatMap(group => group.stocks.map(stock => stock.symbol)),
    ]),
  ];
}

export function computeUsTotalTrackedCount(techGroups: readonly UsTechGroupSpec[] = US_TECH_GROUPS): number {
  return US_INDICES.length + 1 + resolveTrackedUsSymbols(techGroups).length;
}

export function buildUsLabelMap(techGroups: readonly UsTechGroupSpec[] = US_TECH_GROUPS): Map<string, string> {
  return new Map<string, string>([
    ...US_INDICES.map(item => [item.symbol, item.label] as const),
    ['SOX', '费城半导体指数 (SOX)'],
    [US_SEMICONDUCTOR_ETF.symbol, US_SEMICONDUCTOR_ETF.label],
    ...US_SECTORS.map(item => [item.symbol, item.label] as const),
    ...techGroups.flatMap(group => group.stocks.map(stock => [stock.symbol, stock.label] as const)),
  ]);
}

export const ALL_US_TRACKED_SYMBOLS: readonly string[] = resolveTrackedUsSymbols(US_TECH_GROUPS);

// 3 大指数 + 费城半导体指数 (SOX) + 全部 ETF 与科技股
export const US_TOTAL_TRACKED_COUNT = computeUsTotalTrackedCount(US_TECH_GROUPS);
