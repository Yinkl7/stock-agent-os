import { AnnouncementReadError } from './types.js';

export const maxMetadataBytes = 2_000_000;
export const maxPdfBytes = 15_000_000;

function officialUrl(url: URL): boolean {
  return url.protocol === 'https:'
    && !url.port
    && !url.username
    && !url.password
    && [
      'www.cninfo.com.cn', 'static.cninfo.com.cn', 'www.szse.cn', 'disc.static.szse.cn',
      'query.sse.com.cn', 'static.sse.com.cn',
    ].includes(url.hostname);
}

export async function get(url: URL, init?: RequestInit): Promise<Response> {
  if (!officialUrl(url)) throw new AnnouncementReadError('official_source_unavailable');
  let current = url;
  for (let redirect = 0; redirect <= 3; redirect++) {
    const response = await fetch(current, {
      ...init, redirect: 'manual',
      signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    await response.body?.cancel?.().catch(() => {});
    if (!location || redirect === 3) throw new AnnouncementReadError('official_source_unavailable');
    current = new URL(location, current);
    if (!officialUrl(current)) throw new AnnouncementReadError('official_source_unavailable');
  }
  throw new AnnouncementReadError('official_source_unavailable');
}

export async function responseText(response: Response, maxBytes: number): Promise<string> {
  return new TextDecoder().decode(await responseBytes(response, maxBytes));
}

export async function metadata(response: Response): Promise<unknown> {
  return JSON.parse(await responseText(response, maxMetadataBytes));
}

export async function responseBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new AnnouncementReadError('official_source_unavailable');
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new AnnouncementReadError('body_unavailable');
  }
  if (!response.body) throw new AnnouncementReadError('body_unavailable');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new AnnouncementReadError('body_unavailable');
      }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
