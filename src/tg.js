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

const noPhoto = () => new Response('no photo', { status: 404, headers: { 'cache-control': 'public, max-age=3600' } });

/** Downloads a Telegram file through the bot (the token never reaches the browser) and caches it 6 hours. */
async function servePhoto(env, ctx, cacheUrl, findFileId) {
  const cache = caches.default;
  const key = new Request(cacheUrl);
  const hit = await cache.match(key);
  if (hit) return hit;
  const fileId = await findFileId();
  if (!fileId) return noPhoto();
  const file = await tg(env, 'getFile', { file_id: fileId });
  if (!file.ok || !file.result.file_path) return noPhoto();
  const base = env.TG_API_BASE || 'https://api.telegram.org';
  const img = await fetch(`${base}/file/bot${env.BOT_TOKEN}/${file.result.file_path}`).catch(() => null);
  if (!img || !img.ok) return noPhoto();
  const res = new Response(img.body, { headers: { 'content-type': img.headers.get('content-type') || 'image/jpeg', 'cache-control': 'public, max-age=21600' } });
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

/** GET /photo/<chatId>: a channel's picture. Only channel / supergroup ids (-100…) are served. */
export async function chatPhoto(env, request, ctx) {
  const id = decodeURIComponent(new URL(request.url).pathname.slice('/photo/'.length));
  if (!/^-100\d{5,}$/.test(id)) return new Response('not found', { status: 404 });
  return servePhoto(env, ctx, new URL('/photo/' + id, request.url).toString(), async () => {
    const chat = await tg(env, 'getChat', { chat_id: id });
    return chat.ok && chat.result.photo && (chat.result.photo.small_file_id || chat.result.photo.big_file_id);
  });
}

/** A short signature so /uphoto only serves members the server chose to show (the leaderboard). */
export async function userPhotoSig(env, id) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(`up:${env.BOT_TOKEN}:${id}`));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}
export const userPhotoUrl = async (env, id) => `/uphoto/${id}?s=${await userPhotoSig(env, id)}`;

/** GET /uphoto/<userId>?s=…: a member's profile picture (what Telegram lets the bot see). */
export async function userPhoto(env, request, ctx) {
  const url = new URL(request.url);
  const id = url.pathname.slice('/uphoto/'.length);
  if (!/^\d{1,15}$/.test(id) || url.searchParams.get('s') !== (await userPhotoSig(env, id))) return new Response('not found', { status: 404 });
  return servePhoto(env, ctx, new URL('/uphoto/' + id, request.url).toString(), async () => {
    const r = await tg(env, 'getUserProfilePhotos', { user_id: Number(id), limit: 1 });
    const sizes = r.ok && r.result.photos && r.result.photos[0];
    if (!sizes || !sizes.length) return null;
    return (sizes.find((p) => p.width >= 160) || sizes[sizes.length - 1]).file_id;
  });
}
