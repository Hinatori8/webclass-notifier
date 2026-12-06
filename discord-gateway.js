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

// Chrome throws "Illegal invocation" when timer functions are called as methods of another object,
// so the defaults call the globals directly.
const GLOBAL_TIMERS = Object.freeze({
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms), clearInterval: id => globalThis.clearInterval(id),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: id => globalThis.clearTimeout(id)
});
export function createDiscordGateway({ getToken, onMessage, onStatus = () => {}, WebSocketImpl = globalThis.WebSocket,
  timers = GLOBAL_TIMERS, presenceName = 'WebClassの課題', now = Date.now }) {
  let ws, beat, retry, seq = null, token = '', fatal = '', fatalAt = 0, backoff = 5000, acked = true, ready = false;
  const send = payload => { try { ws?.readyState === 1 && ws.send(JSON.stringify(payload)); } catch {} };
  const stopBeat = () => { if (beat) timers.clearInterval(beat); beat = undefined; };
  function close(code = 1000) { stopBeat(); ready = false; const old = ws; ws = undefined; try { old?.close(code); } catch {} }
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
          if (!acked) { close(4000); schedule(); return; } // Zombie connection: reconnect.
          acked = false; send({ op: 1, d: seq });
        }, Math.min(KEEPALIVE_MS, msg.d?.heartbeat_interval || KEEPALIVE_MS));
        send({ op: 2, d: { token, intents: INTENTS,
          properties: { os: 'mac', browser: 'WebClass Notifier', device: 'WebClass Notifier' },
          presence: { status: 'online', since: null, afk: false, activities: [{ name: presenceName, type: 3 }] } } });
      } else if (msg.op === 11) acked = true;
      else if (msg.op === 1) send({ op: 1, d: seq });
      else if (msg.op === 7 || msg.op === 9) { close(4000); schedule(); }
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
    if (retry) { timers.clearTimeout(retry); retry = undefined; }
    connect();
    return true;
  }
  return { ensure, close: () => { close(); token = ''; }, get connected() { return ws?.readyState === 1; },
    // Identified and receiving messages: reading the channel through the API is not needed meanwhile.
    get online() { return ready && ws?.readyState === 1; } };
}
