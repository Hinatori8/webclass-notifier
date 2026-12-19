// Options page: settings, course selection and status.
import { compareVersions, REPOSITORY_URL } from './update-check.js';
import { NOTIFY_SETTINGS_KEY, NOTIFY_STATE_KEY, normalizeSettings, normalizeSite, siteOrigins, validWebhook, validBotToken, parseHours, parseListDays, MAX_LIST_DAYS, parseKeywords } from './assignment-notify.js';
import { splitCourseName } from './course-name.js';
import { DISCORD_API_ORIGINS } from './discord-commands.js';

const api = chrome;
try { document.getElementById('version').textContent = 'v' + api.runtime.getManifest().version; } catch {}
// A newer version found by the background check (see update-check.js).
api.storage.local.get('updateCheckState').then(({ updateCheckState: u }) => {
  const current = api.runtime.getManifest().version;
  if (!u?.latest || compareVersions(u.latest, current) <= 0) return;
  const link = document.createElement('a');
  link.href = REPOSITORY_URL; link.target = '_blank'; link.rel = 'noopener noreferrer';
  link.textContent = ` → v${u.latest} があります（git pull して再読み込み）`;
  document.getElementById('version').append(link);
}).catch(() => {});
const $ = id => document.getElementById(id);
const status = text => { $('notify-status').textContent = text; };
const time = ms => new Date(ms).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const buttons = ['notify-save', 'notify-test', 'notify-check', 'notify-list'];
let current = normalizeSettings(), courses = [], gatewayStatus, commandState;

function render(settings) {
  current = settings;
  $('notify-site').value = settings.site;
  $('notify-webhook').value = settings.webhookUrl;
  $('notify-bot-token').value = settings.botToken;
  $('notify-publish').checked = settings.publish;
  $('notify-remind').checked = settings.remind;
  $('notify-autologin').checked = settings.autoLogin;
  $('notify-hours').value = settings.remindHours.join(', ');
  $('notify-list-days').value = String(settings.listDays);
  $('notify-ignored').value = settings.ignoredKeywords.join(', ');
  renderCourses(); renderDiscord();
}
function renderCourses() {
  if (!courses.length) return;
  const excluded = new Set(current.excludedCourses);
  const shown = courses.filter(c => c.active !== false), hidden = courses.length - shown.length;
  const note = document.createElement('p'); note.className = 'help';
  note.textContent = hidden ? `終了・休止中のコース${hidden}件は表示していません（今の学期でなく、2週間以上課題の動きがないコース。新しい課題が出ると自動で表示されます）。` : '';
  $('notify-courses').replaceChildren(note, ...shown.map(course => {
    const label = document.createElement('label'), input = document.createElement('input'), text = document.createElement('span');
    label.className = 'course'; input.type = 'checkbox'; input.checked = !excluded.has(course.id);
    const { title, suffix } = splitCourseName(course.name);
    text.append(title);
    if (suffix) { const small = document.createElement('small'); small.textContent = ' ' + suffix; text.append(small); }
    if (course.pending) { const badge = document.createElement('span'); badge.className = 'pending'; badge.textContent = ` 未提出${course.pending}件`; text.append(badge); }
    input.addEventListener('change', async () => {
      const next = new Set(current.excludedCourses);
      if (input.checked) next.delete(course.id); else next.add(course.id);
      current = normalizeSettings({ ...current, excludedCourses: [...next] });
      try { await api.storage.local.set({ [NOTIFY_SETTINGS_KEY]: current }); status(`${input.checked ? '通知する' : '通知しない'}コースにしました：${title}`); }
      catch { status('保存できませんでした。'); input.checked = !input.checked; }
    });
    label.append(input, text);
    return label;
  }));
}
function renderState(state = {}) {
  if (Array.isArray(state.courses) && state.courses.length) { courses = state.courses; renderCourses(); }
  $('notify-last').textContent = !state.lastCheck ? 'まだ確認していません。'
    : state.ok ? `最終確認：${time(state.lastCheck)}・未提出 ${state.pending ?? 0}件` : `最終確認：${time(state.lastCheck)}・${state.error || '確認できませんでした。'}`
    + (state.quietUntil > Date.now() ? `（小テストなど時間の短い課題が${time(state.quietUntil)}まで受付中のため、それまで確認を止めています）`
      : state.deferredSince ? `（${time(state.deferredSince)}からWebClassを使用中のため、確認を後回しにしています）` : '');
}
function renderDiscord() {
  if (!current.botToken) { $('notify-discord').textContent = 'Botトークン未設定（Discordからの操作はオフ）'; $('notify-discord-access').hidden = true; return; }
  const bot = gatewayStatus?.online ? `bot：オンライン（${time(gatewayStatus.time)}から）`
    : `bot：オフライン${gatewayStatus?.error ? `・${gatewayStatus.error}` : gatewayStatus?.time ? `（${time(gatewayStatus.time)}に切断、再接続待ち）` : '（接続中）'}`;
  const read = gatewayStatus?.online ? 'チャンネルの読み取り：不要（botがオンラインのあいだはメッセージを直接受け取ります）'
    : commandState?.error ? `チャンネルの読み取り：失敗・${commandState.error}` : commandState?.lastPoll ? `チャンネルの読み取り：${time(commandState.lastPoll)}` : 'チャンネルの読み取り：まだ';
  $('notify-discord').textContent = `${bot}　${read}`;
  api.permissions.contains({ origins: DISCORD_API_ORIGINS }).then(ok => { $('notify-discord-access').hidden = ok; }).catch(() => {});
}

async function save() {
  const site = normalizeSite($('notify-site').value);
  if (!site) throw Error('WebClassのURL（https://…）を入力してください。');
  const webhookUrl = $('notify-webhook').value.trim();
  if (webhookUrl && !validWebhook(webhookUrl)) throw Error('DiscordのWebhook URL（https://discord.com/api/webhooks/…）を入力してください。');
  const botToken = $('notify-bot-token').value.trim();
  if (botToken && !validBotToken(botToken)) throw Error('Botトークンの形式が正しくありません。');
  const hours = parseHours($('notify-hours').value);
  if (!hours.length) throw Error('通知のタイミングは「72, 24, 3」のように時間で入力してください。');
  const listDays = parseListDays($('notify-list-days').value);
  if (listDays === null) throw Error(`一覧に出す課題の日数は0〜${MAX_LIST_DAYS}で入力してください（0はすべて）。`);
  const settings = normalizeSettings({ ...current, site, webhookUrl, botToken, publish: $('notify-publish').checked, remind: $('notify-remind').checked, autoLogin: $('notify-autologin').checked, remindHours: hours, listDays, ignoredKeywords: parseKeywords($('notify-ignored').value) });
  await api.storage.local.set({ [NOTIFY_SETTINGS_KEY]: settings });
  render(settings);
  return settings;
}
// Chrome only shows a permission prompt during a click, so ask before anything is awaited.
function requestSiteAccess() {
  const site = normalizeSite($('notify-site').value);
  if (!site) return Promise.resolve(false);
  return api.permissions.request({ origins: siteOrigins(site) }).catch(() => false);
}
async function run(type, busy, done, access = Promise.resolve(true)) {
  for (const id of buttons) $(id).disabled = true;
  status(busy);
  try {
    const granted = await access;
    const settings = await save();
    if (!granted) { status('保存しました。ただしWebClassへのアクセスが許可されていないため、課題を確認できません。もう一度「保存」を押して許可してください。'); return; }
    if (!type) { status(settings.webhookUrl ? '保存しました。毎時0分と30分に課題を確認します。' : '保存しました。Webhook URLを入れると通知が始まります。'); return; }
    const result = await api.runtime.sendMessage({ type });
    status(result?.ok ? done(result) : '失敗しました：' + (result?.error || '不明なエラー'));
  } catch (error) { status('失敗しました：' + error.message); }
  finally { for (const id of buttons) $(id).disabled = false; }
}

$('notify-form').addEventListener('submit', event => { event.preventDefault(); run('', '保存しています…', null, requestSiteAccess()); });
$('notify-test').addEventListener('click', () => run('notify-test', 'テストを送信しています…', () => 'Discordにテストを送信しました。'));
$('notify-check').addEventListener('click', () => run('notify-check', 'WebClassの課題を確認しています…',
  r => r.skipped ? '通知はすべてオフです。' : `確認しました。未提出 ${r.pending ?? 0}件・送信 ${r.sent ?? 0}件`));
$('notify-list').addEventListener('click', () => run('notify-list', '未提出の課題を集めています…', r => r.hidden ? `未提出の課題${r.pending ?? 0}件のうち、締め切りが近い${r.listed ?? 0}件をDiscordに送りました。` : `未提出の課題（${r.pending ?? 0}件）をDiscordに送りました。`));
$('notify-discord-access').addEventListener('click', async () => {
  const granted = await api.permissions.request({ origins: DISCORD_API_ORIGINS }).catch(() => false);
  status(granted ? 'Discordへのアクセスを許可しました。' : 'Discordへのアクセスが許可されませんでした。');
  renderDiscord();
});

api.storage.local.get([NOTIFY_SETTINGS_KEY, NOTIFY_STATE_KEY, 'discordGatewayStatus', 'discordCommandState']).then(values => {
  gatewayStatus = values.discordGatewayStatus; commandState = values.discordCommandState;
  render(normalizeSettings(values[NOTIFY_SETTINGS_KEY]));
  renderState(values[NOTIFY_STATE_KEY]);
}).catch(() => status('設定を読み込めませんでした。'));
api.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[NOTIFY_STATE_KEY]) renderState(changes[NOTIFY_STATE_KEY].newValue);
  if (changes[NOTIFY_SETTINGS_KEY]) { current = normalizeSettings(changes[NOTIFY_SETTINGS_KEY].newValue); $('notify-list-days').value = String(current.listDays); $('notify-ignored').value = current.ignoredKeywords.join(', '); renderCourses(); renderDiscord(); }
  if (changes.discordGatewayStatus) { gatewayStatus = changes.discordGatewayStatus.newValue; renderDiscord(); }
  if (changes.discordCommandState) { commandState = changes.discordCommandState.newValue; renderDiscord(); }
});
