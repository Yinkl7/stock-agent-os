export function parsePositivePage(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(1, Math.trunc(raw));
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Math.max(1, Number.parseInt(raw.trim(), 10));
  return 1;
}
