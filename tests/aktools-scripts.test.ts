import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, access, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { test } from 'node:test';

const runFile = promisify(execFile);
const root = process.cwd();
const startScript = join(root, 'scripts/aktools/start.sh');
const healthScript = join(root, 'scripts/aktools/health.sh');
const stopScript = join(root, 'scripts/aktools/stop.sh');

async function setup(mode = 'ok') {
  const directory = await mkdtemp(join(tmpdir(), 'aktools-script-'));
  const server = join(directory, 'fake-server.mjs');
  const python = join(directory, 'fake-python');
  const argsFile = join(directory, 'args.txt');
  await writeFile(server, `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_ARGS_FILE, args.join(' ') + '\\n');
if (process.env.FAKE_WRITE_LOG) {
  appendFileSync(join(process.env.AKTOOLS_LOG_DIR ?? '.', 'aktools_log.log'), 'request');
  console.log('server started');
}
const port = Number(args[args.indexOf('--port') + 1]);
const host = args[args.indexOf('--host') + 1];
const server = createServer((request, response) => {
  if (request.url?.startsWith('/api/interfaces?q=stock_zh_a_hist_em')) {
    response.setHeader('content-type', 'application/json');
    response.end(process.env.FAKE_HEALTH_MODE === 'fail' ? JSON.stringify({ interfaces: [] }) : JSON.stringify({ interfaces: ['stock_zh_a_hist_em'] }));
    return;
  }
  response.statusCode = 404;
  response.end();
});
server.listen(port, host);
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`, 'utf8');
  await writeFile(python, `#!/bin/sh
if [ "$1" = "-c" ]; then exit 0; fi
if [ "$1" = "-m" ]; then
  shift 2
  exec "$FAKE_NODE" "$FAKE_SERVER" "$@"
fi
exit 2
`, { mode: 0o755 });
  const lease = createServer();
  lease.listen(0, '127.0.0.1');
  await once(lease, 'listening');
  const address = lease.address();
  assert.ok(address && typeof address === 'object');
  lease.close();
  await once(lease, 'close');
  const env = {
    ...process.env,
    AKTOOLS_PYTHON: python,
    AKTOOLS_MODULE: 'aktools',
    AKTOOLS_PORT: String(address.port),
    AKTOOLS_RUNTIME_DIR: directory,
    AKTOOLS_LOG_FILE: join(directory, 'aktools.log'),
    AKTOOLS_PID_FILE: join(directory, 'aktools.pid'),
    AKTOOLS_HEALTH_ATTEMPTS: '20',
    AKTOOLS_HEALTH_INTERVAL_MS: '20',
    FAKE_NODE: process.execPath,
    FAKE_SERVER: server,
    FAKE_ARGS_FILE: argsFile,
    FAKE_HEALTH_MODE: mode,
  };
  return { directory, argsFile, env };
}

test('starts AKTools on loopback, waits for the interface health check, and records pid/log paths', async () => {
  const fixture = await setup();
  try {
    const result = await runFile('bash', [startScript], { cwd: root, env: fixture.env });
    assert.match(result.stdout, /AKTools 已启动/);
    const args = await readFile(fixture.argsFile, 'utf8');
    assert.match(args, /--host 127\.0\.0\.1/);
    assert.ok(args.includes('--port ' + fixture.env.AKTOOLS_PORT));
    await access(join(fixture.directory, 'aktools.pid'));
    await access(join(fixture.directory, 'aktools.log'));
    const health = await runFile('bash', [healthScript], { cwd: root, env: fixture.env });
    assert.match(health.stdout, /AKTools 健康检查通过/);
  } finally {
    await runFile('bash', [stopScript], { cwd: root, env: fixture.env }).catch(() => undefined);
  }
});

test('default service and rotating logs share log/ without changing PID paths', async () => {
  const { directory, env: base } = await setup();
  const env: NodeJS.ProcessEnv = { ...base, FAKE_WRITE_LOG: '1' };
  delete env.AKTOOLS_LOG_FILE;
  delete env.AKTOOLS_LOG_DIR;
  try {
    await runFile('bash', [startScript], { cwd: directory, env });
    await access(join(directory, 'aktools.pid'));
    assert.match(await readFile(join(directory, 'log', 'aktools.log'), 'utf8'), /server started/);
    assert.equal(await readFile(join(directory, 'log', 'aktools_log.log'), 'utf8'), 'request');
    await assert.rejects(access(join(directory, 'aktools_log.log')), { code: 'ENOENT' });
  } finally {
    await runFile('bash', [stopScript], { cwd: directory, env });
    await rm(directory, { recursive: true, force: true });
  }
});

test('returns nonzero and removes pid when the interface health check never succeeds', async () => {
  const fixture = await setup('fail');
  await assert.rejects(runFile('bash', [startScript], { cwd: root, env: fixture.env }), /健康检查失败/);
  await assert.rejects(access(join(fixture.directory, 'aktools.pid')));
});

test('stop terminates only the recorded service and leaves an unrelated process alive', async () => {
  const fixture = await setup();
  const unrelatedProcess = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const unrelatedPid = unrelatedProcess.pid!;
  unrelatedProcess.unref();
  try {
    await runFile('bash', [startScript], { cwd: root, env: fixture.env });
    const stopped = await runFile('bash', [stopScript], { cwd: root, env: fixture.env });
    assert.match(stopped.stdout, /AKTools 已停止/);
    await assert.rejects(access(join(fixture.directory, 'aktools.pid')));
    await runFile('kill', ['-0', String(unrelatedPid)]);
    await assert.rejects(runFile('bash', [healthScript], { cwd: root, env: fixture.env }), /健康检查失败/);
  } finally {
    await runFile('kill', ['-TERM', String(unrelatedPid)]).catch(() => undefined);
    await runFile('bash', [stopScript], { cwd: root, env: fixture.env }).catch(() => undefined);
  }
});

test('a stale PID pointing at another program cannot terminate it', async () => {
  const { env } = await setup();
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    await writeFile(env.AKTOOLS_PID_FILE, String(child.pid));
    await runFile('bash', [stopScript], { env });
    assert.equal(child.signalCode, null);
    process.kill(child.pid!, 0);
    await assert.rejects(access(env.AKTOOLS_PID_FILE));
  } finally {
    child.kill();
  }
});

test('the recorded PID owns the real AKTools HTTP listener and stop releases it', {
  skip: !process.env.AKTOOLS_TEST_PYTHON,
}, async () => {
  const fixture = await setup();
  const env = { ...fixture.env, AKTOOLS_PYTHON: process.env.AKTOOLS_TEST_PYTHON!, AKTOOLS_HEALTH_ATTEMPTS: '300',
    AKTOOLS_LOG_DIR: fixture.directory };
  const listener = async () => (await runFile('lsof', ['-nP', '-t', '-iTCP:' + env.AKTOOLS_PORT, '-sTCP:LISTEN'])).stdout.trim();
  let owner: string | undefined;
  try {
    await runFile('bash', [startScript], { env });
    owner = await listener();
    const pid = (await readFile(env.AKTOOLS_PID_FILE, 'utf8')).trim();
    assert.equal(pid, owner);
    await runFile('bash', [stopScript], { env });
    await assert.rejects(listener(), { code: 1 });
  } finally {
    await runFile('bash', [stopScript], { env }).catch(() => undefined);
    if (owner && owner === await listener().catch(() => '')) {
      const { stdout } = await runFile('ps', ['-p', owner, '-o', 'command=']);
      if (stdout.includes('uvicorn aktools.main:app --host 127.0.0.1 --port ' + env.AKTOOLS_PORT)) process.kill(Number(owner));
    }
  }
});
