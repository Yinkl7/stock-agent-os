import { config as loadEnv } from 'dotenv';
import { mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './app/config.js';
import { startTeam } from './app/startup.js';
import { createRunner } from './cli/runner.js';
import { startFeishuBot } from './im/feishu.js';

async function main(): Promise<void> {
  // 源码与编译产物的目录层级不同。入口定位项目根目录后，路径解析不依赖启动目录。
  const root = resolve(dirname(fileURLToPath(import.meta.url)), import.meta.url.endsWith('.ts') ? '..' : '../..');
  loadEnv({ path: resolve(root, '.env'), quiet: true });
  const config = await loadConfig(process.env, root);
  if (process.argv.includes('--check-config')) {
    console.log(`配置有效，已启用 ${config.bots.length} 个机器人，负责人 ${config.teamLeader}。`);
    for (const bot of config.bots) console.log(`- ${bot.id} (${bot.defaultCli}) 工作目录 ${bot.workspace}`);
    console.log('此命令只校验配置，不连接飞书、不调用模型。');
    return;
  }
  const controller = new AbortController();
  let service: { close(): void; shutdown(timeoutMs?: number): Promise<void> } | undefined;
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    controller.abort();
    const pending = service?.shutdown(2_000);
    if (pending) {
      void pending.then(
        () => {
          console.info('[退出] 已停止接收消息、更新进行中卡片并取消 AI 子进程');
        },
        error => {
          console.error('[退出] 停机清理异常:', error instanceof Error ? error.message : '未知错误');
        },
      );
    } else {
      console.info('[退出] 已停止接收消息并取消 AI 子进程');
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    const credentialNames = [
      'OWNER_OPEN_ID',
      ...config.bots.flatMap(bot => [bot.appIdEnv, bot.appSecretEnv, ...(bot.ownerOpenIdEnv ? [bot.ownerOpenIdEnv] : [])]),
    ];
    service = await startTeam(config, startFeishuBot,
      createRunner(config.cliTimeoutMs, credentialNames, controller.signal),
      async workspace => { await mkdir(workspace, { recursive: true }); });
    if (controller.signal.aborted) await service.shutdown(2_000);
    else console.info(`[启动完成] 已连接 ${config.bots.length} 个机器人。按 Ctrl+C 退出。`);
  } catch (error) {
    controller.abort();
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
    throw error;
  }
}

void main().catch(error => {
  console.error(`[启动失败] ${error instanceof Error ? error.message : '未知错误'}`);
  process.exitCode = 1;
});
