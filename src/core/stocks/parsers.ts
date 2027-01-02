import { extname } from 'node:path';
import type { RawStockToken } from './directory.js';

export type NaturalStockIntent =
  | { kind: 'list' }
  | { kind: 'add'; raw: string }
  | { kind: 'remove'; raw: string };

const NON_WATCHLIST_INTENT = /公告|财报|行情|研判|分析|新闻|资讯|定时|板块|行业|季报|年报|营收|利润/u;
const SUPPORTED_FILE_EXTENSIONS = new Set(['.txt', '.csv', '.tsv', '.ebk']);
const STOP_WORDS = new Set(['和', '与', '及', '还有', '以及', '等', '这只', '这几只', '这些', '股票', '自选股', '自选']);

function cleanExcelCell(value: string): string {
  let clean = value.trim();
  if (clean.startsWith('=')) {
    clean = clean.slice(1).trim();
  }
  if (clean.startsWith("'") || clean.startsWith('’')) {
    clean = clean.slice(1).trim();
  }
  return clean.replace(/^["“”]+|["“”]+$/gu, '').trim();
}

export function normalizeAShareCode(raw: string, allowEbkPrefix = false): string | undefined {
  const clean = cleanExcelCell(raw);
  const explicit = /^(?:(?:sh|sz|bj)\.?)?(\d{6})(?:\.(?:sh|sz|bj))?$/i.exec(clean);
  if (explicit) return explicit[1];
  if (allowEbkPrefix) {
    const ebk = /^[012](\d{6})$/.exec(clean);
    if (ebk) return ebk[1];
  }
  return undefined;
}

function isStockNamePiece(piece: string): boolean {
  const clean = cleanExcelCell(piece);
  if (!clean || STOP_WORDS.has(clean)) return false;
  if (/^\d+$/.test(clean)) return false;
  if (!/\p{Script=Han}/u.test(clean)) return false;
  if (clean.length < 2 || clean.length > 16) return false;
  return /^[*\p{Script=Han}A-Za-z0-9·.\-－（）()]+$/u.test(clean);
}

function addSegmentTokens(segment: string, into: RawStockToken[], allowEbkPrefix = false): void {
  const pieces = segment
    .trim()
    .split(/\s+/u)
    .flatMap(piece => piece
      .replace(/(?<=[\p{Script=Han}A-Za-z0-9]{2})[和及与](?=[\p{Script=Han}A-Za-z0-9]{2})/gu, ' ')
      .split(/\s+/u))
    .map(cleanExcelCell)
    .filter(Boolean);
  for (let index = 0; index < pieces.length; index++) {
    const current = pieces[index]!;
    const currentCode = normalizeAShareCode(current, allowEbkPrefix);
    const next = pieces[index + 1];
    if (currentCode) {
      if (next && !normalizeAShareCode(next, allowEbkPrefix) && isStockNamePiece(next)) {
        into.push({ kind: 'pair', code: currentCode, name: next });
        index++;
      } else {
        into.push({ kind: 'code', code: currentCode });
      }
      continue;
    }
    if (isStockNamePiece(current)) {
      const nextCode = next ? normalizeAShareCode(next, allowEbkPrefix) : undefined;
      if (nextCode) {
        into.push({ kind: 'pair', code: nextCode, name: current });
        index++;
      } else {
        into.push({ kind: 'name', name: current });
      }
    }
  }
}

function deduplicateTokens(tokens: RawStockToken[]): RawStockToken[] {
  const result: RawStockToken[] = [];
  const seenPairsOrCodes = new Set<string>();
  const seenNames = new Set<string>();
  for (const token of tokens) {
    if (token.kind === 'pair') {
      if (seenPairsOrCodes.has(token.code)) continue;
      seenPairsOrCodes.add(token.code);
      result.push(token);
    } else if (token.kind === 'code') {
      if (seenPairsOrCodes.has(token.code)) continue;
      seenPairsOrCodes.add(token.code);
      result.push(token);
    } else {
      const key = token.name.toLowerCase();
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      result.push(token);
    }
  }
  return result;
}

export function parseBatchStockInput(raw: string, allowEbkPrefix = false): RawStockToken[] {
  const tokens: RawStockToken[] = [];
  const normalized = raw.replace(/^[`"'“”]+|[`"'“”]+$/gu, '');
  const segments = normalized.split(/[\r\n,，、;；]+/u);
  for (const segment of segments) {
    if (!segment.trim()) continue;
    addSegmentTokens(segment, tokens, allowEbkPrefix);
  }
  return deduplicateTokens(tokens);
}

export function parseNaturalStockIntent(text: string): NaturalStockIntent | undefined {
  const clean = text.trim().replace(/[。！!？?]+$/gu, '').trim();
  if (!clean || clean.startsWith('/') || NON_WATCHLIST_INTENT.test(clean)) return undefined;

  if (/^(?:请|帮我|麻烦|能|可以)?(?:看下|看看|查看|查一下|查|列出|显示)?(?:一下)?(?:我的|当前)?(?:个人)?(?:股票清单|自选股?列表|自选清单)$/u.test(clean)) {
    return { kind: 'list' };
  }

  const addMatch =
    /^(?:请|帮我|麻烦)?(?:把|将)\s*(.+?)\s*(?:加入|添加到|加到|放进|放入)(?:我的)?(?:个人)?(?:自选|股票)?(?:清单|列表|自选股?)$/u.exec(clean)
    ?? /^(?:请|帮我|麻烦)?(.+?)\s*(?:加入|添加到|加到)(?:我的)?(?:个人)?(?:自选|股票)?(?:清单|列表|自选股?)$/u.exec(clean)
    ?? /^(?:请|帮我|麻烦)?(?:添加|新增|加入)(?:以下)?(?:几只)?(?:自选股?|股票)?(?:到(?:我的)?(?:个人)?(?:自选|股票)?(?:清单|列表|自选股?))?[：:\s]+(.+?)$/u.exec(clean);
  if (addMatch) {
    const raw = addMatch[1]!
      .replace(/^(?:自选股?|股票|以下|这几只|这只|这些)\s*/u, '')
      .replace(/\s*(?:这几只股票|这只股票|等股票|这些|到我的清单|到清单|到自选)$/u, '')
      .trim();
    if (parseBatchStockInput(raw).length > 0) return { kind: 'add', raw };
  }

  const removeMatch =
    /^(?:请|帮我|麻烦)?(?:把|将)\s*(.+?)\s*从(?:我的)?(?:个人)?(?:自选|股票)?(?:清单|列表|自选股?)(?:中|里)?(?:删除|移除|移出|去掉)$/u.exec(clean)
    ?? /^(?:请|帮我|麻烦)?(?:从(?:我的)?(?:个人)?(?:自选|股票)?(?:清单|列表|自选股?)(?:中|里)?)?(?:删除|移除|移出|去掉)(?:自选股?|股票)?[：:\s]+(.+?)$/u.exec(clean);
  if (removeMatch) {
    const raw = removeMatch[1]!
      .replace(/^(?:自选股?|股票|以下|这几只|这只|这些)\s*/u, '')
      .replace(/\s*(?:这几只股票|这只股票|等股票|这些)$/u, '')
      .trim();
    if (parseBatchStockInput(raw).length > 0) return { kind: 'remove', raw };
  }

  return undefined;
}

export function isImportIntentText(text: string, options: { allowEmpty?: boolean } = {}): boolean {
  const clean = text.trim().replace(/[。！!？?]+$/gu, '').trim();
  if (!clean) return Boolean(options.allowEmpty);
  if (NON_WATCHLIST_INTENT.test(clean)) return false;
  return /^(?:\/股票导入|导入|导入自选|导入清单|批量导入|批量添加|识别截图|识别自选|加入清单|添加到清单|加自选)$/u.test(clean)
    || /(?:导入(?:这张|这个|该)?(?:截图|图片|文件|自选|清单)|\/股票导入|识别(?:这张|该)?(?:截图|图片|自选))/u.test(clean);
}

function splitDelimitedLine(line: string, delimiter: ',' | '\t'): string[] {
  if (delimiter === '\t') return line.split('\t').map(cleanExcelCell);
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (char === '"') {
      if (inQuotes && line[index + 1] === '"') {
        current += '"';
        index++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (char === ',' && !inQuotes) {
      cells.push(cleanExcelCell(current));
      current = '';
      continue;
    }
    current += char;
  }
  cells.push(cleanExcelCell(current));
  return cells;
}

export function decodeStockFileBuffer(buffer: Buffer): { text: string; encoding: 'utf-8' | 'gb18030' } {
  const content = buffer.subarray(0, 3).equals(Buffer.from([0xEF, 0xBB, 0xBF]))
    ? buffer.subarray(3)
    : buffer;
  if (content.includes(0)) {
    throw new Error('文件内容不是纯文本，请导出为 UTF-8/GBK 的 .txt、.csv 或 .ebk 文件。');
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(content).replace(/^\uFEFF/, ''), encoding: 'utf-8' };
  } catch {
    return { text: new TextDecoder('gb18030').decode(content).replace(/^\uFEFF/, ''), encoding: 'gb18030' };
  }
}

export const MAX_IMPORT_FILE_LINES = 2_000;
export const MAX_IMPORT_FILE_TOKENS = 500;

function finalizeTokens(tokens: RawStockToken[]): RawStockToken[] {
  const deduped = deduplicateTokens(tokens);
  if (deduped.length > MAX_IMPORT_FILE_TOKENS) {
    throw new Error(`识别到的股票条目过多（共 ${deduped.length} 条，单次最多支持 ${MAX_IMPORT_FILE_TOKENS} 条），请拆分后分批导入。`);
  }
  return deduped;
}

export function parseStockFileBuffer(buffer: Buffer, fileName?: string): { tokens: RawStockToken[]; encoding: 'utf-8' | 'gb18030' } {
  const ext = fileName ? extname(fileName).toLowerCase() : '';
  if (ext && !SUPPORTED_FILE_EXTENSIONS.has(ext)) {
    throw new Error(`暂不支持 ${ext} 文件直接导入，请导出为 .txt、.csv 或 .ebk（通达信/同花顺自选股文件），或直接发送自选股截图。`);
  }
  const { text, encoding } = decodeStockFileBuffer(buffer);
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  if (lines.length > MAX_IMPORT_FILE_LINES) {
    throw new Error(`文件内容过多（共 ${lines.length} 行，最多支持 ${MAX_IMPORT_FILE_LINES} 行），请拆分后分批导入。`);
  }
  if (!lines.length) return { tokens: [], encoding };

  if (ext === '.ebk') {
    const tokens: RawStockToken[] = [];
    for (const line of lines) addSegmentTokens(line, tokens, true);
    return { tokens: finalizeTokens(tokens), encoding };
  }

  if (ext === '.csv' || ext === '.tsv') {
    const delimiter: ',' | '\t' = ext === '.tsv' || (!lines[0]!.includes(',') && lines[0]!.includes('\t')) ? '\t' : ',';
    const rows = lines.map(line => splitDelimitedLine(line, delimiter));
    const header = rows[0] ?? [];
    const codeCol = header.findIndex(cell => /^(?:股票代码|证券代码|代码|code|symbol|ticker)$/i.test(cell));
    const nameCol = header.findIndex(cell => /^(?:股票名称|证券简称|股票简称|证券名称|名称|简称|name)$/i.test(cell));
    const tokens: RawStockToken[] = [];
    const dataRows = codeCol >= 0 || nameCol >= 0 ? rows.slice(1) : rows;

    for (const row of dataRows) {
      if (codeCol >= 0 || nameCol >= 0) {
        const code = codeCol >= 0 ? normalizeAShareCode(row[codeCol] ?? '', true) : undefined;
        const name = nameCol >= 0 ? cleanExcelCell(row[nameCol] ?? '') : '';
        if (code && isStockNamePiece(name)) tokens.push({ kind: 'pair', code, name });
        else if (code) tokens.push({ kind: 'code', code });
        else if (isStockNamePiece(name)) tokens.push({ kind: 'name', name });
        continue;
      }
      addSegmentTokens(row.join(' '), tokens, true);
    }
    return { tokens: finalizeTokens(tokens), encoding };
  }

  const tokens: RawStockToken[] = [];
  for (const line of lines) {
    for (const segment of line.split(/[,，、;；\t]+/u)) {
      if (segment.trim()) addSegmentTokens(segment, tokens, true);
    }
  }
  return { tokens: finalizeTokens(tokens), encoding };
}
