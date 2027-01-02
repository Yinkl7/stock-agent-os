import { randomUUID } from 'node:crypto';
import type { BotConfig } from '../../app/config.js';
import type { CardJson } from '../../im/card.js';
import type { DownloadedResource, FetchedMessage } from '../../im/feishu.js';
import { parseMessageAttachments, type IncomingAttachment, type IncomingMessage } from '../../im/messages.js';
import type { RunAi } from '../protocol.js';
import type { TaskSession, TaskSessionManager } from '../task-session.js';
import { toPreviewCard } from './card-actions.js';
import { StockDirectory, type RawStockToken } from './directory.js';
import { StockImportDraftStore, type StockImportPreviewDraft } from './draft-store.js';
import { extractStocksFromImage, prepareImportDraft } from './import.js';
import { isImportIntentText, parseStockFileBuffer } from './parsers.js';
import { checkOwner, formatStockTags } from './shared.js';
import type { StockListStore } from './store.js';

const MAX_STOCK_FILE_BYTES = 1 * 1024 * 1024;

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

export interface StockMediaImportParams {
  bot: BotConfig;
  sessionBotId?: string;
  allowNonImportFallback?: boolean;
  message: IncomingMessage;
  stocks: StockListStore;
  directory: StockDirectory;
  drafts: StockImportDraftStore;
  ownerOpenId: string | undefined;
  runAi: RunAi;
  respond: (text: string) => Promise<void>;
  replyCard?: (card: CardJson) => Promise<string>;
  updateCard?: (cardMessageId: string, card: CardJson) => Promise<void>;
  sessions?: TaskSessionManager;
  progressIntervalMs?: number;
  getMessage?: (messageId: string) => Promise<FetchedMessage | undefined>;
  downloadResource?: (messageId: string, fileKey: string, type: 'image' | 'file', maxBytes?: number, signal?: AbortSignal) => Promise<DownloadedResource>;
  acquireSlot?: () => (() => void) | undefined;
  maxConcurrentTasks?: number;
  ocrTimeoutMs?: number;
}

export async function handleStockMediaImport(params: StockMediaImportParams): Promise<boolean> {
  const {
    bot,
    sessionBotId,
    allowNonImportFallback = false,
    message,
    stocks,
    directory,
    drafts,
    ownerOpenId,
    runAi,
    respond,
    replyCard,
    updateCard,
    sessions,
    progressIntervalMs = 3_000,
    getMessage,
    downloadResource,
    acquireSlot,
    maxConcurrentTasks = 4,
    ocrTimeoutMs = 120_000,
  } = params;

  const hasDirectAttachments = Boolean(message.attachments?.length);
  if (!hasDirectAttachments && !(message.parentId && isImportIntentText(message.text, { allowEmpty: false }))) {
    return false;
  }
  const hasNonImportTextWithAttachments = hasDirectAttachments
    && Boolean(message.text)
    && !isImportIntentText(message.text, { allowEmpty: true });
  if (hasNonImportTextWithAttachments && allowNonImportFallback) {
    return false;
  }
  if (!await checkOwner(message.senderOpenId, ownerOpenId, respond)) return true;

  if (hasNonImportTextWithAttachments) {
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
  let ocrSession: TaskSession | undefined;
  let releaseOcrSlot: (() => void) | undefined;

  try {
    if (fileAttachments.length) {
      try {
        const targetFile = fileAttachments[0]!;
        const downloaded = await downloadResource(sourceMessageId, targetFile.fileKey, 'file', MAX_STOCK_FILE_BYTES, AbortSignal.timeout(30_000));
        const parsed = parseStockFileBuffer(downloaded.data, targetFile.fileName);
        collectedTokens.push(...parsed.tokens);
        sourceLabel = targetFile.fileName ? `文件导入（${targetFile.fileName}）` : '文本文件导入';
      } catch (error) {
        await respond(error instanceof Error ? error.message : '附件解析失败，请重试。');
        return true;
      }
    } else if (imageAttachments.length) {
      releaseOcrSlot = acquireSlot ? acquireSlot() : (() => {});
      if (!releaseOcrSlot) {
        await respond(`当前已有 ${maxConcurrentTasks} 个任务正在执行，请稍后再发送截图识别。`);
        return true;
      }
      const limitedImages = imageAttachments.slice(0, 3);
      const initialDetail = limitedImages.length > 1
        ? `已收到 ${limitedImages.length} 张截图，正在识别第 1/${limitedImages.length} 张自选股…`
        : '已收到截图，正在识别自选股…';
      if (sessions && replyCard && updateCard) {
        ocrSession = sessions.create({
          taskId: randomUUID().slice(0, 8),
          botId: sessionBotId ?? bot.id,
          cardTitle: '自选股截图识别',
          requesterOpenId: message.senderOpenId,
          initialDetail,
          useCard: true,
          fallbackOnCardError: true,
          progressIntervalMs,
          delivery: {
            sendText: respond,
            sendCard: replyCard,
            updateCard,
          },
        });
        await ocrSession.startProgressCard();
      } else {
        await respond(limitedImages.length > 1 ? `已收到 ${limitedImages.length} 张截图，正在识别自选股...` : '已收到截图，正在识别自选股...');
      }

      let ocrTimeoutSignal: AbortSignal | undefined;
      try {
        ocrTimeoutSignal = AbortSignal.timeout(ocrTimeoutMs);
        const ocrSignal = ocrSession ? AbortSignal.any([ocrSession.signal, ocrTimeoutSignal]) : ocrTimeoutSignal;
        for (const [index, img] of limitedImages.entries()) {
          ocrSignal.throwIfAborted();
          if (ocrSession && limitedImages.length > 1 && index > 0) {
            await ocrSession.updateProgress(`正在识别第 ${index + 1}/${limitedImages.length} 张截图…`).catch(() => {});
          }
          const downloaded = await downloadResource(sourceMessageId, img.imageKey, 'image', undefined, ocrSignal);
          const extracted = await extractStocksFromImage(bot, downloaded.data, downloaded.contentType, runAi, ocrSignal);
          collectedTokens.push(...extracted);
        }
        sourceLabel = limitedImages.length > 1 ? `自选股截图识别（${limitedImages.length} 张）` : '自选股截图识别';
      } catch (error) {
        if (ocrSession?.signal.aborted) {
          await ocrSession.markCancelled();
          return true;
        }
        const messageText = ocrTimeoutSignal?.aborted || (error instanceof Error && error.message === 'AI 调用超时')
          ? '截图识别超时，请发送单张清晰截图重试。'
          : error instanceof Error
            ? error.message
            : '截图识别失败，请重试。';
        if (ocrSession) {
          await ocrSession.fail(messageText, messageText);
        } else {
          await respond(messageText);
        }
        return true;
      }
    }

    if (!collectedTokens.length) {
      const msg = `${sourceLabel}未发现可识别的 A 股代码或名称，请确认内容清晰且为 A 股自选股。`;
      if (ocrSession) await ocrSession.fail(msg, msg);
      else await respond(msg);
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
        signal: ocrSession?.signal,
      });
      if (directoryUnavailable && !draft.toAdd.length && !draft.existing.length) {
        const msg = '无法连接本机 AKTools 校验或补全识别到的股票信息，请先启动 AKTools 后重试。';
        if (ocrSession) await ocrSession.fail(msg, msg);
        else await respond(msg);
        return true;
      }
      if (ocrSession) {
        await ocrSession.finishWithCard(toPreviewCard(draft), previewTextSummary(draft));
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
      if (ocrSession?.signal.aborted) {
        await ocrSession.markCancelled();
        return true;
      }
      console.error(`[股票清单] 导入预览生成失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
      const msg = '生成导入预览失败，请检查股票清单文件。';
      if (ocrSession) await ocrSession.fail(msg, msg);
      else await respond(msg);
    }
  } finally {
    ocrSession?.dispose();
    releaseOcrSlot?.();
  }
  return true;
}
