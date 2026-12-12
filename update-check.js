// Tells the student once per release that a newer version is on GitHub.
// An unpacked extension cannot update itself, so the message explains how to update by hand.
import { postWebhook, validWebhook } from './assignment-notify.js';

export const UPDATE_ALARM = 'webclass-update-check';
export const UPDATE_INTERVAL_MINUTES = 6 * 60;
export const UPDATE_STATE_KEY = 'updateCheckState';
export const REPOSITORY_URL = 'https://github.com/Hinatori8/webclass-notifier';
export const LATEST_MANIFEST_URL = 'https://raw.githubusercontent.com/Hinatori8/webclass-notifier/main/manifest.json';

// Compares dotted version numbers ("0.10.0" > "0.9.3"). Returns a positive number when a is newer.
export function compareVersions(a, b) {
  const parts = v => String(v).split('.').map(n => Number.parseInt(n, 10) || 0);
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}
const validVersion = v => typeof v === 'string' && /^\d+(?:\.\d+){0,3}$/.test(v);

export function updateMessage(latest, current) {
  return [
    `🆕 **WebClass 課題通知 v${latest}** が公開されています（使用中：v${current}）。`,
    '**更新のしかた**',
    '・`git clone` で入れた場合：拡張機能のフォルダで `git pull` を実行',
    '・ZIP で入れた場合：新しい ZIP をダウンロードして、同じフォルダに上書き',
    '・そのあと `chrome://extensions` で、この拡張機能の再読み込みボタン（↻）を押す',
    `変更内容：<${REPOSITORY_URL}/releases/tag/v${latest}>`
  ].join('\n');
}

export function createUpdateChecker({ storage, fetch: fetchFn = (...args) => fetch(...args), currentVersion, getWebhook, wait }) {
  async function check() {
    let latest;
    try {
      const response = await fetchFn(LATEST_MANIFEST_URL, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(15000) });
      if (!response.ok) return { ok: false };
      latest = (await response.json())?.version;
    } catch { return { ok: false }; }
    if (!validVersion(latest)) return { ok: false };
    const state = (await storage.get(UPDATE_STATE_KEY))[UPDATE_STATE_KEY] || {};
    const newer = compareVersions(latest, currentVersion) > 0;
    const next = { latest, checkedAt: Date.now(), notified: state.notified };
    if (newer && state.notified !== latest) {
      const webhook = await getWebhook();
      if (validWebhook(webhook)) {
        try { await postWebhook(fetchFn, webhook, { content: updateMessage(latest, currentVersion) }, wait); next.notified = latest; }
        catch {} // Discord failed: try again at the next check.
      }
    }
    await storage.set({ [UPDATE_STATE_KEY]: next });
    return { ok: true, latest, newer };
  }
  return { check };
}
