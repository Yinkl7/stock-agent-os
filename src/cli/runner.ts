import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotConfig } from '../app/config.js';
import { actionJsonSchema, type AiResult, type CliProfile } from '../core/protocol.js';
import {
  decodeAgyStructured,
  decodeAnnouncement,
  decodeClaude,
  decodeClaudeStructured,
  decodeCodex,
  decodeNews,
  extractAgyConversationId,
  extractCliTelemetry,
  formatCliTelemetryLog,
  type CliTelemetry,
  type CliTelemetryEvent,
} from './decoders.js';
import {
  buildAgyInvocation,
  buildInvocation,
  buildProfileInvocation,
  childEnvironment,
  resolveCliProfile,
  type Invocation,
} from './invocations.js';
import { cleanupAgyConversation, CliProcessError, runProcess } from './process.js';
import { isSearchCall } from './search.js';

export type { CliProfile } from '../core/protocol.js';
export type { CliTelemetry, CliTelemetryEvent, Invocation };
export {
  buildAgyInvocation,
  buildInvocation,
  buildProfileInvocation,
  childEnvironment,
  CliProcessError,
  decodeAgyStructured,
  decodeClaude,
  decodeClaudeStructured,
  decodeCodex,
  decodeNews,
  extractCliTelemetry,
  formatCliTelemetryLog,
  resolveCliProfile,
  runProcess,
};

export interface CreateRunnerOptions {
  buildAgy?: typeof buildAgyInvocation;
  cleanupAgy?: (conversationId: string, cwd: string, env: NodeJS.ProcessEnv) => Promise<void>;
  onTelemetry?: (event: CliTelemetryEvent) => void;
}

function emitTelemetry(
  event: CliTelemetryEvent,
  onTelemetry?: (event: CliTelemetryEvent) => void,
): void {
  if (onTelemetry) {
    try {
      onTelemetry(event);
    } catch {
      // Isolate telemetry hook errors so observability never disrupts task execution.
    }
    return;
  }
  console.info(formatCliTelemetryLog(event));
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
      const cliName = isAgyStructured ? 'agy' : bot.defaultCli;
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

      const emitRunTelemetry = (
        startedAt: number,
        status: CliTelemetryEvent['status'],
        telemetry?: CliTelemetry,
      ) => {
        emitTelemetry({
          cli: cliName,
          botId: bot.id,
          mode: profile.mode,
          wallMs: Date.now() - startedAt,
          status,
          ...(telemetry ? { telemetry } : {}),
        }, options?.onTelemetry);
      };

      const executeProcess = async (runPrompt: string, runTimeoutMs: number, lineObserver?: (line: string) => void) => {
        const startedAt = Date.now();
        try {
          const runOut = await runProcess(invocation, runPrompt, bot.workspace, env, runTimeoutMs, combinedSignal, lineObserver);
          return { output: runOut, startedAt };
        } catch (error) {
          emitRunTelemetry(startedAt, 'error', error instanceof CliProcessError ? error.telemetry : undefined);
          throw error;
        }
      };

      let firstRun: { output: string; startedAt: number };
      try {
        firstRun = await executeProcess(isAgyStructured ? '' : prompt, timeoutMs, news ? observe : undefined);
      } catch (error) {
        if (error instanceof CliProcessError && error.conversationId) {
          failedConversationId = error.conversationId;
        }
        throw error;
      }
      const output = firstRun.output;
      rawOutput = output;
      const firstTelemetry = extractCliTelemetry(output);
      try {
        if (isAgyStructured) {
          const decoded = decodeAgyStructured(output);
          decodedConversationId = decoded.conversationId;
          emitRunTelemetry(firstRun.startedAt, 'ok', firstTelemetry);
          return decoded.action;
        }
        if (news) {
          const result = decodeNews(output, goal, receivedAt, searchedAt ?? Date.now());
          emitRunTelemetry(firstRun.startedAt, 'ok', firstTelemetry);
          return result;
        }
        if (profile.mode === 'plain_text') {
          const reply = decodeAnnouncement(output);
          if (reply) {
            emitRunTelemetry(firstRun.startedAt, 'ok', firstTelemetry);
            return reply;
          }
          if (!plainRetry) throw new Error('empty plain text');
          emitRunTelemetry(firstRun.startedAt, 'empty_retry', firstTelemetry);
        } else if (profile.mode === 'structured_json') {
          const result = decodeClaudeStructured(output);
          emitRunTelemetry(firstRun.startedAt, 'ok', firstTelemetry);
          return result;
        } else {
          const result = bot.defaultCli === 'claude' ? decodeClaude(output) : decodeCodex(output);
          emitRunTelemetry(firstRun.startedAt, 'ok', firstTelemetry);
          return result;
        }
      } catch {
        emitRunTelemetry(firstRun.startedAt, 'decode_error', firstTelemetry);
        throw new Error('AI 返回的结果格式无效，请重试或检查 CLI 版本');
      }
      // 仅成功但正文为空时重试，沿用原截止时间和取消信号。
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('AI 调用超时');
      const retryRun = await executeProcess(prompt, remaining);
      const retryTelemetry = extractCliTelemetry(retryRun.output);
      try {
        const reply = decodeAnnouncement(retryRun.output);
        if (reply) {
          emitRunTelemetry(retryRun.startedAt, 'ok', retryTelemetry);
          return reply;
        }
      } catch { /* 与其他 CLI 解码错误统一处理 */ }
      emitRunTelemetry(retryRun.startedAt, 'decode_error', retryTelemetry);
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
