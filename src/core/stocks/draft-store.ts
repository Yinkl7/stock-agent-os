import { randomUUID } from 'node:crypto';
import type { Stock } from '../market/types.js';
import type { AmbiguousStockMatch } from './directory.js';

export type StockDraftStatus = 'pending' | 'confirming' | 'confirmed' | 'cancelled';

export interface StockImportPreviewDraft {
  kind: 'import_preview';
  draftId: string;
  ownerOpenId: string;
  sourceLabel: string;
  toAdd: Stock[];
  existing: Stock[];
  ambiguous: AmbiguousStockMatch[];
  unmatched: string[];
  status: StockDraftStatus;
  createdAt: number;
}

export interface StockDisambiguateDraft {
  kind: 'disambiguate';
  draftId: string;
  ownerOpenId: string;
  resolvedSummary: string[];
  pending: AmbiguousStockMatch[];
  unmatched: string[];
  picked: Stock[];
  status: StockDraftStatus;
  createdAt: number;
}

export type StockDraft = StockImportPreviewDraft | StockDisambiguateDraft;

export class StockImportDraftStore {
  private static readonly TTL_MS = 15 * 60 * 1000;
  private static readonly MAX_DRAFTS = 50;
  private readonly drafts = new Map<string, StockDraft>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  private prune(): void {
    const current = this.now();
    for (const [id, draft] of this.drafts) {
      if (current - draft.createdAt > StockImportDraftStore.TTL_MS) {
        this.drafts.delete(id);
      }
    }
    while (this.drafts.size >= StockImportDraftStore.MAX_DRAFTS) {
      const oldest = this.drafts.keys().next().value;
      if (!oldest) break;
      this.drafts.delete(oldest);
    }
  }

  createPreview(input: Omit<StockImportPreviewDraft, 'kind' | 'draftId' | 'status' | 'createdAt'>): StockImportPreviewDraft {
    this.prune();
    const draft: StockImportPreviewDraft = {
      kind: 'import_preview',
      draftId: randomUUID().slice(0, 8),
      status: 'pending',
      createdAt: this.now(),
      ...input,
    };
    this.drafts.set(draft.draftId, draft);
    return draft;
  }

  createDisambiguate(input: Omit<StockDisambiguateDraft, 'kind' | 'draftId' | 'status' | 'createdAt' | 'picked'>): StockDisambiguateDraft {
    this.prune();
    const draft: StockDisambiguateDraft = {
      kind: 'disambiguate',
      draftId: randomUUID().slice(0, 8),
      picked: [],
      status: 'pending',
      createdAt: this.now(),
      ...input,
    };
    this.drafts.set(draft.draftId, draft);
    return draft;
  }

  get(draftId: string): StockDraft | undefined {
    this.prune();
    return this.drafts.get(draftId);
  }

  pickImportCandidateByQuery(
    draftId: string,
    query: string,
    code: string,
    currentCodes: ReadonlySet<string>,
  ): { draft: StockImportPreviewDraft; chosen: Stock } | { error: 'missing' | 'mismatch' | 'busy' | 'done' | 'stale' } {
    const draft = this.get(draftId);
    if (!draft) return { error: 'missing' };
    if (draft.kind !== 'import_preview') return { error: 'mismatch' };
    if (draft.status === 'confirming') return { error: 'busy' };
    if (draft.status !== 'pending') return { error: 'done' };

    const index = draft.ambiguous.findIndex(item => item.query === query);
    if (index < 0) return { error: 'stale' };
    const chosen = draft.ambiguous[index]!.candidates.find(candidate => candidate.code === code);
    if (!chosen) return { error: 'stale' };

    draft.ambiguous.splice(index, 1);
    const alreadyPending = draft.toAdd.some(item => item.code === chosen.code);
    const alreadyExisting = draft.existing.some(item => item.code === chosen.code);
    if (currentCodes.has(chosen.code)) {
      if (!alreadyExisting) draft.existing.push(chosen);
    } else if (!alreadyPending) {
      draft.toAdd.push(chosen);
    }
    return { draft, chosen };
  }

  beginPreviewConfirm(
    draftId: string,
  ): { draft: StockImportPreviewDraft } | { error: 'missing' | 'mismatch' | 'busy' | 'confirmed' | 'cancelled'; draft?: StockImportPreviewDraft } {
    const draft = this.get(draftId);
    if (!draft) return { error: 'missing' };
    if (draft.kind !== 'import_preview') return { error: 'mismatch' };
    if (draft.status === 'confirming') return { error: 'busy', draft };
    if (draft.status === 'confirmed' || draft.status === 'cancelled') return { error: draft.status, draft };
    draft.status = 'confirming';
    return { draft };
  }

  finishPreviewConfirm(draftId: string): StockImportPreviewDraft | undefined {
    const draft = this.get(draftId);
    if (!draft || draft.kind !== 'import_preview') return undefined;
    draft.status = 'confirmed';
    return draft;
  }

  rollbackPreviewConfirm(draftId: string): void {
    const draft = this.get(draftId);
    if (draft && draft.kind === 'import_preview' && draft.status === 'confirming') {
      draft.status = 'pending';
    }
  }

  cancelPreview(draftId: string): StockImportPreviewDraft | { error: 'missing' | 'mismatch' | 'busy' | 'done' } {
    const draft = this.get(draftId);
    if (!draft) return { error: 'missing' };
    if (draft.kind !== 'import_preview') return { error: 'mismatch' };
    if (draft.status === 'confirming') return { error: 'busy' };
    if (draft.status !== 'pending') return { error: 'done' };
    draft.status = 'cancelled';
    return draft;
  }

  beginDisambiguatePick(
    draftId: string,
    query: string,
    code: string,
  ): { draft: StockDisambiguateDraft; chosen: Stock } | { error: 'missing' | 'mismatch' | 'busy' | 'done' | 'stale' } {
    const draft = this.get(draftId);
    if (!draft) return { error: 'missing' };
    if (draft.kind !== 'disambiguate') return { error: 'mismatch' };
    if (draft.status === 'confirming') return { error: 'busy' };
    if (draft.status !== 'pending') return { error: 'done' };

    const current = draft.pending[0];
    if (!current || current.query !== query) return { error: 'stale' };
    const chosen = current.candidates.find(candidate => candidate.code === code);
    if (!chosen) return { error: 'stale' };

    draft.status = 'confirming';
    return { draft, chosen };
  }

  finishDisambiguatePick(draftId: string, chosen: Stock): StockDisambiguateDraft | undefined {
    const draft = this.get(draftId);
    if (!draft || draft.kind !== 'disambiguate') return undefined;
    draft.pending.shift();
    if (!draft.picked.some(item => item.code === chosen.code)) {
      draft.picked.push(chosen);
    }
    draft.status = draft.pending.length ? 'pending' : 'confirmed';
    return draft;
  }

  rollbackDisambiguatePick(draftId: string): void {
    const draft = this.get(draftId);
    if (draft && draft.kind === 'disambiguate' && draft.status === 'confirming') {
      draft.status = 'pending';
    }
  }

  markDisambiguateCancelled(draftId: string): StockDisambiguateDraft | { error: 'missing' | 'mismatch' | 'busy' | 'done' } {
    const draft = this.get(draftId);
    if (!draft) return { error: 'missing' };
    if (draft.kind !== 'disambiguate') return { error: 'mismatch' };
    if (draft.status === 'confirming') return { error: 'busy' };
    if (draft.status !== 'pending') return { error: 'done' };
    draft.status = 'cancelled';
    return draft;
  }
}
