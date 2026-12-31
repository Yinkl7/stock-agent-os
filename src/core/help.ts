import type { BotConfig } from '../app/config.js';
import { buildHelpCard, buildStockListCard, type CardJson, type HelpCardSection } from '../im/card.js';
import type { CardAction, CardActionResponse } from '../im/feishu.js';
import { ALERT_HELP } from './alerts/index.js';
import { SCHEDULE_HELP } from './schedule/commands.js';
import { buildScheduleListCardForStore } from './schedule/handler.js';
import type { ScheduleRunner } from './schedule/runner.js';
import type { ScheduleStore } from './schedule/store.js';
import { STOCK_HELP } from './stocks/handler.js';
import { toStockListCardEntries } from './stocks/events.js';
import type { StockListStore } from './stocks/store.js';

export type HelpTopic = 'overview' | 'stocks' | 'schedule' | 'notice' | 'alerts';

export const NOTICE_HELP = [
  'A 股结构化数据与公告核实（可直接向 CEO 助理或资讯助手提问，需本机已启动 AKTools）：',
  '- 行情走势：`/行情 600519`、`/股价 贵州茅台`、`查宁德时代今天行情`、`查 600519 近5日股价`',
  '- 资金流向：`/资金 600519`、`/主力资金 贵州茅台 近5日`、`宁德时代今天资金流向`',
  '- 大盘指数：`/大盘`（上证/深成/创业板/科创50/沪深300）、`/大盘 创业板指`、`创业板指和科创50今天涨了多少`',
  '- 板块信息：`查询白酒概念板块成分股`、`查询半导体行业板块`',
  '- 财报指标：`查 600519 2024 年报净利润`、`查宁德时代三季报营收`',
  '- 所属行业：`查 002594 所属行业板块`',
  '- 个股公告：`/公告 600519`、`/公告 贵州茅台 5条`、`查贵州茅台最近公告`、`查 002277 2026-12-23 公告`（未入库标的卡片底部附一键「加入清单」，已核实个股附「深度分析」「查近期公告」）',
  '- 清单公告：`/公告`、`/公告 清单` 或 `查清单里的公告`（默认按北京时间次日公告日核对并生成摘要）',
].join('\n');

const OVERVIEW_SECTIONS: HelpCardSection[] = [
  {
    title: '1. `@CEO助理` 一站式入口 & 多机器人协同',
    items: [
      '支持直接向 `@CEO助理`（`ceo-assistant`）发送全部斜杠命令（`/行情`、`/资金`、`/大盘`、`/分析`、`/对比`、`/复盘`、`/美股日报`、`/公告`、`/预警*`、`/股票*`、`/定时*`）与截图/文件导入，结果与交互卡片都在原对话中直接返回；仍可按需直连 `@资讯助手` / `@股票助手`',
      '向 CEO 助理发送复合问题（如「查一下 002277 最近公告和财报并分析风险」「查宁德时代资金流并结合近期新闻分析」），可自动串联资讯/数据/公告查证与股票研究，回复机器人消息继续追问可自动带入上文',
    ],
  },
  {
    title: '2. A 股行情/资金/大盘/公告、盘后复盘与联网资讯',
    items: [
      '行情/资金/大盘：`/行情 600519`、`/资金 贵州茅台`、`/大盘`（或自然语言「创业板指今天涨了多少」「查宁德时代近5日资金流向」）',
      '板块/财报/行业：`查询白酒概念板块成分股`、`查 600519 2024 年报净利润`、`查 002594 所属行业`',
      '公告核实：`/公告`（查自选股清单）、`/公告 600519`、`查贵州茅台最近公告`（自动核对官方 PDF 并由 Claude 摘要）',
      '盘中异动预警：`/预警`（规则/频率/目标价/今日触发面板）、`/预警检测`、`/预警频率 10分钟`（支持 5–60 分钟随时调频，300/688 按 20% 涨跌停自适应；无异动静默，命中即推送）',
      '自选股盘后复盘：发送 `/复盘`（向 `@CEO助理` 或 `@股票助手`），汇总当日涨跌、大盘基准对照（上证/沪深300超额）、持仓浮盈浮亏、量比、5日/20日涨幅与资金流点评并本地归档',
      '个股深度分析：发送 `/分析 600519` 或 `/分析 贵州茅台`，同一卡片内渐进补全公司档案、经营业务、估值财务、前十大股东、近 10 条公告总结与 AI 研判并本地归档（自动对比上次研判变化）',
      '多股横向对比：发送 `/对比 贵州茅台 五粮液`（支持 2–4 只 A 股），横向对比估值、盈利与成长、近 20 日量价及主力资金并生成 AI 差异化点评',
      '美股每日简报 & 美股池：发送 `/美股日报`（向 `@CEO助理` 或 `@资讯助手`）汇总指数、11 大板块、重点美股与 10 件大事；用 `/美股池`、`/美股池添加 APP AppLovin`、`/美股池删除 INTC` 自定义追踪池',
      '历史报告与系统运维：发送 `/报告`（或 `/报告 600519`、`/报告 复盘`、`/报告 美股`、`/美股周报`）回看归档报告；发送 `/状态` 查看机器人连接、AKTools 健康度、接口冷却、并发与定时调度面板',
      '联网背景检索：向 `@CEO助理` 或 `@资讯助手` 提问主营业务、行业新闻或海外市场公开资料',
    ],
  },
  {
    title: '3. 个人 A 股清单与快捷导入（向 CEO 助理或资讯助手发送）',
    items: [
      '交互管理：`/股票列表` 查看卡片（支持持仓/观察分组、参考成本、备注、近期事件状态、手动标签、分页与一键删除）；`/股票列表 持仓` 按分组/状态筛选；`/股票添加 600519 000858`',
      '分组、成本、备注与标签：`/股票分组 600519 持仓`、`/股票成本 600519 1480.5`、`/股票备注 600519 高股息底仓`、`/股票标签 600519 +高股息观察`、`/股票刷新状态`',
      '自然语言：「把宁德时代、比亚迪加入清单」「从清单移除 000858」「查看我的股票清单」',
      '截图与文件：私聊直发或群里 `@机器人` 附带/回复截图或 `.txt`/`.csv`/`.ebk` 文件，识别期间可终止并确认预览卡片后入库',
      '一键加股与追查：查询个股结果卡片底部自动附带「加入清单」「深度分析」「查近期公告」快捷按钮',
    ],
  },
  {
    title: '4. 双时区定时任务（所有已启用机器人通用）',
    items: [
      '管理卡片：`/定时列表` 一键启用/暂停、立即执行或删除；`/定时修改 <id> ...` 与 `/定时历史 <id>` 修改规则及查看最近 10 次记录',
      'A 股（北京时间）：`/定时添加 每天 20:00 公告`、`/定时添加 工作日 15:30 复盘` 或 `/定时添加 盘中 每10分钟 私聊 预警`',
      '美股（美东时间，自动夏/冬令时）：`/定时添加 美东 工作日 20:00 私聊 美股日报` 或 `/定时添加 美东 工作日 09:00 私聊 检索 NVDA 盘前新闻`',
    ],
  },
];

function botRoleHint(bot: BotConfig): string {
  if (bot.id === 'news-assistant') {
    return '适合处理实时联网资讯、A 股行情/资金/大盘/财报/公告核实（`/行情`、`/资金`、`/大盘`、`/公告`）、自选股盘中异动预警（`/预警`、`/预警检测`、`/预警频率`）、`/美股日报` 每日简报，以及个人股票清单与截图/文件导入；也支持 `/报告`、`/状态` 与 `/定时*`。';
  }
  if (bot.id === 'ceo-assistant') {
    return '团队总入口兼负责人：既可直接接收全部斜杠命令（`/行情`、`/资金`、`/大盘`、`/分析`、`/对比`、`/复盘`、`/美股日报`、`/公告`、`/预警*`、`/股票*`、`/报告`、`/美股周报`、`/状态`、`/定时*`）与截图/文件导入，也擅长需要「多角色深度串联 + 四段式可追溯汇总」的复合提问。';
  }
  if (bot.id === 'stock-assistant') {
    return '专注 A 股研究：发送 `/分析 <代码或名称>` 获取深度研判；发送 `/对比 <标的1> <标的2>` 横向对比 2–4 只同业股；发送 `/复盘` 或「盘后复盘」生成自选股复盘日报；也支持 `/报告` 与 `/状态`。';
  }
  return '可进行日常对话问答，并支持 `/报告`、`/状态` 与 `/定时*` 管理。';
}

function formatHelpText(bot: BotConfig): string {
  const lines = [
    `Stock Agent OS 功能导航（当前机器人：${bot.id} · ${bot.role}）`,
    botRoleHint(bot),
    '',
  ];
  for (const section of OVERVIEW_SECTIONS) {
    lines.push(section.title);
    for (const item of section.items) lines.push(`- ${item}`);
    lines.push('');
  }
  lines.push('查看子主题详览：`/帮助 股票`、`/帮助 预警`、`/帮助 定时`、`/帮助 公告`');
  return lines.join('\n');
}

export function parseHelpTopic(text: string): HelpTopic | undefined {
  const clean = text.trim();
  const match = /^\/(?:help(?:\s+([\s\S]+))?|(?:帮助|功能)(?:\s*([\s\S]+))?)$/i.exec(clean);
  if (!match) return undefined;
  const arg = (match[1] ?? match[2] ?? '').trim().toLowerCase();
  if (!arg) return 'overview';
  if (/^(?:股票|清单|自选|导入|stock|stocks)$/i.test(arg)) return 'stocks';
  if (/^(?:预警|异动|alert|alerts)$/i.test(arg)) return 'alerts';
  if (/^(?:定时|任务|闹钟|schedule|cron)$/i.test(arg)) return 'schedule';
  if (/^(?:公告|数据|财报|板块|行业|notice|notices|data)$/i.test(arg)) return 'notice';
  return 'overview';
}

export async function handleHelpCommand(params: {
  bot: BotConfig;
  topic: HelpTopic;
  showQuickButtons?: boolean;
  respond: (text: string) => Promise<void>;
  replyCard?: (card: CardJson) => Promise<string>;
}): Promise<void> {
  const { bot, topic, showQuickButtons = false, respond, replyCard } = params;
  if (topic === 'stocks') {
    await respond(STOCK_HELP);
    return;
  }
  if (topic === 'alerts') {
    await respond(ALERT_HELP);
    return;
  }
  if (topic === 'schedule') {
    await respond(SCHEDULE_HELP);
    return;
  }
  if (topic === 'notice') {
    await respond(NOTICE_HELP);
    return;
  }
  if (replyCard) {
    try {
      await replyCard(buildHelpCard({
        botId: bot.id,
        botRole: bot.role,
        botHint: botRoleHint(bot),
        sections: OVERVIEW_SECTIONS,
        showQuickButtons,
      }));
      return;
    } catch {
      console.warn('[飞书] 帮助卡片发送失败，改用文字回复');
    }
  }
  await respond(formatHelpText(bot));
}

export async function handleHelpCardAction(params: {
  action: CardAction;
  ownerOpenId: string | undefined;
  stocks: StockListStore;
  scheduleStore: ScheduleStore;
  scheduler: ScheduleRunner;
}): Promise<CardActionResponse | undefined> {
  const cardAction = params.action.value.action;
  if (cardAction !== 'help_open_stocks' && cardAction !== 'help_open_schedules') {
    return undefined;
  }
  if (!params.ownerOpenId || params.action.operatorOpenId !== params.ownerOpenId) {
    return { toast: { type: 'error', content: '只有股票负责人可以查看清单或定时任务。' } };
  }
  if (cardAction === 'help_open_stocks') {
    try {
      const list = await params.stocks.list();
      return {
        toast: { type: 'success', content: `个人股票清单（${list.length} 只）` },
        card: { type: 'raw', data: buildStockListCard(toStockListCardEntries(list)) },
      };
    } catch (error) {
      console.error(`[帮助卡片] 股票清单读取失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
      return { toast: { type: 'error', content: '股票清单读取失败，请检查清单文件。' } };
    }
  }
  try {
    const card = await buildScheduleListCardForStore(params.scheduleStore, params.scheduler);
    return {
      toast: { type: 'success', content: '已切换到定时任务列表' },
      card: { type: 'raw', data: card },
    };
  } catch (error) {
    console.error(`[帮助卡片] 定时任务读取失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
    return { toast: { type: 'error', content: '定时任务读取失败，请检查配置文件。' } };
  }
}
