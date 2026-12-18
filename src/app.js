// Request router. Runs inside the Durable Object that keeps the MongoDB connection open.
import { addPoints, cols, ensureIndexes } from './db.js';
import { appUrl as fixAppUrl, verifyInitData, tg } from './tg.js';
import { ApiError, handleApi } from './api.js';
import { handleAdmin } from './admin.js';
import { handleUpdate, setupBot, webhookSecret } from './bot.js';
import { dailyServiceSync, runOrders } from './store.js';
import { sendReports } from './notify.js';
import { syncRefunds } from './stars.js';
import { payWeeklyPrizes } from './rank.js';
import { getSettings } from './db.js';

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

export const versionOf = (env) => (env.CF_VERSION && env.CF_VERSION.id ? String(env.CF_VERSION.id).slice(0, 8) : 'dev');

export async function handle(request, env, db) {
  const url = new URL(request.url);
  const path = url.pathname;
  const c = cols(db);
  const x = { env, c, db };
  try {
    await ensureIndexes(c);
    await ensureWebhook(env, c, url.origin);

    if (path === '/tg' && request.method === 'POST') {
      if (!sameSecret(request.headers.get('x-telegram-bot-api-secret-token'), await webhookSecret(env))) return new Response('forbidden', { status: 403 });
      const update = await request.json();
      await handleUpdate(x, update, fixAppUrl(env, url.origin)).catch((e) => console.error('update', e));
      return new Response('ok');
    }

    if (path === '/setup') {
      if (!env.SETUP_KEY || !sameSecret(url.searchParams.get('key'), env.SETUP_KEY)) return json({ ok: false, error: 'wrong key' }, 403);
      const users = await c.users.countDocuments({});
      return json({ ok: true, version: versionOf(env), mongodb: `connected · ${users} users`, ...(await setupBot(env, url.origin)) });
    }

    if (path === '/__cron') {
      if (!sameSecret(request.headers.get('x-cron-key'), await webhookSecret(env))) return new Response('forbidden', { status: 403 });
      await runOrders(x).catch((e) => console.error('orders', e));
      if (new Date().getUTCMinutes() === 7) await dailyServiceSync(x).catch((e) => console.error('sync', e));
      await sendReports(env, c).catch((e) => console.error('reports', e));
      if (new Date().getUTCMinutes() % 10 === 0) await syncRefunds(x).catch((e) => console.error('refunds', e));
      await payWeeklyPrizes(env, c, await getSettings(c)).catch((e) => console.error('prizes', e));
      await runBroadcast(x);
      return new Response('ok');
    }

    if (path.startsWith('/api/') && request.method === 'POST') {
      const auth = await verifyInitData(env, request.headers.get('x-init-data'));
      if (!auth) return json({ ok: false, code: 'AUTH', message: 'افتح البوت من تيليجرام' }, 401);
      const body = await request.json().catch(() => ({}));
      const sub = path.slice(5);
      const data = sub.startsWith('admin/') ? await handleAdmin(x, sub.slice(6), body, auth) : await handleApi(x, sub, body, auth);
      return json({ ok: true, v: versionOf(env), ...data });
    }

    return json({ ok: false, code: 'NOT_FOUND' }, 404);
  } catch (e) {
    if (e instanceof ApiError) return json({ ok: false, code: e.code, message: e.message }, e.status);
    console.error(e);
    return json({ ok: false, code: 'SERVER', message: 'صار خطأ، حاول مرة ثانية' }, 500);
  }
}

// Re-points the webhook when the bot starts listening to new update types, so nobody has to open /setup again.
const WEBHOOK_LAYOUT = 'v6:support';
let webhookChecked = false;
async function ensureWebhook(env, c, origin) {
  if (webhookChecked || !/^https:\/\//.test(origin) || origin.includes('internal')) return;
  webhookChecked = true;
  const doc = await c.settings.findOne({ _id: 'main' });
  if (doc && doc.webhook_layout === WEBHOOK_LAYOUT && doc.webhook_origin === origin) return;
  const r = await setupBot(env, origin).catch(() => null);
  if (r && r.webhook && r.webhook.ok) await c.settings.updateOne({ _id: 'main' }, { $set: { webhook_layout: WEBHOOK_LAYOUT, webhook_origin: origin } }, { upsert: true });
}

/** Every minute: send the next slice of a running broadcast. */
async function runBroadcast({ env, c }) {
  const b = await c.broadcasts.findOne({ status: 'running' });
  if (!b) return;
  // Free plan: ~50 outgoing requests per run, so 40 messages a minute. Raise BROADCAST_BATCH on a paid plan.
  const batch = Math.min(Number(env.BROADCAST_BATCH) || 40, 900);
  const users = await c.users.find({ telegramId: { $gt: b.cursor }, botBlocked: { $ne: true }, isBanned: { $ne: true } })
    .sort({ telegramId: 1 }).limit(batch).project({ telegramId: 1 }).toArray();
  if (!users.length) {
    await c.broadcasts.updateOne({ _id: b._id }, { $set: { status: 'done' } });
    if (b.createdBy) await tg(env, 'sendMessage', { chat_id: b.createdBy, text: `✅ خلصت الإذاعة: وصلت لـ ${b.sent} مستخدم، وفشلت ${b.failed}.` });
    return;
  }
  const appUrl = fixAppUrl(env, null);
  const sent = await Promise.all(users.map((u) => tg(env, 'sendMessage', {
    chat_id: u.telegramId, text: b.text, parse_mode: 'HTML', disable_web_page_preview: true,
    ...(appUrl ? { reply_markup: { inline_keyboard: [[{ text: '🚀 فتح البوت', web_app: { url: appUrl } }]] } } : {}),
  })));
  const blocked = users.filter((u, i) => !sent[i].ok && sent[i].error_code === 403).map((u) => u.telegramId);
  const ok = sent.filter((r) => r.ok).length;
  await c.broadcasts.updateOne({ _id: b._id }, { $set: { cursor: users[users.length - 1].telegramId }, $inc: { sent: ok, failed: users.length - ok } });
  if (blocked.length) await c.users.updateMany({ telegramId: { $in: blocked } }, { $set: { botBlocked: true } });
}

export { addPoints };
