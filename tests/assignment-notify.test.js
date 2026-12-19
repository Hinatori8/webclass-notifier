import test from 'node:test';
import assert from 'node:assert/strict';
import { parseJST, formatJST, remainingText, academicYear, normalizeSettings, validWebhook, planNotifications, collectAssignments,
  createAssignmentNotifier, LoginRequiredError, RELOGIN_RETRY_MS, NOTIFY_STATE_KEY, NOTIFY_SETTINGS_KEY, buildEmbeds,
  ACTIVE_RETRY_MINUTES, MAX_DEFER_MS, REQUEST_GAP_MS, quietUntil, recentlyAnswered, QUIET_WINDOW_MS, RECENT_ANSWER_MS, applyObservedPage } from '../assignment-notify.js';

const SITE = 'https://webclass.example.ac.jp/webclass/';
const HOOK = 'https://discord.com/api/webhooks/123/abc-DEF_1';
const now = parseJST('2026-12-06 13:40:00');
const settings = normalizeSettings({ webhookUrl: HOOK });
const a = (id, patch = {}) => ({ id, courseId: 'c1', course: 'サンプル演習', name: '課題' + id, start: parseJST('2026-12-01 00:00:00'), end: parseJST('2026-12-09 23:59:59'), mine: true, submitted: false, ...patch });
const kinds = events => events.map(e => e.kind + (e.hours ? ':' + e.hours : '') + (e.assignment ? ':' + e.assignment.id : ''));

test('Japan time parsing, display and floored remaining time', () => {
  assert.equal(formatJST(parseJST('2026-12-09 23:59:59')), '12/9(水) 23:59');
  assert.equal(parseJST('0000-00-00 00:00:00'), null);
  assert.equal(parseJST(''), null);
  // 2.4 days must not be shown as 3 days (the old bot rounded up).
  assert.equal(remainingText(now + 2.4 * 864e5, now), 'あと2日9時間');
  assert.equal(remainingText(now + 90 * 60e3, now), 'あと1時間30分');
  assert.equal(remainingText(now + 29 * 60e3, now), 'あと29分');
  assert.equal(academicYear(parseJST('2027-02-01 10:00:00')), 2026);
  assert.equal(academicYear(parseJST('2027-04-01 10:00:00')), 2027);
});

test('settings validation', () => {
  assert.equal(validWebhook(HOOK), true);
  assert.equal(validWebhook('https://example.com/api/webhooks/1/x'), false);
  assert.deepEqual(normalizeSettings({ remindHours: '3、24, 72, x' }).remindHours, [72, 24, 3]);
  assert.deepEqual(normalizeSettings({ remindHours: '' }).remindHours, [72, 24, 3]);
});

test('first run sends one summary instead of a flood', () => {
  const list = [a('1'), a('2', { submitted: true }), a('3', { mine: false }), a('4', { start: parseJST('2026-12-09 09:00:00') }), a('5', { end: now + 2 * 3600e3 })];
  const { events, state } = planNotifications(list, {}, settings, now);
  assert.deepEqual(kinds(events), ['summary']);
  assert.deepEqual(events[0].assignments.map(x => x.id), ['5', '1']);
  assert.equal(state.initialized, true);
  // Reminders already due at the first run are not sent afterwards.
  assert.deepEqual(planNotifications(list, state, settings, now + 60e3).events, []);
});

test('a newly published assignment is notified once; submitted and other students\' ones are not', () => {
  const base = planNotifications([a('1')], {}, settings, now).state;
  const list = [a('1'), a('2'), a('3', { submitted: true }), a('4', { mine: false })];
  const first = planNotifications(list, base, settings, now);
  assert.deepEqual(kinds(first.events), ['publish:2']);
  assert.deepEqual(planNotifications(list, first.state, settings, now + 60e3).events, []);
});

test('an assignment is announced when it opens, not before', () => {
  const later = a('9', { start: parseJST('2026-12-09 09:00:00'), end: parseJST('2026-12-14 23:59:59') });
  let { state } = planNotifications([], {}, settings, now);
  let r = planNotifications([later], state, settings, now);
  assert.deepEqual(r.events, []);
  r = planNotifications([later], r.state, settings, parseJST('2026-12-09 09:10:00'));
  assert.deepEqual(kinds(r.events), ['publish:9']);
});

test('deadline reminders: once per threshold, only while unsubmitted, reset when the deadline moves', () => {
  let { state } = planNotifications([a('1')], {}, settings, now);
  const end = a('1').end;
  let r = planNotifications([a('1')], state, settings, end - 23 * 3600e3);
  assert.deepEqual(kinds(r.events), ['remind:24:1']);
  r = planNotifications([a('1')], r.state, settings, end - 22 * 3600e3);
  assert.deepEqual(r.events, []);
  r = planNotifications([a('1', { submitted: true })], r.state, settings, end - 2 * 3600e3);
  assert.deepEqual(r.events, [], 'no reminder after submission');
  const moved = a('1', { end: end + 48 * 3600e3 });
  r = planNotifications([moved], r.state, settings, end - 2 * 3600e3);
  assert.deepEqual(kinds(r.events), ['remind:72:1'], 'extended deadline gets fresh reminders');
});

test('a late-published assignment sends one publish message, not an extra reminder', () => {
  let { state } = planNotifications([], {}, settings, now);
  const r = planNotifications([a('7', { end: now + 2 * 3600e3 })], state, settings, now);
  assert.deepEqual(kinds(r.events), ['publish:7']);
  assert.deepEqual(planNotifications([a('7', { end: now + 2 * 3600e3 })], r.state, settings, now + 60e3).events, []);
});

test('turning a notification kind off', () => {
  let { state } = planNotifications([], {}, settings, now);
  const off = normalizeSettings({ webhookUrl: HOOK, publish: false, remind: false });
  assert.deepEqual(planNotifications([a('1', { end: now + 3600e3 })], state, off, now).events, []);
});

const ID = n => String(n).repeat(32); // WebClass contents ids are 32 hex digits.
function webclass({ login = false } = {}) {
  const calls = [];
  const courses = [
    { group_id: '26sbb000001', group_name: 'サンプル演習(木4、山田、2026年度後期後半)_sbb000001', year: 2026 },
    { group_id: '25old', group_name: '昔の授業(月1、2025年度前期)_old', year: 2025 }
  ];
  const contents = { '26sbb000001': [
    // Opened and closed without submitting: WebClass still records answer_datetime with 0 points.
    { contents_id: ID(1), contents_name: '第1回レポート', start_date: '2026-12-03 21:00:00', end_date: '2026-12-09 23:59:59', scores: [{ answer_datetime: '2026-12-06 15:17:10', max_score: 0 }] },
    { contents_id: ID(2), contents_name: '個別課題', start_date: '2026-12-03 20:20:00', end_date: '2026-12-07 23:59:59', scores: [] }
  ] };
  const kinds = { [ID(1)]: 'レポート', [ID(2)]: 'レポート', [ID(3)]: 'レポート', [ID(4)]: 'アンケート' };
  const reported = new Map([[ID(2), [1]]]); // contents id -> submitted 問 numbers
  const questions = { [ID(1)]: 3 };
  const fetch = async (url, options = {}) => {
    calls.push({ url, options });
    const text = body => ({ ok: true, status: 200, text: async () => body });
    if (url.startsWith('https://discord.com/')) return { ok: true, status: 204, json: async () => ({}) };
    if (login) return text('<!doctype html><title>ログイン</title>');
    const u = new URL(url);
    if (u.pathname.endsWith('/courses')) return text(JSON.stringify(courses));
    if (u.pathname.endsWith('/login')) return text('<script>window.location.href = "/webclass/course.php/26sbb000001/?acs_=abc123"</script>');
    if (u.pathname.endsWith('/my-reports')) {
      assert.equal(u.searchParams.get('acs_'), 'abc123');
      const rows = [...reported].flatMap(([id, qs]) => qs.map(q => `<tr><td valign='top'><a href="/webclass/course.php/26sbb000001/contents/${id}/?acs_=abc123">課題</a></td><td valign='top'>${q}</td><td valign='top'>file.pdf</td><td valign='top'>2026-12-01 10:00:00</td><td>未</td><td>未/0</td></tr>`));
      return text('<table><tr><th>課題名</th><th>Q.No</th></tr>' + rows.join('') + '</table>');
    }
    const results = u.pathname.match(/\/contents\/([0-9a-f]{32})\/results$/);
    if (results) return text(questions[results[1]] ? `<table><tr><td><a href="/webclass/mbl.php/question_results?set_contents_id=${results[1]}&amp;acs_=abc123&amp;answer_id=1">2026-12-06</a></td></tr></table>` : '<table></table>');
    if (u.pathname.endsWith('/question_results')) {
      assert.equal(u.searchParams.get('answer_id'), '1');
      const n = questions[u.searchParams.get('set_contents_id')];
      return text('<div>結果</div><h3>設問結果 / 解説</h3>' + Array.from({ length: n }, (_, i) => `<div>${i + 1}. ( 未 ) 得点:0 / 配点:0</div>`).join(''));
    }
    if (u.pathname.includes('/exec') || u.pathname.endsWith('do_contents.php')) throw Error('must never start an assignment');
    if (u.pathname.endsWith('/26sbb000001/')) return text(Object.entries(kinds).map(([id, kind]) => `<section data-contents-id="${id}"><div class="cl-contentsList_categoryLabel">${kind}</div></section>`).join(''));
    const id = u.searchParams.get('group_id');
    if (id === '25old') throw Error('old courses must not be requested');
    return text(JSON.stringify(contents[id] || []));
  };
  return { fetch, calls, contents, reported, questions };
}
function memoryStorage(values = {}) {
  return { values, get: async keys => Object.fromEntries([keys].flat().filter(k => k in values).map(k => [k, structuredClone(values[k])])), set: async v => Object.assign(values, structuredClone(v)) };
}

test('collects this year\'s assignments with the browser session', async () => {
  const w = webclass();
  const { assignments: list, courses } = await collectAssignments({ fetch: w.fetch, site: SITE, now });
  assert.deepEqual(courses.map(c => c.id), ['26sbb000001'], 'previous years are skipped');
  assert.deepEqual(list.map(x => [x.course, x.name, x.kind, x.mine, x.submitted]), [['サンプル演習', '第1回レポート', 'レポート', true, false], ['サンプル演習', '個別課題', 'レポート', false, true]]);
  assert.ok(w.calls.every(c => c.options.credentials === 'include'));
  await assert.rejects(collectAssignments({ fetch: webclass({ login: true }).fetch, site: SITE, now }), LoginRequiredError);
});

test('notifier sends to Discord and remembers state', async () => {
  const w = webclass(), storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  let clock = now;
  const notifier = createAssignmentNotifier({ storage, fetch: w.fetch, getSite: async () => SITE, now: () => clock, wait: async () => {} });
  let result = await notifier.check();
  assert.equal(result.ok, true); assert.equal(result.pending, 1);
  let posts = w.calls.filter(c => c.url === HOOK).map(c => JSON.parse(c.options.body));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].embeds[0].title, '📋 課題の通知を開始しました');
  assert.match(posts[0].embeds[0].description, /第1回レポート/);
  assert.doesNotMatch(posts[0].embeds[0].description, /個別課題/);
  assert.deepEqual(posts[0].allowed_mentions, { parse: [] });
  w.contents['26sbb000001'].push({ contents_id: ID(3), contents_name: '第3回課題', start_date: '2026-12-06 13:00:00', end_date: '2026-12-13 23:59:59', scores: [{ answer_datetime: null }] });
  clock += 30 * 60e3;
  result = await notifier.check();
  posts = w.calls.filter(c => c.url === HOOK).map(c => JSON.parse(c.options.body));
  assert.equal(posts.length, 2);
  assert.equal(posts[1].embeds[0].title, '🆕 第3回課題');
  assert.equal(posts[1].embeds[0].url, SITE + 'do_contents.php?reset_status=1&set_contents_id=' + ID(3));
  assert.match(posts[1].embeds[0].footer.text, /レポート/);
  assert.deepEqual(posts[1].embeds[0].fields.map(f => f.name), ['授業', '緊急度', '締め切り', '受付開始'], 'the title carries the link');
  assert.equal(posts[1].embeds[0].fields[2].value, '2026/12/13(日) 23:59');
  assert.equal(posts[1].embeds[0].fields[1].value, '🟢 あと7日9時間');
  assert.equal(storage.values[NOTIFY_STATE_KEY].ok, true);
});

test('expired login is reported once, and a Discord failure keeps the state for retry', async () => {
  const w = webclass({ login: true }), storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  const notifier = createAssignmentNotifier({ storage, fetch: w.fetch, getSite: async () => SITE, now: () => now, wait: async () => {} });
  assert.equal((await notifier.check()).ok, false);
  await notifier.check();
  assert.equal(w.calls.filter(c => c.url === HOOK).length, 1, 'login message is sent only once');

  const ok = webclass(), failing = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  const fetch = async (url, options) => url === HOOK ? { ok: false, status: 404, json: async () => ({}) } : ok.fetch(url, options);
  const result = await createAssignmentNotifier({ storage: failing, fetch, getSite: async () => SITE, now: () => now, wait: async () => {} }).check();
  assert.equal(result.ok, false); assert.match(result.error, /Webhook URLが無効/);
  assert.equal(failing.values[NOTIFY_STATE_KEY].initialized, undefined, 'nothing is marked as sent');
});

test('no webhook means no WebClass requests', async () => {
  const w = webclass(), storage = memoryStorage();
  const result = await createAssignmentNotifier({ storage, fetch: w.fetch, getSite: async () => SITE, now: () => now }).check();
  assert.equal(result.ok, false); assert.equal(w.calls.length, 0);
});

test('embeds stay within Discord limits', () => {
  const many = Array.from({ length: 30 }, (_, i) => a(String(i), { name: 'x'.repeat(300) }));
  const [summary] = buildEmbeds([{ kind: 'summary', assignments: many }], { site: SITE, now });
  assert.ok(summary.description.length <= 4096);
  const [pub] = buildEmbeds([{ kind: 'publish', assignment: many[0] }], { site: SITE, now });
  assert.ok(pub.title.length <= 256);
});

test('excluded courses are silent everywhere and do not replay when turned back on', () => {
  const other = x => a(x, { courseId: 'kyogaku', course: '教学課　手続き用' });
  const muted = normalizeSettings({ webhookUrl: HOOK, excludedCourses: ['kyogaku'] });
  let r = planNotifications([a('1'), other('k1')], {}, muted, now);
  assert.deepEqual(r.events[0].assignments.map(x => x.id), ['1'], 'summary leaves the course out');
  r = planNotifications([a('1'), other('k1'), other('k2', { end: now + 3600e3 })], r.state, muted, now + 60e3);
  assert.deepEqual(r.events, [], 'no publish or reminder from an excluded course');
  const unmuted = normalizeSettings({ webhookUrl: HOOK });
  r = planNotifications([a('1'), other('k1'), other('k2', { end: now + 3600e3 })], r.state, unmuted, now + 120e3);
  assert.deepEqual(r.events, [], 'turning it back on does not announce old assignments');
  r = planNotifications([a('1'), other('k1'), other('k3')], r.state, unmuted, now + 180e3);
  assert.deepEqual(kinds(r.events), ['publish:k3'], 'new ones are announced again');
  assert.deepEqual(normalizeSettings({ excludedCourses: ['a', 'a', 3, ''] }).excludedCourses, ['a']);
});

test('the notifier stores the course list and can send the current list', async () => {
  const w = webclass(), storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  const notifier = createAssignmentNotifier({ storage, fetch: w.fetch, getSite: async () => SITE, now: () => now, wait: async () => {} });
  await notifier.check();
  assert.deepEqual(storage.values[NOTIFY_STATE_KEY].courses, [{ id: '26sbb000001', name: 'サンプル演習(木4、山田、2026年度後期後半)_sbb000001', pending: 1, active: true }]);
  const result = await notifier.list();
  assert.equal(result.ok, true); assert.equal(result.pending, 1);
  const posts = w.calls.filter(c => c.url === HOOK).map(c => JSON.parse(c.options.body));
  assert.equal(posts.at(-1).embeds[0].title, '📋 未提出の課題');
  storage.values[NOTIFY_SETTINGS_KEY].excludedCourses = ['26sbb000001'];
  assert.equal((await notifier.list()).pending, 0);
  assert.match(w.calls.filter(c => c.url === HOOK).map(c => JSON.parse(c.options.body)).at(-1).embeds[0].description, /未提出の課題はありません/);
});

test('urgency marks follow the earlier bot: red under a day, yellow under three days', async () => {
  const { urgency } = await import('../assignment-notify.js');
  assert.equal(urgency(now + 23 * 3600e3, now).mark, '🔴');
  assert.equal(urgency(now + 71 * 3600e3, now).mark, '🟡');
  assert.equal(urgency(now + 80 * 3600e3, now).mark, '🟢');
  assert.equal(urgency(null, now).text, '締切なし');
});

test('a report counts as submitted only when マイレポート lists it; other kinds use the answer time', async () => {
  const w = webclass();
  let { assignments } = await collectAssignments({ fetch: w.fetch, site: SITE, now });
  assert.equal(assignments.find(a => a.name === '第1回レポート').submitted, false, 'opened but not submitted');
  w.reported.set(ID(1), [1, 3]);
  ({ assignments } = await collectAssignments({ fetch: w.fetch, site: SITE, now }));
  let p = assignments.find(a => a.name === '第1回レポート');
  assert.deepEqual([p.submitted, p.questions, p.submittedQuestions], [false, 3, [1, 3]], '2 of 3 問 is not submitted');
  w.reported.set(ID(1), [1, 2, 3]);
  ({ assignments } = await collectAssignments({ fetch: w.fetch, site: SITE, now }));
  assert.equal(assignments.find(a => a.name === '第1回レポート').submitted, true, 'all 問 submitted');
  w.contents['26sbb000001'].push({ contents_id: ID(4), contents_name: '授業アンケート', start_date: '2026-12-01 00:00:00', end_date: '2026-12-20 23:59:59', scores: [{ answer_datetime: '2026-12-05 10:00:00' }] });
  ({ assignments } = await collectAssignments({ fetch: w.fetch, site: SITE, now }));
  const survey = assignments.find(a => a.name === '授業アンケート');
  assert.deepEqual([survey.kind, survey.submitted], ['アンケート', true]);
});

test('courses without open assignments are not opened', async () => {
  const w = webclass();
  w.contents['26sbb000001'] = [{ contents_id: ID(5), contents_name: '終わった課題', start_date: '2026-10-01 00:00:00', end_date: '2026-10-08 23:59:59', scores: [{ answer_datetime: null }] }];
  await collectAssignments({ fetch: w.fetch, site: SITE, now });
  assert.ok(!w.calls.some(c => /course\.php/.test(c.url)));
});

test('progress text for multi-問 reports', async () => {
  const { progressText, parseQuestionCount, parseMyReports } = await import('../assignment-notify.js');
  assert.equal(progressText({ questions: 3, submittedQuestions: [1] }), '1/3問提出（未提出：問2・問3）');
  assert.equal(progressText({ questions: 3, submittedQuestions: [1, 2, 3] }), '3/3問提出');
  assert.equal(progressText({ questions: null, submittedQuestions: [] }), '');
  assert.equal(progressText({ questions: 1, submittedQuestions: [] }), '');
  // Real page text: "配点:02. ( 未 )" must not be read as 問2 twice or as 問02.
  assert.equal(parseQuestionCount('<p>◇得点0/0</p><p>設問結果 / 解説</p><div>1. ( 未 ) 得点:0 / 配点:0</div><div>2. ( 未 ) 得点:0 / 配点:0</div><div>3. ( 未 ) 得点:0 / 配点:0</div>'), 3);
  assert.equal(parseQuestionCount('<p>結果はありません</p>'), null);
  const r = parseMyReports(`<tr><th>課題名</th></tr><tr><td><a href="/webclass/course.php/x/contents/${'a'.repeat(32)}/">A</a></td><td>2</td></tr><tr><td><a href="/webclass/course.php/x/contents/${'a'.repeat(32)}/">A</a></td><td>1</td></tr>`);
  assert.deepEqual([...r.get('a'.repeat(32))].sort(), [1, 2]);
});

test('a multi-問 notification shows which 問 are missing', () => {
  const [e] = buildEmbeds([{ kind: 'remind', hours: 24, assignment: a('m', { kind: 'レポート', questions: 3, submittedQuestions: [1] }) }], { site: SITE, now });
  assert.deepEqual(e.fields.find(f => f.name === '提出状況').value, '1/3問提出（未提出：問2・問3）');
});

test('a missing 問 is pointed out once per state', () => {
  let { state } = planNotifications([], {}, settings, now);
  const partial = (done, extra = {}) => a('q', { kind: 'レポート', questions: 3, submittedQuestions: done, ...extra });
  let r = planNotifications([partial([])], state, settings, now);
  assert.deepEqual(kinds(r.events), ['publish:q'], 'a brand-new assignment gets one message');
  r = planNotifications([partial([1])], r.state, settings, now + 60e3);
  assert.deepEqual(r.events.map(e => [e.kind, e.missing]), [['partial', [2, 3]]]);
  r = planNotifications([partial([1])], r.state, settings, now + 120e3);
  assert.deepEqual(r.events, [], 'same state is not repeated');
  r = planNotifications([partial([1, 3])], r.state, settings, now + 180e3);
  assert.deepEqual(r.events.map(e => [e.kind, e.missing]), [['partial', [2]]], 'only 問2 left');
  const [embed] = buildEmbeds(r.events, { site: SITE, now });
  assert.match(embed.description, /問2がまだ提出されていません/);
  assert.equal(embed.fields.find(f => f.name === '提出状況').value, '2/3問提出（未提出：問2）');
});

test('same file name on different 問 asks once after everything is submitted', () => {
  let { state } = planNotifications([a('d', { submitted: true })], {}, settings, now);
  const full = files => a('d', { kind: 'レポート', questions: 3, submittedQuestions: [1, 2, 3], submitted: true, files });
  let r = planNotifications([full({ 1: 'ws.pdf', 2: 'map.pdf', 3: 'WS.pdf ' })], state, settings, now);
  assert.deepEqual(r.events.map(e => [e.kind, e.duplicates.map(d => d.questions)]), [['duplicate', [[1, 3]]]]);
  const [embed] = buildEmbeds(r.events, { site: SITE, now });
  assert.match(embed.description, /問1と問3に「ws\.pdf」/);
  assert.doesNotMatch(embed.description, /意図どおり|1回だけ/);
  assert.match(embed.fields.find(f => f.name === '提出ファイル').value, /問2：map\.pdf/);
  r = planNotifications([full({ 1: 'ws.pdf', 2: 'map.pdf', 3: 'ws.pdf' })], r.state, settings, now + 60e3);
  assert.deepEqual(r.events, [], 'never asked twice, even if the names stay the same');
  r = planNotifications([full({ 1: 'a.pdf', 2: 'b.pdf', 3: 'c.pdf' })], { ...r.state, duplicateWarned: {} }, settings, now);
  assert.deepEqual(r.events, [], 'different names: nothing to ask');
});

test('マイレポート file names: the latest row per 問, the first link in the cell', async () => {
  const { parseMyReports } = await import('../assignment-notify.js');
  const id = 'b'.repeat(32), row = (q, file, date) => `<tr><td><a href="/webclass/course.php/x/contents/${id}/">課題</a></td><td>${q}</td><td><a href="f">${file}</a> <a href="t">添削.pdf</a></td><td>${date}</td><td>未</td><td>未/0</td></tr>`;
  const r = parseMyReports(row(1, 'old.pdf', '2026-12-01 10:00:00') + row(1, 'new.pdf', '2026-12-02 10:00:00') + row(2, 'two&amp;b.pdf', '2026-12-01 11:00:00'));
  assert.deepEqual(r.files.get(id), { 1: 'new.pdf', 2: 'two&b.pdf' });
});

test('same file = same name, extension and size', () => {
  let { state } = planNotifications([], {}, settings, now);
  const full = (files, fileSizes) => a('z', { kind: 'レポート', questions: 3, submittedQuestions: [1, 2, 3], submitted: true, files, fileSizes });
  const names = { 1: 'ws.pdf', 2: 'ws.pdf', 3: 'map.pdf' };
  assert.deepEqual(planNotifications([full(names, { 1: 1000, 2: 2000 })], state, settings, now).events, [], 'same name, different size: different files');
  let r = planNotifications([full(names, { 1: 455330, 2: 455330 })], state, settings, now);
  assert.deepEqual(r.events.map(e => e.duplicates), [[{ name: 'ws.pdf', size: 455330, questions: [1, 2] }]]);
  const [embed] = buildEmbeds(r.events, { site: SITE, now });
  assert.match(embed.description, /問1と問2に「ws\.pdf」（445KB）/);
  assert.match(embed.fields.find(f => f.name === '提出ファイル').value, /問1：ws\.pdf（445KB）/);
  assert.equal(embed.fields.some(f => f.name === 'リンク'), false);
  assert.deepEqual(planNotifications([full({ 1: 'ws.pdf', 2: 'ws.docx', 3: 'x.pdf' }, {})], state, settings, now).events, [], 'different extension');
  assert.equal(planNotifications([full(names, {})], state, settings, now).events.length, 1, 'unknown sizes fall back to the name');
});

test('file sizes are asked with HEAD only for 問 sharing a name', async () => {
  const w = webclass();
  w.reported.set(ID(1), [1, 2, 3]);
  const original = w.fetch, heads = [];
  const names = { 1: 'ws.pdf', 2: 'ws.pdf', 3: 'map.pdf' }, sizes = { 1: 455330, 2: 455330, 3: 9 };
  const fetch = async (url, options = {}) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/my-reports')) {
      const rows = [1, 2, 3].map(q => `<tr><td><a href="/webclass/course.php/26sbb000001/contents/${ID(1)}/">P</a></td><td>${q}</td><td><a href="/webclass/course.php/26sbb000001/my-reports/download?file=${q}&amp;filename=${names[q]}">${names[q]}</a></td><td>2026-12-06 10:0${q}:00</td><td>未</td><td>未/0</td></tr>`).join('');
      return { ok: true, status: 200, text: async () => '<table>' + rows + '</table>' };
    }
    if (u.pathname.endsWith('/my-reports/download')) {
      assert.equal(options.method, 'HEAD', 'files are never downloaded');
      heads.push(u.searchParams.get('file'));
      return { ok: true, status: 200, headers: { get: k => k === 'content-length' ? String(sizes[u.searchParams.get('file')]) : null } };
    }
    return original(url, options);
  };
  const { assignments } = await collectAssignments({ fetch, site: SITE, now });
  const p = assignments.find(x => x.name === '第1回レポート');
  assert.deepEqual([p.submitted, p.fileSizes], [true, { 1: 455330, 2: 455330 }]);
  assert.deepEqual(heads.sort(), ['1', '2']);
});

test('which courses are running: current term, activity within 2 weeks, or an open/upcoming assignment', async () => {
  const { inTerm, lastActivity, courseSummary } = await import('../assignment-notify.js');
  const at = s => parseJST(s);
  const dec6 = at('2026-12-06 16:00:00');
  // Codes seen in WebClass: 3 前期前半, 4 前期後半, 5 後期前半, 6 後期後半, 2 後期, 0 通年・その他.
  assert.equal(inTerm({ year: 2026, semester: 6 }, dec6), true);
  assert.equal(inTerm({ year: 2026, semester: 2 }, dec6), true);
  assert.equal(inTerm({ year: 2026, semester: 5 }, dec6), false);
  assert.equal(inTerm({ year: 2026, semester: 3 }, dec6), false);
  assert.equal(inTerm({ year: 2026, semester: 0 }, dec6), false);
  assert.equal(inTerm({ year: 2026, semester: 6 }, at('2027-01-20 10:00:00')), true, '後期後半 runs into January');
  assert.equal(lastActivity([{ updated: '2026-11-30 10:00:00', end_date: '2027-01-01 00:00:00' }], dec6), at('2026-11-30 10:00:00'), 'future dates are not activity');
  const courses = [
    { id: 'ai', name: '人工知能(月1・木1、山田、2026年度前期前半)_saa311106', year: 2026, semester: 3, lastActivity: at('2026-06-07 00:00:00') },
    { id: 'cg', name: 'コンピュータグラフィックス(火4・金4、山田、2026年度後期前半)_x', year: 2026, semester: 5, lastActivity: at('2026-11-30 12:00:00') },
    { id: 'sec', name: '情報セキュリティ(木4、山田、2026年度後期前半)_x', year: 2026, semester: 5, lastActivity: at('2026-11-20 12:00:00') },
    { id: 'alg', name: '代数学(3)(金5、山田、2026年度後期)_x', year: 2026, semester: 2, lastActivity: at('2026-11-20 12:00:00') },
    { id: 'kyo', name: '教学課　手続き用', year: 2026, semester: 0, lastActivity: at('2026-08-01 00:00:00') },
    { id: 'lab', name: '応用数理研究室', year: 2026, semester: 0, lastActivity: at('2026-12-03 17:20:00') }
  ];
  const upcoming = [{ courseId: 'kyo', mine: true, submitted: false, start: at('2026-08-01 00:00:00'), end: at('2027-01-25 17:00:59') },
    { courseId: 'ai', mine: true, submitted: true, start: at('2026-04-01 00:00:00'), end: at('2027-03-31 23:59:59') }]; // done long ago
  const result = Object.fromEntries(courseSummary(courses, upcoming, dec6).map(c => [c.id, c.active]));
  assert.deepEqual(result, { ai: false, cg: true, sec: false, alg: true, kyo: true, lab: true });
});

test('a list request during a running check still sends the list', async () => {
  const w = webclass(), storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  const notifier = createAssignmentNotifier({ storage, fetch: w.fetch, getSite: async () => SITE, now: () => now, wait: async () => {} });
  await notifier.check(); // initialize
  const before = w.calls.filter(c => c.url === HOOK).length;
  const [, listed] = await Promise.all([notifier.check(), notifier.list()]);
  assert.equal(listed.ok, true);
  const posts = w.calls.filter(c => c.url === HOOK).slice(before).map(c => JSON.parse(c.options.body));
  assert.ok(posts.some(p => p.embeds?.[0]?.title === '📋 未提出の課題'), 'the list was sent');
});

test('one unreadable course page does not stop the check, and its answered items count as unsubmitted', async () => {
  const w = webclass();
  const fetch = async (url, options) => { if (/\/course\.php\/26sbb000001\/login/.test(url)) return { ok: false, status: 500, text: async () => '' }; return w.fetch(url, options); };
  const { assignments } = await collectAssignments({ fetch, site: SITE, now });
  const p = assignments.find(a => a.name === '第1回レポート');
  assert.deepEqual([p.submitted, p.statusUnknown], [false, true]);
});

test('missing WebClass access is reported once', async () => {
  const w = webclass(), storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  let allowed = false;
  const notifier = createAssignmentNotifier({ storage, fetch: w.fetch, getSite: async () => SITE, hasAccess: async () => allowed, now: () => now, wait: async () => {} });
  await notifier.check(); await notifier.check();
  const notes = w.calls.filter(c => c.url === HOOK).map(c => JSON.parse(c.options.body).content).filter(Boolean);
  assert.equal(notes.length, 1); assert.match(notes[0], /アクセスが許可されていない/);
  allowed = true; await notifier.check();
  assert.equal(storage.values[NOTIFY_STATE_KEY].accessNotified, false, 'reset after access returns');
});

test('HTML entities in マイレポート file names are decoded', async () => {
  const { parseMyReports, decodeEntities } = await import('../assignment-notify.js');
  assert.equal(decodeEntities('A&#039;s &amp; B&quot;&lt;1&gt;&#x41;'), 'A\'s & B"<1>A');
  const id = 'c'.repeat(32);
  const r = parseMyReports(`<tr><td><a href="/webclass/course.php/x/contents/${id}/">課題</a></td><td>1</td><td><a href="/dl?file=1&amp;filename=a">Bob&#039;s report.pdf</a></td><td>2026-12-01 10:00:00</td></tr>`);
  assert.equal(r.files.get(id)[1], "Bob's report.pdf");
  assert.equal(r.links.get(id)[1], '/dl?file=1&filename=a');
});

test('WebClass URL setting', async () => {
  const { normalizeSite, siteOrigins, DEFAULT_SITE } = await import('../assignment-notify.js');
  assert.equal(normalizeSite('https://webclass.example.ac.jp/webclass'), 'https://webclass.example.ac.jp/webclass/');
  assert.equal(normalizeSite('https://webclass.example.ac.jp/webclass/?acs_=x#a'), 'https://webclass.example.ac.jp/webclass/');
  assert.equal(normalizeSite('http://webclass.example.ac.jp/'), '', 'https only');
  assert.equal(normalizeSite('https://user:pass@example.ac.jp/'), '');
  assert.equal(normalizeSettings({ site: 'nonsense' }).site, DEFAULT_SITE);
  assert.deepEqual(siteOrigins('https://webclass.example.ac.jp/webclass/'), ['https://webclass.example.ac.jp/*']);
});

test('expired login: one quiet re-login, then retry; a failed try waits before the next', async () => {
  const good = webclass(), bad = webclass({ login: true });
  let signedIn = false, tries = 0, clock = now;
  const fetch = (url, options) => (signedIn ? good : bad).fetch(url, options);
  const storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  const relogin = async site => { assert.equal(site, SITE); tries++; signedIn = true; return true; };
  const notifier = createAssignmentNotifier({ storage, fetch, getSite: async () => SITE, relogin, now: () => clock, wait: async () => {} });
  const result = await notifier.check();
  assert.equal(result.ok, true); assert.equal(tries, 1);
  assert.equal(bad.calls.filter(c => c.url === HOOK).length + good.calls.filter(c => c.url === HOOK && /ログイン/.test(c.options.body)).length, 0, 'no login warning');

  // The identity provider wants a password: warn once, and do not reopen the page every 30 minutes.
  signedIn = false;
  const failing = async () => { tries++; return true; };
  const store2 = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  const n2 = createAssignmentNotifier({ storage: store2, fetch: bad.fetch, getSite: async () => SITE, relogin: failing, now: () => clock, wait: async () => {} });
  tries = 0;
  assert.equal((await n2.check()).ok, false); assert.equal(tries, 1);
  clock += 30 * 60e3; await n2.check(); assert.equal(tries, 1, 'not retried right away');
  clock += RELOGIN_RETRY_MS; await n2.check(); assert.equal(tries, 2, 'retried after the wait');
  assert.equal(bad.calls.filter(c => c.url === HOOK).length, 1, 'login warning only once');

  // Turned off in the settings: never opened.
  const store3 = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK, autoLogin: false } });
  tries = 0;
  await createAssignmentNotifier({ storage: store3, fetch: bad.fetch, getSite: async () => SITE, relogin: failing, now: () => clock, wait: async () => {} }).check();
  assert.equal(tries, 0);
});

import { listedAssignments, parseListDays } from '../assignment-notify.js';

test('the summary list leaves out deadlines further than listDays (default 14), keeps undated ones', () => {
  assert.equal(normalizeSettings({}).listDays, 14);
  assert.equal(parseListDays('３０日'), 30);
  assert.equal(parseListDays('all'), 0);
  assert.equal(parseListDays('400'), null);
  assert.equal(normalizeSettings({ listDays: 'x' }).listDays, 14);
  assert.equal(normalizeSettings({ listDays: 0 }).listDays, 0);
  const far = a('far', { end: now + 30 * 864e5 }), near = a('near', { end: now + 13 * 864e5 }), none = a('none', { end: null });
  const listed = listedAssignments([near, far, none], settings, now);
  assert.deepEqual(listed.assignments.map(x => x.id), ['near', 'none']);
  assert.equal(listed.hidden, 1);
  assert.equal(listedAssignments([near, far], normalizeSettings({ listDays: 0 }), now).hidden, 0);
  const { events } = planNotifications([near, far], {}, settings, now);
  assert.deepEqual(events[0].assignments.map(x => x.id), ['near']);
  const [embed] = buildEmbeds(events, { site: SITE, now });
  assert.match(embed.description, /未提出の課題（1件）/);
  assert.match(embed.description, /締め切りが14日より先の課題1件は省略しています/);
  const [empty] = buildEmbeds([{ kind: 'summary', ...listedAssignments([far], settings, now) }], { site: SITE, now });
  assert.match(empty.description, /^締め切りが14日以内の未提出の課題はありません。/);
});

import { isIgnored, parseKeywords, courseSummary } from '../assignment-notify.js';

test('course evaluation surveys are not treated as assignments', () => {
  const survey = x => a(x, { name: '2026年度後期 授業 アンケート', end: now + 2 * 3600e3 });
  assert.equal(isIgnored(survey('s'), settings), true, 'spaces and width are ignored');
  assert.equal(isIgnored(a('x', { name: '授業評価アンケート（後期後半）' }), settings), true);
  assert.equal(isIgnored(a('x', { name: '04-4 第4回振り返りと質問' }), settings), false);
  assert.deepEqual(normalizeSettings({ ignoredKeywords: [] }).ignoredKeywords, [], 'the user may clear the list');
  assert.deepEqual(parseKeywords('授業アンケート、 ｱﾝｹｰﾄ, アンケート'), ['授業アンケート', 'アンケート']);
  let r = planNotifications([a('1'), survey('s1')], {}, settings, now);
  assert.deepEqual(r.events[0].assignments.map(x => x.id), ['1']);
  r = planNotifications([a('1'), survey('s1'), survey('s2')], r.state, settings, now + 60e3);
  assert.deepEqual(r.events, [], 'no publish or reminder for a survey');
  const summary = courseSummary([{ id: 'c1', name: 'c', year: 2026, semester: 6, lastActivity: null }], [a('1'), survey('s1')], now, settings);
  assert.equal(summary[0].pending, 1);
  r = planNotifications([a('1'), survey('s1'), survey('s2')], r.state, normalizeSettings({ webhookUrl: HOOK, ignoredKeywords: [] }), now + 120e3);
  assert.deepEqual(r.events, [], 'clearing the list does not announce old surveys');
});

test('checks are on the :00/:30 grid', async () => {
  const { nextNotifySlot, onNotifySlot } = await import('../assignment-notify.js');
  const at = (h, m, sec = 0) => Date.UTC(2026, 11, 8, h - 9, m, sec); // JST
  assert.equal(nextNotifySlot(at(23, 47)), at(24, 0));
  assert.equal(nextNotifySlot(at(12, 0)), at(12, 30), 'exactly on a slot: the next one');
  assert.equal(nextNotifySlot(at(12, 0, 1)), at(12, 30));
  assert.equal(nextNotifySlot(at(12, 29, 59)), at(12, 30));
  assert.ok(onNotifySlot(at(12, 30)) && onNotifySlot(at(12, 30, 40)) && onNotifySlot(at(12, 29, 30)));
  assert.ok(!onNotifySlot(at(12, 17)) && !onNotifySlot(at(12, 32)));
});

test('just after sleep: no network means a quick retry, and nothing is posted to Discord', async () => {
  const w = webclass(), storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  let down = true;
  const fetch = async (url, options) => { if (down) throw new TypeError('Failed to fetch'); return w.fetch(url, options); };
  const notifier = createAssignmentNotifier({ storage, fetch, getSite: async () => SITE, now: () => now, wait: async () => {} });
  const failed = await notifier.check();
  assert.equal(failed.ok, false);
  assert.equal(failed.retrySoon, true);
  assert.match(failed.error, /WebClassに接続できませんでした/);
  assert.equal(storage.values[NOTIFY_STATE_KEY].retrySoon, undefined, 'the retry flag is not stored');
  down = false;
  const ok = await notifier.check();
  assert.equal(ok.ok, true);
  assert.equal(ok.retrySoon, undefined);
});

test('offline: nothing is requested and a retry is asked for', async () => {
  const w = webclass(), storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  const result = await createAssignmentNotifier({ storage, fetch: w.fetch, getSite: async () => SITE, now: () => now, isOnline: () => false }).check();
  assert.equal(result.retrySoon, true);
  assert.equal(w.calls.length, 0);
});

test('a Discord network failure is retried soon; WebClass under maintenance (503) and a broken webhook URL are not', async () => {
  const w = webclass(), storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  const busy = async (url, options) => url.startsWith(SITE) ? { ok: false, status: 503, text: async () => '' } : w.fetch(url, options);
  const maintenance = await createAssignmentNotifier({ storage, fetch: busy, getSite: async () => SITE, now: () => now }).check();
  assert.equal(maintenance.retrySoon, undefined, 'not asked again every 2 minutes');
  assert.match(maintenance.error, /503/);
  const s2 = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  const noDiscord = async (url, options) => { if (url === HOOK) throw new TypeError('Failed to fetch'); return w.fetch(url, options); };
  const r2 = await createAssignmentNotifier({ storage: s2, fetch: noDiscord, getSite: async () => SITE, now: () => now, wait: async () => {} }).check();
  assert.equal(r2.retrySoon, true);
  assert.match(r2.error, /Discordに送信できませんでした/);
  assert.equal(s2.values[NOTIFY_STATE_KEY].initialized, undefined, 'nothing is marked as sent');
  const s3 = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  const gone = async (url, options) => url === HOOK ? { ok: false, status: 404, json: async () => ({}) } : w.fetch(url, options);
  assert.equal((await createAssignmentNotifier({ storage: s3, fetch: gone, getSite: async () => SITE, now: () => now, wait: async () => {} }).check()).retrySoon, undefined);
});

import { embedBatches, embedSize, EMBED_TOTAL_LIMIT } from '../assignment-notify.js';
test('embeds are sent in messages of at most 10 embeds and 6000 characters', () => {
  const big = i => ({ title: 't' + i, description: 'x'.repeat(3900), fields: [{ name: '提出ファイル', value: 'y'.repeat(1000) }] });
  const batches = embedBatches([big(1), big(2), big(3)]);
  assert.equal(batches.length, 3, 'two long embeds never share a message');
  for (const b of batches) assert.ok(b.reduce((n, e) => n + embedSize(e), 0) <= 6000);
  const small = Array.from({ length: 25 }, (_, i) => ({ title: 'a' + i, description: 'b'.repeat(100) }));
  assert.deepEqual(embedBatches(small).map(b => b.length), [10, 10, 5]);
  const summary = buildEmbeds([{ kind: 'summary', assignments: Array.from({ length: 30 }, (_, i) => a(String(i), { name: 'x'.repeat(300) })) }], { site: SITE, now })[0];
  assert.ok(embedSize(summary) <= EMBED_TOTAL_LIMIT, 'the longest single embed still fits one message');
});

test('a connection cut while reading WebClass\'s answer asks for a quick retry', async () => {
  const storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  const fetch = async () => ({ ok: true, status: 200, text: async () => { throw new TypeError('network error'); } });
  const result = await createAssignmentNotifier({ storage, fetch, getSite: async () => SITE, now: () => now }).check();
  assert.equal(result.retrySoon, true);
  assert.match(result.error, /受信の途中で切れました/);
  assert.equal(storage.values[NOTIFY_STATE_KEY].loginNotified, undefined, 'not mistaken for an expired login');
});

const coursePages = calls => calls.filter(c => c.url.includes('/course.php/'));
const webclassCalls = calls => calls.filter(c => c.url.startsWith(SITE));
const hookBodies = calls => calls.filter(c => c.url === HOOK).map(c => c.options.body);

test('a WebClass tab that is open but not in use: no course is entered, and the last course status is used', async () => {
  const w = webclass();
  const storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  let use = 'none', tries = 0;
  const make = fetch => createAssignmentNotifier({ storage, fetch, getSite: async () => SITE, now: () => now, wait: async () => {},
    activity: async site => { assert.equal(site, SITE); return use; }, relogin: async () => { tries++; return true; } });

  // No tab: the course pages are read and remembered. Every 問 of the report has been submitted.
  w.reported.set(ID(1), [1, 2, 3]);
  let result = await make(w.fetch).check();
  assert.equal(result.ok, true); assert.equal(result.pending, 0);
  assert.ok(coursePages(w.calls).length > 0);
  assert.equal(storage.values[NOTIFY_STATE_KEY].courseStatus[ID(1)].submitted, true);

  // Tab open: only the score API is read, and the report still counts as submitted (not "answered = unknown").
  use = 'open'; w.calls.length = 0;
  result = await make(w.fetch).check();
  assert.equal(result.ok, true); assert.equal(result.pending, 0);
  assert.deepEqual(coursePages(w.calls), [], 'course.php is never requested while WebClass is open');
  assert.equal(storage.values[NOTIFY_STATE_KEY].courseStatus[ID(1)].submitted, true, 'kept for later checks');
  assert.equal(storage.values[NOTIFY_STATE_KEY].coursesSkipped, undefined, 'nothing needed reading: the report is known submitted');
  w.reported.set(ID(1), [1]); delete storage.values[NOTIFY_STATE_KEY].courseStatus[ID(1)];
  await make(w.fetch).check();
  assert.equal(storage.values[NOTIFY_STATE_KEY].coursesSkipped, true, 'an unknown report was left unread');
  w.reported.set(ID(1), [1, 2, 3]); use = 'none';
  await make(w.fetch).check();
  assert.equal(storage.values[NOTIFY_STATE_KEY].coursesSkipped, undefined);
  use = 'open';

  // A tab left open has lost the same session when the API answers with the login page: signing in again is fine.
  const bad = webclass({ login: true });
  await make(bad.fetch).check();
  assert.equal(tries, 1);
  // In use (only the settings button checks then): no single sign-on, and the re-login wait is not used up.
  use = 'active'; tries = 0; delete storage.values[NOTIFY_STATE_KEY].reloginAt;
  result = await make(bad.fetch).check({ manual: true });
  assert.equal(result.ok, false); assert.equal(tries, 0);
  assert.equal(storage.values[NOTIFY_STATE_KEY].reloginAt, undefined);
  use = 'open';

  // If the tabs cannot be checked, assume a tab is open.
  const unknown = createAssignmentNotifier({ storage: memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } }), fetch: w.fetch, getSite: async () => SITE, now: () => now, wait: async () => {},
    activity: async () => { throw Error('no tabs'); } });
  w.calls.length = 0;
  assert.equal((await unknown.check()).ok, true);
  assert.deepEqual(coursePages(w.calls), []);
});

test('without a remembered status, an answered report is still treated as unsubmitted while courses cannot be entered', async () => {
  const w = webclass();
  const { assignments: list } = await collectAssignments({ fetch: w.fetch, site: SITE, now, canEnterCourse: async () => false });
  const report = list.find(x => x.id === ID(1));
  assert.deepEqual([report.submitted, report.statusUnknown], [false, true]);
});

test('WebClass in use: nothing is requested from WebClass, reminders come from the last check, and the wait is capped', async () => {
  const w = webclass();
  const storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  let use = 'none', clock = now;
  const notifier = createAssignmentNotifier({ storage, fetch: w.fetch, getSite: async () => SITE, now: () => clock, wait: async () => {}, activity: async () => use });
  assert.equal((await notifier.check()).ok, true);
  const last = storage.values[NOTIFY_STATE_KEY].lastAssignments;
  assert.equal(last.time, now);
  assert.deepEqual(last.items.map(x => x.id), [ID(1)], 'only our own assignments are kept');

  // In use: no request to WebClass at all; tried again in a few minutes.
  use = 'active'; w.calls.length = 0;
  let result = await notifier.check();
  assert.deepEqual([result.ok, result.deferred, result.retryInMinutes], [false, true, ACTIVE_RETRY_MINUTES]);
  assert.deepEqual(webclassCalls(w.calls), []);
  assert.equal(storage.values[NOTIFY_STATE_KEY].deferredSince, now);
  assert.equal(storage.values[NOTIFY_STATE_KEY].lastCheck, now, 'the last real check time is kept');

  // The 24-hour reminder of the report (due 12/9 23:59) is sent from the last check, saying so.
  clock = parseJST('2026-12-09 00:30:00');
  storage.values[NOTIFY_STATE_KEY].deferredSince = clock - 60e3;
  result = await notifier.check();
  assert.equal(result.deferred, true);
  const sent = hookBodies(w.calls);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /第1回レポート/); assert.match(sent[0], /確認時点の情報/);
  assert.deepEqual(webclassCalls(w.calls), []);
  // Not sent twice.
  await notifier.check();
  assert.equal(hookBodies(w.calls).length, 1);

  // !list while in use answers from the last check.
  const list = await notifier.list();
  assert.equal(list.ok, true); assert.equal(list.asOf, now);
  assert.match(hookBodies(w.calls).at(-1), /確認時点/);
  assert.deepEqual(webclassCalls(w.calls), []);

  // The button on the settings page checks now (still without entering courses, since a tab is open).
  result = await notifier.check({ manual: true });
  assert.equal(result.ok, true);
  assert.ok(webclassCalls(w.calls).length > 0); assert.deepEqual(coursePages(w.calls), []);
  assert.equal(storage.values[NOTIFY_STATE_KEY].deferredSince, undefined);

  // In use for longer than MAX_DEFER_MS: the score API is read once anyway.
  w.calls.length = 0;
  await notifier.check();
  assert.deepEqual(webclassCalls(w.calls), []);
  clock += MAX_DEFER_MS;
  result = await notifier.check();
  assert.equal(result.ok, true);
  assert.ok(webclassCalls(w.calls).length > 0); assert.deepEqual(coursePages(w.calls), []);
});

test('courses are entered only when something there is unknown, and question counts are not read twice', async () => {
  const w = webclass();
  const storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  const notifier = createAssignmentNotifier({ storage, fetch: w.fetch, getSite: async () => SITE, now: () => now, wait: async () => {} });
  await notifier.check();
  const results = calls => calls.filter(c => /\/results|question_results/.test(c.url));
  assert.ok(results(w.calls).length > 0);
  // The report is not submitted yet: the course is entered again, but the number of 問 is known.
  w.calls.length = 0;
  await notifier.check();
  assert.ok(coursePages(w.calls).length > 0); assert.deepEqual(results(w.calls), []);
  // Once every 問 is submitted, nothing in the course is unknown: it is not entered any more.
  w.reported.set(ID(1), [1, 2, 3]);
  await notifier.check();
  assert.equal(storage.values[NOTIFY_STATE_KEY].courseStatus[ID(1)].submitted, true);
  w.calls.length = 0;
  const result = await notifier.check();
  assert.equal(result.pending, 0);
  assert.deepEqual(coursePages(w.calls), []);
  // A new assignment in the course makes it worth entering again.
  w.contents['26sbb000001'].push({ contents_id: ID(5), contents_name: '第2回レポート', start_date: '2026-12-05 00:00:00', end_date: '2026-12-20 23:59:59', scores: [{ answer_datetime: null }] });
  w.calls.length = 0;
  await notifier.check();
  assert.ok(coursePages(w.calls).length > 0);
});

test('requests to WebClass are spaced out', async () => {
  const w = webclass(), gaps = [];
  await collectAssignments({ fetch: w.fetch, site: SITE, now, pause: async () => { gaps.push(w.calls.length); } });
  assert.equal(gaps.length, webclassCalls(w.calls).length - 1, 'one pause between every two requests');
  const storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } }), waits = [];
  await createAssignmentNotifier({ storage, fetch: webclass().fetch, getSite: async () => SITE, now: () => now, wait: async ms => { waits.push(ms); } }).check();
  assert.ok(waits.length > 0 && waits.every(ms => ms === REQUEST_GAP_MS));
});

test('a maintenance page is not an expired login: no single sign-on, no login warning', async () => {
  let tries = 0;
  const fetch = async url => url.startsWith('https://discord.com/') ? { ok: true, status: 204, json: async () => ({}) }
    : { ok: true, status: 200, text: async () => '<html><body>ただいまシステムメンテナンス中です</body></html>' };
  const storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  const result = await createAssignmentNotifier({ storage, fetch, getSite: async () => SITE, now: () => now, wait: async () => {}, relogin: async () => { tries++; return true; } }).check();
  assert.equal(result.ok, false); assert.match(result.error, /メンテナンス/);
  assert.equal(result.retrySoon, undefined, 'waits for the next :00/:30');
  assert.equal(tries, 0); assert.equal(storage.values[NOTIFY_STATE_KEY].loginNotified, undefined);
});

test('a short assignment open now, or an answer just recorded, means WebClass may be in use on another device', () => {
  const quiz = a('q', { start: now - 5 * 60e3, end: now + 10 * 60e3 }), long = a('l', { start: now - 864e5, end: now + 864e5 });
  assert.equal(quietUntil([long, quiz], now), quiz.end);
  assert.equal(quietUntil([long], now), null, 'a report open for days is not');
  assert.equal(quietUntil([a('x', { start: now + 60e3, end: now + 20 * 60e3 })], now), null, 'not open yet');
  assert.equal(quietUntil([a('x', { start: now - 60e3, end: now + 20 * 60e3, mine: false })], now), null, 'not ours');
  assert.equal(quietUntil([a('x', { start: now - QUIET_WINDOW_MS - 1, end: now + 60e3 })], now), null);
  assert.equal(recentlyAnswered([a('x', { answeredAt: now - 10 * 60e3 })], now), true);
  assert.equal(recentlyAnswered([a('x', { answeredAt: now - RECENT_ANSWER_MS - 1 })], now), false);
  assert.equal(recentlyAnswered([a('x', { answeredAt: null })], now), false);
});

test('while a test with a short window is open, WebClass is not contacted at all and the check resumes when it closes', async () => {
  const w = webclass();
  w.contents['26sbb000001'].push({ contents_id: ID(6), contents_name: '第1回小テスト', time_limit: '10', start_date: '2026-12-06 14:10:00', end_date: '2026-12-06 14:25:00', scores: [{ answer_datetime: null }] });
  const storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  let clock = now;
  const notifier = createAssignmentNotifier({ storage, fetch: w.fetch, getSite: async () => SITE, now: () => clock, wait: async () => {} });
  await notifier.check();
  assert.equal(storage.values[NOTIFY_STATE_KEY].lastAssignments.items.find(x => x.id === ID(6)).timeLimit, 10);
  clock = parseJST('2026-12-06 14:15:00'); w.calls.length = 0;
  const result = await notifier.check();
  assert.equal(result.deferred, true); assert.match(result.error, /小テスト/);
  assert.equal(result.retryInMinutes, 11, 'tried again just after the window closes');
  assert.deepEqual(webclassCalls(w.calls), []);
  assert.equal(storage.values[NOTIFY_STATE_KEY].quietUntil, parseJST('2026-12-06 14:25:00'));
  // The settings button still checks (without entering courses: the test is open).
  w.calls.length = 0;
  assert.equal((await notifier.check({ manual: true })).ok, true);
  assert.deepEqual(coursePages(w.calls), []);
  // After the window: back to normal.
  clock = parseJST('2026-12-06 14:26:00'); w.calls.length = 0;
  assert.equal((await notifier.check()).ok, true);
  assert.ok(coursePages(w.calls).length > 0);
  assert.equal(storage.values[NOTIFY_STATE_KEY].quietUntil, undefined);
});

test('an answer recorded minutes ago (on any device) keeps the check out of the courses', async () => {
  const w = webclass();
  w.contents['26sbb000001'][0].scores[0].answer_datetime = '2026-12-06 13:30:00'; // 10 minutes before now
  const { skipped, elsewhere } = await collectAssignments({ fetch: w.fetch, site: SITE, now });
  assert.equal(elsewhere, true); assert.equal(skipped, true);
  assert.deepEqual(coursePages(w.calls), []);
});

test('マイレポート and course pages the student opens update the report status without any request', () => {
  const id = ID(1), other = ID(2), url = 'https://webclass.example.ac.jp/webclass/course.php/26sbb000001/my-reports?acs_=x';
  const state = { courseStatus: { [id]: { kind: 'レポート', report: true, submitted: false, submittedQuestions: [1], questions: 2 } },
    lastAssignments: { time: now, items: [a(id, { courseId: '26sbb000001', kind: 'レポート' }), a(other, { courseId: '26sbb000001' }), a('z', { courseId: 'elsewhere' })] } };
  const row = (cid, q) => `<tr><td><a href="/webclass/course.php/26sbb000001/contents/${cid}/">課題</a></td><td>${q}</td><td>f${q}.pdf</td><td>2026-12-06 10:00:00</td></tr>`;
  // Only 問1 of 2: still not submitted, but nothing changed either.
  assert.equal(applyObservedPage(state, url, `<table>${row(id, 1)}</table>`).courseStatus[id].submitted, false);
  const next = applyObservedPage(state, url, `<table>${row(id, 1)}${row(id, 2)}</table>`);
  assert.equal(next.courseStatus[id].submitted, true);
  assert.deepEqual(next.courseStatus[id].submittedQuestions, [1, 2]);
  assert.equal(next.lastAssignments.items[0].submitted, true, 'reminders from the last check stop');
  assert.equal(next.courseStatus[other], undefined, 'a content not known as a report and not listed is left alone');
  // The course page says which contents are reports.
  const course = applyObservedPage(state, 'https://webclass.example.ac.jp/webclass/course.php/26sbb000001/?acs_=x',
    `<section data-contents-id="${other}"><div class="cl-contentsList_categoryLabel">テスト</div></section>`);
  assert.deepEqual([course.courseStatus[other].kind, course.courseStatus[other].report], ['テスト', false]);
  // Other pages, other courses and login pages change nothing.
  assert.equal(applyObservedPage(state, 'https://webclass.example.ac.jp/webclass/course.php/26sbb000001/contents/x/', '<table></table>'), null);
  assert.equal(applyObservedPage(state, 'https://webclass.example.ac.jp/webclass/course.php/unknown/my-reports', '<table></table>'), null);
  assert.equal(applyObservedPage(state, url, '<html>ログイン</html>'), null);
});

test('a report submitted while WebClass is open: once マイレポート is seen, no reminder and no course entry', async () => {
  const w = webclass();
  const storage = memoryStorage({ [NOTIFY_SETTINGS_KEY]: { webhookUrl: HOOK } });
  let use = 'none';
  const notifier = createAssignmentNotifier({ storage, fetch: w.fetch, getSite: async () => SITE, now: () => now, wait: async () => {}, activity: async () => use });
  await notifier.check();
  assert.equal(storage.values[NOTIFY_STATE_KEY].courseStatus[ID(1)].submitted, false);
  use = 'open';
  const page = `<table>${[1, 2, 3].map(q => `<tr><td><a href="/webclass/course.php/26sbb000001/contents/${ID(1)}/">R</a></td><td>${q}</td><td>r.pdf</td><td>2026-12-06 13:00:00</td></tr>`).join('')}</table>`;
  assert.equal(await notifier.observe(SITE + 'course.php/26sbb000001/my-reports?acs_=x', page), true);
  w.calls.length = 0;
  const result = await notifier.check();
  assert.equal(result.pending, 0);
  assert.deepEqual(coursePages(w.calls), []);
  assert.equal(storage.values[NOTIFY_STATE_KEY].coursesSkipped, undefined);
});
