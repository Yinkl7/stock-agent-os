import { z } from 'zod';

/**
 * Strip optional Markdown code fences or surrounding prose to locate the JSON object payload.
 */
export function extractJsonText(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenced?.[1]) return fenced[1].trim();
  if (trimmed.startsWith('{')) return trimmed;
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1).trim();
  return trimmed;
}

export function isAiFormatError(error: unknown): boolean {
  if (error instanceof z.ZodError || error instanceof SyntaxError) return true;
  if (error instanceof Error) {
    return /格式无效|JSON|structured_output/i.test(error.message);
  }
  return false;
}

export function describeAiError(
  error: unknown,
  timedOut: boolean,
  timeoutLabel = 'AI 研判超时',
): string {
  if (timedOut) return timeoutLabel;
  if (error instanceof Error) {
    if (error.message === 'AI 调用超时') return 'AI 调用超时';
    if (isAiFormatError(error)) return 'AI 输出格式异常';
    if (/login|auth|登录/i.test(error.message)) return 'CLI 登录状态异常';
  }
  return 'AI 服务暂不可用';
}

export function formatAiDiagnostic(error: unknown): string {
  if (error instanceof z.ZodError) {
    return 'zod:' + error.issues.slice(0, 3).map(issue => `${issue.path.join('.') || 'root'}:${issue.code}`).join(',');
  }
  if (error instanceof SyntaxError) return 'json_syntax';
  if (error instanceof Error) {
    if (error.message === 'AI 调用超时') return 'timeout';
    if (error.message.includes('格式无效')) return 'runner_invalid';
    if (error.message.startsWith('AI CLI 异常退出')) return 'cli_exit';
    return error.name || 'error';
  }
  return 'unknown';
}
