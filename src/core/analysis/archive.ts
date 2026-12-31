import { lstat, readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteUtf8, serializeByDir } from '../storage/atomic-file.js';

const MAX_PREVIOUS_ARCHIVE_BYTES = 512 * 1024;
const ANALYSIS_ARCHIVE_PATTERN = /^(\d{4}-\d{2}-\d{2})_(\d{6})_([\p{Script=Han}A-Za-z0-9_-]{1,32})\.md$/u;

export interface PreviousAnalysisSummary {
  date: string;
  fileName: string;
  close?: number;
  peTtm?: number;
  pb?: number;
  totalMarketCapText?: string;
  overallSummary?: string;
  highlights: string[];
  risks: string[];
}

function extractBullets(sectionBody: string, heading: string, limit = 3): string[] {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`\\*\\*${escaped}\\*\\*\\s*\\n([\\s\\S]*?)(?:\\n\\s*\\n|\\n\\*\\*|\\n>|\\n## |$)`, 'u').exec(sectionBody);
  if (!match?.[1]) return [];
  const items: string[] = [];
  for (const line of match[1].split(/\r?\n/u)) {
    const bullet = /^-\s+(.+)$/.exec(line.trim());
    if (!bullet?.[1]) continue;
    const text = bullet[1].trim();
    if (text) items.push(text);
    if (items.length >= limit) break;
  }
  return items;
}

function sliceMarkdownSection(markdown: string, heading: string): string {
  const start = markdown.indexOf(heading);
  if (start < 0) return '';
  const afterHeading = markdown.slice(start + heading.length);
  const nextHeadingIdx = afterHeading.search(/\n##\s+/);
  return nextHeadingIdx >= 0 ? afterHeading.slice(0, nextHeadingIdx) : afterHeading;
}

export function parsePreviousAnalysisMarkdown(
  date: string,
  fileName: string,
  markdown: string,
): PreviousAnalysisSummary {
  const sec3Body = sliceMarkdownSection(markdown, '## 三、行情估值与分红');
  const closeMatch = /收盘\s+\*\*(\d+(?:\.\d+)?)\*\*\s*元/.exec(sec3Body);
  const peMatch = /PE\(TTM\)\s+(-?\d+(?:\.\d+)?)/.exec(sec3Body);
  const pbMatch = /\bPB\s+(-?\d+(?:\.\d+)?)/.exec(sec3Body);
  const capMatch = /总市值\s+([^｜\n]+)/.exec(sec3Body);

  const sec8Body = sliceMarkdownSection(markdown, '## 八、AI 综合研判');
  const overallMatch = /^-\s+\*\*综合评价\*\*[：:]\s*(.+)$/m.exec(sec8Body);

  const close = closeMatch ? Number(closeMatch[1]) : undefined;
  const peTtm = peMatch ? Number(peMatch[1]) : undefined;
  const pb = pbMatch ? Number(pbMatch[1]) : undefined;

  return {
    date,
    fileName,
    ...(close !== undefined && Number.isFinite(close) ? { close } : {}),
    ...(peTtm !== undefined && Number.isFinite(peTtm) ? { peTtm } : {}),
    ...(pb !== undefined && Number.isFinite(pb) ? { pb } : {}),
    ...(capMatch?.[1]?.trim() ? { totalMarketCapText: capMatch[1].trim() } : {}),
    ...(overallMatch?.[1]?.trim() ? { overallSummary: overallMatch[1].trim() } : {}),
    highlights: extractBullets(sec8Body, '核心看点', 3),
    risks: extractBullets(sec8Body, '潜在风险', 3),
  };
}

export async function findPreviousStockAnalysis(
  reportDir: string,
  code: string,
  beforeDate: string,
): Promise<PreviousAnalysisSummary | undefined> {
  if (!/^\d{6}$/.test(code) || !/^\d{4}-\d{2}-\d{2}$/.test(beforeDate)) {
    return undefined;
  }
  const baseDir = resolve(reportDir);
  let files: string[];
  try {
    files = await readdir(baseDir);
  } catch {
    return undefined;
  }

  const candidates: Array<{ date: string; fileName: string }> = [];
  for (const fileName of files) {
    const match = ANALYSIS_ARCHIVE_PATTERN.exec(fileName);
    if (!match) continue;
    const [, fileDate, fileCode] = match;
    if (fileCode === code && fileDate! < beforeDate) {
      candidates.push({ date: fileDate!, fileName });
    }
  }
  if (!candidates.length) return undefined;

  candidates.sort((a, b) => b.date.localeCompare(a.date) || b.fileName.localeCompare(a.fileName));
  const target = candidates[0]!;
  const fullPath = resolve(baseDir, target.fileName);
  if (dirname(fullPath) !== baseDir) return undefined;

  try {
    const fileStat = await lstat(fullPath);
    if (!fileStat.isFile() || fileStat.size > MAX_PREVIOUS_ARCHIVE_BYTES) {
      return undefined;
    }
    const content = await readFile(fullPath, 'utf8');
    return parsePreviousAnalysisMarkdown(target.date, target.fileName, content);
  } catch {
    return undefined;
  }
}

export function sanitizeArchiveSegment(name: string): string {
  const clean = name.replace(/[^\p{Script=Han}A-Za-z0-9_-]+/gu, '').slice(0, 24);
  return clean || 'stock';
}

export async function writeStockAnalysisArchive(
  reportDir: string,
  reportDate: string,
  code: string,
  name: string,
  fullMarkdown: string,
): Promise<{ reportPath: string }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) {
    throw new Error(`Invalid report date: ${reportDate}`);
  }
  if (!/^\d{6}$/.test(code)) {
    throw new Error(`Invalid stock code: ${code}`);
  }

  return serializeByDir(reportDir, async () => {
    const fileName = `${reportDate}_${code}_${sanitizeArchiveSegment(name)}.md`;
    const reportPath = join(reportDir, fileName);
    await atomicWriteUtf8(reportPath, `${fullMarkdown.trimEnd()}\n`);
    return { reportPath };
  });
}
