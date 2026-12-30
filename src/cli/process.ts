import { spawn } from 'node:child_process';
import { classifyOutput, classifyStderr, extractAgyConversationId, extractCliTelemetry, type CliTelemetry } from './decoders.js';
import type { Invocation } from './invocations.js';

export class CliProcessError extends Error {
  readonly conversationId?: string;
  readonly telemetry?: CliTelemetry;

  constructor(message: string, meta?: { conversationId?: string; telemetry?: CliTelemetry }) {
    super(message);
    this.name = 'CliProcessError';
    this.conversationId = meta?.conversationId;
    this.telemetry = meta?.telemetry;
  }
}

export function runProcess(
  invocation: Invocation,
  input: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal,
  onLine?: (line: string) => void,
): Promise<string> {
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
        const telemetry = extractCliTelemetry(output);
        reject(new CliProcessError(
          `AI CLI 异常退出，退出码 ${code} stderr_category=${classifyStderr(stderr)} output_category=${diagnostic.category} output_subtype=${diagnostic.subtype} output_detail=${diagnostic.detail}`,
          { conversationId, telemetry },
        ));
      } else resolve(output);
    });
    child.stdin.end(input);
  });
}

export async function cleanupAgyConversation(conversationId: string, cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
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
