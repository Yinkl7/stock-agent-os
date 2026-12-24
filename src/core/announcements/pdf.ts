import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { issuerTitle, normalizeTitle } from './identity.js';
import { AnnouncementReadError, type AnnouncementArticle } from './types.js';

const pdfRequire = createRequire(import.meta.resolve('pdf-parse'));
const parserPath = pdfRequire.resolve('pdf-parse');
const cMapUrl = join(dirname(pdfRequire.resolve('pdfjs-dist/package.json')), 'cmaps') + sep;

// Keep CPU-heavy parsing outside the bot's event loop so cancellation can terminate it.
// The small CommonJS worker runs unchanged under tsx and compiled Node.js.
const workerSource = `
const { parentPort, workerData } = require('node:worker_threads');
const { PDFParse } = require(workerData.parserPath);
(async () => {
  const parser = new PDFParse({ data: workerData.bytes, cMapUrl: workerData.cMapUrl, cMapPacked: true });
  try {
    const result = await parser.getText();
    parentPort.postMessage(result.text.trim());
  } finally {
    await parser.destroy();
  }
})().catch(() => process.exitCode = 1);
`;

function matchHeading(lead: string, expected: string, issuer: string, approval?: string) {
  if (approval) return { heading: approval, identifiesNotice: true };
  // 封面可能把“序号 报告名(版本)(公司全称)”排成“公司全称 ... 报告名(版本)”。
  const report = /^\d+(?:-\d+)*([^()]+报告\([^()]+\))\(([^()]+股份有限公司)\)$/u.exec(expected);
  if (report && lead.includes(report[2]!)) return { heading: report[1]!, identifiesNotice: true };

  // 去掉简称后的标题只是一段后缀，必须另有证券代码或公司名称佐证。
  if (expected.startsWith(issuer) && expected.length > issuer.length) {
    return { heading: expected.slice(issuer.length), identifiesNotice: false };
  }
  // 年份不能让“年度报告”等通用标题变成有辨识度的标题。
  return { heading: expected, identifiesNotice: expected.includes(issuer) || expected.replace(/\d{4}年/g, '').length >= 10 };
}

// 返回核对过身份的抬头之后的文字。空字符串表示只有标题，undefined 表示身份不符。
function afterHeading(header: string, { code, name, title }: AnnouncementArticle, approval?: string): string | undefined {
  const issuer = normalizeTitle(name);
  const lead = header.split('。', 1)[0]!;
  const { heading, identifiesNotice } = matchHeading(lead, normalizeTitle(issuerTitle(title, name)), issuer, approval);
  const start = lead.indexOf(heading);
  const masthead = start < 0 ? lead : lead.slice(0, start);
  const codeField = /(?:证券|股票)代码:?(\d{6})(?!\d)/gu;
  const codes = [...masthead.matchAll(codeField)];
  if (codes.length && !codes.some(match => match[1] === code)) return;
  if (!codes.length && /(?:证券|股票)简称/u.test(masthead) && !masthead.replace(/:/g, '').includes('简称' + issuer)) return;

  if (start >= 0) {
    if (!codes.length && !masthead.includes(issuer) && !identifiesNotice) return;
    const rest = header.slice(start + heading.length);
    return approval ? rest.replace(/^[^。:]{1,60}股份有限公司:/u, '') : rest;
  }
  if (!codes.length || approval || /关于[^。]*?公告|决议公告/u.test(lead)) return;
  return header.replace(codeField, '').replace(/(?:证券|股票)简称:?|公告编号:?/gu, '').replace(issuer, '');
}

function readable(article: AnnouncementArticle, approval?: string): boolean {
  const text = article.body.normalize('NFKC').trim();
  if (text.length < 20) return false;
  const firstPage = text.slice(0, 300).split(/-- 1 of \d+ --/, 1)[0]!;
  const prose = afterHeading(normalizeTitle(firstPage), article, approval);
  if (prose === undefined) return false;
  const content = prose + text.slice(firstPage.length).replace(/-- \d+ of \d+ --/g, '');
  let letters = 0;
  for (const char of content) {
    if (/[\p{Script=Han}a-z]/iu.test(char) && ++letters === 12) return true;
  }
  return false;
}

async function pdfText(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') {
    throw new AnnouncementReadError('body_unavailable');
  }
  const deadline = AbortSignal.timeout(15_000);
  const cancellation = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const worker = new Worker(workerSource, {
    eval: true, execArgv: [], workerData: { bytes, parserPath, cMapUrl },
  });
  let onAbort!: () => void;
  try {
    return await new Promise<string>((resolve, reject) => {
      onAbort = () => reject(signal?.aborted ? signal.reason : new AnnouncementReadError('body_unavailable'));
      cancellation.addEventListener('abort', onAbort, { once: true });
      worker.once('message', (body: unknown) => {
        if (cancellation.aborted) { onAbort(); return; }
        if (typeof body !== 'string') reject(new AnnouncementReadError('body_unavailable'));
        else resolve(body);
      });
      worker.once('error', () => reject(new AnnouncementReadError('body_unavailable')));
      worker.once('exit', () => reject(new AnnouncementReadError('body_unavailable')));
      if (cancellation.aborted) onAbort();
    });
  } finally {
    cancellation.removeEventListener('abort', onAbort);
    await worker.terminate();
  }
}

export async function pdfArticle(code: string, name: string, title: string, date: string,
  url: URL, bytes: Uint8Array, signal?: AbortSignal, approval?: string): Promise<AnnouncementArticle> {
  const body = await pdfText(bytes, signal);
  signal?.throwIfAborted();
  const article = { code, name, title, date, url: url.href, body };
  if (!readable(article, approval)) throw new AnnouncementReadError('body_unavailable');
  return article;
}
