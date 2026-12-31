import { buildStockListCard, type CardJson } from '../../im/card.js';
import type { IncomingMessage } from '../../im/messages.js';
import type { Stock } from '../market/types.js';
import { toDisambiguateCard } from './card-actions.js';
import { normalizeStockName, StockDirectory } from './directory.js';
import type { StockImportDraftStore } from './draft-store.js';
import {
  formatStockStatusText,
  matchesStockFilter,
  parseStockTagCommandArgs,
  sanitizeStockFilter,
  toStockListCardEntries,
} from './events.js';
import {
  formatStockMetaText,
  formatWatchlistGroupLabel,
  parseStockCostCommandArgs,
  parseStockGroupCommandArgs,
  parseStockNoteCommandArgs,
} from './meta.js';
import { normalizeAShareCode, parseBatchStockInput, type NaturalStockIntent } from './parsers.js';
import { checkOwner, formatStockTags } from './shared.js';
import type { StockListStore, WatchlistStock } from './store.js';

export const STOCK_HELP = [
  '个人股票清单支持以下管理方式（可发送给 CEO 助理或资讯助手，仅限 A 股，需配置为 OWNER_OPEN_ID）：',
  '- 查看与筛选：`/股票列表`（卡片展示分组、成本、备注、近期公告状态与手动标签，支持分页、一键删除与「刷新状态」）；`/股票列表 持仓` 或 `/股票列表 回购` 按分组/状态/标签筛选',
  '- 分组/成本/备注：`/股票分组 600519 持仓`（支持 `持仓`/`观察`/`清空`）、`/股票成本 600519 1480.5`（复盘自动计算浮盈浮亏）、`/股票备注 600519 高股息底仓`',
  '- 手动标签：`/股票标签 <代码或名称> +标签 / -标签`（如 `/股票标签 600519 +高股息观察`、`/股票标签 600519 清空`）',
  '- 状态刷新：`/股票刷新状态`（并发批量拉取自选股近期公告状态，支持进度终止与过期清理）',
  '- 批量添加：`/股票添加 600519 贵州茅台`、`/股票添加 600519 000858` 或 `/股票添加 茅台、宁德时代`',
  '- 删除股票：`/股票删除 600519` 或 `/股票删除 贵州茅台`',
  '- 自然语言：对 CEO 助理或资讯助手说「把宁德时代、比亚迪加入清单」或「从清单移除 000858」',
  '- 截图导入：私聊直接发自选股截图，或在群里 `@CEO助理` / `@资讯助手` 并附截图 / 回复截图消息说「导入」',
  '- 文件导入：发送 `.txt` / `.csv` / `.ebk` 自选股文件（私聊直发，或群里回复文件并 `@机器人 导入`）',
].join('\n');

async function respondStockList(
  stocks: StockListStore,
  respond: (text: string) => Promise<void>,
  replyCard?: (card: CardJson) => Promise<string>,
  filter?: string,
): Promise<void> {
  const all = await stocks.list();
  const cleanFilter = sanitizeStockFilter(filter) || undefined;
  const now = Date.now();
  const matched = cleanFilter ? all.filter(stock => matchesStockFilter(stock, cleanFilter, now)) : all;
  if (replyCard) {
    try {
      await replyCard(buildStockListCard(
        toStockListCardEntries(matched, now),
        undefined,
        1,
        cleanFilter ? { filter: cleanFilter, totalCount: all.length } : undefined,
      ));
      return;
    } catch {
      console.warn('[飞书] 股票清单卡片发送失败，改用文字回复');
    }
  }
  if (!all.length) {
    await respond('股票清单为空，可用 /股票添加 <代码> <名称> 添加股票。');
    return;
  }
  if (!matched.length && cleanFilter) {
    await respond(`未在当前自选股清单（共 ${all.length} 只）中找到匹配「${cleanFilter}」的股票或状态。`);
    return;
  }
  const header = cleanFilter
    ? `个人股票清单筛选「${cleanFilter}」：${matched.length} / ${all.length} 只`
    : `当前股票清单共 ${matched.length} 只`;
  const lines = matched.map(stock => {
    const statusText = formatStockStatusText(stock, now);
    return statusText ? `- ${stock.code} ${stock.name}｜${statusText}` : `- ${stock.code} ${stock.name}`;
  });
  await respond(`${header}\n${lines.join('\n')}`);
}

async function findUniqueWatchlistStock(
  rawTarget: string,
  stocks: StockListStore,
  respond: (text: string) => Promise<void>,
): Promise<WatchlistStock | undefined> {
  const current = await stocks.list();
  const target = rawTarget.trim();
  const normalizedCode = normalizeAShareCode(target) ?? target;
  const key = normalizeStockName(target);
  const exact = current.filter(item => item.code === normalizedCode || normalizeStockName(item.name) === key);
  const matches = exact.length ? exact : current.filter(item => normalizeStockName(item.name).includes(key));
  if (!matches.length) {
    await respond(`清单中未找到「${rawTarget}」，请先用 \`/股票添加\` 加入清单后再试。`);
    return undefined;
  }
  if (matches.length > 1) {
    await respond(`${rawTarget} 在清单中匹配到多只股票，请指定代码：${formatStockTags(matches)}`);
    return undefined;
  }
  return matches[0]!;
}

async function executeStockTags(params: {
  rawArgs: string;
  stocks: StockListStore;
  respond: (text: string) => Promise<void>;
}): Promise<void> {
  const { rawArgs, stocks, respond } = params;
  const parsed = parseStockTagCommandArgs(rawArgs);
  if (parsed.kind === 'invalid') {
    await respond(parsed.message);
    return;
  }

  const stock = await findUniqueWatchlistStock(parsed.target, stocks, respond);
  if (!stock) return;

  if (parsed.kind === 'query') {
    const statusText = formatStockStatusText(stock, Date.now());
    const tagLine = stock.tags?.length ? stock.tags.map(tag => `#${tag}`).join(' ') : '暂无手动标签';
    await respond(`${stock.code} ${stock.name}\n手动标签：${tagLine}${statusText ? `\n当前状态：${statusText}` : ''}`);
    return;
  }

  const result = parsed.kind === 'clear'
    ? await stocks.updateTags(stock.code, { clear: true })
    : await stocks.updateTags(stock.code, { add: parsed.add, remove: parsed.remove });

  if (result.status === 'missing') {
    await respond(`清单中已无 ${stock.code} ${stock.name}。`);
    return;
  }
  if (result.status === 'limit_exceeded') {
    await respond(`${stock.code} ${stock.name} 最多保留 10 个手动标签，请先移除部分标签后再试。`);
    return;
  }
  const nextTags = result.stock?.tags ?? [];
  const changeParts: string[] = [];
  if (result.added.length) changeParts.push(`新增：${result.added.map(t => `#${t}`).join(' ')}`);
  if (result.removed.length) changeParts.push(`移除：${result.removed.map(t => `#${t}`).join(' ')}`);
  if (!changeParts.length) changeParts.push(parsed.kind === 'clear' ? '原本无手动标签' : '标签无变化');
  const currentLine = nextTags.length ? nextTags.map(t => `#${t}`).join(' ') : '无';
  await respond(`已更新 ${stock.code} ${stock.name} 标签（${changeParts.join('；')}）\n当前标签：${currentLine}`);
}

async function executeStockGroup(params: {
  rawArgs: string;
  stocks: StockListStore;
  respond: (text: string) => Promise<void>;
}): Promise<void> {
  const parsed = parseStockGroupCommandArgs(params.rawArgs);
  if (parsed.kind === 'invalid') {
    await params.respond(parsed.message);
    return;
  }
  const stock = await findUniqueWatchlistStock(parsed.target, params.stocks, params.respond);
  if (!stock) return;
  if (parsed.kind === 'query') {
    const meta = formatStockMetaText(stock) || '暂无分组与成本备注';
    await params.respond(`${stock.code} ${stock.name}：${meta}`);
    return;
  }
  const result = await params.stocks.updateMeta(stock.code, {
    group: parsed.kind === 'clear' ? null : parsed.group,
  });
  if (result.status === 'missing') {
    await params.respond(`清单中已无 ${stock.code} ${stock.name}。`);
    return;
  }
  const label = formatWatchlistGroupLabel(result.stock?.group);
  await params.respond(label
    ? `已将 ${stock.code} ${stock.name} 设为「${label}」分组。`
    : `已清空 ${stock.code} ${stock.name} 的分组标记。`);
}

async function executeStockCost(params: {
  rawArgs: string;
  stocks: StockListStore;
  respond: (text: string) => Promise<void>;
}): Promise<void> {
  const parsed = parseStockCostCommandArgs(params.rawArgs);
  if (parsed.kind === 'invalid') {
    await params.respond(parsed.message);
    return;
  }
  const stock = await findUniqueWatchlistStock(parsed.target, params.stocks, params.respond);
  if (!stock) return;
  if (parsed.kind === 'query') {
    await params.respond(stock.costPrice !== undefined
      ? `${stock.code} ${stock.name} 当前参考成本价：${stock.costPrice.toFixed(2)} 元`
      : `${stock.code} ${stock.name} 暂未设置参考成本价。`);
    return;
  }
  const result = await params.stocks.updateMeta(stock.code, {
    costPrice: parsed.kind === 'clear' ? null : parsed.costPrice,
  });
  if (result.status === 'missing') {
    await params.respond(`清单中已无 ${stock.code} ${stock.name}。`);
    return;
  }
  await params.respond(result.stock?.costPrice !== undefined
    ? `已设置 ${stock.code} ${stock.name} 参考成本价为 ${result.stock.costPrice.toFixed(2)} 元（复盘将自动计算参考浮盈浮亏）。`
    : `已清空 ${stock.code} ${stock.name} 的参考成本价。`);
}

async function executeStockNote(params: {
  rawArgs: string;
  stocks: StockListStore;
  respond: (text: string) => Promise<void>;
}): Promise<void> {
  const parsed = parseStockNoteCommandArgs(params.rawArgs);
  if (parsed.kind === 'invalid') {
    await params.respond(parsed.message);
    return;
  }
  const stock = await findUniqueWatchlistStock(parsed.target, params.stocks, params.respond);
  if (!stock) return;
  if (parsed.kind === 'query') {
    await params.respond(stock.note
      ? `${stock.code} ${stock.name} 当前备注：${stock.note}`
      : `${stock.code} ${stock.name} 暂无备注。`);
    return;
  }
  const result = await params.stocks.updateMeta(stock.code, {
    note: parsed.kind === 'clear' ? null : parsed.note,
  });
  if (result.status === 'missing') {
    await params.respond(`清单中已无 ${stock.code} ${stock.name}。`);
    return;
  }
  await params.respond(result.stock?.note
    ? `已更新 ${stock.code} ${stock.name} 备注：${result.stock.note}`
    : `已清空 ${stock.code} ${stock.name} 的备注。`);
}

async function executeBatchAdd(params: {
  rawArgs: string;
  ownerOpenId: string;
  stocks: StockListStore;
  directory: StockDirectory;
  drafts: StockImportDraftStore;
  respond: (text: string) => Promise<void>;
  replyCard?: (card: CardJson) => Promise<string>;
}): Promise<void> {
  const { rawArgs, ownerOpenId, stocks, directory, drafts, respond, replyCard } = params;
  const tokens = parseBatchStockInput(rawArgs);
  if (!tokens.length) {
    await respond('命令用法：/股票添加 <代码> <名称>，也支持批量输入代码或简称（如：/股票添加 600519 000858 或 /股票添加 茅台、宁德时代）');
    return;
  }

  const reconciled = await directory.resolveTokens(tokens);
  if (reconciled.directoryUnavailable && !reconciled.resolved.length) {
    await respond('无法连接本机 AKTools 自动补全股票信息，请确认 AKTools 已启动，或按用法直接指定：/股票添加 <代码> <名称>');
    return;
  }

  const { added, existing } = reconciled.resolved.length
    ? await stocks.addMany(reconciled.resolved)
    : { added: [], existing: [] };

  const summaryLines: string[] = [];
  if (added.length === 1 && !existing.length && !reconciled.ambiguous.length && !reconciled.unmatched.length) {
    summaryLines.push(`已添加 ${added[0]!.code} ${added[0]!.name}。`);
  } else if (!added.length && existing.length === 1 && !reconciled.ambiguous.length && !reconciled.unmatched.length) {
    summaryLines.push(`股票 ${existing[0]!.code} 已在清单中，未重复添加。`);
  } else {
    if (added.length) summaryLines.push(`已添加（${added.length} 只）：${formatStockTags(added)}`);
    if (existing.length) summaryLines.push(`已在清单中（${existing.length} 只，未重复添加）：${formatStockTags(existing)}`);
  }

  if (reconciled.ambiguous.length) {
    if (replyCard) {
      const draft = drafts.createDisambiguate({
        ownerOpenId,
        resolvedSummary: summaryLines,
        pending: reconciled.ambiguous,
        unmatched: reconciled.unmatched,
      });
      try {
        await replyCard(toDisambiguateCard(draft));
        return;
      } catch {
        console.warn('[飞书] 股票消歧卡片发送失败，改用文字回复');
      }
    }
    for (const item of reconciled.ambiguous) {
      summaryLines.push(`${item.query} 匹配到多只股票，请改用代码添加：${formatStockTags(item.candidates)}`);
    }
  }

  if (reconciled.unmatched.length) {
    summaryLines.push(reconciled.directoryUnavailable
      ? `离线模式未补全：${reconciled.unmatched.join('、')}（用法：/股票添加 <代码> <名称>）`
      : `未匹配到以下 A 股，请检查名称或改用 6 位代码：${reconciled.unmatched.join('、')}`);
  }

  await respond(summaryLines.join('\n') || '未识别到可添加的股票。');
}

async function executeBatchRemove(params: {
  rawArgs: string;
  stocks: StockListStore;
  respond: (text: string) => Promise<void>;
}): Promise<void> {
  const { rawArgs, stocks, respond } = params;
  const tokens = parseBatchStockInput(rawArgs);
  if (!tokens.length) {
    await respond('命令用法：/股票删除 <代码或名称>');
    return;
  }

  const current = await stocks.list();
  const codesToRemove: string[] = [];
  const missing: string[] = [];
  const ambiguousLines: string[] = [];

  for (const token of tokens) {
    if (token.kind === 'pair' || token.kind === 'code') {
      codesToRemove.push(token.code);
      continue;
    }
    const key = normalizeStockName(token.name);
    const exact = current.filter(item => normalizeStockName(item.name) === key);
    const matches = exact.length ? exact : current.filter(item => normalizeStockName(item.name).includes(key));
    if (matches.length === 1) {
      codesToRemove.push(matches[0]!.code);
    } else if (matches.length > 1) {
      ambiguousLines.push(`${token.name} 在清单中匹配到多只股票，请指定代码删除：${formatStockTags(matches)}`);
    } else {
      missing.push(token.name);
    }
  }

  const result = codesToRemove.length
    ? await stocks.removeMany(codesToRemove)
    : { removed: [], missing: [] };
  const allMissing = [...missing, ...result.missing];

  const lines: string[] = [];
  if (result.removed.length === 1 && !allMissing.length && !ambiguousLines.length) {
    lines.push(`已删除 ${result.removed[0]!.code} ${result.removed[0]!.name}。`);
  } else if (!result.removed.length && allMissing.length === 1 && !ambiguousLines.length) {
    lines.push(`清单中没有 ${allMissing[0]}，未修改。`);
  } else {
    if (result.removed.length) lines.push(`已删除（${result.removed.length} 只）：${formatStockTags(result.removed)}`);
    if (allMissing.length) lines.push(`清单中未找到：${allMissing.join('、')}`);
    lines.push(...ambiguousLines);
  }
  await respond(lines.join('\n'));
}

export interface StockCommandParams {
  message: IncomingMessage;
  stocks: StockListStore;
  directory: StockDirectory;
  drafts: StockImportDraftStore;
  ownerOpenId: string | undefined;
  respond: (text: string) => Promise<void>;
  replyCard?: (card: CardJson) => Promise<string>;
}

export async function handleStockCommand(params: StockCommandParams): Promise<void> {
  const { message, stocks, directory, drafts, ownerOpenId, respond, replyCard } = params;
  if (!await checkOwner(message.senderOpenId, ownerOpenId, respond)) return;

  const command = message.text.trim();
  try {
    if (command === '/股票' || command === '/股票帮助') {
      await respond(STOCK_HELP);
      return;
    }
    const listMatch = /^\/股票列表(?:\s+([\s\S]+))?$/.exec(command);
    if (listMatch) {
      await respondStockList(stocks, respond, replyCard, listMatch[1]);
      return;
    }
    const tagMatch = /^\/股票标签(?:\s+([\s\S]*))?$/.exec(command);
    if (tagMatch) {
      await executeStockTags({ rawArgs: tagMatch[1] ?? '', stocks, respond });
      return;
    }
    const groupMatch = /^\/股票分组(?:\s+([\s\S]*))?$/.exec(command);
    if (groupMatch) {
      await executeStockGroup({ rawArgs: groupMatch[1] ?? '', stocks, respond });
      return;
    }
    const costMatch = /^\/股票成本(?:\s+([\s\S]*))?$/.exec(command);
    if (costMatch) {
      await executeStockCost({ rawArgs: costMatch[1] ?? '', stocks, respond });
      return;
    }
    const noteMatch = /^\/股票备注(?:\s+([\s\S]*))?$/.exec(command);
    if (noteMatch) {
      await executeStockNote({ rawArgs: noteMatch[1] ?? '', stocks, respond });
      return;
    }
    const add = /^\/股票添加(?:\s+([\s\S]+))?$/.exec(command);
    if (add) {
      const rawArgs = (add[1] ?? '').trim();
      if (!rawArgs) {
        await respond('命令用法：/股票添加 <代码> <名称>，也支持批量输入代码或简称（如：/股票添加 600519 000858 或 /股票添加 茅台、宁德时代）');
        return;
      }
      await executeBatchAdd({ rawArgs, ownerOpenId: ownerOpenId!, stocks, directory, drafts, respond, replyCard });
      return;
    }
    const remove = /^\/股票删除(?:\s+([\s\S]+))?$/.exec(command);
    if (remove) {
      const rawArgs = (remove[1] ?? '').trim();
      if (!rawArgs) {
        await respond('命令用法：/股票删除 <代码或名称>');
        return;
      }
      await executeBatchRemove({ rawArgs, stocks, respond });
      return;
    }
    await respond(STOCK_HELP);
  } catch (error) {
    console.error(`[股票清单] 命令处理失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
    await respond('股票清单读取或保存失败，请检查清单文件。');
  }
}

export async function handleNaturalStockRequest(params: {
  intent: NaturalStockIntent;
  message: IncomingMessage;
  stocks: StockListStore;
  directory: StockDirectory;
  drafts: StockImportDraftStore;
  ownerOpenId: string | undefined;
  respond: (text: string) => Promise<void>;
  replyCard?: (card: CardJson) => Promise<string>;
}): Promise<void> {
  const { intent, message, stocks, directory, drafts, ownerOpenId, respond, replyCard } = params;
  if (!await checkOwner(message.senderOpenId, ownerOpenId, respond)) return;
  try {
    if (intent.kind === 'list') {
      await respondStockList(stocks, respond, replyCard);
      return;
    }
    if (intent.kind === 'add') {
      await executeBatchAdd({
        rawArgs: intent.raw,
        ownerOpenId: ownerOpenId!,
        stocks,
        directory,
        drafts,
        respond,
        replyCard,
      });
      return;
    }
    await executeBatchRemove({ rawArgs: intent.raw, stocks, respond });
  } catch (error) {
    console.error(`[股票清单] 自然语言操作失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
    await respond('股票清单读取或保存失败，请检查清单文件。');
  }
}
