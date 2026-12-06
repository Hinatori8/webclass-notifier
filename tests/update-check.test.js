import test from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, createUpdateChecker, LATEST_MANIFEST_URL, UPDATE_STATE_KEY, updateMessage } from '../update-check.js';

const HOOK = 'https://discord.com/api/webhooks/123/abc-DEF_1';
const memoryStorage = (values = {}) => ({ values, get: async key => (key in values ? { [key]: structuredClone(values[key]) } : {}), set: async v => Object.assign(values, structuredClone(v)) });
function github(version, { hookStatus = 204 } = {}) {
  const posts = [];
  const fetch = async (url, options = {}) => {
    if (url === LATEST_MANIFEST_URL) return { ok: true, status: 200, json: async () => ({ version: fetch.version }) };
    if (url === HOOK) { posts.push(JSON.parse(options.body)); return { ok: fetch.hookStatus < 300, status: fetch.hookStatus, json: async () => ({}) }; }
    throw Error('unexpected ' + url);
  };
  Object.assign(fetch, { version, hookStatus, posts });
  return fetch;
}

test('versions compare by number, not as text', () => {
  assert.ok(compareVersions('0.10.0', '0.9.3') > 0);
  assert.ok(compareVersions('0.2.1', '0.2') > 0);
  assert.equal(compareVersions('1.0', '1.0.0'), 0);
  assert.ok(compareVersions('0.2.0', '0.2.1') < 0);
});

test('a newer version is announced once; the same or an older one is not', async () => {
  const fetch = github('0.3.0'), storage = memoryStorage();
  const checker = createUpdateChecker({ storage, fetch, currentVersion: '0.2.1', getWebhook: async () => HOOK, wait: async () => {} });
  assert.equal((await checker.check()).newer, true);
  await checker.check();
  assert.equal(fetch.posts.length, 1, 'only once per version');
  assert.match(fetch.posts[0].content, /v0\.3\.0/); assert.match(fetch.posts[0].content, /git pull/);
  assert.deepEqual(fetch.posts[0].allowed_mentions, { parse: [] });
  fetch.version = '0.3.1'; await checker.check();
  assert.equal(fetch.posts.length, 2, 'the next release is announced again');
  const same = github('0.2.1');
  await createUpdateChecker({ storage: memoryStorage(), fetch: same, currentVersion: '0.2.1', getWebhook: async () => HOOK }).check();
  assert.equal(same.posts.length, 0);
});

test('a Discord failure is retried at the next check; bad data and no webhook send nothing', async () => {
  const fetch = github('0.3.0', { hookStatus: 500 }), storage = memoryStorage();
  const checker = createUpdateChecker({ storage, fetch, currentVersion: '0.2.1', getWebhook: async () => HOOK, wait: async () => {} });
  await checker.check();
  assert.equal(storage.values[UPDATE_STATE_KEY].notified, undefined);
  fetch.hookStatus = 204; await checker.check();
  assert.equal(storage.values[UPDATE_STATE_KEY].notified, '0.3.0');
  const odd = github('<script>'); assert.equal((await createUpdateChecker({ storage: memoryStorage(), fetch: odd, currentVersion: '0.2.1', getWebhook: async () => HOOK }).check()).ok, false);
  const none = github('0.3.0'); await createUpdateChecker({ storage: memoryStorage(), fetch: none, currentVersion: '0.2.1', getWebhook: async () => '' }).check();
  assert.equal(none.posts.length, 0);
  assert.equal((await createUpdateChecker({ storage: memoryStorage(), fetch: async () => { throw Error('offline'); }, currentVersion: '0.2.1', getWebhook: async () => HOOK }).check()).ok, false);
  assert.ok(updateMessage('0.3.0', '0.2.1').length < 2000, 'fits in one Discord message');
});
