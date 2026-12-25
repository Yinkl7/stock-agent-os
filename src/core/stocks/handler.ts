import type { BotConfig } from '../../app/config.js';
import { buildStockListCard, type CardJson } from '../../im/card.js';
import type { DownloadedResource, FetchedMessage } from '../../im/feishu.js';
import { parseMessageAttachments, type IncomingAttachment, type IncomingMessage } from '../../im/messages.js';
import type { Stock } from '../market/types.js';
import type { RunAi } from '../protocol.js';
import { toDisambiguateCard, toPreviewCard } from './card-actions.js';
import { normalizeStockName, StockDirectory, type RawStockToken } from './directory.js';
import { extractStocksFromImage, prepareImportDraft, StockImportDraftStore, type StockImportPreviewDraft } from './import.js';
import { isImportIntentText, parseBatchStockInput, parseStockFileBuffer, type NaturalStockIntent } from './parsers.js';
import type { StockListStore } from './store.js';

export const STOCK_HELP = [
  '个人股票清单支持以下管理方式（仅限 A 股，需配置为 OWNER_OPEN_ID）：',
  '- 查看清单：`/股票列表`（支持卡片内直接删除）',
  '- 批量添加：`/股票添加 600519 贵州茅台`、`/股票添加 600519 000858` 或 `/股票添加 茅台、宁德时代`',
  '- 删除股票：`/股票删除 600519` 或 `/股票删除 贵州茅台`',
  '- 自然语言：对资讯助手说「把宁德时代、比亚迪加入清单」或「从清单移除 000858」',
  '- 截图导入：私聊资讯助手直接发自选股截图，或在群里 `@资讯助手` 并附截图 / 回复截图消息说「导入」',
  '- 文件导入：发送 `.txt` / `.csv` / `.ebk` 自选股文件（私聊直发，或群里回复文件并 `@资讯助手 导入`）',
].join('\n');

function formatStockTags(items: Stock[]): string {
  return items.map(item => `${item.code} ${item.name}`).join('、');
}

function previewTextSummary(draft: StockImportPreviewDraft): string {
  const lines = [`识别来源：${draft.sourceLabel}`];
  lines.push(`待新增（${draft.toAdd.length} 只）：${draft.toAdd.length ? formatStockTags(draft.toAdd) : '无'}`);
  if (draft.existing.length) lines.push(`已在清单中（${draft.existing.length} 只）：${formatStockTags(draft.existing)}`);
  if (draft.ambiguous.length) {
    lines.push(`存在重名（${draft.ambiguous.length} 项）：`
      + draft.ambiguous.map(item => `${item.query}(${item.candidates.map(c => `${c.code} ${c.name}`).join('/')})`).join('；'));
  }
  if (draft.unmatched.length) lines.push(`未匹配（${draft.unmatched.length} 项）：${draft.unmatched.join('、')}`);
  lines.push('当前环境不支持交互确认卡片，未写入清单；请使用 `/股票添加 <代码> <名称>` 添加。');
  return lines.join('\n');
}

async function checkOwner(
  senderOpenId: string,
  ownerOpenId: string | undefined,
  respond: (text: string) => Promise<void>,
): Promise<boolean> {
  if (!ownerOpenId) {
    await respond('负责人尚未配置 OWNER_OPEN_ID。');
    return false;
  }
  if (senderOpenId !== ownerOpenId) {
    await respond('你的 Open ID 尚未配置为股票负责人，无法访问个人清单。');
    return false;
  }
  return true;
}

async function respondStockList(
  stocks: StockListStore,
  respond: (text: string) => Promise<void>,
  replyCard?: (card: CardJson) => Promise<string>,
): Promise<void> {
  const list = await stocks.list();
  if (replyCard) {
    try {
      await replyCard(buildStockListCard(list));
      return;
    } catch {
      console.warn('[飞书] 股票清单卡片发送失败，改用文字回复');
    }
  }
  await respond(list.length
    ? `当前股票清单共 ${list.length} 只\n${list.map(stock => `- ${stock.code} ${stock.name}`).join('\n')}`
    : '股票清单为空，可用 /股票添加 <代码> <名称> 添加股票。');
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
    if (command === '/股票列表') {
      await respondStockList(stocks, respond, replyCard);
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

export interface StockMediaImportParams {
  bot: BotConfig;
  message: IncomingMessage;
  stocks: StockListStore;
  directory: StockDirectory;
  drafts: StockImportDraftStore;
  ownerOpenId: string | undefined;
  runAi: RunAi;
  respond: (text: string) => Promise<void>;
  replyCard?: (card: CardJson) => Promise<string>;
  getMessage?: (messageId: string) => Promise<FetchedMessage | undefined>;
  downloadResource?: (messageId: string, fileKey: string, type: 'image' | 'file', maxBytes?: number) => Promise<DownloadedResource>;
  acquireSlot?: () => (() => void) | undefined;
  ocrTimeoutMs?: number;
}

export async function handleStockMediaImport(params: StockMediaImportParams): Promise<boolean> {
  const {
    bot,
    message,
    stocks,
    directory,
    drafts,
    ownerOpenId,
    runAi,
    respond,
    replyCard,
    getMessage,
    downloadResource,
    acquireSlot,
    ocrTimeoutMs = 120_000,
  } = params;

  const hasDirectAttachments = Boolean(message.attachments?.length);
  if (!hasDirectAttachments && !(message.parentId && isImportIntentText(message.text, { allowEmpty: false }))) {
    return false;
  }
  if (!await checkOwner(message.senderOpenId, ownerOpenId, respond)) return true;

  if (hasDirectAttachments && message.text && !isImportIntentText(message.text, { allowEmpty: true })) {
    await respond('如需导入图片或文件中的自选股，请发送截图/文件时留空或说明「导入」。');
    return true;
  }

  let sourceMessageId = message.messageId;
  let attachments: IncomingAttachment[] = message.attachments ?? [];

  if (!attachments.length && message.parentId) {
    if (!getMessage) {
      await respond('当前服务未启用读取引用消息能力，请改为直接私聊发送截图或文件，或在群里 @资讯助手 时一并贴入图片。');
      return true;
    }
    let parent: FetchedMessage | undefined;
    try {
      parent = await getMessage(message.parentId);
    } catch (error) {
      await respond(error instanceof Error ? error.message : '读取引用消息失败，请检查 im:message:readonly 权限。');
      return true;
    }
    if (!parent) {
      return false;
    }
    sourceMessageId = parent.messageId;
    attachments = parseMessageAttachments(parent.messageType, parent.content);
    if (!attachments.length) {
      // 引用的原消息是普通文本/卡片等非图片文件时，交回常规问答避免误拦截。
      return false;
    }
  }

  if (!attachments.length) {
    await respond('未检测到可导入的图片或文件（支持自选股截图及 .txt / .csv / .ebk 文件）。');
    return true;
  }
  if (!downloadResource) {
    await respond('当前服务未启用飞书附件下载能力，请检查 im:resource 权限配置。');
    return true;
  }

  const imageAttachments = attachments.filter((item): item is Extract<IncomingAttachment, { kind: 'image' }> => item.kind === 'image');
  const fileAttachments = attachments.filter((item): item is Extract<IncomingAttachment, { kind: 'file' }> => item.kind === 'file');

  const collectedTokens: RawStockToken[] = [];
  let sourceLabel = '';

  if (fileAttachments.length) {
    try {
      const targetFile = fileAttachments[0]!;
      const downloaded = await downloadResource(sourceMessageId, targetFile.fileKey, 'file');
      const parsed = parseStockFileBuffer(downloaded.data, targetFile.fileName);
      collectedTokens.push(...parsed.tokens);
      sourceLabel = targetFile.fileName ? `文件导入（${targetFile.fileName}）` : '文本文件导入';
    } catch (error) {
      await respond(error instanceof Error ? error.message : '附件解析失败，请重试。');
      return true;
    }
  } else if (imageAttachments.length) {
    const releaseSlot = acquireSlot ? acquireSlot() : (() => {});
    if (!releaseSlot) {
      await respond('当前已有 4 个任务正在执行，请稍后再发送截图识别。');
      return true;
    }
    try {
      const limitedImages = imageAttachments.slice(0, 3);
      await respond(limitedImages.length > 1 ? `已收到 ${limitedImages.length} 张截图，正在识别自选股...` : '已收到截图，正在识别自选股...');
      const ocrSignal = AbortSignal.timeout(ocrTimeoutMs);
      for (const img of limitedImages) {
        const downloaded = await downloadResource(sourceMessageId, img.imageKey, 'image');
        const extracted = await extractStocksFromImage(bot, downloaded.data, downloaded.contentType, runAi, ocrSignal);
        collectedTokens.push(...extracted);
      }
      sourceLabel = limitedImages.length > 1 ? `自选股截图识别（${limitedImages.length} 张）` : '自选股截图识别';
    } catch (error) {
      const messageText = error instanceof Error && error.message === 'AI 调用超时'
        ? '截图识别超时，请发送单张清晰截图重试。'
        : error instanceof Error
          ? error.message
          : '截图识别失败，请重试。';
      await respond(messageText);
      return true;
    } finally {
      releaseSlot();
    }
  }

  if (!collectedTokens.length) {
    await respond(`${sourceLabel}未发现可识别的 A 股代码或名称，请确认内容清晰且为 A 股自选股。`);
    return true;
  }

  try {
    const { draft, directoryUnavailable } = await prepareImportDraft({
      tokens: collectedTokens,
      ownerOpenId: ownerOpenId!,
      sourceLabel,
      directory,
      stocks,
      drafts,
    });
    if (directoryUnavailable && !draft.toAdd.length && !draft.existing.length) {
      await respond('无法连接本机 AKTools 校验或补全识别到的股票信息，请先启动 AKTools 后重试。');
      return true;
    }
    if (replyCard) {
      try {
        await replyCard(toPreviewCard(draft));
        return true;
      } catch {
        console.warn('[飞书] 导入预览卡片发送失败，改用文字回复');
      }
    }
    await respond(previewTextSummary(draft));
  } catch (error) {
    console.error(`[股票清单] 导入预览生成失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
    await respond('生成导入预览失败，请检查股票清单文件。');
  }
  return true;
}
