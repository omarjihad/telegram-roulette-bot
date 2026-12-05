// MF bot on Cloudflare: one Worker serves the Mini App, its API and the Telegram webhook.
import { ensureSchema, getSettings } from './db.js';
import { verifyInitData, tg } from './tg.js';
import { ApiError, creditAd, handleApi } from './api.js';
import { handleAdmin } from './admin.js';
import { handleUpdate, setupBot, webhookSecret } from './bot.js';

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

function sameSecret(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!env.BOT_TOKEN) return json({ ok: false, error: 'BOT_TOKEN is not set' }, 500);

    try {
      // ---- Telegram webhook
      if (path === '/tg' && request.method === 'POST') {
        if (!sameSecret(request.headers.get('x-telegram-bot-api-secret-token'), await webhookSecret(env))) return new Response('forbidden', { status: 403 });
        const update = await request.json();
        await ensureSchema(env.DB);
        ctx.waitUntil(handleUpdate(env, update, env.APP_URL || url.origin + '/').catch((e) => console.error('update', e)));
        return new Response('ok');
      }

      // ---- One-time setup: /setup?key=SETUP_KEY
      if (path === '/setup') {
        if (!env.SETUP_KEY || !sameSecret(url.searchParams.get('key'), env.SETUP_KEY)) return json({ ok: false, error: 'wrong key' }, 403);
        await ensureSchema(env.DB);
        return json({ ok: true, ...(await setupBot(env, url.origin)) });
      }

      // ---- Adsgram reward callback: /api/adsgram/reward?userid=[userId]&key=ADSGRAM_REWARD_KEY
      if (path === '/api/adsgram/reward') {
        if (!env.ADSGRAM_REWARD_KEY || !sameSecret(url.searchParams.get('key'), env.ADSGRAM_REWARD_KEY)) return json({ ok: false }, 403);
        await ensureSchema(env.DB);
        const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(Number(url.searchParams.get('userid'))).first();
        if (!user || user.is_banned) return json({ ok: false }, 404);
        try { return json(await creditAd(env, user, await getSettings(env.DB))); } catch (e) { return json({ ok: false, error: e.message }, 200); }
      }

      // ---- Mini App API
      if (path.startsWith('/api/') && request.method === 'POST') {
        const auth = await verifyInitData(env, request.headers.get('x-init-data'));
        if (!auth) return json({ ok: false, code: 'AUTH', message: 'افتح البوت من تيليجرام' }, 401);
        await ensureSchema(env.DB);
        const body = await request.json().catch(() => ({}));
        const sub = path.slice(5);
        const data = sub.startsWith('admin/')
          ? await handleAdmin(env, sub.slice(6), body, auth)
          : await handleApi(env, ctx, sub, body, auth);
        return json({ ok: true, ...data });
      }

      if (path.startsWith('/api/')) return json({ ok: false, code: 'NOT_FOUND' }, 404);
      return env.ASSETS.fetch(request);
    } catch (e) {
      if (e instanceof ApiError) return json({ ok: false, code: e.code, message: e.message }, e.status);
      console.error(e);
      return json({ ok: false, code: 'SERVER', message: 'صار خطأ، حاول مرة ثانية' }, 500);
    }
  },

  // Every minute: send the next slice of a running broadcast.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runBroadcast(env));
  },
};

async function runBroadcast(env) {
  await ensureSchema(env.DB);
  const db = env.DB;
  const b = await db.prepare("SELECT * FROM broadcasts WHERE status = 'running' ORDER BY id LIMIT 1").first();
  if (!b) return;
  // Free plan: ~50 outgoing requests per run, so 40 messages a minute. Raise BROADCAST_BATCH on a paid plan.
  const batch = Math.min(Number(env.BROADCAST_BATCH) || 40, 900);
  const { results } = await db.prepare('SELECT id FROM users WHERE id > ? AND bot_blocked = 0 AND is_banned = 0 ORDER BY id LIMIT ?').bind(b.cursor, batch).all();
  if (!results.length) {
    await db.prepare("UPDATE broadcasts SET status = 'done' WHERE id = ?").bind(b.id).run();
    if (b.created_by) await tg(env, 'sendMessage', { chat_id: b.created_by, text: `✅ خلصت الإذاعة: وصلت لـ ${b.sent} مستخدم، وفشلت ${b.failed}.` });
    return;
  }
  const appUrl = env.APP_URL || null;
  const sent = await Promise.all(results.map((u) => tg(env, 'sendMessage', {
    chat_id: u.id, text: b.text, parse_mode: 'HTML', disable_web_page_preview: true,
    ...(appUrl ? { reply_markup: { inline_keyboard: [[{ text: '🚀 فتح البوت', web_app: { url: appUrl } }]] } } : {}),
  })));
  const blocked = results.filter((u, i) => !sent[i].ok && sent[i].error_code === 403).map((u) => u.id);
  const ok = sent.filter((r) => r.ok).length;
  const ops = [db.prepare('UPDATE broadcasts SET cursor = ?, sent = sent + ?, failed = failed + ? WHERE id = ?')
    .bind(results[results.length - 1].id, ok, results.length - ok, b.id)];
  if (blocked.length) ops.push(db.prepare(`UPDATE users SET bot_blocked = 1 WHERE id IN (${blocked.map(Number).join(',')})`));
  await db.batch(ops);
}
