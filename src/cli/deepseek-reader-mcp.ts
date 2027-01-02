import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { readDeepSeekUrls, searchDeepSeekWeb } from './deepseek-reader.js';

const requestSchema = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number()]).optional(), method: z.string(), params: z.record(z.string(), z.unknown()).optional() });
const settingsSchema = z.object({ env: z.object({ ANTHROPIC_AUTH_TOKEN: z.string().min(1), ANTHROPIC_BASE_URL: z.string().url() }) });
const callSchema = z.object({ urls: z.array(z.string().url()).min(1).max(10) });
const searchSchema = z.object({ query: z.string().trim().min(1).max(2000) });

async function settings() {
  const parsed = settingsSchema.parse(JSON.parse(await readFile(join(homedir(), '.claude', 'settings.json'), 'utf8')));
  return { apiKey: parsed.env.ANTHROPIC_AUTH_TOKEN, baseUrl: parsed.env.ANTHROPIC_BASE_URL };
}

function send(value: unknown) { process.stdout.write(JSON.stringify(value)+'\n'); }

async function handle(input: unknown) {
  const request = requestSchema.parse(input);
  const reply = (result: unknown) => { if (request.id !== undefined) send({ jsonrpc: '2.0', id: request.id, result }); };
  if (request.method === 'initialize') {
    reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'deepseek-reader', version: '1.0.0' } });
  } else if (request.method === 'notifications/initialized') {
    return;
  } else if (request.method === 'ping') {
    reply({});
  } else if (request.method === 'tools/list') {
    reply({ tools: [
      {
        name: 'deepseek_web_search',
        description: 'Search the public web with DeepSeek and return exact result URLs, titles, publication metadata, and excerpts.',
        inputSchema: { type: 'object', additionalProperties: false, properties: { query: { type: 'string', minLength: 1, maxLength: 2000 } }, required: ['query'] },
      },
      {
        name: 'deepseek_read_url',
        description: 'Read up to ten public announcement URLs with DeepSeek and return their read status, publication date, title, and page summary.',
        inputSchema: { type: 'object', additionalProperties: false, properties: { urls: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string', format: 'uri' } } }, required: ['urls'] },
      },
    ] });
  } else if (request.method === 'tools/call') {
    const params = z.object({ name: z.enum(['deepseek_web_search', 'deepseek_read_url']), arguments: z.unknown() }).parse(request.params);
    try {
      const options = await settings();
      const report = params.name === 'deepseek_web_search'
        ? await searchDeepSeekWeb(searchSchema.parse(params.arguments).query, options)
        : await readDeepSeekUrls(callSchema.parse(params.arguments).urls, options);
      reply({ content: [{ type: 'text', text: JSON.stringify(report) }] });
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'DeepSeek 搜索或阅读失败';
      reply({ isError: true, content: [{ type: 'text', text: detail }] });
    }
  } else if (request.id !== undefined) {
    send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
  }
}

const MAX_PENDING_CHARS = 10 * 1024 * 1024;
let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  pending += chunk;
  if (pending.length > MAX_PENDING_CHARS) {
    pending = '';
    process.stderr.write(`[deepseek-reader-mcp] stdin buffer exceeded ${MAX_PENDING_CHARS} chars; cleared.\n`);
    return;
  }
  const lines = pending.split('\n');
  pending = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let value: unknown;
    try { value = JSON.parse(line); }
    catch { continue; }
    void handle(value).catch(() => {
      const request = requestSchema.safeParse(value);
      if (request.success && request.data.id !== undefined) send({ jsonrpc: '2.0', id: request.data.id, error: { code: -32602, message: 'Invalid request' } });
    });
  }
});
