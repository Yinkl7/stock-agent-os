import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { issuerTitle, normalizeTitle } from './identity.js';
import { AnnouncementReadError, type AnnouncementArticle } from './types.js';

const pdfRequire = createRequire(import.meta.resolve('pdf-parse'));
const parserPath = pdfRequire.resolve('pdf-parse');
const cMapUrl = join(dirname(pdfRequire.resolve('pdfjs-dist/package.json')), 'cmaps') + sep;

// Keep CPU-heavy parsing outside the bot's event loop so cancellation can terminate it.
// The small CommonJS worker loads pdf-parse once and handles sequential jobs.
const workerSource = `
const { parentPort, workerData } = require('node:worker_threads');
const { PDFParse } = require(workerData.parserPath);
parentPort.on('message', async job => {
  const { id, bytes } = job;
  let response;
  let parser;
  try {
    parser = new PDFParse({ data: bytes, cMapUrl: workerData.cMapUrl, cMapPacked: true });
    const result = await parser.getText();
    response = { id, ok: true, text: result.text.trim() };
  } catch {
    response = { id, ok: false };
  } finally {
    if (parser) {
      try { await parser.destroy(); } catch {}
    }
  }
  parentPort.postMessage(response);
});
`;

const MAX_IDLE_WORKERS = 3;
const IDLE_TTL_MS = 60_000;
const MAX_JOBS_PER_WORKER = 50;

interface PooledPdfWorker {
  worker: Worker;
  alive: boolean;
  generation: number;
  jobsHandled: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

const idlePdfWorkers: PooledPdfWorker[] = [];
let nextPdfJobId = 1;
let poolGeneration = 0;

function removeIdleWorker(entry: PooledPdfWorker): void {
  const idx = idlePdfWorkers.indexOf(entry);
  if (idx >= 0) idlePdfWorkers.splice(idx, 1);
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
}

async function discardPdfWorker(entry: PooledPdfWorker): Promise<void> {
  removeIdleWorker(entry);
  if (!entry.alive) return;
  entry.alive = false;
  await entry.worker.terminate().catch(() => {});
}

function releasePdfWorker(entry: PooledPdfWorker): void {
  if (
    !entry.alive
    || entry.generation !== poolGeneration
    || entry.jobsHandled >= MAX_JOBS_PER_WORKER
    || idlePdfWorkers.length >= MAX_IDLE_WORKERS
  ) {
    void discardPdfWorker(entry);
    return;
  }
  entry.worker.unref();
  entry.idleTimer = setTimeout(() => {
    void discardPdfWorker(entry);
  }, IDLE_TTL_MS);
  entry.idleTimer.unref();
  idlePdfWorkers.push(entry);
}

function acquirePdfWorker(): PooledPdfWorker {
  while (idlePdfWorkers.length > 0) {
    const candidate = idlePdfWorkers.pop()!;
    if (candidate.idleTimer) {
      clearTimeout(candidate.idleTimer);
      candidate.idleTimer = undefined;
    }
    if (candidate.alive && candidate.generation === poolGeneration && candidate.jobsHandled < MAX_JOBS_PER_WORKER) {
      candidate.worker.ref();
      return candidate;
    }
    void discardPdfWorker(candidate);
  }
  const worker = new Worker(workerSource, {
    eval: true,
    execArgv: [],
    workerData: { parserPath, cMapUrl },
  });
  const entry: PooledPdfWorker = { worker, alive: true, generation: poolGeneration, jobsHandled: 0 };
  worker.on('error', () => {
    entry.alive = false;
    removeIdleWorker(entry);
  });
  worker.once('exit', () => {
    entry.alive = false;
    removeIdleWorker(entry);
  });
  return entry;
}

export async function closePdfWorkerPool(): Promise<void> {
  poolGeneration++;
  const snapshot = idlePdfWorkers.splice(0, idlePdfWorkers.length);
  await Promise.allSettled(snapshot.map(entry => discardPdfWorker(entry)));
}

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
  const entry = acquirePdfWorker();
  const { worker } = entry;
  const jobId = nextPdfJobId++;
  let healthy = false;
  let onAbort!: () => void;
  let onMessage!: (msg: unknown) => void;
  let onError!: () => void;
  let onExit!: () => void;
  try {
    return await new Promise<string>((resolve, reject) => {
      onAbort = () => reject(signal?.aborted ? signal.reason : new AnnouncementReadError('body_unavailable'));
      onMessage = (msg: unknown) => {
        if (typeof msg !== 'object' || msg === null || !('id' in msg) || msg.id !== jobId) return;
        healthy = true;
        if (cancellation.aborted) { onAbort(); return; }
        if (!('ok' in msg) || msg.ok !== true || !('text' in msg) || typeof msg.text !== 'string') {
          reject(new AnnouncementReadError('body_unavailable'));
          return;
        }
        resolve(msg.text);
      };
      onError = () => reject(new AnnouncementReadError('body_unavailable'));
      onExit = () => reject(new AnnouncementReadError('body_unavailable'));

      cancellation.addEventListener('abort', onAbort, { once: true });
      worker.on('message', onMessage);
      worker.once('error', onError);
      worker.once('exit', onExit);
      if (cancellation.aborted) {
        onAbort();
        return;
      }
      worker.postMessage({ id: jobId, bytes });
      entry.jobsHandled++;
    });
  } finally {
    cancellation.removeEventListener('abort', onAbort);
    worker.off('message', onMessage);
    worker.off('error', onError);
    worker.off('exit', onExit);
    if (healthy && !cancellation.aborted && entry.alive) {
      releasePdfWorker(entry);
    } else {
      await discardPdfWorker(entry);
    }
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
