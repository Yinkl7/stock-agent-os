import { z } from 'zod';
import { AkHttp } from './aktools-http.js';
import { code, text } from './aktools-fields.js';
import { AkError, type RawRow } from './types.js';

export type Read = AkHttp['read'];
export const stockSchema = z.object({ code, name: text });

export function requireFields<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new AkError('missing_fields');
  return result.data;
}

export async function onLimit<T>(primary: () => Promise<T>, alternate: () => Promise<T>): Promise<T> {
  try { return await primary(); }
  catch (error) {
    if (!(error instanceof AkError && error.httpStatus === 429)) throw error;
    return alternate();
  }
}

const itemSchema = z.object({ item: text, value: z.unknown() });
export function pivot(rows: RawRow[]): Record<string, unknown> {
  const entries = requireFields(z.array(itemSchema), rows);
  if (new Set(entries.map(r => r.item)).size !== entries.length) throw new AkError('contract');
  return Object.fromEntries(entries.map(r => [r.item, r.value]));
}
