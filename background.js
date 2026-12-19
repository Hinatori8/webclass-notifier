// WebClass 課題通知 — service worker.
// Every 30 minutes, on :00 and :30: read the student's own assignment data from WebClass with the browser's session,
// and post new assignments / deadline reminders to a Discord webhook.
// Optional: with a bot token, commands such as !list / !off 3 work from the Discord channel.
import { createAssignmentNotifier, NOTIFY_ALARM, NOTIFY_INTERVAL_MINUTES, NOTIFY_SETTINGS_KEY, NOTIFY_STATE_KEY, nextNotifySlot, onNotifySlot, normalizeSettings, validBotToken, siteOrigins } from './assignment-notify.js';
import { createDiscordCommands, parseCommand, COMMAND_ALARM, COMMAND_INTERVAL_MINUTES, DISCORD_API_ORIGINS } from './discord-commands.js';
import { createDiscordGateway } from './discord-gateway.js';
import { createUpdateChecker, UPDATE_ALARM, UPDATE_INTERVAL_MINUTES } from './update-check.js';

const settings = async () => normalizeSettings((await chrome.storage.local.get(NOTIFY_SETTINGS_KEY))[NOTIFY_SETTINGS_KEY]);

export const notifier = createAssignmentNotifier({
  storage: chrome.storage.local,
  getSite: async () => (await settings()).site,
  hasAccess: site => chrome.permissions.contains({ origins: siteOrigins(site) }),
  relogin: site => openLoginQuietly(site),
  activity: site => webclassActivity(site)
});

// How the student is using WebClass in this browser right now (see createAssignmentNotifier):
// 'none' no WebClass tab, 'open' a tab that is not in use, 'active' answering or using it right now.
// Matching tabs by URL needs only the site access the extension already has; idle needs the "idle" permission (no prompt).
export const RECENT_USE_MS = 15 * 60e3;   // A WebClass tab looked at within this counts as in use.
export const IDLE_SECONDS = 15 * 60;      // No keyboard or mouse input for this long: nobody is at the computer.
export const ANSWER_PAGE_MS = 3 * 3600e3; // A test or report page looked at within this may still be answered.
// Pages where a test, survey or report is being answered (WebClass opens them through do_contents.php and txtbk_*).
export const ANSWER_PAGE = /do_contents\.php|txtbk|\/contents\/[0-9a-f]{32}/i;
export async function webclassActivity(site, now = Date.now()) {
  const tabs = await chrome.tabs.query({ url: siteOrigins(site) });
  if (!tabs.length) return 'none';
  const idle = await (async () => chrome.idle?.queryState?.(IDLE_SECONDS))().catch(() => 'active') ?? 'active';
  const present = idle === 'active';
  const focused = await chrome.windows.getLastFocused().catch(() => null);
  const busy = tabs.some(tab => {
    const front = !!(tab.active && focused?.focused && focused.id === tab.windowId);
    const age = typeof tab.lastAccessed === 'number' ? now - tab.lastAccessed : null; // Chrome 121+
    // An answer page counts unless it was left long ago (a forgotten tab must not stop the checks).
    if (ANSWER_PAGE.test(tab.url || '') && (age === null || age < ANSWER_PAGE_MS || (front && present))) return true;
    return present && (front || (age !== null && age < RECENT_USE_MS));
  });
  return busy ? 'active' : 'open';
}
export const discordCommands = createDiscordCommands({
  storage: chrome.storage.local, notifier,
  hasAccess: () => chrome.permissions.contains({ origins: DISCORD_API_ORIGINS })
});
const updates = createUpdateChecker({
  storage: chrome.storage.local,
  currentVersion: chrome.runtime.getManifest().version,
  getWebhook: async () => (await settings()).webhookUrl
});
const gateway = createDiscordGateway({
  getToken: async () => { const s = await settings(); return validBotToken(s.botToken) ? s.botToken : ''; },
  onMessage: message => { if (!message?.author?.bot && !message?.webhook_id && parseCommand(message?.content)) discordCommands.receive(message).catch(() => {}); },
  onStatus: status => chrome.storage.local.set({ discordGatewayStatus: { ...status, time: Date.now() } }).catch(() => {})
});

// Opens WebClass's single sign-on page out of the way, waits until it lands back on WebClass, and closes it.
// When the identity provider still remembers the student this signs in without any input; otherwise it times out.
export async function openLoginQuietly(site, { timeoutMs = 25e3 } = {}) {
  const url = new URL('singlesignon.php?auth_mode=SAML', site).href;
  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  const target = windows.find(w => w.focused) || windows[0];
  // With every window closed (Chrome running in the background) a minimized window is used instead of a tab.
  const opened = target
    ? { tab: await chrome.tabs.create({ windowId: target.id, url, active: false }) }
    : await chrome.windows.create({ url, state: 'minimized', focused: false, type: 'normal' }).then(w => ({ window: w, tab: w.tabs?.[0] }));
  const tabId = opened.tab?.id;
  if (tabId == null) return false;
  const back = tab => tab?.status === 'complete' && String(tab.url || '').startsWith(site) && !/singlesignon\.php|login\.php/i.test(tab.url);
  try {
    return await new Promise(resolve => {
      const done = value => { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(listen); chrome.tabs.onRemoved.removeListener(gone); resolve(value); };
      const listen = (id, _change, tab) => { if (id === tabId && back(tab)) setTimeout(() => done(true), 1500); };
      const gone = id => { if (id === tabId) done(false); };
      const timer = setTimeout(() => done(false), timeoutMs);
      chrome.tabs.onUpdated.addListener(listen);
      chrome.tabs.onRemoved.addListener(gone);
    });
  } finally {
    if (opened.window) await chrome.windows.remove(opened.window.id).catch(() => {});
    else await chrome.tabs.remove(tabId).catch(() => {});
  }
}

// A one-off check soon after install, update or Chrome starting, without moving the regular check off the :00/:30 grid.
export const NOTIFY_SOON_ALARM = NOTIFY_ALARM + '-soon';
// A check that failed only because the network was not back yet (just after sleep) is tried again this soon.
export const NOTIFY_RETRY_MINUTES = 2;
const checkNow = () => notifier.check().then(result => {
  if (result?.retryInMinutes) return chrome.alarms.create(NOTIFY_SOON_ALARM, { delayInMinutes: result.retryInMinutes });
  if (result?.retrySoon) return chrome.alarms.create(NOTIFY_SOON_ALARM, { delayInMinutes: NOTIFY_RETRY_MINUTES });
}).catch(() => {});

// The regular check fires on :00 and :30. Chrome lets a repeating alarm drift (for example after the computer slept),
// so an alarm that is off the grid is set back on it.
async function ensureNotifyAlarm({ soon = false } = {}) {
  const alarm = await chrome.alarms.get(NOTIFY_ALARM);
  const aligned = alarm && alarm.periodInMinutes === NOTIFY_INTERVAL_MINUTES && onNotifySlot(alarm.scheduledTime);
  if (!aligned) {
    await chrome.alarms.create(NOTIFY_ALARM, { when: nextNotifySlot(Date.now()), periodInMinutes: NOTIFY_INTERVAL_MINUTES });
    // Moving from the old unaligned schedule could leave up to 30 minutes unchecked: check once soon as well.
    soon = true;
  }
  if (soon) await chrome.alarms.create(NOTIFY_SOON_ALARM, { delayInMinutes: 1 });
}

async function ensureAlarms() {
  await ensureNotifyAlarm();
  for (const [name, period, delay] of [[COMMAND_ALARM, COMMAND_INTERVAL_MINUTES, COMMAND_INTERVAL_MINUTES], [UPDATE_ALARM, UPDATE_INTERVAL_MINUTES, 5]]) {
    const alarm = await chrome.alarms.get(name);
    if (!alarm || alarm.periodInMinutes !== period) await chrome.alarms.create(name, { delayInMinutes: delay, periodInMinutes: period });
  }
}
Promise.resolve().then(ensureAlarms).catch(() => {});
Promise.resolve().then(() => gateway.ensure()).catch(() => {});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === NOTIFY_ALARM || alarm.name === NOTIFY_SOON_ALARM) checkNow();
  if (alarm.name === NOTIFY_ALARM) ensureNotifyAlarm().catch(() => {});
  if (alarm.name === UPDATE_ALARM) updates.check().catch(() => {});
  if (alarm.name === COMMAND_ALARM) { gateway.ensure().catch(() => {}); (gateway.online ? discordCommands.catchUp() : discordCommands.poll()).catch(() => {}); }
});
// The last check left a course unread because WebClass was open (for example a report submitted meanwhile):
// as soon as the last WebClass tab is closed, check again in a minute instead of waiting for the next :00/:30.
export async function checkAfterWebClassClosed() {
  const { [NOTIFY_STATE_KEY]: state = {} } = await chrome.storage.local.get(NOTIFY_STATE_KEY);
  if (!state.coursesSkipped && !state.deferredSince) return false;
  const site = (await settings()).site;
  if (!await chrome.permissions.contains({ origins: siteOrigins(site) })) return false;
  if (await webclassActivity(site) !== 'none') return false;
  await chrome.alarms.create(NOTIFY_SOON_ALARM, { delayInMinutes: 1 });
  return true;
}
chrome.tabs.onRemoved.addListener(() => { checkAfterWebClassClosed().catch(() => {}); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[NOTIFY_SETTINGS_KEY]) { gateway.ensure().catch(() => {}); ensurePageScript().catch(() => {}); }
});
// Chrome was started again (for example after the computer restarted): check soon instead of waiting up to 30 minutes.
chrome.runtime.onStartup.addListener(() => { ensureNotifyAlarm({ soon: true }).catch(() => {}); });
chrome.runtime.onInstalled.addListener(details => {
  if (details.reason === 'install') chrome.runtime.openOptionsPage().catch(() => {});
});
chrome.action.onClicked.addListener(() => { chrome.runtime.openOptionsPage().catch(() => {}); });

// WebClass pages the student opens: webclass-page.js is registered for the WebClass site the settings name, and only there.
export const PAGE_SCRIPT_ID = 'webclass-page';
export async function ensurePageScript() {
  const site = (await settings()).site;
  const origins = siteOrigins(site);
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [PAGE_SCRIPT_ID] });
  const allowed = await chrome.permissions.contains({ origins });
  const matches = [new URL(site).origin + '/*'];
  if (registered.length && allowed && JSON.stringify(registered[0].matches) === JSON.stringify(matches)) return true;
  if (registered.length) await chrome.scripting.unregisterContentScripts({ ids: [PAGE_SCRIPT_ID] });
  if (!allowed) return false;
  await chrome.scripting.registerContentScripts([{ id: PAGE_SCRIPT_ID, matches, js: ['webclass-page.js'], runAt: 'document_idle', persistAcrossSessions: true }]);
  return true;
}
Promise.resolve().then(ensurePageScript).catch(() => {});
chrome.permissions.onAdded?.addListener(() => { ensurePageScript().catch(() => {}); });
chrome.permissions.onRemoved?.addListener(() => { ensurePageScript().catch(() => {}); });
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== 'webclass-page' || sender.id !== chrome.runtime.id || !sender.tab) return;
  (async () => {
    const site = (await settings()).site;
    // Only from a tab of the WebClass site itself, and only about the page that tab shows.
    if (new URL(String(sender.url || '')).origin !== new URL(site).origin || message.url !== sender.url) return false;
    return notifier.observe(message.url, String(message.html || '').slice(0, 5e6));
  })().then(reply, () => reply(false));
  return true;
});

// Buttons on the options page.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !String(sender.url || '').startsWith(chrome.runtime.getURL('options.html'))) return;
  // The button is pressed on the settings page, not in WebClass: check now even if a WebClass tab was used recently
  // (courses are still not entered while a WebClass tab is open).
  const run = { 'notify-check': () => notifier.check({ manual: true }), 'notify-test': () => notifier.sendTest(), 'notify-list': () => notifier.list() }[message?.type];
  if (!run) return;
  run().then(reply, error => reply({ ok: false, error: error?.message || '確認できませんでした。' }));
  return true;
});
