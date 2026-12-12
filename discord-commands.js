// Optional: change notification settings from Discord with a bot of your own.
// The extension reads new messages in the notification channel with the bot token (REST, no gateway),
// so a reply such as "外す 3 5" takes effect within about 30 seconds (instantly while the gateway is connected).
import { NOTIFY_SETTINGS_KEY, NOTIFY_STATE_KEY, MAX_LIST_DAYS, parseListDays, parseKeywords, normalizeSettings, validWebhook, validBotToken, postWebhook } from './assignment-notify.js';
import { splitCourseName } from './course-name.js';

export const COMMAND_ALARM = 'webclass-discord-commands';
export const COMMAND_INTERVAL_MINUTES = 0.5;
export const COMMAND_STATE_KEY = 'discordCommandState';
const API = 'https://discord.com/api/v10';
// Network trouble (the computer waking from sleep, Wi-Fi switching) and Discord's own hiccups go away by themselves,
// so they are posted to the channel only when they last this long.
export const TRANSIENT_REPORT_MS = 10 * 60000;
const transientError = message => Object.assign(Error(message), { transient: true });
// 40333 = "internal network error": Discord (Cloudflare) rejected the request for a moment; not a channel permission.
export const TRANSIENT_DISCORD_CODES = new Set([40333]);
const transientStatus = status => status === 429 || status >= 500;

// Commands: !help, !list, !off 3 5, !on 3, !off all, !on all, !todo, !days 30, !days all, !days,
// !ignore 授業アンケート, !unignore 授業アンケート, !ignore.
// NFKC turns full-width "！", digits and spaces into ASCII, so either input mode works; "!" is optional.
// The earlier Japanese words (通知設定, 外す, 戻す, 課題, 使い方) still work as aliases.
export function parseCommand(text) {
  const t = String(text || '').normalize('NFKC').trim().replace(/^!\s*/, '');
  if (/^(?:list|ls|通知設定|設定|コース|コース一覧)$/i.test(t)) return { type: 'courses' };
  if (/^(?:todo|課題|課題一覧|未提出|一覧)$/i.test(t)) return { type: 'pending' };
  if (/^(?:help|h|\?|ヘルプ|使い方)$/i.test(t)) return { type: 'help' };
  // !ignore <words> / !unignore <words> / !ignore (show the list).
  const g = t.match(/^(ignore|除外ワード|unignore|除外ワード解除)(?:\s+(.*))?$/i);
  if (g) {
    const words = parseKeywords(g[2] || '');
    const remove = /^(?:unignore|除外ワード解除)$/i.test(g[1]);
    if (remove && !words.length) return null;
    return { type: 'ignore', words, remove };
  }
  // !days 30 / !days all / !days (show the current value). Anything else after it is not a command.
  const d = t.match(/^(?:days?|日数|表示日数|期間)(?:\s+(.*))?$/i);
  if (d) {
    if (!d[1]) return { type: 'days', days: null };
    const days = parseListDays(d[1]);
    if (days !== null) return { type: 'days', days };
    return /^\d+\s*(?:日|d|days?)?$/i.test(d[1].trim()) ? { type: 'days', days: null, invalid: true } : null;
  }
  const m = t.match(/^(off|on|外す|はずす|除外|オフ|戻す|もどす|オン)(?:[\s,]+|$)(.*)$/i);
  if (!m) return null;
  const rest = m[2].trim(), all = /^(?:all|全部|すべて|全て)$/i.test(rest);
  // Only numbers and separators after the command, so ordinary sentences are never taken as commands.
  if (!all && !/^\d+(?:[\s,、]+\d+)*$/.test(rest)) return null;
  const numbers = all ? [] : [...rest.matchAll(/\d+/g)].map(x => Number(x[0]));
  return { type: /^(?:off|外す|はずす|除外|オフ)$/i.test(m[1]) ? 'exclude' : 'include', numbers, all };
}

const newer = (a, b) => a.length !== b.length ? a.length > b.length : a > b; // Discord ids are increasing snowflakes.
const titleOf = name => splitCourseName(String(name || '')).title || String(name || '');

// Only courses that are running (current term, recent activity or an open/upcoming assignment) are listed.
export const activeCourses = courses => courses.filter(c => c.active !== false);
export function courseListEmbed(allCourses, excludedIds, note = '') {
  const excluded = new Set(excludedIds), courses = activeCourses(allCourses), hidden = allCourses.length - courses.length;
  const lines = courses.map((c, i) => `\`${String(i + 1).padStart(2)}\` ${excluded.has(c.id) ? '🔕' : '✅'} ${titleOf(c.name)}${c.pending ? `（未提出${c.pending}件）` : ''}`);
  const body = lines.length ? lines.join('\n') : 'コースがまだ読み込まれていません。少し待ってから `!list` と送ってください。';
  return {
    title: '📋 通知するコース（✅ 通知する / 🔕 通知しない）', color: 0x5865f2,
    description: ((note ? note + '\n\n' : '') + body + (hidden ? `\n\n終了・休止中のコース${hidden}件は表示していません（新しい課題が出ると自動で表示されます）。` : '') + '\n\n`!off 3 5` で通知しない、`!on 3` で通知する（`!off all` / `!on all` でまとめて）。').slice(0, 4000),
    footer: { text: 'WebClass課題通知' }
  };
}
export const HELP_EMBED = Object.freeze({
  title: '❓ 使い方', color: 0x5865f2, footer: { text: 'WebClass課題通知' },
  description: [
    '`!list` … 通知するコースの一覧（番号付き）',
    '`!off 3 5` … 3番と5番のコースを通知しない',
    '`!on 3` … 3番のコースを通知する',
    '`!off all` / `!on all` … まとめて切り替え',
    '`!todo` … 未提出の課題の一覧',
    '`!ignore 授業アンケート` … 名前にこの言葉を含む課題を一覧と通知から外す（`!unignore 授業アンケート` で戻す、`!ignore` で今の一覧）',
    '`!days 30` … `!todo` などの一覧に、締め切りまで30日以内の課題だけを出す（初期値は14日。`!days all` ですべて、`!days` で今の設定）',
    '`!help` … この使い方',
    '番号は最後に `!list` で表示した番号です。全角・半角、スペース・カンマ区切りのどれでも大丈夫です。'
  ].join('\n')
});

export function ignoreMessage(words, command = {}) {
  const list = words.length ? words.map(w => `「${w}」`).join('') : '（なし）';
  const head = !command.words?.length ? '🙈 名前にこれらの言葉を含む課題は、一覧と通知に出しません'
    : command.remove ? '🙈 除外する言葉を外しました。今の一覧' : '🙈 除外する言葉を追加しました。今の一覧';
  return `${head}：${list}\n\`!ignore 言葉\` で追加、\`!unignore 言葉\` で外せます。`.slice(0, 1900);
}

export function daysMessage(days, command = {}) {
  const now = days ? `締め切りまで${days}日以内の課題` : 'すべての未提出の課題';
  if (command.invalid) return `⚠️ 日数は1〜${MAX_LIST_DAYS}で指定してください（すべて出すなら \`!days all\`）。今は一覧に${now}を出しています。`;
  if (command.days === null || command.days === undefined) return `📅 今は一覧に${now}を出しています。\`!days 30\` のように送ると変えられます（\`!days all\` ですべて）。`;
  return `📅 一覧に${now}を出すようにしました。\`!todo\` で確認できます。締め切り前の通知と新しい課題の通知は、これまでどおり届きます。`;
}

export function applyCourseCommand(command, order, excludedIds) {
  const excluded = new Set(excludedIds), changed = [], invalid = [];
  const targets = command.all ? order.map((id, i) => i + 1) : command.numbers;
  for (const n of targets) {
    const id = order[n - 1];
    if (!id) { invalid.push(n); continue; }
    if (command.type === 'exclude' ? !excluded.has(id) : excluded.has(id)) changed.push(id);
    if (command.type === 'exclude') excluded.add(id); else excluded.delete(id);
  }
  return { excludedCourses: [...excluded], changed, invalid };
}

// Discord explains a 403 with a JSON code: 50001 = cannot see the channel, 50013 = a permission is missing.
export function forbiddenMessage(body = {}) {
  const code = Number(body?.code);
  if (code === 50001) return 'botが通知先チャンネルを見られません（Discordのコード50001）。botを通知先のサーバーに招待したか、チャンネルの権限でbotに「チャンネルを見る」が許可されているか確認してください。';
  if (code === 50013) return 'botの権限が足りません（Discordのコード50013）。チャンネルの権限でbotに「メッセージ履歴を読む」を許可してください。';
  if (TRANSIENT_DISCORD_CODES.has(code)) return `Discord側で一時的な通信エラーが起きています（コード${code}）。設定を変える必要はありません。しばらくすると自動で戻ります。`;
  const detail = [code ? `コード${code}` : '', typeof body?.message === 'string' ? body.message.slice(0, 80) : ''].filter(Boolean).join('：');
  return `Discordにチャンネルの読み取りを断られました${detail ? `（${detail}）` : ''}。チャンネルの権限でbotに「チャンネルを見る」「メッセージ履歴を読む」が許可されているか確認してください。`;
}

export const DISCORD_API_ORIGINS = ['https://discord.com/api/*'];
const ACCESS_ERROR = 'Discordのチャンネルを読む許可がありません。拡張機能の設定画面で「Discordへのアクセスを許可」を押してください。';

export function createDiscordCommands({ storage, fetch: fetchFn = (...args) => fetch(...args), notifier, wait, hasAccess = async () => true,
  isOnline = () => globalThis.navigator?.onLine !== false, now = Date.now }) {
  let queue = Promise.resolve();
  const serial = fn => { const job = queue.then(fn); queue = job.catch(() => {}); return job; };
  const discord = async (path, token) => {
    let response;
    try { response = await fetchFn(API + path, { headers: { Authorization: 'Bot ' + token }, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal: AbortSignal.timeout(15000) }); }
    catch (error) { throw transientError(`DiscordのAPIに接続できませんでした（${error?.name || 'エラー'}）。通信が切れていないか、拡張機能にdiscord.comへのアクセスが許可されているか確認してください。`); }
    if (response.status === 401) throw Error('Botトークンが無効です。Developer Portalで再発行してください。');
    if (response.status === 403) {
      let body = {}; try { body = await response.json(); } catch {}
      const message = forbiddenMessage(body);
      throw TRANSIENT_DISCORD_CODES.has(Number(body?.code)) ? transientError(message) : Error(message);
    }
    if (!response.ok) {
      const message = `Discordの応答が異常です（${response.status}）。`;
      throw transientStatus(response.status) ? transientError(message) : Error(message);
    }
    try { return await response.json(); }
    catch (error) { throw transientError(`Discordの応答を読み取れませんでした（${error?.name || 'エラー'}）。`); }
  };
  async function channelFor(settings, state) {
    if (state.channelId && state.webhookUrl === settings.webhookUrl) return state.channelId;
    let response;
    try { response = await fetchFn(settings.webhookUrl, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal: AbortSignal.timeout(15000) }); }
    catch { throw transientError('Webhookの送信先チャンネルを確認できませんでした（Discordに接続できません）。'); }
    if (!response.ok) {
      const message = `Webhookの送信先チャンネルを確認できませんでした（${response.status}）。`;
      throw transientStatus(response.status) ? transientError(message) : Error(message);
    }
    try { return (await response.json()).channel_id; }
    catch { throw transientError('Webhookの送信先チャンネルを確認できませんでした（応答を読み取れません）。'); }
  }
  async function courses() {
    let { [NOTIFY_STATE_KEY]: state = {} } = await storage.get(NOTIFY_STATE_KEY);
    if (!state.courses?.length) { await notifier.check(); ({ [NOTIFY_STATE_KEY]: state = {} } = await storage.get(NOTIFY_STATE_KEY)); }
    return state.courses || [];
  }
  const load = async () => {
    const values = await storage.get([NOTIFY_SETTINGS_KEY, COMMAND_STATE_KEY]);
    return { settings: normalizeSettings(values[NOTIFY_SETTINGS_KEY]), state: values[COMMAND_STATE_KEY] || {} };
  };
  const ready = settings => validBotToken(settings.botToken) && validWebhook(settings.webhookUrl);
  // Run commands from human messages newer than lastId; returns the new state fields.
  async function handle(list, state) {
    let lastId = state.lastId || '0', order = state.listOrder || [], handled = 0, done = lastId;
    // A failure part-way (the network dropped) keeps the commands already answered, so they are not answered twice.
    try {
      for (const m of [...list].sort((a, b) => newer(a.id, b.id) ? 1 : -1)) {
        if (!newer(m.id, lastId)) continue;
        done = lastId;
        lastId = m.id;
        if (m.author?.bot || m.webhook_id) continue;
        const command = parseCommand(m.content);
        if (!command) continue;
        handled++;
        const current = normalizeSettings((await storage.get(NOTIFY_SETTINGS_KEY))[NOTIFY_SETTINGS_KEY]);
        if (command.type === 'help') { await postWebhook(fetchFn, current.webhookUrl, { embeds: [HELP_EMBED] }, wait); continue; }
        if (command.type === 'ignore') {
          if (command.words.length) {
            const key = w => w.normalize('NFKC').replace(/\s+/g, '').toLowerCase(), drop = new Set(command.words.map(key));
            current.ignoredKeywords = command.remove ? current.ignoredKeywords.filter(w => !drop.has(key(w))) : parseKeywords([...current.ignoredKeywords, ...command.words]);
            await storage.set({ [NOTIFY_SETTINGS_KEY]: normalizeSettings(current) });
          }
          await postWebhook(fetchFn, current.webhookUrl, { content: ignoreMessage(current.ignoredKeywords, command) }, wait);
          continue;
        }
        if (command.type === 'days') {
          if (command.days !== null) {
            current.listDays = command.days;
            await storage.set({ [NOTIFY_SETTINGS_KEY]: normalizeSettings(current) });
          }
          await postWebhook(fetchFn, current.webhookUrl, { content: daysMessage(current.listDays, command) }, wait);
          continue;
        }
        if (command.type === 'pending') {
          const result = await notifier.list();
          if (!result.ok) await postWebhook(fetchFn, current.webhookUrl, { content: '⚠️ ' + (result.error || '課題を確認できませんでした。') }, wait);
          continue;
        }
        const all = await courses();
        let note = '';
        if (command.type !== 'courses') {
          const known = order.length ? order : activeCourses(all).map(c => c.id);
          const result = applyCourseCommand(command, known, current.excludedCourses);
          await storage.set({ [NOTIFY_SETTINGS_KEY]: normalizeSettings({ ...current, excludedCourses: result.excludedCourses }) });
          current.excludedCourses = result.excludedCourses;
          const names = result.changed.map(id => titleOf(all.find(c => c.id === id)?.name || id));
          note = names.length ? `${command.type === 'exclude' ? '🔕 通知しないにしました' : '✅ 通知するにしました'}：${names.join('、')}` : '変更はありませんでした。';
          if (result.invalid.length) note += `\n⚠️ 一覧にない番号：${result.invalid.join('、')}`;
        }
        order = activeCourses(all).map(c => c.id);
        await postWebhook(fetchFn, current.webhookUrl, { embeds: [courseListEmbed(all, current.excludedCourses, note)] }, wait);
      }
    } catch (error) { throw Object.assign(error, { progress: { lastId: done, listOrder: order } }); }
    return { lastId, listOrder: order, handled };
  }
  // A failure is posted to the channel once, so it is visible without opening the extension.
  // A temporary one (see TRANSIENT_REPORT_MS) is only shown on the options page unless it keeps happening.
  async function fail(settings, state, error, extra = {}) {
    // Only moves forward from a position the poll already knows, so old messages are never replayed.
    const p = error?.progress;
    if (p && state.lastId && newer(p.lastId, state.lastId)) state = { ...state, lastId: p.lastId, listOrder: p.listOrder };
    const message = error?.message || String(error), time = now();
    const patch = { ...extra, error: message, lastPoll: time };
    let content = `⚠️ Discordからの操作を受け付けられません：${message}`;
    if (error?.transient) {
      patch.transientSince = state.transientSince || time;
      if (time - patch.transientSince < TRANSIENT_REPORT_MS) { await storage.set({ [COMMAND_STATE_KEY]: { ...state, ...patch } }); return { ok: false, error: message, transient: true }; }
      content += `\n（${Math.round(TRANSIENT_REPORT_MS / 60000)}分以上続いています）`;
    } else patch.transientSince = 0;
    if (state.reportedError !== message) {
      try { await postWebhook(fetchFn, settings.webhookUrl, { content }, wait); patch.reportedError = message; } catch {}
    }
    await storage.set({ [COMMAND_STATE_KEY]: { ...state, ...patch } });
    return { ok: false, error: message };
  }
  // A problem that was posted to the channel and has gone away gets one short all-clear.
  async function recovered(settings, state) {
    if (!state.reportedError) return;
    try { await postWebhook(fetchFn, settings.webhookUrl, { content: '✅ Discordからの操作をまた受け付けられるようになりました。' }, wait); } catch {}
  }
  async function poll() {
    const { settings, state } = await load();
    if (!ready(settings)) return { ok: false, skipped: true };
    // Offline (asleep, no Wi-Fi): nothing can be read, and trying would only produce errors.
    if (!isOnline()) return { ok: false, skipped: true, offline: true };
    if (!await hasAccess()) return fail(settings, state, Error(ACCESS_ERROR));
    try {
      const channelId = await channelFor(settings, state);
      const fresh = state.channelId !== channelId || !state.lastId;
      const messages = await discord(`/channels/${channelId}/messages?limit=50${fresh ? '' : `&after=${state.lastId}`}`, settings.botToken);
      const list = Array.isArray(messages) ? messages : [];
      await recovered(settings, state);
      const base = { ...state, channelId, webhookUrl: settings.webhookUrl, error: '', reportedError: '', transientSince: 0, catchUp: false, lastPoll: now() };
      if (fresh) { // Start from now: never act on old messages.
        let lastId = '0'; for (const m of list) if (newer(m.id, lastId)) lastId = m.id;
        await storage.set({ [COMMAND_STATE_KEY]: { ...base, lastId } });
        return { ok: true, handled: 0 };
      }
      const result = await handle(list, state);
      await storage.set({ [COMMAND_STATE_KEY]: { ...base, lastId: result.lastId, listOrder: result.listOrder } });
      return { ok: true, handled: result.handled };
    } catch (error) { return fail(settings, state, error); }
  }
  // A MESSAGE_CREATE from the gateway: answer at once, without reading the channel through the API.
  async function receive(message) {
    const { settings, state } = await load();
    if (!ready(settings) || !message?.id) return { ok: false, skipped: true };
    try {
      const channelId = await channelFor(settings, state);
      if (message.channel_id !== channelId) return { ok: true, handled: 0 };
      const result = await handle([message], { ...state, lastId: state.lastId || '0' });
      await recovered(settings, state);
      await storage.set({ [COMMAND_STATE_KEY]: { ...state, channelId, webhookUrl: settings.webhookUrl, lastId: result.lastId, listOrder: result.listOrder, lastReceive: now(), error: '', reportedError: '', transientSince: 0 } });
      return { ok: true, handled: result.handled };
    // The message stays after lastId, so a catch-up read answers it even while the bot is online.
    } catch (error) { return fail(settings, state, error, { catchUp: true }); }
  }
  // While the bot is online the channel is not read, except after a gateway message could not be answered.
  async function catchUp() {
    const { state } = await load();
    return state.catchUp ? poll() : { ok: true, skipped: true };
  }
  return { poll: () => serial(poll), catchUp: () => serial(catchUp), receive: message => serial(() => receive(message)) };
}
