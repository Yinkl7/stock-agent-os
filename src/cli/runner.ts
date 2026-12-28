import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { BotConfig, CliId } from '../app/config.js';
import { collectEvidence, isSearchCall } from './search.js';
import { localRequest, renderNews, verifyNews } from '../core/news.js';
import { actionJsonSchema, parseAction, type Action, type AiResult, type CliProfile } from '../core/protocol.js';

export type { CliProfile } from '../core/protocol.js';

export function resolveCliProfile(profileOrBotId?: CliProfile | string): CliProfile {
  if (profileOrBotId && typeof profileOrBotId === 'object') return profileOrBotId;
  if (profileOrBotId === 'news-assistant') return { mode: 'news_search' };
  if (profileOrBotId === 'announcement-summarizer') {
    return { mode: 'plain_text', settingSources: 'user', retryOnEmpty: true };
  }
  return { mode: 'action' };
}

export interface Invocation { command: string; args: string[] }

export function buildAgyInvocation(
  schemaPath: string,
  prompt: string,
  effort: 'low' | 'medium' | 'high' = 'low',
): Invocation {
  return {
    command: 'agy',
    args: [
      '--output-format', 'json',
      '--disable-slash-commands',
      '--sandbox',
      '--effort', effort,
      '--json-schema', schemaPath,
      `--print=${prompt}`,
    ],
  };
}

export function buildProfileInvocation(cli: CliId, schemaPath: string, profile: CliProfile): Invocation {
  const search = profile.mode === 'news_search';
  const plain = profile.mode === 'plain_text';
  const tools = search
    ? ['WebSearch', 'mcp__deepseek_reader__deepseek_web_search', 'mcp__deepseek_reader__deepseek_read_url']
    : profile.mode === 'structured_json'
      ? (profile.tools ?? [])
      : [];
  const addDirs = profile.mode === 'structured_json' ? (profile.addDirs ?? []) : [];
  const schema = profile.mode === 'structured_json' ? profile.jsonSchema : plain ? undefined : actionJsonSchema;
  const settingSources = profile.mode === 'plain_text' || profile.mode === 'structured_json'
    ? (profile.settingSources ?? 'user')
    : 'user';
  if (cli === 'claude') return {
    command: 'claude',
    args: ['-p', '--output-format', ...(search ? ['stream-json', '--verbose'] : ['json']),
      ...(schema ? ['--json-schema', JSON.stringify(schema)] : []),
      '--tools', tools.join(','), ...(tools.length ? ['--allowedTools', tools.join(',')] : []),
      ...(addDirs.length ? ['--add-dir', ...addDirs] : []),
      '--strict-mcp-config', '--mcp-config', JSON.stringify(search ? { mcpServers: { deepseek_reader: {
        command: process.execPath,
        args: [
          ...(import.meta.url.endsWith('.ts') ? ['--import', fileURLToPath(import.meta.resolve('tsx'))] : []),
          fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './deepseek-reader-mcp.ts' : './deepseek-reader-mcp.js', import.meta.url)),
        ],
      } } } : { mcpServers: {} }),
      '--setting-sources', settingSources, '--settings', '{"disableAllHooks":true}',
      '--disable-slash-commands', '--no-session-persistence', '--permission-mode', 'dontAsk'],
  };
  return {
    command: 'codex',
    args: ['exec', '--json', '--ephemeral', '--ignore-user-config', '--ignore-rules',
      '--sandbox', 'read-only', '--skip-git-repo-check',
      '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'apps',
      '--disable', 'plugins', '--disable', 'multi_agent', '--disable', 'multi_agent_v2', '--disable', 'view_image',
      '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
      '--output-schema', schemaPath, '-'],
  };
}
export function buildInvocation(cli: CliId, schemaPath: string, botId?: string): Invocation {
  return buildProfileInvocation(cli, schemaPath, resolveCliProfile(botId));
}
export function childEnvironment(env: NodeJS.ProcessEnv, credentialNames: string[]): NodeJS.ProcessEnv {
  const result = { ...env };
  for (const name of Object.keys(result)) {
    if (name.startsWith('FEISHU_') || name === 'BOTS_CONFIG' || name === 'CLAUDECODE' || credentialNames.includes(name)) delete result[name];
  }
  return result;
}
export function decodeClaude(output: string): Action {
  const envelope = z.object({ type: z.literal('result'), is_error: z.literal(false), structured_output: z.unknown() }).parse(JSON.parse(output));
  return parseAction(envelope.structured_output);
}
export function decodeClaudeStructured(output: string): Action {
  const envelope = z.object({
    type: z.literal('result'),
    is_error: z.literal(false),
    structured_output: z.unknown().optional(),
    result: z.string().optional(),
  }).parse(JSON.parse(output));
  if (envelope.structured_output !== undefined) {
    return { action: 'reply', text: JSON.stringify(envelope.structured_output), targetBotId: '', instruction: '' };
  }
  const rawResult = envelope.result?.trim() ?? '';
  if (!rawResult) throw new Error('missing structured_output');
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(rawResult);
  let jsonCandidate = fenced?.[1]?.trim() ?? rawResult;
  if (!jsonCandidate.startsWith('{') && !jsonCandidate.startsWith('[')) {
    const start = jsonCandidate.indexOf('{');
    const end = jsonCandidate.lastIndexOf('}');
    if (start >= 0 && end > start) jsonCandidate = jsonCandidate.slice(start, end + 1).trim();
  }
  const parsed: unknown = JSON.parse(jsonCandidate);
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('invalid structured result text');
  }
  return { action: 'reply', text: JSON.stringify(parsed), targetBotId: '', instruction: '' };
}
export function decodeAgyStructured(output: string): { action: Action; conversationId?: string } {
  const envelope = z.object({
    status: z.literal('SUCCESS'),
    conversation_id: z.string().optional(),
    structured_output: z.unknown().refine(value => value !== undefined, 'missing structured_output'),
  }).parse(JSON.parse(output));
  return {
    action: {
      action: 'reply',
      text: JSON.stringify(envelope.structured_output),
      targetBotId: '',
      instruction: '',
    },
    conversationId: envelope.conversation_id,
  };
}
function extractAgyConversationId(output: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(output);
    if (typeof parsed === 'object' && parsed !== null && 'conversation_id' in parsed && typeof parsed.conversation_id === 'string') {
      return /^[a-f0-9-]{8,64}$/i.test(parsed.conversation_id) ? parsed.conversation_id : undefined;
    }
  } catch { /* 忽略非 JSON 输出 */ }
  return undefined;
}
async function cleanupAgyConversation(conversationId: string, cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!/^[a-f0-9-]{8,64}$/i.test(conversationId)) return;
  try {
    await runProcess(
      { command: 'agy', args: ['conversations', 'clean', '--yes', conversationId] },
      '',
      cwd,
      env,
      15_000,
    );
  } catch (error) {
    console.warn(`[CLI] agy 临时会话清理失败 error_type=${error instanceof Error ? error.name : 'unknown'}`);
  }
}
function decodeAnnouncement(output: string): Action | undefined {
  const envelope = z.object({ type: z.literal('result'), subtype: z.literal('success'),
    is_error: z.literal(false), result: z.string() }).parse(JSON.parse(output));
  if (!envelope.result.trim()) return;
  return parseAction({ action: 'reply', text: envelope.result, targetBotId: '', instruction: '' });
}
export function decodeNews(output: string, goal: string, cutoff: number, searched: number): AiResult {
  const lines = output.trim().split('\n');
  const last = lines.pop()!;
  const action = decodeClaude(last);
  if (action.action !== 'reply') throw new Error('成员禁止派发任务');
  const session = z.object({ session_id: z.string().min(1) }).parse(JSON.parse(last));
  const evidence = collectEvidence(lines.map(line => JSON.parse(line)), session.session_id);
  if (!evidence.called && localRequest(goal)) return action;
  const search = verifyNews(action.text, evidence, cutoff, searched, goal);
  return { ...action, text: renderNews(search), search };
}
export function decodeCodex(output: string): Action {
  let result: string | undefined;
  let completed = false;
  for (const line of output.split('\n').filter(line => line.trim())) {
    const event = z.object({ type: z.string(), item: z.unknown().optional() }).parse(JSON.parse(line));
    if (event.type === 'turn.failed' || event.type === 'error') throw new Error('Codex 任务失败');
    if (event.type === 'turn.completed') completed = true;
    if (event.type === 'item.completed') {
      const item = z.object({ type: z.string(), text: z.string().optional() }).parse(event.item);
      if (item.type === 'agent_message' && item.text) result = item.text;
    }
  }
  if (!completed || !result) throw new Error('Codex 未完成任务');
  return parseAction(JSON.parse(result));
}

export function runProcess(invocation: Invocation, input: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal, onLine?: (line: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('任务已取消')); return; }
    const grouped = process.platform !== 'win32';
    const child = spawn(invocation.command, invocation.args, { cwd, env, shell: false, detached: grouped, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    let pendingLine = '';
    let stderr = '';
    let bytes = 0;
    let failure: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (value: NodeJS.Signals) => {
      if (!child.pid) return;
      try { if (grouped) process.kill(-child.pid, value); else child.kill(value); } catch { /* 进程可能已经退出 */ }
    };
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 500);
      killTimer.unref();
    };
    const timer = setTimeout(() => stop(new Error('AI 调用超时')), timeoutMs);
    const onAbort = () => stop(new Error('任务已取消'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 2_000_000) { stop(new Error('AI 输出超过限制')); return; }
      output += chunk;
      if (onLine) {
        const lines = (pendingLine + chunk).split('\n');
        pendingLine = lines.pop()!;
        for (const line of lines) {
          try { onLine(line); }
          catch { stop(new Error('AI 返回的结果格式无效')); break; }
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      const remaining = 8192 - Buffer.byteLength(stderr);
      if (remaining > 0) stderr += chunk.subarray(0, remaining).toString('utf8');
      if (bytes > 2_000_000) stop(new Error('AI 输出超过限制'));
    });
    // 提前退出的 CLI 可能关闭 stdin，避免 EPIPE 成为未处理事件。
    child.stdin.on('error', () => {});
    child.on('error', () => { cleanup(); reject(new Error(`无法启动 ${invocation.command}，请检查安装和工作目录`)); });
    child.on('close', code => {
      cleanup();
      if (failure) reject(failure);
      else if (code !== 0) {
        const diagnostic = classifyOutput(output);
        const conversationId = extractAgyConversationId(output);
        reject(Object.assign(
          new Error(`AI CLI 异常退出，退出码 ${code} stderr_category=${classifyStderr(stderr)} output_category=${diagnostic.category} output_subtype=${diagnostic.subtype} output_detail=${diagnostic.detail}`),
          conversationId ? { conversationId } : {},
        ));
      }
      else resolve(output);
    });
    child.stdin.end(input);
  });
}

function classifyStderr(stderr: string): string {
  if (/unknown (?:option|argument)|invalid (?:option|argument)|unrecognized option|unknown flag/i.test(stderr)) return 'invalid_arguments';
  if (/unauthori[sz]ed|authentication|not logged in|login required|invalid api key/i.test(stderr)) return 'authentication';
  if (/rate.?limit|too many requests|\b429\b|overloaded/i.test(stderr)) return 'rate_limit';
  if (/network|fetch failed|connection|timed? ?out|ECONN[A-Z]+/i.test(stderr)) return 'network';
  if (/permission denied|\bforbidden\b|\bEACCES\b/i.test(stderr)) return 'permission';
  return stderr.trim() ? 'other' : 'empty';
}

function classifyOutput(output: string): { category: string; subtype: string; detail: string } {
  try {
    const value: unknown = JSON.parse(output);
    if (typeof value === 'object' && value !== null && 'type' in value && 'is_error' in value
      && value.type === 'result' && value.is_error === true) {
      const result = 'result' in value && typeof value.result === 'string' ? value.result : '';
      const category = classifyStderr(result);
      const detail = /not logged in|login required|please run.{0,20}login/i.test(result) ? 'login_required'
        : /expired|invalid.{0,12}token|unauthori[sz]ed|\b401\b/i.test(result) ? 'token_rejected'
        : /organization|organi[sz]ation|policy|administrator|admin approval/i.test(result) ? 'organization_policy'
        : /api key/i.test(result) ? 'api_key'
        : category === 'empty' ? 'no_result_text'
        : category;
      const subtype = 'subtype' in value && typeof value.subtype === 'string' && /^[a-z0-9_-]{1,48}$/i.test(value.subtype)
        ? value.subtype
        : 'unavailable';
      return { category: category === 'empty' ? 'structured_error' : category, subtype, detail };
    }
  } catch { /* CLI stdout may not be JSON */ }
  const category = classifyStderr(output);
  return { category, subtype: 'unavailable', detail: category === 'empty' ? 'no_result_text' : category };
}

export interface CreateRunnerOptions {
  buildAgy?: typeof buildAgyInvocation;
  cleanupAgy?: (conversationId: string, cwd: string, env: NodeJS.ProcessEnv) => Promise<void>;
}

export function createRunner(
  timeoutMs: number,
  credentialNames: string[],
  signal?: AbortSignal,
  invocationFactory: typeof buildInvocation = buildInvocation,
  options?: CreateRunnerOptions,
) {
  const env = childEnvironment(process.env, credentialNames);
  return async (bot: BotConfig, prompt: string, taskSignal?: AbortSignal, receivedAt = Date.now(), goal = prompt, explicitProfile?: CliProfile): Promise<AiResult> => {
    const directory = await mkdtemp(join(tmpdir(), 'stock-agent-'));
    let rawOutput = '';
    let agyCleanupNeeded = false;
    let decodedConversationId: string | undefined;
    let failedConversationId: string | undefined;
    try {
      const profile = resolveCliProfile(explicitProfile ?? (bot.enabled ? bot.id : undefined));
      const schemaPath = join(directory, 'action.schema.json');
      const schema = profile.mode === 'structured_json' ? profile.jsonSchema : actionJsonSchema;
      await writeFile(schemaPath, JSON.stringify(schema), { mode: 0o600 });
      const combinedSignal = signal && taskSignal ? AbortSignal.any([signal, taskSignal])
        : taskSignal ?? signal;
      const isAgyStructured = profile.mode === 'structured_json' && profile.cli === 'agy';
      agyCleanupNeeded = isAgyStructured && !!profile.cleanupSession;
      const news = !isAgyStructured && bot.defaultCli === 'claude' && profile.mode === 'news_search';
      let searchedAt: number | undefined;
      const observe = (line: string) => {
        if (searchedAt === undefined && line.trim() && isSearchCall(line)) searchedAt = Date.now();
      };
      const invocation = isAgyStructured
        ? (options?.buildAgy ?? buildAgyInvocation)(schemaPath, prompt, profile.effort)
        : explicitProfile && invocationFactory === buildInvocation
          ? buildProfileInvocation(bot.defaultCli, schemaPath, explicitProfile)
          : invocationFactory(bot.defaultCli, schemaPath, bot.enabled ? bot.id : undefined);
      const plainRetry = !isAgyStructured && bot.defaultCli === 'claude' && profile.mode === 'plain_text' && !!profile.retryOnEmpty;
      const deadline = Date.now() + timeoutMs;
      let output: string;
      try {
        output = await runProcess(
          invocation,
          isAgyStructured ? '' : prompt,
          bot.workspace,
          env,
          timeoutMs,
          combinedSignal,
          news ? observe : undefined,
        );
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'conversationId' in error && typeof error.conversationId === 'string') {
          failedConversationId = error.conversationId;
        }
        throw error;
      }
      rawOutput = output;
      try {
        if (isAgyStructured) {
          const decoded = decodeAgyStructured(output);
          decodedConversationId = decoded.conversationId;
          return decoded.action;
        }
        if (news) return decodeNews(output, goal, receivedAt, searchedAt ?? Date.now());
        if (profile.mode === 'plain_text') {
          const reply = decodeAnnouncement(output);
          if (reply) return reply;
          if (!plainRetry) throw new Error('empty plain text');
        } else if (profile.mode === 'structured_json') {
          return decodeClaudeStructured(output);
        } else {
          return bot.defaultCli === 'claude' ? decodeClaude(output) : decodeCodex(output);
        }
      }
      catch { throw new Error('AI 返回的结果格式无效，请重试或检查 CLI 版本'); }
      // 仅成功但正文为空时重试，沿用原截止时间和取消信号。
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('AI 调用超时');
      const retry = await runProcess(invocation, prompt, bot.workspace, env, remaining, combinedSignal);
      try {
        const reply = decodeAnnouncement(retry);
        if (reply) return reply;
      } catch { /* 与其他 CLI 解码错误统一处理 */ }
      throw new Error('AI 返回的结果格式无效，请重试或检查 CLI 版本');
    } finally {
      if (agyCleanupNeeded) {
        const conversationId = decodedConversationId ?? failedConversationId ?? extractAgyConversationId(rawOutput);
        if (conversationId) {
          await (options?.cleanupAgy ?? cleanupAgyConversation)(conversationId, bot.workspace, env);
        }
      }
      await rm(directory, { recursive: true, force: true });
    }
  };
}
