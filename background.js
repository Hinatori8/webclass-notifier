// WebClass 課題通知 — service worker.
// Every 30 minutes: read the student's own assignment data from WebClass with the browser's session,
// and post new assignments / deadline reminders to a Discord webhook.
// Optional: with a bot token, commands such as !list / !off 3 work from the Discord channel.
import { createAssignmentNotifier, NOTIFY_ALARM, NOTIFY_INTERVAL_MINUTES, NOTIFY_SETTINGS_KEY, normalizeSettings, validBotToken, siteOrigins } from './assignment-notify.js';
import { createDiscordCommands, parseCommand, COMMAND_ALARM, COMMAND_INTERVAL_MINUTES, DISCORD_API_ORIGINS } from './discord-commands.js';
import { createDiscordGateway } from './discord-gateway.js';

const settings = async () => normalizeSettings((await chrome.storage.local.get(NOTIFY_SETTINGS_KEY))[NOTIFY_SETTINGS_KEY]);

export const notifier = createAssignmentNotifier({
  storage: chrome.storage.local,
  getSite: async () => (await settings()).site,
  hasAccess: site => chrome.permissions.contains({ origins: siteOrigins(site) })
});
export const discordCommands = createDiscordCommands({
  storage: chrome.storage.local, notifier,
  hasAccess: () => chrome.permissions.contains({ origins: DISCORD_API_ORIGINS })
});
const gateway = createDiscordGateway({
  getToken: async () => { const s = await settings(); return validBotToken(s.botToken) ? s.botToken : ''; },
  onMessage: message => { if (!message?.author?.bot && !message?.webhook_id && parseCommand(message?.content)) discordCommands.receive(message).catch(() => {}); },
  onStatus: status => chrome.storage.local.set({ discordGatewayStatus: { ...status, time: Date.now() } }).catch(() => {})
});

async function ensureAlarms() {
  for (const [name, period] of [[NOTIFY_ALARM, NOTIFY_INTERVAL_MINUTES], [COMMAND_ALARM, COMMAND_INTERVAL_MINUTES]]) {
    const alarm = await chrome.alarms.get(name);
    if (!alarm || alarm.periodInMinutes !== period) await chrome.alarms.create(name, { delayInMinutes: name === NOTIFY_ALARM ? 1 : period, periodInMinutes: period });
  }
}
Promise.resolve().then(ensureAlarms).catch(() => {});
Promise.resolve().then(() => gateway.ensure()).catch(() => {});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === NOTIFY_ALARM) notifier.check().catch(() => {});
  if (alarm.name === COMMAND_ALARM) { gateway.ensure().catch(() => {}); discordCommands.poll().catch(() => {}); }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[NOTIFY_SETTINGS_KEY]) gateway.ensure().catch(() => {});
});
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
