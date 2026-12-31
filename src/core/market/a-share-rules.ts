export type AShareBoardKind = 'main_st' | 'main' | 'chinext_star' | 'bse';

export interface ASharePriceLimitRule {
  board: AShareBoardKind;
  label: string;
  limitPct: 5 | 10 | 20 | 30;
  nearLimitPct: number;
  multiplier: number;
}

const ST_NAME_PATTERN = /^(?:\*?ST|S\*?ST)/i;

/**
 * Resolve A-share daily price-limit rules by stock code and name.
 * Note: ChiNext (`300`/`301`/`302`) and STAR (`688`/`689`) retain a 20% limit even when tagged ST/*ST.
 */
export function resolveASharePriceLimit(code: string, name?: string): ASharePriceLimitRule {
  const cleanCode = code.trim();
  const cleanName = (name ?? '').trim();

  if (/^68[89]/.test(cleanCode)) {
    return { board: 'chinext_star', label: '科创板', limitPct: 20, nearLimitPct: 19.5, multiplier: 2 };
  }
  if (/^30[012]/.test(cleanCode)) {
    return { board: 'chinext_star', label: '创业板', limitPct: 20, nearLimitPct: 19.5, multiplier: 2 };
  }
  if (/^(?:4|8|92)/.test(cleanCode)) {
    return { board: 'bse', label: '北交所', limitPct: 30, nearLimitPct: 29.5, multiplier: 3 };
  }
  if (ST_NAME_PATTERN.test(cleanName)) {
    return { board: 'main_st', label: '主板ST', limitPct: 5, nearLimitPct: 4.8, multiplier: 0.7 };
  }
  return { board: 'main', label: '主板', limitPct: 10, nearLimitPct: 9.5, multiplier: 1 };
}
