// Telegram Bot API calls and Mini App sign-in checks (no libraries).

export async function tg(env, method, body = {}) {
  const base = env.TG_API_BASE || 'https://api.telegram.org';
  try {
    const r = await fetch(`${base}/bot${env.BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return await r.json();
  } catch (err) {
    return { ok: false, error_code: 0, description: String(err) };
  }
}

/** The Mini App address as https://…/ even if APP_URL was typed without https:// or the slash. */
export function appUrl(env, origin) {
  let u = String(env.APP_URL || '').trim();
  if (!u) return origin && origin.startsWith('https://') && !origin.includes('internal') ? origin + '/' : null;
  u = u.replace(/^http:\/\//i, 'https://');
  if (!/^https:\/\//i.test(u)) u = 'https://' + u;
  return u.endsWith('/') ? u : u + '/';
}

export const botId = (env) => Number(String(env.BOT_TOKEN || '').split(':')[0]);

/** Sends a message; marks the user as having blocked the bot on 403. */
export async function sendMessage(env, c, chatId, text, extra = {}) {
  const res = await tg(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });
  if (!res.ok && res.error_code === 403 && c) {
    await c.users.updateOne({ telegramId: Number(chatId) }, { $set: { botBlocked: true } }).catch(() => {});
  }
  return res;
}

/** { member: boolean, unavailable: boolean } */
export async function checkMember(env, chatId, userId) {
  const res = await tg(env, 'getChatMember', { chat_id: chatId, user_id: userId });
  if (!res.ok) {
    // "user not found" / "PARTICIPANT_ID_INVALID" means the user is simply not in the chat.
    const d = String(res.description || '').toLowerCase();
    if (res.error_code === 400 && (d.includes('user not found') || d.includes('participant') || d.includes('member not found'))) {
      return { member: false, unavailable: false };
    }
    return { member: false, unavailable: true };
  }
  const st = res.result.status;
  const member = st === 'creator' || st === 'administrator' || st === 'member' || (st === 'restricted' && res.result.is_member);
  return { member, unavailable: false };
}

/** Turns "@name", "t.me/name", "https://t.me/name" or "-100123" into something getChat accepts. */
export function normalizeChat(input) {
  let s = String(input || '').trim();
  if (!s) return '';
  if (/^-?\d+$/.test(s)) return s;
  const m = s.match(/(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([A-Za-z0-9_]{4,})\/?$/i);
  if (m) return '@' + m[1];
  if (/^@?[A-Za-z0-9_]{4,}$/.test(s)) return s.startsWith('@') ? s : '@' + s;
  return '';
}

/** Resolves a chat and makes sure the bot is an admin there (needed to check members). */
export async function resolveChatAsAdmin(env, input) {
  const chat = normalizeChat(input);
  if (!chat) return { ok: false, error: 'اكتب معرف القناة مثل @channel أو رقمها -100…' };
  const info = await tg(env, 'getChat', { chat_id: chat });
  if (!info.ok) return { ok: false, error: 'ما لقيت القناة. تأكد من المعرف وإن البوت مضاف بيها.' };
  const me = await tg(env, 'getChatMember', { chat_id: info.result.id, user_id: botId(env) });
  if (!me.ok || me.result.status !== 'administrator') {
    return { ok: false, error: 'لازم البوت يكون أدمن بالقناة حتى يكدر يتحقق من المشتركين.' };
  }
  const c = info.result;
  const url = c.username ? `https://t.me/${c.username}` : c.invite_link || null;
  return { ok: true, id: String(c.id), title: c.title || chat, url, type: c.type };
}

// ---- Mini App initData (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app)

const enc = new TextEncoder();
async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? enc.encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)));
}
const hex = (buf) => Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');

let secretCache = null;
export async function verifyInitData(env, initData, maxAgeSec = 7 * 24 * 3600) {
  if (!initData || typeof initData !== 'string') return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  if (!secretCache || secretCache.token !== env.BOT_TOKEN) {
    secretCache = { token: env.BOT_TOKEN, key: await hmac('WebAppData', env.BOT_TOKEN) };
  }
  const calc = hex(await hmac(secretCache.key, check));
  if (calc.length !== hash.length) return null;
  let diff = 0;
  for (let i = 0; i < calc.length; i++) diff |= calc.charCodeAt(i) ^ hash.charCodeAt(i);
  if (diff !== 0) return null;
  const authDate = Number(params.get('auth_date') || 0);
  if (!authDate || Date.now() / 1000 - authDate > maxAgeSec) return null;
  try {
    const user = JSON.parse(params.get('user') || 'null');
    if (!user || !user.id) return null;
    return { user, startParam: params.get('start_param') || null };
  } catch {
    return null;
  }
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/**
 * GET /photo/<chatId>: a channel's picture, fetched through the bot so the token never reaches the browser.
 * Only channel / supergroup ids (-100…) are served, and each picture is cached for 6 hours.
 */
export async function chatPhoto(env, request, ctx) {
  const id = decodeURIComponent(new URL(request.url).pathname.slice('/photo/'.length));
  if (!/^-100\d{5,}$/.test(id)) return new Response('not found', { status: 404 });
  const cache = caches.default;
  const key = new Request(new URL('/photo/' + id, request.url).toString());
  const hit = await cache.match(key);
  if (hit) return hit;
  const none = () => new Response('no photo', { status: 404, headers: { 'cache-control': 'public, max-age=3600' } });
  const chat = await tg(env, 'getChat', { chat_id: id });
  const fileId = chat.ok && chat.result.photo && (chat.result.photo.big_file_id || chat.result.photo.small_file_id);
  if (!fileId) return none();
  const file = await tg(env, 'getFile', { file_id: fileId });
  if (!file.ok || !file.result.file_path) return none();
  const base = env.TG_API_BASE || 'https://api.telegram.org';
  const img = await fetch(`${base}/file/bot${env.BOT_TOKEN}/${file.result.file_path}`).catch(() => null);
  if (!img || !img.ok) return none();
  const res = new Response(img.body, { headers: { 'content-type': img.headers.get('content-type') || 'image/jpeg', 'cache-control': 'public, max-age=21600' } });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}
