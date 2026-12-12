import test from 'node:test';
import assert from 'node:assert/strict';

// A small fake of the Chrome APIs the service worker uses.
const listeners = name => ({ list: [], addListener(fn) { this.list.push(fn); }, removeListener(fn) { this.list = this.list.filter(f => f !== fn); } });
const store = {}, alarms = {}, opened = [];
globalThis.chrome = {
  storage: { local: { get: async keys => Object.fromEntries([keys].flat().filter(k => k in store).map(k => [k, structuredClone(store[k])])), set: async v => Object.assign(store, structuredClone(v)) }, onChanged: listeners() },
  alarms: { get: async name => alarms[name], create: async (name, info) => { alarms[name] = { name, ...info, ...(info.when ? { scheduledTime: info.when } : {}) }; }, onAlarm: listeners() },
  permissions: { contains: async () => false },
  runtime: { id: 'ext', getManifest: () => ({ version: '0.2.1' }), getURL: path => 'chrome-extension://ext/' + path, onMessage: listeners(), onInstalled: listeners(), onStartup: listeners(), openOptionsPage: async () => { opened.push(true); } },
  tabs: { create: async () => ({}), remove: async () => {}, onUpdated: listeners(), onRemoved: listeners() },
  windows: { getAll: async () => [], create: async () => ({}), remove: async () => {} },
  action: { onClicked: listeners() }
};
globalThis.fetch = async url => { throw Error('unexpected network request: ' + url); };

test('service worker wiring', async () => {
  await import('../background.js');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(alarms['webclass-assignment-check'].periodInMinutes, 30);
  const first = alarms['webclass-assignment-check'].when;
  assert.equal(first % (30 * 60e3), 0, 'the regular check is on :00 or :30');
  assert.ok(first > Date.now() && first - Date.now() <= 30 * 60e3);
  assert.equal(alarms['webclass-assignment-check-soon'].delayInMinutes, 1, 'and one check runs soon');
  assert.equal(alarms['webclass-discord-commands'].periodInMinutes, 0.5);
  assert.equal(alarms['webclass-update-check'].periodInMinutes, 360);
  chrome.runtime.onInstalled.list[0]({ reason: 'install' });
  chrome.action.onClicked.list[0]();
  assert.equal(opened.length, 2, 'install and the toolbar button open the settings');
  // Without a webhook nothing is fetched, and the options page gets an answer.
  const reply = await new Promise(resolve => {
    const kept = chrome.runtime.onMessage.list[0]({ type: 'notify-check' }, { id: 'ext', url: 'chrome-extension://ext/options.html' }, resolve);
    assert.equal(kept, true);
  });
  assert.equal(reply.ok, false); assert.match(reply.error, /Webhook/);
  // Messages from elsewhere are ignored.
  assert.equal(chrome.runtime.onMessage.list[0]({ type: 'notify-check' }, { id: 'ext', url: 'https://evil.example/' }, () => {}), undefined);
  // Alarms run without throwing when nothing is configured.
  for (const fn of chrome.alarms.onAlarm.list) { fn({ name: 'webclass-assignment-check' }); fn({ name: 'webclass-discord-commands' }); fn({ name: 'webclass-update-check' }); }
  await new Promise(r => setTimeout(r, 10));
});

test('Chrome starting again schedules a check soon and keeps the :00/:30 grid', async () => {
  await import('../background.js');
  delete alarms['webclass-assignment-check']; delete alarms['webclass-assignment-check-soon'];
  chrome.runtime.onStartup.list[0]();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(alarms['webclass-assignment-check-soon'].delayInMinutes, 1);
  assert.equal(alarms['webclass-assignment-check'].periodInMinutes, 30);
  assert.equal(alarms['webclass-assignment-check'].when % (30 * 60e3), 0);
});

test('a regular check that drifted off :00/:30 is set back on the grid', async () => {
  await import('../background.js');
  const slot = 30 * 60e3, drifted = (Math.floor(Date.now() / slot) + 1) * slot + 17 * 60e3;
  alarms['webclass-assignment-check'] = { name: 'webclass-assignment-check', periodInMinutes: 30, scheduledTime: drifted };
  for (const fn of chrome.alarms.onAlarm.list) fn({ name: 'webclass-assignment-check' });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(alarms['webclass-assignment-check'].when % slot, 0);
});

test('quiet login: a background tab that lands back on WebClass is closed and reported', async () => {
  const { openLoginQuietly } = await import('../background.js');
  const SITE = 'https://webclass.example.ac.jp/webclass/';
  const removed = [], created = [];
  chrome.windows.getAll = async () => [{ id: 7, focused: true }];
  chrome.tabs.create = async info => { created.push(info); return { id: 42 }; };
  chrome.tabs.remove = async id => { removed.push(id); };
  chrome.tabs.onUpdated.list.length = 0; chrome.tabs.onRemoved.list.length = 0;
  const pending = openLoginQuietly(SITE, { timeoutMs: 5000 });
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(created[0], { windowId: 7, url: SITE + 'singlesignon.php?auth_mode=SAML', active: false });
  for (const fn of chrome.tabs.onUpdated.list) fn(42, {}, { status: 'complete', url: 'https://idp.example.ac.jp/login' });
  for (const fn of [...chrome.tabs.onUpdated.list]) fn(42, {}, { status: 'complete', url: SITE + 'index.php' });
  assert.equal(await pending, true);
  assert.deepEqual(removed, [42]);
  assert.equal(chrome.tabs.onUpdated.list.length + chrome.tabs.onRemoved.list.length, 0, 'listeners are removed afterwards');
});

test('quiet login: no window open uses a minimized window and gives up after the timeout', async () => {
  const { openLoginQuietly } = await import('../background.js');
  const removed = [];
  chrome.windows.getAll = async () => [];
  chrome.windows.create = async info => { assert.equal(info.state, 'minimized'); assert.equal(info.focused, false); return { id: 9, tabs: [{ id: 5 }] }; };
  chrome.windows.remove = async id => { removed.push(id); };
  assert.equal(await openLoginQuietly('https://webclass.example.ac.jp/webclass/', { timeoutMs: 20 }), false);
  assert.deepEqual(removed, [9]);
});

test('a check that failed because the network was not back yet is tried again in 2 minutes', async () => {
  await import('../background.js');
  store.notifySettings = { webhookUrl: 'https://discord.com/api/webhooks/123/abc-DEF_1' };
  const contains = chrome.permissions.contains, realFetch = globalThis.fetch;
  chrome.permissions.contains = async () => true;
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  try {
    delete alarms['webclass-assignment-check-soon'];
    for (const fn of chrome.alarms.onAlarm.list) fn({ name: 'webclass-assignment-check-soon' });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(alarms['webclass-assignment-check-soon']?.delayInMinutes, 2);
    assert.match(store.assignmentNotifyState.error, /WebClassに接続できませんでした/);
  } finally { chrome.permissions.contains = contains; globalThis.fetch = realFetch; delete store.notifySettings; }
});
