import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand, applyCourseCommand, createDiscordCommands, courseListEmbed, COMMAND_STATE_KEY } from '../discord-commands.js';
import { NOTIFY_SETTINGS_KEY, NOTIFY_STATE_KEY } from '../assignment-notify.js';

const HOOK = 'https://discord.com/api/webhooks/123/abc-DEF_1';
const TOKEN = 'FAKEFAKEFAKEFAKEFAKEFAKE.FAKE01.FAKEFAKEFAKEFAKEFAKEFAKEFAKE_test'; // Not a real token.
const COURSES = [
  { id: 'c1', name: 'サンプル演習(木4、山田、2026年度後期後半)_sbb000001', pending: 1 },
  { id: 'c2', name: 'グループ演習-山田クラス、2026後期後半', pending: 0 },
  { id: 'c3', name: '教学課　手続き用', pending: 2 }
];

test('commands are recognised in Japanese, with full-width digits and spaces', () => {
  assert.deepEqual(parseCommand('通知設定'), { type: 'courses' });
  assert.deepEqual(parseCommand(' 課題 '), { type: 'pending' });
  assert.deepEqual(parseCommand('使い方'), { type: 'help' });
  assert.deepEqual(parseCommand('外す　３　５'), { type: 'exclude', numbers: [3, 5], all: false });
  assert.deepEqual(parseCommand('戻す 3,4'), { type: 'include', numbers: [3, 4], all: false });
  assert.deepEqual(parseCommand('外す 全部'), { type: 'exclude', numbers: [], all: true });
  assert.equal(parseCommand('外す'), null);
  assert.equal(parseCommand('今日の課題どうしよう'), null, 'ordinary chat is ignored');
});

test('applying numbers to the listed order', () => {
  const r = applyCourseCommand({ type: 'exclude', numbers: [3, 9], all: false }, ['c1', 'c2', 'c3'], []);
  assert.deepEqual(r, { excludedCourses: ['c3'], changed: ['c3'], invalid: [9] });
  assert.deepEqual(applyCourseCommand({ type: 'include', numbers: [], all: true }, ['c1', 'c2', 'c3'], ['c3', 'c1']).excludedCourses, []);
});

test('course list embed', () => {
  const e = courseListEmbed(COURSES, ['c3'], 'note');
  assert.match(e.description, /^note/);
  assert.match(e.description, /` 1` ✅ サンプル演習（未提出1件）/);
  assert.match(e.description, /` 3` 🔕 教学課　手続き用/);
});

function setup() {
  const values = { [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK, botToken: TOKEN }, [NOTIFY_STATE_KEY]: { courses: COURSES } };
  const storage = { values, get: async keys => Object.fromEntries([keys].flat().filter(k => k in values).map(k => [k, structuredClone(values[k])])), set: async v => Object.assign(values, structuredClone(v)) };
  const messages = [{ id: '100', content: '通知設定', author: { bot: false } }];
  const posts = [], requests = [];
  const fetch = async (url, options = {}) => {
    requests.push(url);
    if (url === HOOK && !options.method) return { ok: true, status: 200, json: async () => ({ channel_id: 'chan' }) };
    if (url === HOOK) { posts.push(JSON.parse(options.body)); return { ok: true, status: 204, json: async () => ({}) }; }
    assert.equal(options.headers.Authorization, 'Bot ' + TOKEN);
    const after = new URL(url).searchParams.get('after');
    return { ok: true, status: 200, json: async () => messages.filter(m => !after || BigInt(m.id) > BigInt(after)).reverse() };
  };
  const notifier = { calls: 0, check: async () => {}, list: async () => { notifier.calls++; return { ok: true, pending: 3 }; } };
  return { storage, values, fetch, posts, requests, notifier, push: m => messages.push(m) };
}

test('the first poll only remembers where the channel is, without acting on old messages', async () => {
  const s = setup();
  const commands = createDiscordCommands({ storage: s.storage, fetch: s.fetch, notifier: s.notifier, wait: async () => {} });
  assert.deepEqual(await commands.poll(), { ok: true, handled: 0 });
  assert.equal(s.posts.length, 0);
  assert.equal(s.values[COMMAND_STATE_KEY].lastId, '100');
  assert.equal(s.values[COMMAND_STATE_KEY].channelId, 'chan');
});

test('通知設定 → list, 外す → saved and the updated list is sent; bots and webhooks are ignored', async () => {
  const s = setup();
  const commands = createDiscordCommands({ storage: s.storage, fetch: s.fetch, notifier: s.notifier, wait: async () => {} });
  await commands.poll();
  s.push({ id: '101', content: '通知設定', author: { bot: false } });
  s.push({ id: '102', content: '外す 3', author: { bot: true } });
  s.push({ id: '103', content: '外す 3', author: { bot: false }, webhook_id: 'w' });
  await commands.poll();
  assert.equal(s.posts.length, 1);
  assert.match(s.posts[0].embeds[0].description, /` 3` ✅ 教学課/);
  s.push({ id: '104', content: '外す 3 7', author: { bot: false } });
  await commands.poll();
  assert.deepEqual(s.values[NOTIFY_SETTINGS_KEY].excludedCourses, ['c3']);
  assert.match(s.posts[1].embeds[0].description, /🔕 通知しないにしました：教学課　手続き用/);
  assert.match(s.posts[1].embeds[0].description, /一覧にない番号：7/);
  assert.match(s.posts[1].embeds[0].description, /` 3` 🔕 教学課/);
  s.push({ id: '105', content: '戻す 全部', author: { bot: false } });
  s.push({ id: '106', content: '課題', author: { bot: false } });
  await commands.poll();
  assert.deepEqual(s.values[NOTIFY_SETTINGS_KEY].excludedCourses, []);
  assert.equal(s.notifier.calls, 1);
  assert.equal(s.values[COMMAND_STATE_KEY].lastId, '106');
  await commands.poll();
  assert.equal(s.posts.length, 3, 'nothing is processed twice');
});

test('without a bot token nothing is requested', async () => {
  const s = setup(); s.values[NOTIFY_SETTINGS_KEY].botToken = '';
  const result = await createDiscordCommands({ storage: s.storage, fetch: s.fetch, notifier: s.notifier }).poll();
  assert.equal(result.skipped, true); assert.equal(s.requests.length, 0);
});

test('a gateway message is answered at once without reading the channel through the API', async () => {
  const s = setup();
  s.values[COMMAND_STATE_KEY] = { channelId: 'chan', webhookUrl: HOOK, lastId: '100' };
  const commands = createDiscordCommands({ storage: s.storage, fetch: s.fetch, notifier: s.notifier, wait: async () => {} });
  const before = s.requests.length;
  assert.deepEqual(await commands.receive({ id: '150', channel_id: 'chan', content: '!help', author: { bot: false } }), { ok: true, handled: 1 });
  assert.equal(s.posts.at(-1).embeds[0].title, '❓ 使い方');
  assert.ok(s.requests.slice(before).every(u => u === HOOK), 'only the webhook is used');
  assert.equal(s.values[COMMAND_STATE_KEY].lastId, '150');
  await commands.receive({ id: '150', channel_id: 'chan', content: '!help', author: { bot: false } });
  assert.equal(s.posts.length, 1, 'the same message is not answered twice');
  await commands.receive({ id: '151', channel_id: 'other', content: '!help', author: { bot: false } });
  assert.equal(s.posts.length, 1, 'other channels are ignored');
  s.push({ id: '150', content: '!help', author: { bot: false } });
  await commands.poll();
  assert.equal(s.posts.length, 1, 'the poll fallback does not answer it again');
});

test('a reading failure is reported in the channel once', async () => {
  const s = setup();
  s.values[COMMAND_STATE_KEY] = { channelId: 'chan', webhookUrl: HOOK, lastId: '100' };
  const commands = createDiscordCommands({ storage: s.storage, fetch: s.fetch, notifier: s.notifier, wait: async () => {}, hasAccess: async () => false });
  assert.equal((await commands.poll()).ok, false);
  await commands.poll();
  assert.equal(s.posts.length, 1);
  assert.match(s.posts[0].content, /Discordへのアクセスを許可/);
});

test('finished courses are left out of the list and its numbering', async () => {
  const { courseListEmbed } = await import('../discord-commands.js');
  const list = [{ id: 'a', name: 'サンプル演習', active: true }, { id: 'old', name: '人工知能', active: false }, { id: 'b', name: 'グループ演習', active: true }];
  const e = courseListEmbed(list, []);
  assert.match(e.description, /` 2` ✅ グループ演習/);
  assert.doesNotMatch(e.description, /人工知能/);
  assert.match(e.description, /終了・休止中のコース1件は表示していません/);
  const s = setup();
  s.values[NOTIFY_STATE_KEY].courses = list;
  s.values[COMMAND_STATE_KEY] = { channelId: 'chan', webhookUrl: HOOK, lastId: '100' };
  const commands = createDiscordCommands({ storage: s.storage, fetch: s.fetch, notifier: s.notifier, wait: async () => {} });
  await commands.receive({ id: '101', channel_id: 'chan', content: '外す 2', author: { bot: false } });
  assert.deepEqual(s.values[NOTIFY_SETTINGS_KEY].excludedCourses, ['b'], 'number 2 is the second listed course');
});

test('short English commands, typed in either input mode', () => {
  assert.deepEqual(parseCommand('!list'), { type: 'courses' });
  assert.deepEqual(parseCommand('!LIST'), { type: 'courses' });
  assert.deepEqual(parseCommand('！ｌｉｓｔ'), { type: 'courses' }, 'full-width');
  assert.deepEqual(parseCommand('!todo'), { type: 'pending' });
  assert.deepEqual(parseCommand('!help'), { type: 'help' });
  assert.deepEqual(parseCommand('!off 3 5'), { type: 'exclude', numbers: [3, 5], all: false });
  assert.deepEqual(parseCommand('！ｏｆｆ　３　５'), { type: 'exclude', numbers: [3, 5], all: false }, 'full-width digits and space');
  assert.deepEqual(parseCommand('!off 3,5'), { type: 'exclude', numbers: [3, 5], all: false });
  assert.deepEqual(parseCommand('!on 3'), { type: 'include', numbers: [3], all: false });
  assert.deepEqual(parseCommand('!off all'), { type: 'exclude', numbers: [], all: true });
  assert.deepEqual(parseCommand('!on ALL'), { type: 'include', numbers: [], all: true });
  for (const chat of ['!off', 'office 3', 'online', 'on the 3rd floor', 'listen', 'todo list']) assert.equal(parseCommand(chat), null, chat);
});

test('help and list show the English commands', async () => {
  const { HELP_EMBED } = await import('../discord-commands.js');
  assert.match(HELP_EMBED.description, /`!list`/);
  assert.match(HELP_EMBED.description, /`!off 3 5`/);
  assert.match(HELP_EMBED.description, /`!todo`/);
  assert.match(courseListEmbed(COURSES, []).description, /`!off 3 5`/);
});

import { daysMessage } from '../discord-commands.js';

test('!days changes how far ahead the list goes', async () => {
  assert.deepEqual(parseCommand('!days 30'), { type: 'days', days: 30 });
  assert.deepEqual(parseCommand('！ｄａｙｓ　７日'), { type: 'days', days: 7 });
  assert.deepEqual(parseCommand('!days all'), { type: 'days', days: 0 });
  assert.deepEqual(parseCommand('!days'), { type: 'days', days: null });
  assert.deepEqual(parseCommand('!days 999'), { type: 'days', days: null, invalid: true });
  assert.equal(parseCommand('期間 長すぎる'), null, 'ordinary chat is ignored');
  const s = setup();
  const commands = createDiscordCommands({ storage: s.storage, fetch: s.fetch, notifier: s.notifier, wait: async () => {} });
  await commands.poll();
  s.push({ id: '101', content: '!days 30', author: { bot: false } });
  await commands.poll();
  assert.equal(s.values[NOTIFY_SETTINGS_KEY].listDays, 30);
  assert.match(s.posts[0].content, /締め切りまで30日以内/);
  s.push({ id: '102', content: '!days', author: { bot: false } });
  s.push({ id: '103', content: '!days all', author: { bot: false } });
  await commands.poll();
  assert.match(s.posts[1].content, /今は一覧に締め切りまで30日以内/);
  assert.equal(s.values[NOTIFY_SETTINGS_KEY].listDays, 0);
  assert.match(s.posts[2].content, /すべての未提出の課題/);
  assert.match(daysMessage(14, { days: null, invalid: true }), /1〜365/);
});

test('!ignore adds, !unignore removes, !ignore alone shows the words', async () => {
  assert.deepEqual(parseCommand('!ignore 授業アンケート'), { type: 'ignore', words: ['授業アンケート'], remove: false });
  assert.deepEqual(parseCommand('!ignore'), { type: 'ignore', words: [], remove: false });
  assert.equal(parseCommand('!unignore'), null);
  const s = setup();
  const commands = createDiscordCommands({ storage: s.storage, fetch: s.fetch, notifier: s.notifier, wait: async () => {} });
  await commands.poll();
  s.push({ id: '101', content: '!ignore 学修行動調査', author: { bot: false } });
  s.push({ id: '102', content: '!unignore 授業評価', author: { bot: false } });
  s.push({ id: '103', content: '!ignore', author: { bot: false } });
  await commands.poll();
  const words = s.values[NOTIFY_SETTINGS_KEY].ignoredKeywords;
  assert.ok(words.includes('学修行動調査'));
  assert.ok(!words.includes('授業評価'));
  assert.match(s.posts[0].content, /追加しました.*「学修行動調査」/);
  assert.match(s.posts[2].content, /一覧と通知に出しません/);
});

import { forbiddenMessage } from '../discord-commands.js';

test('a 403 says which permission is missing', () => {
  assert.match(forbiddenMessage({ code: 50001, message: 'Missing Access' }), /チャンネルを見る/);
  assert.match(forbiddenMessage({ code: 50013 }), /メッセージ履歴を読む/);
  assert.match(forbiddenMessage({ code: 40333, message: 'internal network error' }), /一時的な通信エラー.*コード40333/);
  assert.doesNotMatch(forbiddenMessage({ code: 40333 }), /権限/);
  assert.match(forbiddenMessage({ code: 12345, message: 'something' }), /コード12345：something/);
  assert.match(forbiddenMessage(), /断られました。/);
});

import { TRANSIENT_REPORT_MS } from '../discord-commands.js';

// The computer woke from sleep: the network is not back yet, or Discord answers 40333 for a moment.
function flaky(s, fail) {
  const real = s.fetch;
  return async (url, options = {}) => (url.startsWith('https://discord.com/api/v10/') && fail.now ? fail.now() : real(url, options));
}

test('a timeout after sleep is not posted unless it lasts 10 minutes, and is posted once then', async () => {
  const s = setup();
  s.values[COMMAND_STATE_KEY] = { channelId: 'chan', webhookUrl: HOOK, lastId: '100' };
  let clock = 1e12;
  const fail = { now: () => { throw Object.assign(Error('timed out'), { name: 'TimeoutError' }); } };
  const commands = createDiscordCommands({ storage: s.storage, fetch: flaky(s, fail), notifier: s.notifier, wait: async () => {}, now: () => clock });
  const first = await commands.poll();
  assert.equal(first.ok, false);
  assert.equal(first.transient, true);
  assert.equal(s.posts.length, 0, 'not posted at once');
  assert.match(s.values[COMMAND_STATE_KEY].error, /TimeoutError/, 'still shown on the options page');
  clock += TRANSIENT_REPORT_MS - 1000;
  await commands.poll();
  assert.equal(s.posts.length, 0);
  clock += 2000;
  await commands.poll();
  await commands.poll();
  assert.equal(s.posts.length, 1, 'posted once after 10 minutes');
  assert.match(s.posts[0].content, /10分以上続いています/);
  fail.now = null;
  await commands.poll();
  await commands.poll();
  assert.equal(s.posts.length, 2, 'one all-clear once it works again');
  assert.match(s.posts[1].content, /また受け付けられる/);
});

test('40333 from Discord is temporary and clears itself once reading works again', async () => {
  const s = setup();
  s.values[COMMAND_STATE_KEY] = { channelId: 'chan', webhookUrl: HOOK, lastId: '100' };
  let clock = 1e12;
  const fail = { now: async () => ({ ok: false, status: 403, json: async () => ({ code: 40333, message: 'internal network error' }) }) };
  const commands = createDiscordCommands({ storage: s.storage, fetch: flaky(s, fail), notifier: s.notifier, wait: async () => {}, now: () => clock });
  assert.equal((await commands.poll()).transient, true);
  assert.equal(s.posts.length, 0);
  fail.now = null; clock += 60000;
  assert.equal((await commands.poll()).ok, true);
  assert.equal(s.values[COMMAND_STATE_KEY].error, '');
  assert.equal(s.values[COMMAND_STATE_KEY].transientSince, 0);
  // A new short outage starts counting from zero again.
  fail.now = async () => ({ ok: false, status: 503, json: async () => ({}) }); clock += TRANSIENT_REPORT_MS * 3;
  await commands.poll();
  assert.equal(s.posts.length, 0);
});

test('while offline nothing is requested and nothing is posted', async () => {
  const s = setup();
  s.values[COMMAND_STATE_KEY] = { channelId: 'chan', webhookUrl: HOOK, lastId: '100' };
  const commands = createDiscordCommands({ storage: s.storage, fetch: s.fetch, notifier: s.notifier, wait: async () => {}, isOnline: () => false });
  const result = await commands.poll();
  assert.equal(result.offline, true);
  assert.equal(s.requests.length, 0);
  assert.equal(s.posts.length, 0);
});

test('a real permission problem (50001) is still posted at once', async () => {
  const s = setup();
  s.values[COMMAND_STATE_KEY] = { channelId: 'chan', webhookUrl: HOOK, lastId: '100' };
  const fail = { now: async () => ({ ok: false, status: 403, json: async () => ({ code: 50001, message: 'Missing Access' }) }) };
  const commands = createDiscordCommands({ storage: s.storage, fetch: flaky(s, fail), notifier: s.notifier, wait: async () => {} });
  await commands.poll();
  assert.equal(s.posts.length, 1);
  assert.match(s.posts[0].content, /50001/);
});

test('a reply that cannot be sent because the network dropped is not reported at once', async () => {
  const s = setup();
  s.values[COMMAND_STATE_KEY] = { channelId: 'chan', webhookUrl: HOOK, lastId: '99' };
  let clock = 1e12;
  const fetch = async (url, options = {}) => { if (url === HOOK && options.method === 'POST') throw new TypeError('Failed to fetch'); return s.fetch(url, options); };
  const commands = createDiscordCommands({ storage: s.storage, fetch, notifier: s.notifier, wait: async () => {}, now: () => clock });
  const result = await commands.poll();
  assert.equal(result.transient, true);
  assert.equal(s.values[COMMAND_STATE_KEY].lastId, '99', 'the command is answered again once the network is back');
});

test('when the network drops part-way, commands already answered are not answered again', async () => {
  const s = setup();
  s.values[COMMAND_STATE_KEY] = { channelId: 'chan', webhookUrl: HOOK, lastId: '100' };
  s.push({ id: '101', content: '!help', author: { bot: false } });
  s.push({ id: '102', content: '!help', author: { bot: false } });
  let posts = 0;
  const fetch = async (url, options = {}) => {
    if (url === HOOK && options.method === 'POST' && ++posts === 2) throw new TypeError('Failed to fetch');
    return s.fetch(url, options);
  };
  const commands = createDiscordCommands({ storage: s.storage, fetch, notifier: s.notifier, wait: async () => {} });
  assert.equal((await commands.poll()).transient, true);
  assert.equal(s.posts.length, 1);
  assert.equal(s.values[COMMAND_STATE_KEY].lastId, '101', 'the first !help is done');
  await commands.poll();
  assert.equal(s.posts.length, 2, 'only the second !help is answered now');
});

test('a failed gateway message before the first poll does not make old messages replayable', async () => {
  const s = setup();
  const fetch = async (url, options = {}) => { if (url === HOOK && options.method === 'POST') throw new TypeError('Failed to fetch'); return s.fetch(url, options); };
  const commands = createDiscordCommands({ storage: s.storage, fetch, notifier: s.notifier, wait: async () => {} });
  await commands.receive({ id: '200', channel_id: 'chan', content: '!help', author: { bot: false } });
  assert.equal(s.values[COMMAND_STATE_KEY].lastId, undefined);
});

test('a connection cut while reading Discord\'s answer is temporary too', async () => {
  const s = setup();
  s.values[COMMAND_STATE_KEY] = { channelId: 'chan', webhookUrl: HOOK, lastId: '100' };
  const fetch = async (url, options = {}) => url.startsWith('https://discord.com/api/v10/')
    ? { ok: true, status: 200, json: async () => { throw new TypeError('network error'); } } : s.fetch(url, options);
  const commands = createDiscordCommands({ storage: s.storage, fetch, notifier: s.notifier, wait: async () => {} });
  assert.equal((await commands.poll()).transient, true);
  assert.equal(s.posts.length, 0);
});

test('a gateway message that could not be answered is answered by a catch-up read, even while the bot is online', async () => {
  const s = setup();
  s.values[COMMAND_STATE_KEY] = { channelId: 'chan', webhookUrl: HOOK, lastId: '100' };
  let down = true;
  const fetch = async (url, options = {}) => { if (down && url === HOOK && options.method === 'POST') throw new TypeError('Failed to fetch'); return s.fetch(url, options); };
  const commands = createDiscordCommands({ storage: s.storage, fetch, notifier: s.notifier, wait: async () => {} });
  assert.equal((await commands.catchUp()).skipped, true, 'nothing to catch up: the channel is not read');
  assert.equal(s.requests.length, 0);
  const message = { id: '101', channel_id: 'chan', content: '!help', author: { bot: false } };
  s.push(message);
  assert.equal((await commands.receive(message)).transient, true);
  assert.equal(s.values[COMMAND_STATE_KEY].catchUp, true);
  down = false;
  await commands.catchUp();
  assert.equal(s.posts.length, 1, 'answered now');
  assert.equal(s.values[COMMAND_STATE_KEY].catchUp, false);
  await commands.catchUp();
  assert.equal(s.posts.length, 1, 'and only once');
});
