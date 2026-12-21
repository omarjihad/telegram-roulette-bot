// Request router. Runs inside the Durable Object that keeps the MongoDB connection open.
import { addPoints, cols, ensureIndexes } from './db.js';
import { appUrl as fixAppUrl, verifyInitData } from './tg.js';
import { ApiError, handleApi } from './api.js';
import { handleAdmin } from './admin.js';
import { handleUpdate, setupBot, webhookSecret } from './bot.js';
import { dailyServiceSync, runOrders } from './store.js';
import { runBroadcast } from './broadcast.js';
import { runBackup, runOutreach, runProofs } from './extras.js';
import { sendReports } from './notify.js';
import { syncStars } from './stars.js';
import { checkChats } from './guard.js';
import { payWeeklyPrizes } from './rank.js';
import { getSettings } from './db.js';
import { serveImage } from './updates.js';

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
      const job = url.searchParams.get('job') || 'main';
      if (job === 'broadcast') await runBroadcast(x).catch((e) => console.error('broadcast', e));
      else if (job === 'outreach') await runOutreach(x).catch((e) => console.error('outreach', e));
      else if (job === 'chats') await checkChats(x).catch((e) => console.error('chats', e));
      else if (job === 'stars') { if (new Date().getUTCMinutes() % 5 === 0) await syncStars(x).catch((e) => console.error('stars', e)); }
      else if (job === 'proofs') {
        await runProofs(x).catch((e) => console.error('proofs', e));
        await runBackup(x).catch((e) => console.error('backup', e));
      } else {
        await runOrders(x).catch((e) => console.error('orders', e));
        if (new Date().getUTCMinutes() === 7) await dailyServiceSync(x).catch((e) => console.error('sync', e));
        await sendReports(env, c).catch((e) => console.error('reports', e));
        await payWeeklyPrizes(env, c, await getSettings(c)).catch((e) => console.error('prizes', e));
      }
      return new Response('ok');
    }

    const img = path.match(/^\/api\/upimg\/([a-f0-9]{24})$/);
    if (img && request.method === 'GET') return serveImage(c, img[1]);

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
const WEBHOOK_LAYOUT = 'v7:inline';
let webhookChecked = false;
async function ensureWebhook(env, c, origin) {
  if (webhookChecked || !/^https:\/\//.test(origin) || origin.includes('internal')) return;
  webhookChecked = true;
  const doc = await c.settings.findOne({ _id: 'main' });
  if (doc && doc.webhook_layout === WEBHOOK_LAYOUT && doc.webhook_origin === origin) return;
  const r = await setupBot(env, origin).catch(() => null);
  if (r && r.webhook && r.webhook.ok) await c.settings.updateOne({ _id: 'main' }, { $set: { webhook_layout: WEBHOOK_LAYOUT, webhook_origin: origin } }, { upsert: true });
}

export { addPoints };
