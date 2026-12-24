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

function readable({ body, code, name, title }: AnnouncementArticle): boolean {
  const text = body.replace(/-- \d+ of \d+ --/g, '').normalize('NFKC').trim();
  if (text.length < 20) return false;
  const firstPage = text.slice(0, 300);
  const header = normalizeTitle(firstPage);
  const expected = normalizeTitle(issuerTitle(title, name));
  const issuer = normalizeTitle(name);
  // PDF 常用公司全称，候选标题则可能以简称开头。
  const heading = expected.startsWith(issuer) && expected.length > issuer.length ? expected.slice(issuer.length) : expected;
  const start = header.indexOf(heading);
  // 代码和简称的顺序不固定。仅核对标题前的抬头，排除正文引用的其他证券。
  const masthead = start < 0 ? header.split('。', 1)[0]! : header.slice(0, start);
  const codeField = /(?:证券|股票)代码:?(\d{6})(?!\d)/gu;
  const codes = [...masthead.matchAll(codeField)];
  if (codes.length && !codes.some(match => match[1] === code)) return false;

  // 未提取到完整标题时，不能把抬头当正文，也不能接受明确冲突的公告标题。
  if (start < 0 && heading.startsWith('关于') && heading.endsWith('公告') && /关于[^。]*?公告/u.test(masthead)) return false;
  const prose = start >= 0 ? header.slice(start + heading.length) : header
    .replace(codeField, '').replace(/(?:证券|股票)简称:?|公告编号:?/gu, '').replace(issuer, '');
  const content = prose + text.slice(firstPage.length);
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
  url: URL, bytes: Uint8Array, signal?: AbortSignal): Promise<AnnouncementArticle> {
  const body = await pdfText(bytes, signal);
  signal?.throwIfAborted();
  const article = { code, name, title, date, url: url.href, body };
  if (!readable(article)) throw new AnnouncementReadError('body_unavailable');
  return article;
}
