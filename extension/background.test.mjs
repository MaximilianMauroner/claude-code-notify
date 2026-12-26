import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: [new URL('./src/background.ts', import.meta.url).pathname],
  bundle: true,
  format: 'iife',
  write: false,
});

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  sent = [];
  constructor() {
    sockets.push(this);
  }
  send(data) {
    this.sent.push(JSON.parse(data).type);
  }
  close() {
    this.readyState = FakeSocket.CLOSING;
  }
  serverOpens() {
    this.readyState = FakeSocket.OPEN;
    this.onopen();
  }
  finishClose() {
    this.readyState = FakeSocket.CLOSED;
    this.onclose();
  }
}

let sockets;
let listeners;
let alarms;
const settle = () => new Promise((resolve) => setImmediate(resolve));

// Starts the background script the way the browser does when it wakes it.
async function startWorker() {
  sockets = [];
  listeners = {};
  alarms = [];
  const event = (name) => ({ addListener: (listener) => (listeners[name] = listener) });
  globalThis.WebSocket = FakeSocket;
  globalThis.chrome = { runtime: { id: 'test' } };
  globalThis.browser = {
    action: { setBadgeBackgroundColor() {}, setBadgeText() {} },
    alarms: { create: (name, info) => alarms.push({ name, ...info }), onAlarm: event('alarm') },
    notifications: { onClicked: event('clicked') },
    runtime: { id: 'test', onMessage: event('message') },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: event('storage') },
  };
  (0, eval)(bundle.outputFiles[0].text);
  await settle();
}

beforeEach(async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await startWorker();
});

test('an alarm reconnects after the browser has suspended the worker', async () => {
  sockets[0].finishClose();
  assert.equal(alarms.length, 1);
  assert.ok(alarms[0].periodInMinutes <= 1);

  listeners.alarm(alarms[0]);
  await settle();
  assert.equal(sockets.length, 2);

  // The alarm keeps firing while connected and must not open a second socket.
  sockets[1].serverOpens();
  listeners.alarm(alarms[0]);
  await settle();
  assert.equal(sockets.length, 2);
});

test('the old socket closing does not disconnect the one opened by Reconnect', async (t) => {
  sockets[0].serverOpens();
  await listeners.message({ type: 'reconnect' });
  assert.equal(sockets.length, 2);
  sockets[1].serverOpens();
  sockets[0].finishClose();

  assert.equal((await listeners.message({ type: 'getStatus' })).isConnected, true);
  t.mock.timers.tick(20000);
  assert.deepEqual(sockets[1].sent, ['ping']);
});
