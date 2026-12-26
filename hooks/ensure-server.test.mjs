import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

function sparePort() {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// Runs a copy of ensure-server.sh against a stub server, with its own port and
// lock, so a real notifier on port 3099 is never touched.
async function sandbox(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-notify-ensure-'));
  const port = await sparePort();
  const script = path.join(dir, 'hooks', 'ensure-server.sh');
  const pidFile = path.join(dir, 'server.pid');
  fs.mkdirSync(path.join(dir, 'hooks'));
  fs.mkdirSync(path.join(dir, 'server', 'dist'), { recursive: true });
  const source = fs.readFileSync(new URL('./ensure-server.sh', import.meta.url), 'utf8');
  fs.writeFileSync(script, source.replaceAll('3099', String(port)).replaceAll('/tmp/', `${dir}/`), { mode: 0o755 });
  fs.writeFileSync(
    path.join(dir, 'server', 'dist', 'index.js'),
    `require('node:http').createServer((_req, res) => res.end('ok')).listen(${port}, () =>
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)));`
  );
  const ensure = () =>
    new Promise((resolve) => {
      spawn('bash', [script], { env: { ...process.env, CLAUDE_NOTIFY_NODE: process.execPath }, stdio: 'ignore' }).on(
        'exit',
        resolve
      );
    });
  try {
    await run({ ensure, lock: path.join(dir, 'claude-notify-server.lock.d') });
  } finally {
    if (fs.existsSync(pidFile)) process.kill(Number(fs.readFileSync(pidFile, 'utf8')));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a lock left behind by a killed hook does not stop the server from starting', () =>
  sandbox(async ({ ensure, lock }) => {
    fs.mkdirSync(lock);
    const old = new Date(Date.now() - 5 * 60 * 1000);
    fs.utimesSync(lock, old, old);
    assert.equal(await ensure(), 0);
    assert.equal(fs.existsSync(lock), false);
  }));

test('a lock held by a hook that is still starting the server is respected', () =>
  sandbox(async ({ ensure, lock }) => {
    fs.mkdirSync(lock);
    assert.equal(await ensure(), 1);
    assert.equal(fs.existsSync(lock), true);
  }));
