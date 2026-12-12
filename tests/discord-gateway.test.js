import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiscordGateway, GATEWAY_URL, INTENTS } from '../discord-gateway.js';
import { parseCommand } from '../discord-commands.js';

const TOKEN = 'FAKEFAKEFAKEFAKEFAKEFAKE.FAKE01.FAKEFAKEFAKEFAKEFAKEFAKEFAKE_test'; // Not a real token.
function harness({ token = TOKEN } = {}) {
  const sockets = [], intervals = [], timeouts = [], messages = [], statuses = [];
  class FakeSocket {
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close(code) { this.readyState = 3; this.closedWith = code; }
    receive(payload) { this.onmessage({ data: JSON.stringify(payload) }); }
    drop(code = 1006) { this.readyState = 3; this.onclose({ code }); }
  }
  const timers = {
    setInterval: (fn, ms) => { intervals.push({ fn, ms, on: true }); return intervals.length; },
    clearInterval: id => { if (intervals[id - 1]) intervals[id - 1].on = false; },
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms, on: true }); return timeouts.length; },
    clearTimeout: id => { if (timeouts[id - 1]) timeouts[id - 1].on = false; }
  };
  let current = token;
  const gateway = createDiscordGateway({ probe: async () => true, getToken: async () => current, onMessage: m => messages.push(m), onStatus: s => statuses.push(s), WebSocketImpl: FakeSocket, timers });
  return { gateway, sockets, intervals, timeouts, messages, statuses, setToken: t => { current = t; } };
}

test('connects, identifies as online, and keeps the worker alive with ≤20 s heartbeats', async () => {
  const h = harness();
  assert.equal(await h.gateway.ensure(), true);
  const ws = h.sockets[0];
  assert.equal(ws.url, GATEWAY_URL);
  ws.receive({ op: 10, d: { heartbeat_interval: 41250 } });
  const identify = ws.sent.find(p => p.op === 2);
  assert.equal(identify.d.token, TOKEN);
  assert.equal(identify.d.intents, INTENTS);
  assert.equal(identify.d.presence.status, 'online');
  assert.equal(h.intervals[0].ms, 20000);
  ws.receive({ op: 0, s: 1, t: 'READY', d: {} });
  assert.deepEqual(h.statuses.at(-1), { online: true, error: '' });
  h.intervals[0].fn();
  assert.deepEqual(ws.sent.at(-1), { op: 1, d: 1 });
  ws.receive({ op: 11 });
  ws.receive({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: { content: '!help', author: { bot: false } } });
  assert.equal(h.messages[0].content, '!help');
  assert.equal(await h.gateway.ensure(), true);
  assert.equal(h.sockets.length, 1, 'ensure() does not open a second connection');
});

test('reconnects after a drop or a missed heartbeat ACK, but not with a bad token', async () => {
  const h = harness();
  await h.gateway.ensure();
  h.sockets[0].receive({ op: 10, d: { heartbeat_interval: 41250 } });
  h.sockets[0].drop(1006);
  assert.equal(h.timeouts.filter(t => t.on).length, 1);
  h.timeouts[0].fn(); await new Promise(r => setImmediate(r));
  assert.equal(h.sockets.length, 2);
  const ws = h.sockets[1];
  ws.receive({ op: 10, d: { heartbeat_interval: 41250 } });
  const beat = h.intervals.at(-1);
  ws.receive({ op: 0, s: 1, t: 'READY', d: {} });
  assert.equal(h.statuses.at(-1).online, true);
  beat.fn(); beat.fn(); // second tick without ACK
  assert.equal(ws.closedWith, 4000);
  assert.deepEqual(h.statuses.at(-1), { online: false, error: '' }, 'no longer shown as online');
  assert.equal(h.gateway.online, false);
  const bad = harness();
  await bad.gateway.ensure();
  bad.sockets[0].drop(4004);
  assert.equal(bad.timeouts.length, 0, 'authentication failure is not retried');
  assert.match(bad.statuses.at(-1).error, /トークン/);
  assert.equal(await bad.gateway.ensure(), false);
  bad.setToken(TOKEN.replace('FAKE01', 'FAKE02'));
  assert.equal(await bad.gateway.ensure(), true, 'a new token tries again');
});

test('no token: nothing connects', async () => {
  const h = harness({ token: '' });
  assert.equal(await h.gateway.ensure(), false);
  assert.equal(h.sockets.length, 0);
});

test('"!" prefixed commands from the earlier bot work', () => {
  assert.deepEqual(parseCommand('!help'), { type: 'help' });
  assert.deepEqual(parseCommand('！ 通知設定'), { type: 'courses' });
  assert.deepEqual(parseCommand('!外す 3'), { type: 'exclude', numbers: [3], all: false });
  assert.deepEqual(parseCommand('!課題'), { type: 'pending' });
});

test('default timers work where calling them as methods throws (Chrome: Illegal invocation)', async () => {
  const saved = { setInterval: globalThis.setInterval, setTimeout: globalThis.setTimeout };
  const strict = real => function (...args) { if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation'); return real(...args); };
  globalThis.setInterval = strict(saved.setInterval); globalThis.setTimeout = strict(saved.setTimeout);
  const sockets = [];
  class FakeSocket { constructor() { this.readyState = 1; this.sent = []; sockets.push(this); } send(d) { this.sent.push(JSON.parse(d)); } close() { this.readyState = 3; } }
  try {
    const gateway = createDiscordGateway({ probe: async () => true, getToken: async () => TOKEN, onMessage: () => {}, WebSocketImpl: FakeSocket });
    await gateway.ensure();
    assert.doesNotThrow(() => sockets[0].onmessage({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 } }) }));
    assert.equal(sockets[0].sent.find(p => p.op === 2)?.d.presence.status, 'online', 'IDENTIFY is sent after HELLO');
    gateway.close();
  } finally { Object.assign(globalThis, saved); }
});

test('simultaneous ensure() calls open one connection', async () => {
  const h = harness();
  await Promise.all([h.gateway.ensure(), h.gateway.ensure(), h.gateway.ensure()]);
  assert.equal(h.sockets.length, 1);
});

test('a missing Message Content Intent is explained and retried after 10 minutes, with the same token', async () => {
  let clock = 0;
  const sockets = [], statuses = [];
  class FakeSocket { constructor() { this.readyState = 1; sockets.push(this); } send() {} close() { this.readyState = 3; } }
  const timers = { setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {} };
  const gateway = createDiscordGateway({ probe: async () => true, getToken: async () => TOKEN, onMessage() {}, onStatus: s => statuses.push(s), WebSocketImpl: FakeSocket, timers, now: () => clock });
  await gateway.ensure();
  sockets[0].readyState = 3; sockets[0].onclose({ code: 4014 });
  assert.match(statuses.at(-1).error, /Message Content Intent/);
  clock += 5 * 60000;
  assert.equal(await gateway.ensure(), false, 'not hammering Discord');
  clock += 6 * 60000;
  assert.equal(await gateway.ensure(), true, 'tries again once the user had time to fix it');
  assert.equal(sockets.length, 2);
});

test('online only after READY, and not after the socket closes', async () => {
  const sockets = [];
  class FakeSocket { constructor() { this.readyState = 1; sockets.push(this); } send() {} close() { this.readyState = 3; } }
  const timers = { setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {} };
  const gateway = createDiscordGateway({ probe: async () => true, getToken: async () => TOKEN, onMessage() {}, WebSocketImpl: FakeSocket, timers });
  await gateway.ensure();
  assert.equal(gateway.online, false);
  sockets[0].onmessage({ data: JSON.stringify({ op: 0, s: 1, t: 'READY', d: {} }) });
  assert.equal(gateway.online, true);
  sockets[0].readyState = 3; sockets[0].onclose({ code: 1006 });
  assert.equal(gateway.online, false);
});

test('does not try to connect while offline, and connects once back online', async () => {
  let online = false;
  const sockets = [];
  class FakeSocket { constructor(url) { this.url = url; this.readyState = 0; sockets.push(this); } send() {} close() { this.readyState = 3; } }
  const timers = { setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {} };
  const gateway = createDiscordGateway({ probe: async () => true, getToken: async () => TOKEN, onMessage() {}, WebSocketImpl: FakeSocket, timers, isOnline: () => online });
  assert.equal(await gateway.ensure(), false);
  assert.equal(sockets.length, 0);
  online = true;
  assert.equal(await gateway.ensure(), true);
  assert.equal(sockets.length, 1);
});

import { probeGateway, GATEWAY_PROBE_URL } from '../discord-gateway.js';
test('just after sleep the gateway host is probed first, and no WebSocket is opened until it answers', async () => {
  let reachable = false;
  const sockets = [];
  class FakeSocket { constructor() { this.readyState = 0; sockets.push(this); } send() {} close() { this.readyState = 3; } }
  const timers = { setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {} };
  const gateway = createDiscordGateway({ getToken: async () => TOKEN, onMessage() {}, WebSocketImpl: FakeSocket, timers, probe: async () => reachable });
  assert.equal(await gateway.ensure(), false);
  assert.equal(await gateway.ensure(), false);
  assert.equal(sockets.length, 0, 'no WebSocket while DNS is not ready');
  reachable = true;
  assert.equal(await gateway.ensure(), true);
  assert.equal(sockets.length, 1);
});

test('the probe is a plain no-cors request and turns network errors into false', async () => {
  const calls = [];
  assert.equal(await probeGateway(async (url, o) => { calls.push([url, o.mode]); return { type: 'opaque' }; }), true);
  assert.deepEqual(calls, [[GATEWAY_PROBE_URL, 'no-cors']]);
  assert.equal(await probeGateway(async () => { throw new TypeError('Failed to fetch'); }), false);
});

import { PROBE_GIVE_UP } from '../discord-gateway.js';
test('a probe that never succeeds does not keep the bot offline forever', async () => {
  const sockets = [];
  class FakeSocket { constructor() { this.readyState = 0; sockets.push(this); } send() {} close() { this.readyState = 3; } }
  const timers = { setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {} };
  const gateway = createDiscordGateway({ getToken: async () => TOKEN, onMessage() {}, WebSocketImpl: FakeSocket, timers, probe: async () => false });
  for (let i = 0; i < PROBE_GIVE_UP; i++) assert.equal(await gateway.ensure(), false);
  assert.equal(sockets.length, 0);
  assert.equal(await gateway.ensure(), true, 'after 5 minutes it connects without the probe');
  assert.equal(sockets.length, 1);
});
