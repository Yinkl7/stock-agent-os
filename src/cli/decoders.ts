import { z } from 'zod';
import { collectEvidence } from './search.js';
import { localRequest, renderNews, verifyNews } from '../core/news.js';
import { parseAction, type Action, type AiResult } from '../core/protocol.js';

export interface CliTelemetry {
  durationMs?: number;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  numTurns?: number;
}

export interface CliTelemetryEvent {
  cli: string;
  botId: string;
  mode: string;
  wallMs: number;
  status: 'ok' | 'error' | 'decode_error' | 'empty_retry';
  telemetry?: CliTelemetry;
}

const MAX_TELEMETRY_TAIL_LINES = 50;

function sanitizeLogToken(value: string): string {
  const normalized = value.trim().replace(/\s+/g, '_');
  return normalized || 'unknown';
}

function finiteNonNegative(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractTelemetryFromRecord(record: Record<string, unknown>): CliTelemetry | undefined {
  const durationSeconds = finiteNonNegative(record.duration_seconds);
  const durationMs = finiteNonNegative(record.duration_ms)
    ?? (durationSeconds !== undefined ? Math.round(durationSeconds * 1000) : undefined);
  const costUsd = finiteNonNegative(record.total_cost_usd ?? record.cost_usd);
  const numTurns = finiteNonNegative(record.num_turns);

  const usageRaw = isPlainRecord(record.usage)
    ? record.usage
    : isPlainRecord(record.token_usage) ? record.token_usage : undefined;
  const inputTokens = usageRaw ? finiteNonNegative(usageRaw.input_tokens ?? usageRaw.prompt_tokens) : undefined;
  const outputTokens = usageRaw ? finiteNonNegative(usageRaw.output_tokens ?? usageRaw.completion_tokens) : undefined;
  const cacheReadTokens = usageRaw
    ? finiteNonNegative(usageRaw.cache_read_input_tokens ?? usageRaw.cached_input_tokens ?? usageRaw.cache_read_tokens)
    : undefined;
  const cacheCreationTokens = usageRaw ? finiteNonNegative(usageRaw.cache_creation_input_tokens) : undefined;

  const telemetry: CliTelemetry = {
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    ...(numTurns !== undefined ? { numTurns } : {}),
  };
  return Object.keys(telemetry).length > 0 ? telemetry : undefined;
}

export function extractCliTelemetry(output: string): CliTelemetry | undefined {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  const lines = trimmed.split('\n');
  let lastNonEmpty: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const candidate = lines[i]!.trim();
    if (candidate) {
      lastNonEmpty = candidate;
      break;
    }
  }
  const looksLikeNdjson = lines.length > 1 && lastNonEmpty?.startsWith('{') && lastNonEmpty.endsWith('}');
  if (!looksLikeNdjson) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainRecord(parsed)) {
        return extractTelemetryFromRecord(parsed);
      }
    } catch {
      // Fall back to bounded NDJSON tail scanning.
    }
  }
  let scannedNonEmpty = 0;
  for (let i = lines.length - 1; i >= 0 && scannedNonEmpty < MAX_TELEMETRY_TAIL_LINES; i--) {
    const line = lines[i]!.trim();
    if (!line) continue;
    scannedNonEmpty++;
    if (!line.startsWith('{')) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isPlainRecord(parsed)) continue;
      const telemetry = extractTelemetryFromRecord(parsed);
      if (telemetry) return telemetry;
    } catch {
      // Skip non-JSON lines while scanning NDJSON tail.
    }
  }
  return undefined;
}

export function formatCliTelemetryLog(event: CliTelemetryEvent): string {
  const parts = [
    `[CLI] bot=${sanitizeLogToken(event.botId)}`,
    `cli=${sanitizeLogToken(event.cli)}`,
    `mode=${sanitizeLogToken(event.mode)}`,
    `status=${event.status}`,
    `wall_ms=${Math.max(0, Math.round(event.wallMs))}`,
  ];
  const t = event.telemetry;
  if (t) {
    if (t.durationMs !== undefined) parts.push(`duration_ms=${Math.round(t.durationMs)}`);
    if (t.numTurns !== undefined) parts.push(`turns=${Math.round(t.numTurns)}`);
    if (t.inputTokens !== undefined) parts.push(`in_tokens=${Math.round(t.inputTokens)}`);
    if (t.outputTokens !== undefined) parts.push(`out_tokens=${Math.round(t.outputTokens)}`);
    if (t.cacheReadTokens !== undefined) parts.push(`cache_read=${Math.round(t.cacheReadTokens)}`);
    if (t.cacheCreationTokens !== undefined) parts.push(`cache_write=${Math.round(t.cacheCreationTokens)}`);
    if (t.costUsd !== undefined) parts.push(`cost_usd=${t.costUsd.toFixed(6)}`);
  }
  return parts.join(' ');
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

export function extractAgyConversationId(output: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(output);
    if (typeof parsed === 'object' && parsed !== null && 'conversation_id' in parsed && typeof parsed.conversation_id === 'string') {
      return /^[a-f0-9-]{8,64}$/i.test(parsed.conversation_id) ? parsed.conversation_id : undefined;
    }
  } catch { /* 忽略非 JSON 输出 */ }
  return undefined;
}

export function decodeAnnouncement(output: string): Action | undefined {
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

export function classifyStderr(stderr: string): string {
  if (/unknown (?:option|argument)|invalid (?:option|argument)|unrecognized option|unknown flag/i.test(stderr)) return 'invalid_arguments';
  if (/unauthori[sz]ed|authentication|not logged in|login required|invalid api key/i.test(stderr)) return 'authentication';
  if (/rate.?limit|too many requests|\b429\b|overloaded/i.test(stderr)) return 'rate_limit';
  if (/network|fetch failed|connection|timed? ?out|ECONN[A-Z]+/i.test(stderr)) return 'network';
  if (/permission denied|\bforbidden\b|\bEACCES\b/i.test(stderr)) return 'permission';
  return stderr.trim() ? 'other' : 'empty';
}

export function classifyOutput(output: string): { category: string; subtype: string; detail: string } {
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
