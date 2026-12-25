import type { AkQuery } from '../market/types.js';

export type AnnouncementQuery = Extract<AkQuery, { kind: 'notices' }>;
export interface AnnouncementArticle {
  code: string;
  name: string;
  title: string;
  date: string;
  url: string;
  body: string;
  source?: 'eastmoney';
}

export class AnnouncementReadError extends Error {
  constructor(readonly reason: 'official_source_unavailable' | 'official_match_not_found' | 'body_unavailable' | 'reprint_unavailable' | 'reprint_mismatch' | 'reprint_unreadable') {
    super(reason);
  }
}
