import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { WebSocket } from 'ws';

// Runs a copy of the server on a spare port with its own PID file, so a real
// notifier on port 3099 is never touched.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-notify-server-'));
let port;
let child;

function sparePort() {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });
}

function request(options, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, ...options }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// Resolves with the socket and its first message, or with the refused status.
function openSocket(headers) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
    socket.on('message', (data) => resolve({ socket, first: JSON.parse(data) }));
    socket.on('unexpected-response', (_req, res) => {
      res.resume();
      resolve({ refused: res.statusCode });
    });
    socket.on('error', reject);
  });
}

const alert = JSON.stringify({ type: 'stop', message: 'hello' });
const json = { 'Content-Type': 'application/json' };

before(async () => {
  port = await sparePort();
  const source = fs
    .readFileSync(new URL('./src/index.ts', import.meta.url), 'utf8')
    .replaceAll('3099', String(port))
    .replaceAll('/tmp/', `${dir}/`);
  fs.writeFileSync(path.join(dir, 'index.mts'), source);
  fs.mkdirSync(path.join(dir, 'node_modules'));
  const ws = path.dirname(createRequire(import.meta.url).resolve('ws/package.json'));
  fs.symlinkSync(ws, path.join(dir, 'node_modules', 'ws'));
  child = spawn(process.execPath, [path.join(dir, 'index.mts')], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => String(chunk).includes('HTTP endpoint') && resolve());
    child.on('exit', (code) => reject(new Error(`server exited with ${code}`)));
  });
});

after(() => {
  child.kill();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('listens on loopback only', async (t) => {
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .find((address) => address.family === 'IPv4' && !address.internal);
  if (!lan) return t.skip('no non-loopback address');
  await assert.rejects(request({ host: lan.address, path: '/health' }), { code: 'ECONNREFUSED' });
});

test('refuses WebSocket clients that are not a browser extension', async () => {
  for (const headers of [
    { Origin: 'https://evil.example' },
    { Origin: 'http://localhost:8080' },
    { Origin: 'null' },
    { Origin: 'https://evil.example/chrome-extension://abc' },
    {},
    { Origin: 'chrome-extension://abc', Host: `evil.example:${port}` },
  ]) {
    const result = await openSocket(headers);
    result.socket?.close();
    assert.equal(result.refused, 403, JSON.stringify(headers));
  }
});

test('refuses HTTP requests made by a web page', async () => {
  const cases = [
    { Origin: 'https://evil.example' },
    { Origin: `http://localhost:${port}` },
    { Origin: 'null' },
    { Host: `evil.example:${port}` },
  ];
  for (const headers of cases) {
    const posted = await request({ method: 'POST', path: '/notify', headers }, alert);
    assert.equal(posted.status, 403, JSON.stringify(headers));
    assert.equal(posted.headers['access-control-allow-origin'], undefined);
    assert.equal((await request({ path: '/health', headers })).status, 403, JSON.stringify(headers));
  }
});

test('delivers a hook alert to the Chrome and Firefox extension', async () => {
  for (const origin of ['chrome-extension://abcdefghijklmnop', 'moz-extension://0b0f-11']) {
    const { socket, first } = await openSocket({ Origin: origin, Host: `localhost:${port}` });
    assert.equal(first.type, 'connected');
    const received = new Promise((resolve) => socket.once('message', (data) => resolve(JSON.parse(data))));
    const posted = await request({ method: 'POST', path: '/notify', headers: json }, alert);
    assert.equal(posted.status, 200);
    assert.equal((await received).message, 'hello');
    socket.close();
  }
});

test('the installer replaces its own running server and nothing else', async () => {
  // install.sh with its own HOME, port and PID file, and no network access.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-notify-install-'));
  const install = path.join(home, '.claude', 'claude-code-notify');
  const bin = path.join(home, 'bin');
  const repo = new URL('../', import.meta.url).pathname;
  const installPort = String(await sparePort());
  const isolate = (from, to) => {
    const text = fs.readFileSync(from, 'utf8').replaceAll('3099', installPort).replaceAll('/tmp/', `${home}/`);
    fs.writeFileSync(to, text, { mode: 0o755 });
  };
  fs.mkdirSync(path.join(install, 'server', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(install, 'hooks'));
  fs.mkdirSync(bin);
  for (const name of ['git', 'npm']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n', { mode: 0o755 });
  isolate(path.join(repo, 'install.sh'), path.join(home, 'install.sh'));
  for (const name of ['ensure-server.sh', 'notify.sh', 'claude-settings.mjs']) {
    isolate(path.join(repo, 'hooks', name), path.join(install, 'hooks', name));
  }
  const fakeServer = `
    const http = require('node:http');
    require('node:fs').writeFileSync('${home}/claude-notify-server.pid', String(process.pid));
    http.createServer((_req, res) => res.end(String(process.pid))).listen(${installPort}, '127.0.0.1');
  `;
  fs.writeFileSync(path.join(install, 'server', 'dist', 'index.js'), fakeServer);

  const pidFile = `${home}/claude-notify-server.pid`;
  const runInstaller = async () => {
    const installer = spawn('bash', [path.join(home, 'install.sh')], {
      env: { HOME: home, PATH: `${bin}:${process.env.PATH}` },
      stdio: 'ignore',
    });
    assert.equal(await new Promise((resolve) => installer.on('exit', resolve)), 0);
    return Number((await request({ port: installPort, path: '/health' })).text);
  };

  // Another app with the same entry point got the PID of a crashed server.
  const other = path.join(home, 'other');
  fs.mkdirSync(path.join(other, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(other, 'dist', 'index.js'), 'setInterval(() => {}, 1000)');
  const unrelated = spawn(process.execPath, ['dist/index.js'], { cwd: other, stdio: 'ignore' });
  // Something else working on the file inside the installation.
  const reader = spawn('tail', ['-f', process.execPath, 'dist/index.js'], { cwd: path.join(install, 'server'), stdio: 'ignore' });
  let running;
  try {
    fs.writeFileSync(pidFile, String(unrelated.pid));
    const firstRun = (running = await runInstaller());
    assert.equal(unrelated.signalCode, null);
    process.kill(firstRun);

    fs.writeFileSync(pidFile, String(reader.pid));
    const first = (running = await runInstaller());
    assert.equal(reader.signalCode, null);

    const second = (running = await runInstaller());
    assert.notEqual(second, first);
    assert.throws(() => process.kill(first, 0), { code: 'ESRCH' });
  } finally {
    unrelated.kill();
    reader.kill();
    if (running) process.kill(running);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
