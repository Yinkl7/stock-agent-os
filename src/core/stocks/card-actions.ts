import {
  buildStockDisambiguateCard,
  buildStockImportPreviewCard,
  buildStockListCard,
  type CardJson,
} from '../../im/card.js';
import type { CardAction, CardActionResponse } from '../../im/feishu.js';
import type { StockDirectory } from './directory.js';
import type {
  StockDisambiguateDraft,
  StockImportDraftStore,
  StockImportPreviewDraft,
} from './draft-store.js';
import { matchesStockFilter, sanitizeStockFilter, toStockListCardEntries } from './events.js';
import type { StockListStore } from './store.js';
import { parsePositivePage } from '../utils/pagination.js';

export function toPreviewCard(draft: StockImportPreviewDraft, notice?: string): CardJson {
  return buildStockImportPreviewCard({
    draftId: draft.draftId,
    sourceLabel: draft.sourceLabel,
    toAdd: draft.toAdd,
    existing: draft.existing,
    ambiguous: draft.ambiguous,
    unmatched: draft.unmatched,
    status: draft.status,
    ...(notice ? { notice } : {}),
  });
}

export function toDisambiguateCard(draft: StockDisambiguateDraft, notice?: string): CardJson {
  return buildStockDisambiguateCard({
    draftId: draft.draftId,
    resolvedSummary: draft.resolvedSummary,
    pending: draft.pending,
    unmatched: draft.unmatched,
    picked: draft.picked,
    status: draft.status,
    ...(notice ? { notice } : {}),
  });
}

function sanitizeFallbackName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 32);
}

export async function handleStockCardAction(
  action: CardAction,
  ownerOpenId: string | undefined,
  stocks: StockListStore,
  directory: StockDirectory,
  drafts: StockImportDraftStore,
): Promise<CardActionResponse | undefined> {
  const cardAction = action.value.action;
  if (
    cardAction !== 'stock_remove'
    && cardAction !== 'stock_list_page'
    && cardAction !== 'stock_quick_add'
    && cardAction !== 'stock_disambiguate_pick'
    && cardAction !== 'stock_import_pick'
    && cardAction !== 'stock_import_confirm'
    && cardAction !== 'stock_import_cancel'
    && cardAction !== 'stock_draft_cancel'
  ) {
    return undefined;
  }

  if (!ownerOpenId || action.operatorOpenId !== ownerOpenId) {
    return { toast: { type: 'error', content: '只有股票负责人可以操作个人清单。' } };
  }

  if (cardAction === 'stock_list_page') {
    const page = parsePositivePage(action.value.page);
    const filter = sanitizeStockFilter(action.value.filter);
    try {
      const all = await stocks.list();
      const now = Date.now();
      const filtered = filter ? all.filter(stock => matchesStockFilter(stock, filter, now)) : all;
      return {
        card: {
          type: 'raw',
          data: buildStockListCard(
            toStockListCardEntries(filtered, now),
            undefined,
            page,
            filter ? { filter, totalCount: all.length } : undefined,
          ),
        },
      };
    } catch (error) {
      console.error(`[股票清单] 分页读取失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
      return { toast: { type: 'error', content: '股票清单读取失败，请检查清单文件。' } };
    }
  }

  if (cardAction === 'stock_remove') {
    const code = typeof action.value.code === 'string' ? action.value.code.trim() : '';
    if (!code) return { toast: { type: 'error', content: '无效的股票代码。' } };
    const page = parsePositivePage(action.value.page);
    const filter = sanitizeStockFilter(action.value.filter);
    try {
      const status = await stocks.remove(code);
      const all = await stocks.list();
      const now = Date.now();
      const filtered = filter ? all.filter(stock => matchesStockFilter(stock, filter, now)) : all;
      const toast = status === 'removed'
        ? { type: 'success' as const, content: `已删除 ${code}` }
        : { type: 'warning' as const, content: `清单中已无 ${code}` };
      const notice = status === 'removed' ? `已从清单中删除 \`${code}\`` : `清单中已不包含 \`${code}\``;
      return {
        toast,
        card: {
          type: 'raw',
          data: buildStockListCard(
            toStockListCardEntries(filtered, now),
            notice,
            page,
            filter ? { filter, totalCount: all.length } : undefined,
          ),
        },
      };
    } catch (error) {
      console.error(`[股票清单] 删除保存失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
      return { toast: { type: 'error', content: '股票清单读取或保存失败，请检查清单文件。' } };
    }
  }

  if (cardAction === 'stock_quick_add') {
    const code = typeof action.value.code === 'string' ? action.value.code.trim() : '';
    if (!/^\d{6}$/.test(code)) {
      return { toast: { type: 'error', content: '无效的 A 股股票代码。' } };
    }
    try {
      const name = (await directory.lookupName(code)) || sanitizeFallbackName(action.value.name) || code;
      const status = await stocks.add({ code, name });
      return {
        toast: status === 'added'
          ? { type: 'success', content: `已加入清单：${code} ${name}` }
          : { type: 'info', content: `${code} ${name} 已在清单中` },
      };
    } catch (error) {
      console.error(`[股票清单] 快捷添加失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
      return { toast: { type: 'error', content: '加入股票清单失败，请检查清单文件后重试。' } };
    }
  }

  const draftId = typeof action.value.draftId === 'string' ? action.value.draftId : '';
  const draft = drafts.get(draftId);
  if (!draft) {
    return { toast: { type: 'warning', content: '该确认卡片已过期，请重新发送添加或导入请求。' } };
  }
  if (draft.ownerOpenId !== action.operatorOpenId) {
    return { toast: { type: 'error', content: '只有发起本次操作的负责人可以确认。' } };
  }

  if (cardAction === 'stock_disambiguate_pick') {
    const query = typeof action.value.query === 'string' ? action.value.query : '';
    const code = typeof action.value.code === 'string' ? action.value.code.trim() : '';
    if (!query || !code) return { toast: { type: 'error', content: '无效的候选股票。' } };

    const begun = drafts.beginDisambiguatePick(draftId, query, code);
    if ('error' in begun) {
      if (begun.error === 'busy') return { toast: { type: 'info', content: '正在处理中，请稍候。' } };
      if (begun.error === 'stale') return { toast: { type: 'warning', content: '该重名项已处理或已变更，请使用最新卡片。' } };
      return { toast: { type: 'warning', content: '本次消歧已结束。' } };
    }

    let addStatus: 'added' | 'exists';
    try {
      addStatus = await stocks.add(begun.chosen);
    } catch {
      drafts.rollbackDisambiguatePick(draftId);
      return { toast: { type: 'error', content: '写入股票清单失败，请稍后重试。' } };
    }

    const updatedDraft = drafts.finishDisambiguatePick(draftId, begun.chosen) ?? begun.draft;
    const notice = addStatus === 'added'
      ? `已添加 \`${begun.chosen.code}\` ${begun.chosen.name}`
      : `\`${begun.chosen.code}\` ${begun.chosen.name} 已在清单中`;
    return {
      toast: { type: 'success', content: addStatus === 'added' ? `已添加 ${begun.chosen.code} ${begun.chosen.name}` : `${begun.chosen.code} 已在清单中` },
      card: { type: 'raw', data: toDisambiguateCard(updatedDraft, notice) },
    };
  }

  if (cardAction === 'stock_draft_cancel') {
    const cancelled = drafts.markDisambiguateCancelled(draftId);
    if ('error' in cancelled) {
      if (cancelled.error === 'busy') return { toast: { type: 'info', content: '正在保存已选股票，请稍候。' } };
      return { toast: { type: 'info', content: '本次选择已结束。' } };
    }
    return {
      toast: { type: 'info', content: '已取消剩余消歧项。' },
      card: { type: 'raw', data: toDisambiguateCard(cancelled, '已取消剩余重名确认，前面已添加的股票保留在清单中。') },
    };
  }

  if (cardAction === 'stock_import_pick') {
    const query = typeof action.value.query === 'string' ? action.value.query : '';
    const code = typeof action.value.code === 'string' ? action.value.code.trim() : '';
    if (!query || !code) return { toast: { type: 'error', content: '无效的候选股票。' } };

    let currentCodes: Set<string>;
    try {
      currentCodes = new Set((await stocks.list()).map(item => item.code));
    } catch (error) {
      console.error(`[股票清单] 导入候选读取失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
      return { toast: { type: 'error', content: '读取股票清单失败，请检查清单文件后重试。' } };
    }
    const picked = drafts.pickImportCandidateByQuery(draftId, query, code, currentCodes);
    if ('error' in picked) {
      if (picked.error === 'busy') return { toast: { type: 'info', content: '导入正在写入中，请稍候。' } };
      if (picked.error === 'stale') return { toast: { type: 'warning', content: '该重名项已选择或已过期。' } };
      return { toast: { type: 'warning', content: '本次导入已结束。' } };
    }
    const { draft: updatedDraft, chosen } = picked;
    const notice = currentCodes.has(chosen.code)
      ? `\`${chosen.code}\` ${chosen.name} 已在清单中，将自动跳过`
      : `已选择 \`${chosen.code}\` ${chosen.name} 加入待新增列表`;
    return {
      toast: { type: 'success', content: `已选择 ${chosen.code} ${chosen.name}` },
      card: { type: 'raw', data: toPreviewCard(updatedDraft, notice) },
    };
  }

  if (cardAction === 'stock_import_confirm') {
    const begun = drafts.beginPreviewConfirm(draftId);
    if ('error' in begun) {
      if (begun.error === 'busy') return { toast: { type: 'info', content: '正在导入中，请勿重复点击。' } };
      if (begun.error === 'confirmed' || begun.error === 'cancelled') {
        return { toast: { type: 'info', content: begun.error === 'confirmed' ? '本次导入已完成，请勿重复操作。' : '本次导入已取消。' } };
      }
      return { toast: { type: 'warning', content: '导入草稿不存在或已过期。' } };
    }

    let added: { code: string; name: string }[];
    let existing: { code: string; name: string }[];
    try {
      ({ added, existing } = await stocks.addMany(begun.draft.toAdd));
    } catch {
      drafts.rollbackPreviewConfirm(draftId);
      return { toast: { type: 'error', content: '保存股票清单失败，请稍后重试。' } };
    }
    const updatedDraft = drafts.finishPreviewConfirm(draftId) ?? begun.draft;
    const notice = `已成功导入 ${added.length} 只股票` + (existing.length ? `（跳过 ${existing.length} 只已存在股票）` : '');
    return {
      toast: { type: 'success', content: `已导入 ${added.length} 只股票` },
      card: { type: 'raw', data: toPreviewCard(updatedDraft, notice) },
    };
  }

  const cancelled = drafts.cancelPreview(draftId);
  if ('error' in cancelled) {
    if (cancelled.error === 'busy') return { toast: { type: 'info', content: '正在写入清单，无法取消。' } };
    return { toast: { type: 'info', content: '本次导入已结束。' } };
  }
  return {
    toast: { type: 'info', content: '已取消导入。' },
    card: { type: 'raw', data: toPreviewCard(cancelled, '已取消本次批量导入，清单未修改。') },
  };
}
