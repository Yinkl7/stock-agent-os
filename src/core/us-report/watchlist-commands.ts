import type { IncomingMessage } from '../../im/messages.js';
import { checkOwner } from '../stocks/shared.js';
import { computeUsTotalTrackedCount, US_TECH_GROUPS } from './catalog.js';
import { resolveEffectiveUsTechGroups, US_TICKER_PATTERN, UsWatchlistStore } from './watchlist-store.js';

const LIKELY_UPPER_TICKER = /^[A-Z]{1,5}(?:[.-][A-Z0-9]{1,2})?$/;
const LIKELY_LOWER_TICKER = /^[a-z]{1,5}(?:[.-][a-z0-9]{1,2})?$/;

export const US_WATCHLIST_HELP = [
  '自定义美股追踪池支持以下命令（可向 CEO 助理或资讯助手发送，仅限 OWNER_OPEN_ID）：',
  '- 查看清单：`/美股池` 或 `/美股池列表`',
  '- 添加美股：`/美股池添加 APP AppLovin` 或批量 `/美股池添加 BABA PDD APP`（最多自定义 20 只）',
  '- 移除美股：`/美股池删除 APP` 或 `/美股池删除 INTC`（支持移除自定义或屏蔽默认池个股）',
  '- 恢复默认：`/美股池重置`（恢复默认 23 只重点科技股并清空自定义增量）',
].join('\n');

const US_WATCHLIST_CMD_PATTERN = /^\/美股池(?:列表|查看|添加|删除|移除|重置|帮助)?(?:\s|$)/u;

export function isUsWatchlistCommand(text: string): boolean {
  return US_WATCHLIST_CMD_PATTERN.test(text.trim());
}

export function parseUsWatchlistAddInputs(rawArgs: string): Array<{ symbol: string; name?: string }> {
  const trimmed = rawArgs.trim();
  if (!trimmed) return [];
  if (!(/[,，、;；]/u.test(trimmed)) && !(/[:：=]/u.test(trimmed))) {
    const wsTokens = trimmed.split(/\s+/u).filter(Boolean);
    if (wsTokens.length >= 2) {
      const first = wsTokens[0]!;
      const firstUpper = first.toUpperCase();
      const rest = wsTokens.slice(1);
      const allShortLower = wsTokens.every(token => LIKELY_LOWER_TICKER.test(token));
      if (US_TICKER_PATTERN.test(firstUpper) && !allShortLower && rest.some(token => !LIKELY_UPPER_TICKER.test(token))) {
        return [{ symbol: firstUpper, name: rest.join(' ') }];
      }
    }
  }
  const tokens = trimmed.split(/[\s,，、;；]+/u).map(item => item.trim()).filter(Boolean);
  return tokens.map(token => {
    const pairMatch = /^([A-Za-z][A-Za-z0-9.-]{0,9})\s*[:：=]\s*(.+)$/u.exec(token);
    if (pairMatch) {
      return { symbol: pairMatch[1]!.toUpperCase(), name: pairMatch[2]!.trim() };
    }
    return { symbol: token };
  });
}

function formatUsWatchlistOverview(storeConfig: Awaited<ReturnType<UsWatchlistStore['load']>>): string {
  const groups = resolveEffectiveUsTechGroups(storeConfig);
  const techCount = groups.reduce((sum, group) => sum + group.stocks.length, 0);
  const totalCount = computeUsTotalTrackedCount(groups);
  const lines = [
    `当前美股日报追踪池：共 ${totalCount} 项（三大指数 + SOX + 11 大板块 ETF + SMH + ${techCount} 只重点美股）`,
  ];
  for (const group of groups) {
    const itemsText = group.stocks.map(stock => stock.shortName === stock.symbol ? stock.symbol : `${stock.shortName}`).join('、');
    lines.push(`- **${group.title}**（${group.stocks.length}）：${itemsText}`);
  }
  if (storeConfig.excludedSymbols.length) {
    lines.push(`- **已屏蔽默认个股**（${storeConfig.excludedSymbols.length}）：${storeConfig.excludedSymbols.join('、')}（可用 \`/美股池添加 <代码>\` 恢复）`);
  }
  lines.push('常用操作：`/美股池添加 APP AppLovin`、`/美股池删除 INTC`、`/美股池重置`');
  return lines.join('\n');
}

export async function handleUsWatchlistCommand(params: {
  message: IncomingMessage;
  store: UsWatchlistStore;
  ownerOpenId: string | undefined;
  respond: (text: string) => Promise<void>;
}): Promise<void> {
  const { message, store, ownerOpenId, respond } = params;
  if (!await checkOwner(message.senderOpenId, ownerOpenId, respond)) return;

  const command = message.text.trim();
  try {
    if (command === '/美股池帮助') {
      await respond(US_WATCHLIST_HELP);
      return;
    }
    if (/^\/美股池(?:列表|查看)?$/u.test(command)) {
      const config = await store.load();
      await respond(formatUsWatchlistOverview(config));
      return;
    }
    if (command === '/美股池重置') {
      await store.reset();
      await respond(`已重置美股追踪池，恢复默认 ${US_TECH_GROUPS.reduce((s, g) => s + g.stocks.length, 0)} 只重点科技股（共 ${computeUsTotalTrackedCount(US_TECH_GROUPS)} 项）。`);
      return;
    }
    const addMatch = /^\/美股池添加(?:\s+([\s\S]*))?$/u.exec(command);
    if (addMatch) {
      const entries = parseUsWatchlistAddInputs(addMatch[1] ?? '');
      if (!entries.length) {
        await respond('命令用法：`/美股池添加 <代码> [名称]` 或批量 `/美股池添加 BABA PDD APP`');
        return;
      }
      const res = await store.addMany(entries);
      const lines: string[] = [];
      if (res.added.length) {
        lines.push(`已添加自定义美股：${res.added.map(item => item.name ? `${item.name}(${item.symbol})` : item.symbol).join('、')}`);
      }
      if (res.restored.length) {
        lines.push(`已恢复默认科技股：${res.restored.join('、')}`);
      }
      if (res.existing.length) {
        lines.push(`已在追踪池中：${res.existing.join('、')}`);
      }
      if (res.reserved.length) {
        lines.push(`以下指数或板块 ETF 已固定追踪，无需添加到个股池：${res.reserved.join('、')}`);
      }
      if (res.invalid.length) {
        lines.push(`代码格式无效（需 1–10 位大写字母/数字代码，如 NVDA、BRK.B）：${res.invalid.join('、')}`);
      }
      if (res.limitExceeded) {
        lines.push('自定义美股已达上限（最多 20 只），请先使用 `/美股池删除` 清理后再添加。');
      }
      const groups = resolveEffectiveUsTechGroups(res.config);
      lines.push(`当前重点美股共 ${groups.reduce((s, g) => s + g.stocks.length, 0)} 只（总追踪 ${computeUsTotalTrackedCount(groups)} 项）。`);
      await respond(lines.join('\n'));
      return;
    }

    const removeMatch = /^\/美股池(?:删除|移除)(?:\s+([\s\S]*))?$/u.exec(command);
    if (removeMatch) {
      const tokens = (removeMatch[1] ?? '').trim().split(/[\s,，、;；]+/u).map(t => t.trim()).filter(Boolean);
      if (!tokens.length) {
        await respond('命令用法：`/美股池删除 <代码>`（如 `/美股池删除 APP` 或 `/美股池删除 INTC`）');
        return;
      }
      const res = await store.removeMany(tokens);
      const lines: string[] = [];
      if (res.removedCustom.length) lines.push(`已移除自定义美股：${res.removedCustom.join('、')}`);
      if (res.excludedDefaults.length) lines.push(`已从追踪池屏蔽默认科技股：${res.excludedDefaults.join('、')}（可用 \`/美股池添加\` 恢复）`);
      if (res.missing.length) lines.push(`以下标的当前不在追踪池中：${res.missing.join('、')}`);
      const groups = resolveEffectiveUsTechGroups(res.config);
      lines.push(`当前重点美股共 ${groups.reduce((s, g) => s + g.stocks.length, 0)} 只（总追踪 ${computeUsTotalTrackedCount(groups)} 项）。`);
      await respond(lines.join('\n'));
      return;
    }

    await respond(US_WATCHLIST_HELP);
  } catch (error) {
    console.error(`[美股池] 命令处理失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
    await respond('美股追踪池配置读取或保存失败，请检查配置文件。');
  }
}
