// WebClass 課題通知: Discord notifications for WebClass assignments.
// Data comes from the student's own "課題実施状況一覧" API, fetched with the browser's WebClass session.
import { splitCourseName } from './course-name.js';

export const NOTIFY_SETTINGS_KEY = 'notifySettings';
export const NOTIFY_STATE_KEY = 'assignmentNotifyState';
export const NOTIFY_ALARM = 'webclass-assignment-check';
export const NOTIFY_INTERVAL_MINUTES = 30;
// Checks run on the clock's :00 and :30 (12:00, 12:30, 13:00 …), so a 24-hour reminder for a deadline on the hour
// arrives at that hour instead of up to 30 minutes later. JST is a whole number of hours from UTC, so the grid is the same.
export const NOTIFY_SLOT_MS = NOTIFY_INTERVAL_MINUTES * 60e3;
export const nextNotifySlot = now => (Math.floor(now / NOTIFY_SLOT_MS) + 1) * NOTIFY_SLOT_MS;
export function onNotifySlot(time, toleranceMs = 60e3) {
  const r = ((time % NOTIFY_SLOT_MS) + NOTIFY_SLOT_MS) % NOTIFY_SLOT_MS;
  return r <= toleranceMs || NOTIFY_SLOT_MS - r <= toleranceMs;
}
export const DEFAULT_SITE = 'https://webclass.tcu.ac.jp/webclass/';
export const NOTIFY_DEFAULTS = Object.freeze({ site: DEFAULT_SITE, webhookUrl: '', botToken: '', publish: true, remind: true, remindHours: [72, 24, 3], listDays: 14, excludedCourses: [],
  // Course evaluation surveys appear in every course at the end of a term; they are not assignments.
  ignoredKeywords: ['授業評価', '授業アンケート', '授業改善', '授業に関するアンケート', '授業についてのアンケート'] });
export const MAX_LIST_DAYS = 365;
const HOUR = 3600e3, JST = 9 * HOUR;
const API_PATH = 'ip_mods.php/plugin/score_summary_table/';

export class LoginRequiredError extends Error {}
// Errors that go away by themselves: no network (the computer just woke from sleep), a timeout, a server hiccup.
export const transientError = message => Object.assign(Error(message), { transient: true });
// No answer at all (offline, DNS not ready, timeout): worth a quick retry. A server that answers 5xx is left alone until
// the next :00/:30, so WebClass under maintenance is not asked every 2 minutes.
const networkError = message => Object.assign(transientError(message), { network: true });
const serverHiccup = status => status === 429 || status >= 500;
const httpError = (what, status) => (serverHiccup(status) ? transientError : Error)(`${what}の応答が異常です（${status}）。`);

export function validWebhook(url) {
  return typeof url === 'string' && /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(url.trim());
}
export function validBotToken(token) {
  return typeof token === 'string' && /^[\w-]{20,}\.[\w-]{5,}\.[\w-]{25,}$/.test(token.trim());
}
// The WebClass top URL, normalized to end with "/". Only https (or localhost for tests).
export function normalizeSite(value) {
  try {
    const u = new URL(String(value || '').trim());
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) return '';
    if (u.username || u.password) return '';
    u.search = ''; u.hash = '';
    if (!u.pathname.endsWith('/')) u.pathname += '/';
    return u.href;
  } catch { return ''; }
}
export const siteOrigins = site => [new URL(site).origin + '/*'];
export function parseHours(value) {
  const list = (Array.isArray(value) ? value : String(value ?? '').split(/[,\s、，]+/))
    .map(Number).filter(n => Number.isFinite(n) && n > 0 && n <= 24 * 30);
  return [...new Set(list.map(n => Math.round(n * 100) / 100))].sort((a, b) => b - a).slice(0, 6);
}
// Days ahead a deadline may be to appear in the summary list. 0 = every pending assignment.
export function parseListDays(value) {
  const t = String(value ?? '').normalize('NFKC').trim().replace(/\s*(?:日|d|days?)$/i, '');
  if (/^(?:all|off|なし|無制限|全部|すべて|全て)$/i.test(t)) return 0;
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n <= MAX_LIST_DAYS ? n : null;
}
const keywordKey = text => String(text).normalize('NFKC').replace(/\s+/g, '').toLowerCase();
export function parseKeywords(value) {
  const list = (Array.isArray(value) ? value : String(value ?? '').split(/[,、，\n]+/)).map(k => String(k).normalize('NFKC').trim()).filter(Boolean).map(k => k.slice(0, 50));
  const seen = new Set();
  return list.filter(k => !seen.has(keywordKey(k)) && seen.add(keywordKey(k))).slice(0, 30);
}
// Assignments whose name contains one of the keywords (width, case and spaces ignored) are left out everywhere.
export function isIgnored(a, settings) {
  const name = keywordKey(a?.name || '');
  return (settings.ignoredKeywords || []).some(k => keywordKey(k) && name.includes(keywordKey(k)));
}
export function normalizeSettings(value = {}) {
  const hours = parseHours(value.remindHours ?? NOTIFY_DEFAULTS.remindHours);
  return {
    site: normalizeSite(value.site) || DEFAULT_SITE,
    webhookUrl: typeof value.webhookUrl === 'string' ? value.webhookUrl.trim() : '',
    botToken: typeof value.botToken === 'string' ? value.botToken.trim() : '',
    publish: value.publish !== false,
    remind: value.remind !== false,
    autoLogin: value.autoLogin !== false,
    remindHours: hours.length ? hours : [...NOTIFY_DEFAULTS.remindHours],
    listDays: parseListDays(value.listDays) ?? NOTIFY_DEFAULTS.listDays,
    ignoredKeywords: Array.isArray(value.ignoredKeywords) ? parseKeywords(value.ignoredKeywords) : [...NOTIFY_DEFAULTS.ignoredKeywords],
    excludedCourses: Array.isArray(value.excludedCourses) ? [...new Set(value.excludedCourses.filter(id => typeof id === 'string' && id))].slice(0, 500) : []
  };
}

// WebClass returns "YYYY-MM-DD HH:MM:SS" in Japan time.
export function parseJST(value) {
  const m = typeof value === 'string' && value.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m || m[1] === '0000') return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - JST;
}
export function formatJST(ms) {
  const d = new Date(ms + JST), p = n => String(n).padStart(2, '0');
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${'日月火水木金土'[d.getUTCDay()]}) ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
// Floor, never round up: "あと3日" must not be shown for 2.4 days.
export function remainingText(end, now) {
  const minutes = Math.floor((end - now) / 60000);
  if (minutes < 0) return '締切を過ぎました';
  if (minutes < 60) return `あと${minutes}分`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `あと${hours}時間${minutes % 60 ? `${minutes % 60}分` : ''}`;
  return `あと${Math.floor(hours / 24)}日${hours % 24 ? `${hours % 24}時間` : ''}`;
}
export function academicYear(now) {
  const d = new Date(now + JST);
  return d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
}
export function courseTitle(name) {
  return (splitCourseName(String(name || '')).title || String(name || '')).trim() || 'コース';
}

export function normalizeAssignment(course, item) {
  const scores = Array.isArray(item?.scores) ? item.scores : [];
  return {
    id: String(item.contents_id),
    courseId: String(course.group_id),
    course: courseTitle(course.group_name),
    name: String(item.contents_name || '（名称なし）').trim(),
    start: parseJST(item.start_date),
    end: parseJST(item.end_date),
    // Contents restricted to other students come back without our score row.
    mine: scores.length > 0,
    // Provisional: opening a report form and closing it also records answer_datetime (0 points),
    // so reports are re-checked against マイレポート in collectAssignments.
    submitted: scores.some(s => s && s.answer_datetime),
    answered: scores.some(s => s && s.answer_datetime),
    // Latest answer time of ours: WebClass records it whenever the student opens or answers, on any device.
    answeredAt: Math.max(...scores.map(s => parseJST(s?.answer_datetime) ?? -Infinity), -Infinity) > 0
      ? Math.max(...scores.map(s => parseJST(s?.answer_datetime) ?? -Infinity)) : null,
    timeLimit: Number(item.time_limit) || 0, // Minutes; tests such as 小テスト have one.
    kind: '',
    questions: null,        // Number of 問, when known.
    submittedQuestions: []  // 問 numbers listed in マイレポート.
  };
}

const MAINTENANCE = /メンテナンス|maintenance/i;
async function getJSON(fetchFn, url) {
  let response;
  try {
    response = await fetchFn(url, { credentials: 'include', cache: 'no-store', redirect: 'follow', signal: AbortSignal.timeout(20000) });
  } catch (error) { throw networkError('WebClassに接続できませんでした。'); }
  if (response.status === 401 || response.status === 403) throw new LoginRequiredError('login');
  if (!response.ok) throw httpError('WebClass', response.status);
  let text;
  try { text = await response.text(); } catch { throw networkError('WebClassに接続できませんでした（受信の途中で切れました）。'); }
  try { return JSON.parse(text); }
  catch {
    // A maintenance page is not an expired login: signing in again would not help, so wait for the next :00/:30.
    if (MAINTENANCE.test(text)) throw transientError('WebClassがメンテナンス中のようです。次の確認で読み直します。');
    throw new LoginRequiredError('login'); // An expired session answers with the HTML login page.
  }
}

async function getText(fetchFn, url) {
  let response;
  try { response = await fetchFn(url, { credentials: 'include', cache: 'no-store', redirect: 'follow', signal: AbortSignal.timeout(20000) }); }
  catch { throw networkError('WebClassに接続できませんでした。'); }
  if (response.status === 401 || response.status === 403) throw new LoginRequiredError('login');
  if (!response.ok) throw httpError('WebClass', response.status);
  try { return await response.text(); } catch { throw networkError('WebClassに接続できませんでした（受信の途中で切れました）。'); }
}
// Kinds come from the course page; submitted reports from マイレポート (rows link to …/contents/<id>/).
export function parseCoursePage(html) {
  const kinds = new Map();
  for (const segment of String(html).split('data-contents-id="').slice(1)) {
    const id = segment.slice(0, 32);
    if (!/^[0-9a-f]{32}$/i.test(id) || segment[32] !== '"') continue;
    const kind = segment.match(/cl-contentsList_categoryLabel[^>]*>\s*([^<]+?)\s*</)?.[1];
    if (kind) kinds.set(id, kind);
  }
  return kinds;
}
// Rows: 課題名 | Q.No | file | 提出日 | 成績 | 得点, the 課題名 cell linking to …/contents/<id>/.
export function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code) => {
    if (code[0] === '#') { const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1)); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all; }
    return named[code.toLowerCase()] ?? all;
  });
}
const cellText = html => decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
export function parseMyReports(html) {
  const reported = new Map(), files = new Map(), dates = new Map(), links = new Map();
  for (const [row] of String(html).matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
    const id = row.match(/\/contents\/([0-9a-f]{32})\//i)?.[1];
    if (!id) continue;
    const raw = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(m => m[1]);
    const q = Number(cellText(raw[1] || ''));
    if (!reported.has(id)) { reported.set(id, new Set()); files.set(id, {}); links.set(id, {}); }
    if (!Number.isInteger(q) || q <= 0) continue;
    reported.get(id).add(q);
    // The report cell may also hold a teacher's 添削ファイル; the student's file is the first link.
    const link = raw[2]?.match(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    const name = cellText(link?.[2] ?? raw[2] ?? '');
    const date = cellText(raw[3] || ''), key = `${id}:${q}`;
    if (name && (!dates.has(key) || date > dates.get(key))) {
      files.get(id)[q] = name; dates.set(key, date);
      if (link) links.get(id)[q] = decodeEntities(link[1]); else delete links.get(id)[q];
    }
  }
  reported.files = files;
  reported.links = links;
  return reported;
}
// question_results lists every 問 as "1. ( 未 ) 得点…", "2. ( … )".
export function parseQuestionCount(html) {
  const text = String(html).replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ');
  const at = text.indexOf('設問結果');
  const numbers = [...text.slice(at >= 0 ? at : 0).matchAll(/(?:^|\s)(\d{1,3})\.\s*\(/g)].map(m => Number(m[1]));
  return numbers.length ? Math.max(...numbers) : null;
}
async function courseStatus(fetchFn, site, groupId) {
  const id = encodeURIComponent(groupId);
  const redirect = await getText(fetchFn, new URL(`course.php/${id}/login`, site).href);
  const acs = redirect.match(/course\.php\/[^/"']+\/\?acs_=([A-Za-z0-9]+)/)?.[1];
  if (!acs) throw new LoginRequiredError('login');
  const [page, reports] = [await getText(fetchFn, new URL(`course.php/${id}/?acs_=${acs}`, site).href),
    await getText(fetchFn, new URL(`course.php/${id}/my-reports?acs_=${acs}`, site).href)];
  // Read-only pages: the result history of an existing answer, never the start page.
  const questions = async contentsId => {
    const results = await getText(fetchFn, new URL(`course.php/${id}/contents/${contentsId}/results?acs_=${acs}`, site).href);
    const link = results.match(/href=["']([^"']*question_results[^"']*)["']/i)?.[1]?.replace(/&amp;/g, '&');
    if (!link) return null;
    return parseQuestionCount(await getText(fetchFn, new URL(link, site).href));
  };
  // Size of a submitted file from its マイレポート download link, without downloading it.
  const size = async href => {
    const url = new URL(href, site).href;
    try {
      const response = await fetchFn(url, { method: 'HEAD', credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(15000) });
      const length = response.ok ? Number(response.headers?.get?.('content-length')) : NaN;
      return Number.isFinite(length) && length >= 0 ? length : null;
    } catch { return null; }
  };
  return { kinds: parseCoursePage(page), reported: parseMyReports(reports), questions, size };
}

// An assignment of ours open only for a short while (a 小テスト in class is open 15–20 minutes) is probably being answered
// right now, on whatever device. Until the latest such window closes, WebClass is not contacted at all.
export const QUIET_WINDOW_MS = 3 * 3600e3;
export function quietUntil(assignments, now) {
  let until = null;
  for (const a of assignments || []) {
    if (!a?.mine || !a.start || !a.end || a.start > now || a.end <= now || a.end - a.start > QUIET_WINDOW_MS) continue;
    if (until === null || a.end > until) until = a.end;
  }
  return until;
}
// WebClass records an answer time when the student opens or answers anything, on any device.
export const RECENT_ANSWER_MS = 30 * 60e3;
export const recentlyAnswered = (assignments, now) => (assignments || []).some(a => a?.answeredAt && now - a.answeredAt < RECENT_ANSWER_MS && a.answeredAt <= now + 5 * 60e3);

// What the course pages said about an assignment, kept so a check that must not open them can still use it.
const rememberStatus = (a, report) => ({ kind: a.kind, report, submitted: a.submitted,
  submittedQuestions: a.submittedQuestions, questions: a.questions, files: a.files, fileSizes: a.fileSizes });
function restoreStatus(a, known) {
  a.kind = known.kind || '';
  if (!known.report) return; // Tests and surveys: the API's own answer time is reliable.
  Object.assign(a, { submitted: !!known.submitted, submittedQuestions: known.submittedQuestions || [], questions: known.questions ?? null,
    files: known.files || {}, fileSizes: known.fileSizes || {} });
}

// canEnterCourse() is asked right before a course is entered. Entering a course (course.php/<id>/login) gives the
// browser's WebClass session a new course context, which logs the student out of a page they have open in a tab,
// for example a test in progress. When it answers false, what the course pages said last time (known) is used instead.
// pause() runs between two WebClass requests, so a check never sends a burst of requests.
export async function collectAssignments({ fetch: rawFetch, site, now, canEnterCourse = async () => true, known = {}, pause = async () => {} }) {
  let requests = 0;
  const fetchFn = async (...args) => { if (requests++) await pause(); return rawFetch(...args); };
  const base = new URL(API_PATH, site).href, remembered = {};
  let skipped = false; // A course that needed reading was left alone because WebClass was open.
  const courses = await getJSON(fetchFn, base + 'courses');
  if (!Array.isArray(courses)) throw new LoginRequiredError('login');
  const year = academicYear(now), assignments = [], seen = [], lists = [];
  // First the score API for every course, then (only if needed and safe) the course pages.
  for (const course of courses) {
    if (!course?.group_id || Number(course.year) < year) continue;
    const items = await getJSON(fetchFn, base + 'contents?group_id=' + encodeURIComponent(course.group_id));
    seen.push({ id: String(course.group_id), name: String(course.group_name || course.group_id), year: Number(course.year), semester: Number(course.semester) || 0,
      lastActivity: lastActivity(Array.isArray(items) ? items : [], now) });
    lists.push({ course, list: (Array.isArray(items) ? items : []).filter(item => item?.contents_id).map(item => normalizeAssignment(course, item)) });
  }
  // The student may be using WebClass on another device (a phone, another computer), which the browser's tabs do not show.
  // WebClass also breaks a test there when the same account enters courses here, so courses are left alone while
  // a short assignment (a test in class) is open, or while an answer was recorded in the last minutes.
  const all = lists.flatMap(l => l.list);
  const elsewhere = quietUntil(all, now) !== null || recentlyAnswered(all, now);
  for (const { course, list } of lists) {
    // Only courses with an open assignment of ours need the extra pages.
    const openNow = a => a.mine && (!a.start || a.start <= now) && (!a.end || a.end > now);
    if (list.some(openNow)) {
      // The course is entered only when something there is still unknown: an assignment never seen on the course page,
      // or a report not yet fully submitted. Tests and reports already submitted need nothing more from it.
      const needed = list.some(a => openNow(a) && (!known[a.id] || (known[a.id].report && !known[a.id].submitted)));
      let status = null;
      if (needed) {
        if (!elsewhere && await canEnterCourse().catch(() => false)) {
          try { status = await courseStatus(fetchFn, site, course.group_id); } catch { status = null; }
        } else skipped = true;
      }
      if (!status) {
        // The course page or マイレポート could not be read (or must not be opened) this time: use what it said last time.
        // Without that, opening a form also records an answer time, so an answer time alone is not proof:
        // treat those as unsubmitted rather than silence a real deadline.
        for (const a of list) {
          if (known[a.id]) { restoreStatus(a, known[a.id]); remembered[a.id] = known[a.id]; continue; }
          if (a.answered) { a.submitted = false; a.statusUnknown = true; }
        }
        assignments.push(...list);
        continue;
      }
      const { kinds, reported, questions, size } = status;
      for (const a of list) {
        a.kind = kinds.get(a.id) || '';
        if (a.kind !== 'レポート' && !reported.has(a.id)) { remembered[a.id] = rememberStatus(a, false); continue; }
        a.submittedQuestions = [...(reported.get(a.id) || [])].sort((x, y) => x - y);
        a.files = reported.files?.get(a.id) || {};
        const open = a.mine && (!a.start || a.start <= now) && (!a.end || a.end > now);
        // The number of 問 is only visible once an answer record exists (opened at least once).
        // Known from an earlier check: the number of 問 does not change, so its pages are not read again.
        if (open && a.answered) { try { a.questions = known[a.id]?.questions ?? await questions(a.id); } catch { a.questions = null; } }
        a.submitted = reported.has(a.id) && (!a.questions || a.submittedQuestions.length >= a.questions);
        // Sizes only matter when two 問 carry the same file name.
        a.fileSizes = {};
        if (a.submitted && a.questions > 1) {
          const named = new Map();
          for (const [q, name] of Object.entries(a.files)) { const key = normalizeName(name); named.set(key, [...(named.get(key) || []), q]); }
          for (const qs of named.values()) if (qs.length > 1) for (const q of qs) {
            const href = reported.links?.get(a.id)?.[q], before = known[a.id];
            if (before?.files?.[q] === a.files[q] && before?.fileSizes?.[q] != null) { a.fileSizes[q] = before.fileSizes[q]; continue; }
            a.fileSizes[q] = href ? await size(href) : null;
          }
        }
        remembered[a.id] = rememberStatus(a, true);
      }
    }
    assignments.push(...list);
  }
  return { assignments, courses: seen, known: remembered, skipped, elsewhere };
}

export function missingQuestions(a) {
  if (!(a.questions > 1)) return [];
  const done = new Set(a.submittedQuestions || []);
  return Array.from({ length: a.questions }, (_, i) => i + 1).filter(n => !done.has(n));
}
// Groups of 問 whose submitted files share a name, e.g. [{ name: 'ws.pdf', questions: [1, 3] }].
const normalizeName = name => String(name).normalize('NFKC').trim().toLowerCase();
// Same file = same name, same extension and same size (size from マイレポート; unknown sizes fall back to the name).
export function duplicateFiles(a) {
  const groups = new Map();
  for (const [q, name] of Object.entries(a.files || {})) {
    const base = normalizeName(name);
    if (!base) continue;
    const size = a.fileSizes?.[q];
    const key = base + '|' + (size ?? '?');
    if (!groups.has(key)) groups.set(key, { name, size: size ?? null, questions: [] });
    groups.get(key).questions.push(Number(q));
  }
  return [...groups.values()].filter(g => g.questions.length > 1).map(g => ({ ...g, questions: g.questions.sort((x, y) => x - y) }));
}

export function pendingAssignments(assignments, settings, now) {
  const muted = new Set(settings.excludedCourses || []);
  return assignments.filter(a => a.mine && !a.submitted && !muted.has(a.courseId) && !isIgnored(a, settings) && (!a.start || a.start <= now) && (!a.end || a.end > now))
    .sort((x, y) => (x.end ?? Infinity) - (y.end ?? Infinity));
}

// The summary list leaves out assignments whose deadline is more than listDays away (they are still notified as usual).
// Assignments without a deadline stay listed: no reminder will ever bring them up.
export function listedAssignments(pending, settings, now) {
  const days = settings.listDays ?? NOTIFY_DEFAULTS.listDays;
  if (!days) return { assignments: pending, hidden: 0, days };
  const limit = now + days * 24 * HOUR;
  const assignments = pending.filter(a => !a.end || a.end <= limit);
  return { assignments, hidden: pending.length - assignments.length, days };
}

// Decide what to send. Pure: returns the messages and the state to store after they were delivered.
export function planNotifications(assignments, previous = {}, settings, now) {
  const state = { initialized: !!previous.initialized, published: { ...(previous.published || {}) }, reminded: { ...(previous.reminded || {}) },
    partialWarned: { ...(previous.partialWarned || {}) }, duplicateWarned: { ...(previous.duplicateWarned || {}) } };
  const hours = settings.remindHours, events = [], muted = new Set(settings.excludedCourses || []);
  for (const a of assignments) {
    if (!a.mine) continue;
    // Excluded courses are tracked silently, so turning them back on does not replay old assignments.
    // Ignored names (course evaluation surveys) are tracked the same way.
    const quiet = muted.has(a.courseId) || isIgnored(a, settings);
    if (a.start && a.start > now) continue; // Not open yet: notify when it opens.
    if (a.end && a.end <= now) continue;
    const isNew = !state.published[a.id];
    if (isNew) state.published[a.id] = now;
    const publishEvent = isNew && state.initialized && settings.publish && !a.submitted && !quiet;
    if (publishEvent) events.push({ kind: 'publish', assignment: a });
    let remindEvent = false;
    if (a.end && !a.submitted) {
      const key = `${a.id}@${a.end}`, sent = state.reminded[key] || [];
      const due = hours.filter(h => now >= a.end - h * HOUR && !sent.includes(h));
      if (due.length) {
        state.reminded[key] = [...sent, ...due];
        // One message per assignment and check: the publish message already shows the deadline.
        remindEvent = state.initialized && settings.remind && !publishEvent && !quiet;
        if (remindEvent) events.push({ kind: 'remind', assignment: a, hours: Math.min(...due) });
      }
    }
    // Some 問 submitted, others not: point at the missing ones once per state.
    const missing = missingQuestions(a);
    if (!a.submitted && a.submittedQuestions?.length && missing.length) {
      const key = `${a.id}:${missing.join(',')}`;
      if (!state.partialWarned[key]) {
        state.partialWarned[key] = now;
        if (state.initialized && !quiet && !publishEvent && !remindEvent) events.push({ kind: 'partial', assignment: a, missing });
      }
    }
    // Every 問 submitted: if two 問 got files with the same name, ask once whether that was intended.
    const duplicates = a.submitted ? duplicateFiles(a) : [];
    if (duplicates.length && !state.duplicateWarned[a.id]) {
      state.duplicateWarned[a.id] = now;
      if (state.initialized && !quiet) events.push({ kind: 'duplicate', assignment: a, duplicates });
    }
  }
  if (!state.initialized) {
    events.push({ kind: 'summary', ...listedAssignments(pendingAssignments(assignments, settings, now), settings, now) });
    state.initialized = true;
  }
  // Forget assignments that are gone, keeping recent ones in case a request briefly misses them.
  const live = new Set(assignments.map(a => a.id));
  for (const [id, time] of Object.entries(state.published)) if (!live.has(id) && now - time > 60 * 24 * HOUR) delete state.published[id];
  for (const key of Object.keys(state.reminded)) if (!live.has(key.split('@')[0])) delete state.reminded[key];
  for (const key of Object.keys(state.partialWarned)) if (!live.has(key.split(':')[0])) delete state.partialWarned[key];
  for (const id of Object.keys(state.duplicateWarned)) if (!live.has(id)) delete state.duplicateWarned[id];
  return { events, state };
}

// Latest dated event among a course's contents (added, updated, opened or closed), not in the future.
export function lastActivity(items, now) {
  let latest = null;
  for (const item of items) for (const value of [item?.updated, item?.created_at, item?.start_date, item?.end_date]) {
    const t = parseJST(value);
    if (t && t <= now && (latest === null || t > latest)) latest = t;
  }
  return latest;
}
// WebClass semester codes: 1 前期, 2 後期, 3 前期前半, 4 前期後半, 5 後期前半, 6 後期後半, 0 通年・その他.
// Generous windows: they only decide which courses are listed, never which assignments are notified.
const TERMS = { 1: [[4, 1], [8, 10]], 2: [[9, 10], [14, 15]], 3: [[4, 1], [6, 10]], 4: [[6, 1], [8, 10]], 5: [[9, 10], [11, 30]], 6: [[11, 15], [14, 15]] };
export function inTerm(course, now) {
  const window = TERMS[course.semester];
  if (!window || course.year !== academicYear(now)) return false;
  const at = ([month, day], end) => Date.UTC(course.year + (month > 12 ? 1 : 0), (month - 1) % 12, day, end ? 23 : 0, end ? 59 : 0) - JST;
  return now >= at(window[0], false) && now <= at(window[1], true);
}
export const ACTIVE_DAYS = 14;
export function courseSummary(courses, assignments, now, settings = {}) {
  return courses.map(c => {
    const mine = assignments.filter(a => a.courseId === c.id && a.mine && !isIgnored(a, settings));
    const pending = mine.filter(a => !a.submitted && (!a.start || a.start <= now) && (!a.end || a.end > now)).length;
    // An unsubmitted assignment still to come or still open keeps the course listed (submitted ones do not).
    const upcoming = mine.some(a => !a.submitted && ((a.start && a.start > now) || (a.end && a.end > now)));
    const recent = c.lastActivity != null && now - c.lastActivity <= ACTIVE_DAYS * 24 * HOUR;
    return { id: c.id, name: c.name, pending, active: inTerm(c, now) || recent || upcoming };
  });
}

export function courseURL(site, courseId) { return new URL(`course.php/${encodeURIComponent(courseId)}/login`, site).href; }
// Same link WebClass puts on the assignment name in the course page.
export function assignmentURL(site, id) { return new URL(`do_contents.php?reset_status=1&set_contents_id=${encodeURIComponent(id)}`, site).href; }
export function formatDeadline(ms) {
  const d = new Date(ms + JST), p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}(${'日月火水木金土'[d.getUTCDay()]}) ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
export function progressText(a) {
  const done = a.submittedQuestions || [];
  if (a.questions > 1 || (a.questions && done.length)) {
    const missing = Array.from({ length: a.questions }, (_, i) => i + 1).filter(n => !done.includes(n));
    return `${done.length}/${a.questions}問提出${missing.length ? `（未提出：${missing.map(n => '問' + n).join('・')}）` : ''}`;
  }
  return done.length ? `問${done.join('・')}を提出済み` : '';
}
// Layout follows the earlier Webclass通知bot: 📝 title, then 授業 | 緊急度 | 締め切り, then a link.
export function urgency(end, now) {
  if (!end) return { mark: '⚪', color: 0x95a5a6, text: '締切なし' };
  const left = end - now;
  if (left < 24 * HOUR) return { mark: '🔴', color: 0xe74c3c, text: remainingText(end, now) };
  if (left < 72 * HOUR) return { mark: '🟡', color: 0xfee75c, text: remainingText(end, now) };
  return { mark: '🟢', color: 0x57f287, text: remainingText(end, now) };
}
function assignmentEmbed(a, { site, now, kind }) {
  const u = urgency(a.end, now), url = assignmentURL(site, a.id);
  const fields = [
    { name: '授業', value: a.course.slice(0, 1000), inline: true },
    { name: '緊急度', value: `${u.mark} ${u.text}`, inline: true },
    { name: '締め切り', value: a.end ? formatDeadline(a.end) : '締切なし', inline: true }
  ];
  if (kind === 'publish' && a.start) fields.push({ name: '受付開始', value: formatDeadline(a.start), inline: false });
  const progress = progressText(a);
  if (progress) fields.push({ name: '提出状況', value: progress, inline: false });
  return {
    title: `${kind === 'publish' ? '🆕' : '📝'} ${a.name}`.slice(0, 256), url, color: u.color, fields,
    footer: { text: ['WebClass課題通知', a.kind, kind === 'publish' ? '新しく公開された課題' : '提出すると通知は止まります', asOfText(a)].filter(Boolean).join(' | ') }
  };
}
// Notices sent while WebClass could not be read come from the last check, which the footer says.
const asOfText = a => a.asOf ? `${formatJST(a.asOf)}の確認時点の情報` : '';
function partialEmbed(a, missing, { site, now }) {
  const u = urgency(a.end, now), url = assignmentURL(site, a.id), names = missing.map(n => '問' + n).join('・');
  return {
    title: `⚠️ ${a.name}`.slice(0, 256), url, color: 0xf5a524,
    description: `**${names}がまだ提出されていません。**`,
    fields: [
      { name: '授業', value: a.course.slice(0, 1000), inline: true },
      { name: '緊急度', value: `${u.mark} ${u.text}`, inline: true },
      { name: '締め切り', value: a.end ? formatDeadline(a.end) : '締切なし', inline: true },
      { name: '提出状況', value: progressText(a), inline: false }
    ],
    footer: { text: ['WebClass課題通知', a.kind, '提出漏れ'].filter(Boolean).join(' | ') }
  };
}
function formatSize(bytes) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)}MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)}KB` : `${bytes}B`;
}
function duplicateEmbed(a, duplicates, { site }) {
  const url = assignmentURL(site, a.id);
  const lines = duplicates.map(d => `${d.questions.map(n => '問' + n).join('と')}に「${d.name}」${d.size != null ? `（${formatSize(d.size)}）` : ''}`).join('\n');
  const list = Object.entries(a.files || {}).sort(([x], [y]) => x - y)
    .map(([q, name]) => `問${q}：${name}${a.fileSizes?.[q] != null ? `（${formatSize(a.fileSizes[q])}）` : ''}`).join('\n');
  return {
    title: `🔁 ${a.name}`.slice(0, 256), url, color: 0x9b59b6,
    description: `全問の提出を確認しました。ただし、名前と容量が同じファイルが複数の問に提出されています。\n${lines}\n\n別の問に同じものを提出していないか確認してください。`.slice(0, 4000),
    fields: [
      { name: '授業', value: a.course.slice(0, 1000), inline: true },
      { name: '提出ファイル', value: list.slice(0, 1000) || '—', inline: false }
    ],
    footer: { text: ['WebClass課題通知', a.kind, '提出内容の確認'].filter(Boolean).join(' | ') }
  };
}
const LIST_DAYS_HINT = '設定画面の「一覧に出す課題」か、botに `!days 30` のように送ると変更できます';
export function buildEmbeds(events, { site, now }) {
  const embeds = [];
  for (const e of events) {
    if (e.kind === 'summary') {
      const lines = e.assignments.slice(0, 20).map(a => {
        const u = urgency(a.end, now);
        const progress = a.questions > 1 ? `・${(a.submittedQuestions || []).length}/${a.questions}問提出` : '';
        return `${u.mark} **[${a.name.replace(/[\[\]]/g, '')}](${assignmentURL(site, a.id)})**（${a.course}）\n　${a.end ? `${formatDeadline(a.end)}・${u.text}` : '締切なし'}${progress}`;
      });
      if (e.assignments.length > 20) lines.push(`ほか${e.assignments.length - 20}件`);
      const hidden = e.hidden ? `\n\n📅 締め切りが${e.days}日より先の課題${e.hidden}件は省略しています（${LIST_DAYS_HINT}）。` : '';
      embeds.push({ title: `📋 ${e.title || '課題の通知を開始しました'}`, color: 0x5865f2,
        description: ((lines.length ? `未提出の課題（${e.assignments.length}件）\n\n` + lines.join('\n')
          : e.hidden ? `締め切りが${e.days}日以内の未提出の課題はありません。` : '未提出の課題はありません。').slice(0, 3800) + hidden).slice(0, 4000),
        footer: { text: 'WebClass課題通知' } });
      continue;
    }
    if (e.kind === 'partial') { embeds.push(partialEmbed(e.assignment, e.missing, { site, now })); continue; }
    if (e.kind === 'duplicate') { embeds.push(duplicateEmbed(e.assignment, e.duplicates, { site })); continue; }
    embeds.push(assignmentEmbed(e.assignment, { site, now, kind: e.kind }));
  }
  return embeds;
}

export async function postWebhook(fetchFn, url, body, wait = ms => new Promise(r => setTimeout(r, ms))) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let response;
    try {
      response = await fetchFn(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'omit', referrerPolicy: 'no-referrer',
        body: JSON.stringify({ username: 'WebClass課題通知', allowed_mentions: { parse: [] }, ...body }), signal: AbortSignal.timeout(15000) });
    } catch (error) { throw networkError(`Discordに送信できませんでした（${error?.name || '接続エラー'}）。通信が戻ると次の確認で送り直します。`); }
    if (response.status === 429) {
      let retry = 2; try { retry = Number((await response.json()).retry_after) || 2; } catch {}
      await wait(Math.min(retry, 30) * 1000); continue;
    }
    if (response.status === 401 || response.status === 404) throw Error('Webhook URLが無効です。Discordで作り直したURLを設定してください。');
    if (!response.ok) throw (serverHiccup(response.status) ? transientError : Error)(`Discordへの送信に失敗しました（${response.status}）。`);
    return;
  }
  throw transientError('Discordの送信制限にかかりました。しばらくしてから再試行します。');
}

// Discord accepts at most 10 embeds and 6000 characters of embed text in one message; more is rejected with 400,
// and the same batch would then fail at every check. Split by both.
export const EMBED_TOTAL_LIMIT = 5800;
export function embedSize(e) {
  return [e?.title, e?.description, e?.footer?.text, e?.author?.name, ...(e?.fields || []).flatMap(f => [f?.name, f?.value])]
    .reduce((n, t) => n + String(t ?? '').length, 0);
}
export function embedBatches(embeds, { max = 10, limit = EMBED_TOTAL_LIMIT } = {}) {
  const batches = [];
  let batch = [], size = 0;
  for (const e of embeds) {
    const n = embedSize(e);
    if (batch.length && (batch.length >= max || size + n > limit)) { batches.push(batch); batch = []; size = 0; }
    batch.push(e); size += n;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

// Pages the student opens in WebClass themselves (read by webclass-page.js, without any request of the extension's own):
// マイレポート says which reports were submitted, the course page says which contents are reports.
// This keeps the status current while a WebClass tab is open and the extension stays out of the courses.
export const OBSERVED_PAGE = /\/course\.php\/([^/?#]+)\/(my-reports)?$/;
export function applyObservedPage(state, url, html) {
  let path;
  try { path = new URL(url).pathname; } catch { return null; }
  const m = path.match(OBSERVED_PAGE);
  if (!m) return null;
  const courseId = decodeURIComponent(m[1]);
  const items = (state.lastAssignments?.items || []).filter(a => a.courseId === courseId);
  if (!items.length) return null;
  const known = { ...(state.courseStatus || {}) };
  let changed = false;
  if (m[2]) {
    if (!/<table/i.test(String(html))) return null; // Not the list (an error or login page).
    const reported = parseMyReports(html);
    for (const a of items) {
      const before = known[a.id];
      if (!(before?.report || before?.kind === 'レポート' || a.kind === 'レポート' || reported.has(a.id))) continue;
      const submittedQuestions = [...(reported.get(a.id) || [])].sort((x, y) => x - y);
      const questions = before?.questions ?? a.questions ?? null;
      known[a.id] = { ...(before || {}), kind: before?.kind || a.kind || 'レポート', report: true,
        submitted: reported.has(a.id) && (!questions || submittedQuestions.length >= questions),
        submittedQuestions, questions, files: reported.files?.get(a.id) || before?.files || {}, fileSizes: before?.fileSizes || {} };
      changed = true;
    }
  } else {
    const kinds = parseCoursePage(html);
    for (const a of items) {
      const kind = kinds.get(a.id), before = known[a.id];
      if (!kind || before?.kind === kind) continue;
      known[a.id] = before ? { ...before, kind, report: kind === 'レポート' || !!before.report }
        : { kind, report: kind === 'レポート', submitted: kind === 'レポート' ? false : a.submitted, submittedQuestions: a.submittedQuestions || [], questions: a.questions ?? null, files: {}, fileSizes: {} };
      changed = true;
    }
  }
  if (!changed) return null;
  // Keep the last check in step too, so deadline reminders sent from it stop for a report submitted meanwhile.
  const lastItems = state.lastAssignments.items.map(a => known[a.id]?.report
    ? { ...a, kind: known[a.id].kind || a.kind, submitted: !!known[a.id].submitted, submittedQuestions: known[a.id].submittedQuestions || [] } : a);
  return { ...state, courseStatus: known, lastAssignments: { ...state.lastAssignments, items: lastItems } };
}

// A failed automatic re-login (for example when the identity provider wants a password) is retried after this.
export const RELOGIN_RETRY_MS = 6 * 60 * 60e3;

// relogin(site) restores the WebClass session if it can (the browser's single sign-on) and resolves true when it tried.
// A check that failed only because the network was not reachable answers retrySoon: true, so the service worker tries again in a
// few minutes instead of waiting for the next :00/:30 (after sleep the first check usually runs before Wi-Fi is back).
// activity(site) says how the student is using WebClass in this browser: 'none' (no tab), 'open' (a tab, not in use) or
// 'active' (answering, or using it right now). WebClass logs a session out when it is used from two places at once, and the
// extension shares the browser's session. So:
// - 'open': only the score API is read; courses are not entered (that would give the tab's session another course context).
// - 'active': WebClass is not contacted at all. The check is tried again in a few minutes, and deadline reminders come from the
//   last check meanwhile. After MAX_DEFER_MS of continuous use the score API is read once anyway, so nothing is missed for long.
export const ACTIVE_RETRY_MINUTES = 5;
export const MAX_DEFER_MS = 2 * 3600e3;
// Gap between two WebClass requests within one check.
export const REQUEST_GAP_MS = 500;
// What is kept of the last check to send deadline reminders while WebClass cannot be read.
const snapshot = (assignments, time) => assignments.filter(a => a.mine && (!a.end || a.end > time)).map(a => ({
  id: a.id, courseId: a.courseId, course: a.course, name: a.name, start: a.start, end: a.end, mine: true, submitted: !!a.submitted,
  kind: a.kind || '', questions: a.questions ?? null, submittedQuestions: a.submittedQuestions || [], timeLimit: a.timeLimit || 0, answeredAt: a.answeredAt ?? null }));
export function createAssignmentNotifier({ storage, fetch: fetchFn = (...args) => fetch(...args), getSite, hasAccess = async () => true, relogin, now = Date.now, wait,
  isOnline = () => globalThis.navigator?.onLine !== false, activity = async () => 'none' }) {
  const sleep = wait || (ms => new Promise(r => setTimeout(r, ms)));
  let latest, checking, queue = Promise.resolve();
  const serial = fn => { const job = queue.then(fn); queue = job.catch(() => {}); return job; };
  const load = async () => {
    const values = await storage.get([NOTIFY_SETTINGS_KEY, NOTIFY_STATE_KEY]);
    return { settings: normalizeSettings(values[NOTIFY_SETTINGS_KEY]), state: values[NOTIFY_STATE_KEY] || {} };
  };
  const send = async (url, embeds, content) => {
    if (content) await postWebhook(fetchFn, url, { content }, wait);
    for (const batch of embedBatches(embeds)) await postWebhook(fetchFn, url, { embeds: batch }, wait);
  };
  // Deadline reminders (and assignments that open) from the last check, for when WebClass cannot be read now.
  // Partial and duplicate warnings were already given when that check ran.
  async function remindFromLast(settings, state, time, site) {
    const last = state.lastAssignments;
    if (!state.initialized || !Array.isArray(last?.items) || !last.items.length) return state;
    const items = last.items.map(a => ({ ...a, asOf: last.time }));
    const { events, state: next } = planNotifications(items, state, settings, time);
    const sendable = events.filter(e => e.kind === 'remind' || e.kind === 'publish');
    if (sendable.length) { try { await send(settings.webhookUrl, buildEmbeds(sendable, { site, now: time })); } catch { return state; } }
    // Only what was actually sent is recorded; everything else waits for a real check.
    return { ...state, published: next.published, reminded: next.reminded };
  }
  async function check({ manual = false } = {}) {
    const { settings, state } = await load(), time = now();
    const status = (patch, next = state) => storage.set({ [NOTIFY_STATE_KEY]: { ...next, lastCheck: time, ...patch } }).then(() => ({ ...patch, lastCheck: time }));
    if (!validWebhook(settings.webhookUrl)) return status({ ok: false, error: 'Webhook URLが未設定です。' });
    if (!settings.publish && !settings.remind) return status({ ok: true, skipped: true, error: '' });
    const retry = promise => promise.then(result => ({ ...result, retrySoon: true }));
    if (!isOnline()) return retry(status({ ok: false, error: 'オフラインのため確認できませんでした。通信が戻りしだい確認します。' }));
    const site = await getSite();
    if (!await hasAccess(site)) {
      const error = 'WebClassへのアクセスが許可されていません。WebClassを開いてサイトへのアクセスを許可してください。';
      if (!state.accessNotified) { try { await send(settings.webhookUrl, [], '⚠️ 拡張機能にWebClassへのアクセスが許可されていないため、課題を確認できません。ChromeでWebClassを開き、拡張機能のアクセスを許可してください。'); } catch {} }
      return status({ ok: false, error }, { ...state, accessNotified: true });
    }
    let assignments, courses, known, skipped;
    latest = undefined;
    // Asked again before every course, so a tab opened during the check is respected too. If the answer is unknown, assume open.
    const use = () => activity(site).then(v => (['none', 'open', 'active'].includes(v) ? v : 'open'), () => 'open');
    const idle = async () => (await use()) === 'none';
    // A test with a short window may be being answered on any device: stay away from WebClass until it closes.
    const quiet = manual ? null : quietUntil(state.lastAssignments?.items, time);
    if (quiet !== null) {
      const kept = await remindFromLast(settings, state, time, site);
      await storage.set({ [NOTIFY_STATE_KEY]: { ...kept, quietUntil: quiet } });
      return { ok: false, deferred: true, retryInMinutes: Math.max(1, Math.ceil((quiet - time) / 60e3) + 1),
        error: `時間の短い課題（小テストなど）が${formatJST(quiet)}まで受付中のため、それまでWebClassにはアクセスしません（締め切り前の通知は前回の確認結果から送ります）。` };
    }
    delete state.quietUntil;
    if (!manual && (await use()) === 'active') {
      const since = state.deferredSince ?? time;
      if (time - since < MAX_DEFER_MS) {
        const kept = await remindFromLast(settings, state, time, site);
        await storage.set({ [NOTIFY_STATE_KEY]: { ...kept, deferredSince: since } });
        return { ok: false, deferred: true, retryInMinutes: ACTIVE_RETRY_MINUTES,
          error: 'WebClassを使用中のため、確認を後回しにしています（締め切り前の通知は前回の確認結果から送ります）。' };
      }
    }
    delete state.deferredSince; // This check reads WebClass: a later deferral starts counting afresh.
    const collect = () => collectAssignments({ fetch: fetchFn, site, now: time, canEnterCourse: idle, known: state.courseStatus || {}, pause: () => sleep(REQUEST_GAP_MS) });
    let reloginAt = state.reloginAt;
    try {
      try { ({ assignments, courses, known, skipped } = await collect()); }
      catch (error) {
        // Chrome forgets the WebClass session when it quits: sign in again through single sign-on once, then retry.
        // Never while WebClass is in use: should the login page have been a false alarm, a new session would end the one in use.
        // A tab merely left open (often restored by Chrome after a restart) has lost the same session, so signing in is safe then.
        const due = !(time - reloginAt < RELOGIN_RETRY_MS);
        if (!(error instanceof LoginRequiredError) || !relogin || !settings.autoLogin || !due || (await use()) === 'active') throw error;
        reloginAt = time;
        if (!await relogin(site).catch(() => false)) throw error;
        ({ assignments, courses, known, skipped } = await collect());
      }
      latest = { assignments, site, time };
    }
    catch (error) {
      // WebClass could not be read: deadline reminders still go out from the last check (not for a network outage,
      // which is retried in a few minutes and would not reach Discord either).
      const base = error.network ? state : await remindFromLast(settings, state, time, site);
      if (!(error instanceof LoginRequiredError)) { const r = status({ ok: false, error: error.message }, base); return error.network ? retry(r) : r; }
      const failed = { ...base, reloginAt };
      if (!state.loginNotified) {
        try { await send(settings.webhookUrl, [], '⚠️ WebClassのログインが切れているため課題を確認できません。ChromeでWebClassを一度開いてログインしてください。'); }
        catch (sendError) { return status({ ok: false, error: sendError.message }, failed); }
      }
      return status({ ok: false, error: 'WebClassのログインが切れています。WebClassを開いてログインしてください。' }, { ...failed, loginNotified: true });
    }
    const { events, state: next } = planNotifications(assignments, state, settings, time);
    try { await send(settings.webhookUrl, buildEmbeds(events, { site, now: time })); }
    catch (error) { const r = status({ ok: false, error: error.message }, { ...state, loginNotified: false }); return error.network ? retry(r) : r; }
    const pending = pendingAssignments(assignments, settings, time).length;
    return status({ ok: true, error: '', sent: events.length, pending, courses: courseSummary(courses, assignments, time, settings) }, { ...next, courseStatus: known, coursesSkipped: skipped || undefined, lastAssignments: { time, items: snapshot(assignments, time) }, loginNotified: false, accessNotified: false, reloginAt: undefined, deferredSince: undefined, quietUntil: undefined });
  }
  async function sendList() {
    const result = await check(); // One collection serves both the regular check and the list.
    if (result.deferred) {
      // WebClass is in use on the computer: answer from the last check instead of reading it now.
      const { settings, state } = await load(), last = state.lastAssignments, time = now();
      if (!Array.isArray(last?.items)) return result;
      const pending = pendingAssignments(last.items, settings, time), listed = listedAssignments(pending, settings, time);
      try { await send(settings.webhookUrl, buildEmbeds([{ kind: 'summary', title: `未提出の課題（${formatJST(last.time)}の確認時点）`, ...listed }], { site: await getSite(), now: time })); }
      catch (error) { return { ok: false, error: error.message }; }
      return { ok: true, pending: pending.length, listed: listed.assignments.length, hidden: listed.hidden, asOf: last.time };
    }
    if (!result.ok || !latest) return result.ok ? { ok: false, error: '通知がすべてオフです。' } : result;
    const { settings } = await load(), { assignments, site, time } = latest;
    const pending = pendingAssignments(assignments, settings, time), listed = listedAssignments(pending, settings, time);
    try { await send(settings.webhookUrl, buildEmbeds([{ kind: 'summary', title: '未提出の課題', ...listed }], { site, now: time })); }
    catch (error) { return { ok: false, error: error.message }; }
    return { ok: true, pending: pending.length, listed: listed.assignments.length, hidden: listed.hidden };
  }
  return {
    // Checks share one run; a list request waits for it and then sends its own list.
    check(options) { checking ||= serial(() => check(options)).finally(() => { checking = undefined; }); return checking; },
    list() { return serial(sendList); },
    // A WebClass page the student opened (see applyObservedPage). Resolves true when it changed what is known.
    observe(url, html) {
      return serial(async () => {
        const { state } = await load(), next = applyObservedPage(state, url, html);
        if (!next) return false;
        await storage.set({ [NOTIFY_STATE_KEY]: next });
        return true;
      });
    },
    async sendTest() {
      const { settings } = await load();
      if (!validWebhook(settings.webhookUrl)) return { ok: false, error: 'Webhook URLが未設定です。' };
      try { await send(settings.webhookUrl, [{ title: '✅ テスト送信', description: '課題の通知はこのチャンネルに届きます。', color: 0x57f287, footer: { text: 'WebClass課題通知' } }]); return { ok: true }; }
      catch (error) { return { ok: false, error: error.message }; }
    }
  };
}
