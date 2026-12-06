import test from 'node:test';
import assert from 'node:assert/strict';

// A small fake of the Chrome APIs the service worker uses.
const listeners = name => ({ list: [], addListener(fn) { this.list.push(fn); } });
const store = {}, alarms = {}, opened = [];
globalThis.chrome = {
  storage: { local: { get: async keys => Object.fromEntries([keys].flat().filter(k => k in store).map(k => [k, structuredClone(store[k])])), set: async v => Object.assign(store, structuredClone(v)) }, onChanged: listeners() },
  alarms: { get: async name => alarms[name], create: async (name, info) => { alarms[name] = { name, ...info }; }, onAlarm: listeners() },
  permissions: { contains: async () => false },
  runtime: { id: 'ext', getURL: path => 'chrome-extension://ext/' + path, onMessage: listeners(), onInstalled: listeners(), openOptionsPage: async () => { opened.push(true); } },
  action: { onClicked: listeners() }
};
globalThis.fetch = async url => { throw Error('unexpected network request: ' + url); };

test('service worker wiring', async () => {
  await import('../background.js');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(alarms['webclass-assignment-check'].periodInMinutes, 30);
  assert.equal(alarms['webclass-discord-commands'].periodInMinutes, 0.5);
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
  for (const fn of chrome.alarms.onAlarm.list) { fn({ name: 'webclass-assignment-check' }); fn({ name: 'webclass-discord-commands' }); }
  await new Promise(r => setTimeout(r, 10));
});
