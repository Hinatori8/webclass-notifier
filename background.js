// WebClass 課題通知 — service worker.
// Every 30 minutes: read the student's own assignment data from WebClass with the browser's session,
// and post new assignments / deadline reminders to a Discord webhook.
// Optional: with a bot token, commands such as !list / !off 3 work from the Discord channel.
import { createAssignmentNotifier, NOTIFY_ALARM, NOTIFY_INTERVAL_MINUTES, NOTIFY_SETTINGS_KEY, normalizeSettings, validBotToken, siteOrigins } from './assignment-notify.js';
import { createDiscordCommands, parseCommand, COMMAND_ALARM, COMMAND_INTERVAL_MINUTES, DISCORD_API_ORIGINS } from './discord-commands.js';
import { createDiscordGateway } from './discord-gateway.js';
import { createUpdateChecker, UPDATE_ALARM, UPDATE_INTERVAL_MINUTES } from './update-check.js';

const settings = async () => normalizeSettings((await chrome.storage.local.get(NOTIFY_SETTINGS_KEY))[NOTIFY_SETTINGS_KEY]);

export const notifier = createAssignmentNotifier({
  storage: chrome.storage.local,
  getSite: async () => (await settings()).site,
  hasAccess: site => chrome.permissions.contains({ origins: siteOrigins(site) }),
  relogin: site => openLoginQuietly(site)
});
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

async function ensureAlarms() {
  for (const [name, period, delay] of [[NOTIFY_ALARM, NOTIFY_INTERVAL_MINUTES, 1], [COMMAND_ALARM, COMMAND_INTERVAL_MINUTES, COMMAND_INTERVAL_MINUTES], [UPDATE_ALARM, UPDATE_INTERVAL_MINUTES, 5]]) {
    const alarm = await chrome.alarms.get(name);
    if (!alarm || alarm.periodInMinutes !== period) await chrome.alarms.create(name, { delayInMinutes: delay, periodInMinutes: period });
  }
}
Promise.resolve().then(ensureAlarms).catch(() => {});
Promise.resolve().then(() => gateway.ensure()).catch(() => {});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === NOTIFY_ALARM) notifier.check().catch(() => {});
  if (alarm.name === UPDATE_ALARM) updates.check().catch(() => {});
  if (alarm.name === COMMAND_ALARM) { gateway.ensure().catch(() => {}); if (!gateway.online) discordCommands.poll().catch(() => {}); }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[NOTIFY_SETTINGS_KEY]) gateway.ensure().catch(() => {});
});
// Chrome was started again (for example after the Mac restarted): check soon instead of waiting up to 30 minutes.
chrome.runtime.onStartup.addListener(() => { chrome.alarms.create(NOTIFY_ALARM, { delayInMinutes: 1, periodInMinutes: NOTIFY_INTERVAL_MINUTES }).catch(() => {}); });
chrome.runtime.onInstalled.addListener(details => {
  if (details.reason === 'install') chrome.runtime.openOptionsPage().catch(() => {});
});
chrome.action.onClicked.addListener(() => { chrome.runtime.openOptionsPage().catch(() => {}); });

// Buttons on the options page.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !String(sender.url || '').startsWith(chrome.runtime.getURL('options.html'))) return;
  const run = { 'notify-check': () => notifier.check(), 'notify-test': () => notifier.sendTest(), 'notify-list': () => notifier.list() }[message?.type];
  if (!run) return;
  run().then(reply, error => reply({ ok: false, error: error?.message || '確認できませんでした。' }));
  return true;
});
