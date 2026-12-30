import { fileURLToPath } from 'node:url';
import type { CliId } from '../app/config.js';
import { actionJsonSchema, type CliProfile } from '../core/protocol.js';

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
