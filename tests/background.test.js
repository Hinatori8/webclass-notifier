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
  tabs: { query: async () => [], create: async () => ({}), remove: async () => {}, onUpdated: listeners(), onRemoved: listeners() },
  windows: { getAll: async () => [], create: async () => ({}), remove: async () => {} },
  action: { onClicked: listeners() },
  scripting: { scripts: [], async getRegisteredContentScripts({ ids }) { return this.scripts.filter(x => ids.includes(x.id)); },
    async registerContentScripts(list) { this.scripts.push(...list); }, async unregisterContentScripts({ ids }) { this.scripts = this.scripts.filter(x => !ids.includes(x.id)); } }
};
globalThis.fetch = async url => { throw Error('unexpected network request: ' + url); };
// Every runtime.onMessage listener sees a message, as in Chrome; true if one keeps the channel open.
const dispatch = (...args) => chrome.runtime.onMessage.list.map(fn => fn(...args)).find(v => v !== undefined);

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
    const kept = dispatch({ type: 'notify-check' }, { id: 'ext', url: 'chrome-extension://ext/options.html' }, resolve);
    assert.equal(kept, true);
  });
  assert.equal(reply.ok, false); assert.match(reply.error, /Webhook/);
  // Messages from elsewhere are ignored.
  assert.equal(dispatch({ type: 'notify-check' }, { id: 'ext', url: 'https://evil.example/' }, () => {}), undefined);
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

test('how WebClass is being used is read from its tabs and whether anyone is at the computer', async () => {
  const { webclassActivity, RECENT_USE_MS, ANSWER_PAGE_MS } = await import('../background.js');
  const SITE = 'https://webclass.example.ac.jp/webclass/', now = 1e12, queries = [];
  let tabs = [], idle = 'active', focused = { id: 1, focused: true };
  chrome.tabs.query = async info => { queries.push(info); return tabs; };
  chrome.idle = { queryState: async () => idle };
  chrome.windows.getLastFocused = async () => focused;
  const tab = patch => ({ windowId: 1, active: false, url: SITE + 'index.php', lastAccessed: now - 3600e3, ...patch });
  const state = async list => { tabs = list; return webclassActivity(SITE, now); };

  assert.equal(await state([]), 'none');
  assert.deepEqual(queries[0], { url: ['https://webclass.example.ac.jp/*'] });
  assert.equal(await state([tab()]), 'open', 'a tab left in the background');
  assert.equal(await state([tab({ active: true })]), 'active', 'in front of a focused window');
  assert.equal(await state([tab({ lastAccessed: now - RECENT_USE_MS + 60e3 })]), 'active', 'looked at a few minutes ago');
  assert.equal(await state([tab({ url: SITE + 'do_contents.php?set_contents_id=x' })]), 'active', 'an answer page');
  assert.equal(await state([tab({ url: SITE + 'do_contents.php?x', lastAccessed: now - ANSWER_PAGE_MS - 1 })]), 'open', 'a forgotten answer page');
  assert.equal(await state([tab({ lastAccessed: undefined })]), 'open', 'older Chrome without lastAccessed');
  idle = 'idle';
  assert.equal(await state([tab({ active: true })]), 'open', 'nobody at the computer');
  assert.equal(await state([tab({ active: true, url: SITE + 'txtbk_frame.php' })]), 'active', 'unless a test page is open');
  idle = 'active'; focused = { id: 1, focused: false };
  assert.equal(await state([tab({ active: true })]), 'open', 'Chrome is not the app in front');
});

test('closing the last WebClass tab after a check that left a course unread checks again in a minute', async () => {
  const { checkAfterWebClassClosed } = await import('../background.js');
  chrome.permissions.contains = async () => true;
  chrome.idle = { queryState: async () => 'active' };
  let tabs = [{ windowId: 1, url: 'https://webclass.tcu.ac.jp/webclass/index.php' }];
  chrome.tabs.query = async () => tabs;
  delete alarms['webclass-assignment-check-soon'];
  store.assignmentNotifyState = { coursesSkipped: true };
  assert.equal(await checkAfterWebClassClosed(), false, 'a WebClass tab is still open');
  tabs = [];
  assert.equal(await checkAfterWebClassClosed(), true);
  assert.equal(alarms['webclass-assignment-check-soon'].delayInMinutes, 1);
  store.assignmentNotifyState = {};
  delete alarms['webclass-assignment-check-soon'];
  assert.equal(await checkAfterWebClassClosed(), false, 'nothing was left unread');
  assert.equal(alarms['webclass-assignment-check-soon'], undefined);
});

test('pages the student opens in WebClass: the page script is registered for the WebClass site only, and messages are checked', async () => {
  const { ensurePageScript, notifier } = await import('../background.js');
  const { NOTIFY_STATE_KEY } = await import('../assignment-notify.js');
  chrome.permissions.contains = async () => false;
  chrome.scripting.scripts = [];
  assert.equal(await ensurePageScript(), false, 'not without access to the site');
  assert.deepEqual(chrome.scripting.scripts, []);
  chrome.permissions.contains = async () => true;
  assert.equal(await ensurePageScript(), true);
  assert.deepEqual(chrome.scripting.scripts.map(x => [x.id, x.matches, x.js]), [['webclass-page', ['https://webclass.tcu.ac.jp/*'], ['webclass-page.js']]]);
  await ensurePageScript();
  assert.equal(chrome.scripting.scripts.length, 1, 'registered once');

  const id = 'c'.repeat(32), page = 'https://webclass.tcu.ac.jp/webclass/course.php/26x/my-reports?acs_=1';
  store[NOTIFY_STATE_KEY] = { lastAssignments: { time: 1, items: [{ id, courseId: '26x', mine: true, kind: 'レポート', submitted: false, end: Date.now() + 864e5 }] } };
  const html = `<table><tr><td><a href="/webclass/course.php/26x/contents/${id}/">R</a></td><td>1</td><td>a.pdf</td><td>2026-12-01</td></tr></table>`;
  const send = (message, sender) => new Promise(resolve => { if (dispatch(message, sender, resolve) !== true) resolve(undefined); });
  // From elsewhere: ignored.
  assert.equal(await send({ type: 'webclass-page', url: page, html }, { id: 'ext', tab: { id: 1 }, url: 'https://evil.example/x' }), false);
  assert.equal(await send({ type: 'webclass-page', url: page, html }, { id: 'other', tab: { id: 1 }, url: page }), undefined);
  assert.equal(store[NOTIFY_STATE_KEY].courseStatus, undefined);
  // From the WebClass tab showing マイレポート: the report counts as submitted, in the last check too.
  assert.equal(await send({ type: 'webclass-page', url: page, html }, { id: 'ext', tab: { id: 1 }, url: page }), true);
  assert.equal(store[NOTIFY_STATE_KEY].courseStatus[id].submitted, true);
  assert.equal(store[NOTIFY_STATE_KEY].lastAssignments.items[0].submitted, true);
  assert.ok(notifier);
});
