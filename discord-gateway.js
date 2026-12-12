// Optional: keep your bot online and receive messages instantly.
// A Discord gateway WebSocket in the service worker. Chrome keeps an extension service worker alive
// while its WebSocket is active, so heartbeats are sent at least every 20 seconds.
// The 30-second polling alarm stays as the fallback and calls ensure() to reconnect.
export const GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';
export const INTENTS = (1 << 9) | (1 << 15); // GUILD_MESSAGES | MESSAGE_CONTENT
const KEEPALIVE_MS = 20000;
const FATAL = new Set([4004, 4010, 4011, 4012, 4013, 4014]); // bad token, shards, intents: retrying at once does not help
// The fix is made in the Developer Portal (a new token, the Message Content Intent), so try again after a while.
export const FATAL_RETRY_MS = 10 * 60000;
export function gatewayError(code) {
  if (code === 4004) return 'Botトークンが無効です。Developer PortalのBotタブで「Reset Token」を押し、新しいトークンを入れ直してください。';
  if (code === 4014) return 'botの「Message Content Intent」がオフです。Developer PortalのBotタブでオンにして「Save Changes」を押してください（10分以内に自動で接続し直します）。';
  return `Discordに接続できません（${code}）。10分後にもう一度試します。`;
}

// Chrome writes every failed WebSocket connection (ERR_NAME_NOT_RESOLVED just after waking from sleep,
// ERR_INTERNET_DISCONNECTED, ERR_NETWORK_IO_SUSPENDED) to the extension's error list, but not a failed fetch().
// So the gateway host is tried with a plain request first, and the WebSocket is opened only when it answers.
// mode: 'no-cors' needs no host permission; the opaque answer is enough to know that DNS, TCP and TLS work.
export const GATEWAY_PROBE_URL = 'https://gateway.discord.gg/';
// If the probe keeps failing while the computer says it is online (a network that blocks it, for example), connect anyway
// after this many tries (10 × 30 s = 5 minutes), so the bot is never kept offline by the probe itself.
export const PROBE_GIVE_UP = 10;
export async function probeGateway(fetchFn = (...args) => globalThis.fetch(...args)) {
  try { await fetchFn(GATEWAY_PROBE_URL, { mode: 'no-cors', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(8000) }); return true; }
  catch { return false; }
}

// Chrome throws "Illegal invocation" when timer functions are called as methods of another object,
// so the defaults call the globals directly.
const GLOBAL_TIMERS = Object.freeze({
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms), clearInterval: id => globalThis.clearInterval(id),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: id => globalThis.clearTimeout(id)
});
export function createDiscordGateway({ getToken, onMessage, onStatus = () => {}, WebSocketImpl = globalThis.WebSocket,
  timers = GLOBAL_TIMERS, presenceName = 'WebClassの課題', now = Date.now, isOnline = () => globalThis.navigator?.onLine !== false, probe = () => probeGateway() }) {
  let probeFailures = 0;
  let ws, beat, retry, seq = null, token = '', fatal = '', fatalAt = 0, backoff = 5000, acked = true, ready = false;
  const send = payload => { try { ws?.readyState === 1 && ws.send(JSON.stringify(payload)); } catch {} };
  const stopBeat = () => { if (beat) timers.clearInterval(beat); beat = undefined; };
  function close(code = 1000) { stopBeat(); ready = false; const old = ws; ws = undefined; try { old?.close(code); } catch {} }
  // The connection died without a close event of our own (a missed heartbeat ACK after sleep) or Discord asked to
  // reconnect: the options page must stop showing "online", then reconnect after the backoff.
  function reconnect() { close(4000); onStatus({ online: false, error: '' }); schedule(); }
  function schedule() {
    if (retry || fatal) return;
    retry = timers.setTimeout(() => { retry = undefined; ensure().catch(() => {}); }, backoff);
    backoff = Math.min(backoff * 2, 5 * 60000);
  }
  function connect() {
    const socket = new WebSocketImpl(GATEWAY_URL);
    ws = socket; seq = null; acked = true;
    socket.onmessage = event => {
      if (ws !== socket) return;
      let msg; try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.s != null) seq = msg.s;
      if (msg.op === 10) {
        stopBeat();
        beat = timers.setInterval(() => {
          if (!acked) { reconnect(); return; } // Zombie connection: reconnect.
          acked = false; send({ op: 1, d: seq });
        }, Math.min(KEEPALIVE_MS, msg.d?.heartbeat_interval || KEEPALIVE_MS));
        send({ op: 2, d: { token, intents: INTENTS,
          properties: { os: 'mac', browser: 'WebClass Notifier', device: 'WebClass Notifier' },
          presence: { status: 'online', since: null, afk: false, activities: [{ name: presenceName, type: 3 }] } } });
      } else if (msg.op === 11) acked = true;
      else if (msg.op === 1) send({ op: 1, d: seq });
      else if (msg.op === 7 || msg.op === 9) reconnect();
      else if (msg.op === 0 && msg.t === 'READY') { backoff = 5000; ready = true; onStatus({ online: true, error: '' }); }
      else if (msg.op === 0 && msg.t === 'MESSAGE_CREATE') { try { onMessage(msg.d); } catch {} }
    };
    socket.onclose = event => {
      if (ws !== socket) return;
      stopBeat(); ws = undefined; ready = false;
      if (FATAL.has(event.code)) { fatal = gatewayError(event.code); fatalAt = now(); onStatus({ online: false, error: fatal }); return; }
      onStatus({ online: false, error: '' }); schedule();
    };
    socket.onerror = () => { onStatus({ online: false, error: 'Discordへの接続でエラーが起きました。再接続します。' }); };
  }
  let ensuring;
  // Startup, settings changes and the alarm can all call ensure() at once: one connection only.
  function ensure() { ensuring ||= ensureNow().finally(() => { ensuring = undefined; }); return ensuring; }
  async function ensureNow() {
    const next = await getToken();
    if (!next) { if (ws) close(); token = ''; fatal = ''; return false; }
    if (next !== token) { token = next; fatal = ''; backoff = 5000; if (ws) close(); }
    if (fatal && now() - fatalAt < FATAL_RETRY_MS) return false;
    fatal = '';
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return true;
    // Offline (asleep, no Wi-Fi): a connection attempt can only fail. The 30-second alarm calls ensure() again.
    if (!isOnline()) return false;
    // The host does not answer yet (DNS not ready after sleep): no WebSocket, so no entry in the error list.
    // The 30-second alarm calls ensure() again.
    if (probeFailures < PROBE_GIVE_UP && !await probe()) { probeFailures++; return false; }
    probeFailures = 0;
    if (!token || ws) return !!ws; // The token was removed, or a connection was opened, while probing.
    if (retry) { timers.clearTimeout(retry); retry = undefined; }
    connect();
    return true;
  }
  return { ensure, close: () => { close(); token = ''; }, get connected() { return ws?.readyState === 1; },
    // Identified and receiving messages: reading the channel through the API is not needed meanwhile.
    get online() { return ready && ws?.readyState === 1; } };
}
