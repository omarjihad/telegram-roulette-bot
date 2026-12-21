// MF bot on Cloudflare with the existing MongoDB Atlas database.
// The Worker serves the Mini App files; everything else goes to one Durable Object that keeps
// a single MongoDB connection warm (Cloudflare's recommended way to use MongoDB on Workers).
import { DurableObject } from 'cloudflare:workers';
import { MongoClient } from 'mongodb';
import { handle } from './app.js';
import { webhookSecret } from './bot.js';
import { chatPhoto, userPhoto } from './tg.js';

export class MongoApp extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.client = new MongoClient(env.MONGODB_URI, {
      maxPoolSize: 1, minPoolSize: 0, serverSelectionTimeoutMS: 8000, maxIdleTimeMS: 60_000,
    });
  }

  async fetch(request) {
    try {
      await this.client.connect();
    } catch (e) {
      console.error('mongo connect', e);
      return new Response(JSON.stringify({ ok: false, code: 'DB', message: 'تعذر الاتصال بقاعدة البيانات. تأكد من MONGODB_URI و Network Access بـ Atlas.' }), {
        status: 503, headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    // client.db() uses the database named in MONGODB_URI (the same one the old bot used).
    return handle(request, this.env, this.client.db(this.env.MONGODB_DB || undefined));
  }
}

function app(env) {
  // Put the object near your Atlas cluster (weur = Western Europe, eeur = Eastern Europe, me = Middle East, enam = US East).
  // One object per deployed version: after every deploy requests go to a fresh object running the new code.
  const version = env.CF_VERSION && env.CF_VERSION.id ? env.CF_VERSION.id : 'dev';
  const id = env.APP.idFromName('main:' + version);
  return env.APP.get(id, { locationHint: env.LOCATION_HINT || 'weur' });
}

export default {
  async fetch(request, env, ctx) {
    if (!env.BOT_TOKEN || !env.MONGODB_URI) {
      return new Response('Set BOT_TOKEN and MONGODB_URI in Settings → Variables and Secrets', { status: 500 });
    }
    const path = new URL(request.url).pathname;
    if (path === '/tg' && request.method === 'POST') {
      // Read the update first (a request body can't be read after the response is sent),
      // then answer Telegram at once and handle the update in the background.
      const body = await request.text();
      const forward = new Request(request.url, { method: 'POST', headers: request.headers, body });
      ctx.waitUntil(app(env).fetch(forward).catch((e) => console.error('tg', e)));
      return new Response('ok');
    }
    if (path.startsWith('/photo/') && request.method === 'GET') return chatPhoto(env, request, ctx);
    if (path.startsWith('/uphoto/') && request.method === 'GET') return userPhoto(env, request, ctx);
    if (path.startsWith('/api/') || path === '/setup') return app(env).fetch(request);
    return env.ASSETS.fetch(request);
  },

  async scheduled(_event, env, ctx) {
    if (!env.BOT_TOKEN || !env.MONGODB_URI) return;
    const key = await webhookSecret(env);
    // Separate requests to the object, so each job gets its own budget of outgoing requests (free plan: 50).
    const jobs = ['main', 'broadcast', 'outreach', 'proofs', 'stars', ...(new Date().getUTCMinutes() === 17 ? ['chats'] : [])];
    ctx.waitUntil(Promise.all(jobs.map((job) => app(env).fetch(`https://internal/__cron?job=${job}`, { method: 'POST', headers: { 'x-cron-key': key } }).catch((e) => console.error('cron', job, e)))));
  },
};
