// Rashq store ("الرشق"): members spend points on SMM services (members, views, reactions, boosts…).
// Orders go to an SMM panel through the standard "API v2" (SMM8 by default; any v2 panel works).
import { addPoints, baghdadDay, getSettings, nicePrice, oid, round3 } from './db.js';
import { ApiError } from './api.js';
import { escapeHtml, sendMessage } from './tg.js';
import { LINK_HELP, LINK_KINDS, checkLinkExists, linkKind, normalizeLink } from './links.js';

export const CATEGORIES = ['أعضاء', 'مشاهدات', 'تفاعلات', 'تحويلات', 'تعليقات', 'تعزيزات', 'تصويت', 'ستوري', 'بوتات', 'أخرى'];
const ACTIVE = ['pending', 'processing'];

// ---------- SMM panels (API v2). Up to 3: SMM_API_KEY (+SMM_API_URL), SMM2_API_URL + SMM2_API_KEY, SMM3_…
const DEFAULT_URL = 'https://smm8.com/api/v2';
function panelConf(env, n = 1) {
  const p = n === 1 ? 'SMM' : `SMM${n}`;
  const key = String(env[`${p}_API_KEY`] || '').trim();
  const url = String(env[`${p}_API_URL`] || (n === 1 ? DEFAULT_URL : '')).trim();
  return key && url ? { n, key, url, name: (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } })() } : null;
}
/** The panels that are set up, e.g. [{ n: 1, name: 'smm8.com' }, { n: 2, name: 'prosmm.io' }]. */
export function panels(env) {
  return [1, 2, 3].map((n) => panelConf(env, n)).filter(Boolean);
}

export async function panel(env, action, params = {}, n = 1) {
  const conf = panelConf(env, Number(n) || 1);
  if (!conf) {
    throw new ApiError(Number(n) > 1
      ? `اللوحة ${n} مو مضبوطة: ضيف SMM${n}_API_URL و SMM${n}_API_KEY بإعدادات الـ Worker`
      : 'البوت ما يشوف SMM_API_KEY: ضيفه بالـ Worker من Settings ← Variables and Secrets (مو Build variables) كـ Secret، واضغط Deploy', 503, 'NO_PANEL');
  }
  const body = new URLSearchParams({ key: conf.key, action, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) });
  let data;
  try {
    const r = await fetch(conf.url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
    data = await r.json();
  } catch {
    throw new ApiError(`لوحة الرشق (${conf.name}) ما ترد حالياً`, 502, 'PANEL_DOWN');
  }
  return data;
}

const panelStatus = (s) => {
  const v = String(s || '').toLowerCase();
  if (v === 'completed') return 'completed';
  if (v === 'partial') return 'partial';
  if (v === 'canceled' || v === 'cancelled' || v === 'refunded') return 'canceled';
  return 'processing';
};

const serviceView = (s) => {
  const kind = linkKind(s);
  return { id: String(s._id), name: s.name, category: s.category, desc: s.desc || '', price: round3(s.pointsPer1000), min: s.min, max: s.max, kind, link: LINK_HELP[kind] };
};

/** Cleans and checks a link for a service; throws a clear message if it can't be used. */
export async function prepareLink(env, service, raw) {
  const kind = linkKind(service);
  const n = normalizeLink(kind, raw);
  if (!n.ok) throw new ApiError(n.error, 422, 'BAD_LINK');
  const exists = await checkLinkExists(env, kind, n.link);
  if (!exists.ok) throw new ApiError(exists.error, 422, 'BAD_LINK');
  return { link: n.link, fixed: n.fixed || null, title: exists.title || null, kind };
}
const orderView = (o) => ({ id: String(o._id), service: o.serviceName, link: o.link, quantity: o.quantity, cost: o.cost, status: o.status, remains: o.remains ?? null, refunded: o.refunded || 0, at: new Date(o.createdAt).getTime() });

export function orderCost(service, quantity) {
  return Math.max(0.001, round3((quantity / 1000) * service.pointsPer1000));
}

// Orders per service over the last 14 days, cached 10 minutes (for the "most ordered" badge).
let popularCache = { at: 0, map: new Map() };
async function popularServices(c) {
  if (Date.now() - popularCache.at < 600_000) return popularCache.map;
  const rows = await c.orders.aggregate([
    { $match: { createdAt: { $gte: new Date(Date.now() - 14 * 24 * 3600 * 1000) }, status: { $ne: 'failed' } } },
    { $group: { _id: '$serviceId', n: { $sum: 1 } } },
  ]).toArray().catch(() => []);
  popularCache = { at: Date.now(), map: new Map(rows.map((r) => [String(r._id), r.n])) };
  return popularCache.map;
}

// ---------- member side
export async function handleStore(x, path, body, user, s) {
  const { env, c } = x;
  switch (path) {
    case 'store': {
      const [services, orders, popular] = await Promise.all([
        c.services.find({ active: true }).sort({ sort: 1, createdAt: 1 }).toArray(),
        c.orders.find({ telegramId: user.telegramId }).sort({ createdAt: -1 }).limit(20).toArray(),
        popularServices(c),
      ]);
      // One badge per category: the most ordered service, and quick ones by their panel name.
      const best = new Map();
      for (const v of services) {
        const n = popular.get(String(v._id)) || 0;
        if (n > 0 && n > (best.get(v.category)?.n || 0)) best.set(v.category, { id: String(v._id), n });
      }
      const badge = (v) => (best.get(v.category)?.id === String(v._id) ? 'popular' : FAST.test(String(v.providerName || v.name)) ? 'fast' : null);
      return {
        open: s.store_enabled === '1',
        points: round3(user.spinPoints),
        categories: CATEGORIES.filter((k) => services.some((v) => v.category === k)),
        services: services.map((v) => ({ ...serviceView(v), badge: badge(v) })),
        orders: orders.map(orderView),
        dailyLimit: Number(s.store_daily_limit) || 0,
        stars: { enabled: s.stars_enabled === '1', rate: Number(s.stars_rate) || 1, min: Number(s.stars_min) || 1 },
      };
    }

    case 'store/check-link': {
      const id = oid(body.service);
      const service = id && (await c.services.findOne({ _id: id, active: true }));
      if (!service) throw new ApiError('الخدمة غير موجودة', 404);
      return { ok: true, ...(await prepareLink(env, service, body.link)) };
    }

    case 'store/order': {
      if (s.store_enabled !== '1') throw new ApiError('الرشق متوقف حالياً، ارجع بعد شوية', 403, 'CLOSED');
      const id = oid(body.service);
      const service = id && (await c.services.findOne({ _id: id, active: true }));
      if (!service) throw new ApiError('الخدمة غير موجودة', 404);
      const quantity = Math.floor(Number(body.quantity));
      if (!Number.isFinite(quantity) || quantity < service.min || quantity > service.max) {
        throw new ApiError(`الكمية لازم تكون بين ${service.min} و ${service.max}`, 422);
      }
      const { link } = await prepareLink(env, service, body.link);

      const limit = Number(s.store_daily_limit) || 0;
      if (limit) {
        const today = await c.orders.countDocuments({ telegramId: user.telegramId, day: baghdadDay() });
        if (today >= limit) throw new ApiError(`وصلت حد الطلبات اليومي (${limit})، ارجع باچر`, 429, 'LIMIT');
      }
      if (await c.orders.findOne({ telegramId: user.telegramId, serviceId: service._id, link, status: { $in: ACTIVE } })) {
        throw new ApiError('عندك طلب شغال على نفس الرابط بنفس الخدمة، انتظره يخلص', 409, 'DUPLICATE');
      }

      const cost = orderCost(service, quantity);
      // Take the points first (only if the balance covers it), then place the order.
      const paid = await c.users.updateOne({ _id: user._id, spinPoints: { $gte: cost } }, { $inc: { spinPoints: -cost } });
      if (!paid.modifiedCount) throw new ApiError(`نقاطك ما تكفي: تحتاج ${cost} نقطة`, 402, 'NO_POINTS');
      const t = new Date();
      const order = {
        telegramId: user.telegramId, serviceId: service._id, serviceName: service.name, providerServiceId: service.providerServiceId, panel: service.panel || 1,
        link, quantity, cost, status: 'pending', providerOrderId: null, remains: null, refunded: 0, day: baghdadDay(), createdAt: t, updatedAt: t,
      };
      const { insertedId } = await c.orders.insertOne(order);
      await c.ledger.insertOne({ telegramId: user.telegramId, amount: -cost, reason: `رشق: ${service.name} × ${quantity}`, createdAt: t });

      let res;
      try {
        res = await panel(env, 'add', { service: service.providerServiceId, link, quantity }, service.panel || 1);
      } catch (e) {
        res = { error: e.message };
      }
      if (!res || !res.order) {
        // The panel refused: give everything back.
        await c.orders.updateOne({ _id: insertedId }, { $set: { status: 'failed', error: String((res && res.error) || 'unknown').slice(0, 200), refunded: cost, updatedAt: new Date() } });
        await addPoints(c, user.telegramId, cost, `استرجاع: ${service.name} (فشل الطلب)`);
        const err = String((res && res.error) || '');
        if (/fund|balance|money/i.test(err)) {
          if (env.OWNER_ID) await sendMessage(env, c, Number(env.OWNER_ID), '⚠️ رصيد لوحة الرشق (SMM) خلص! اشحنها حتى ترجع الطلبات تشتغل.');
          throw new ApiError('الرشق مشغول هسه ورجعت نقاطك، جرّب بعد شوية.', 503, 'PANEL_BUSY');
        }
        throw new ApiError('ما انقبل الطلب ورجعت نقاطك. تأكد من الرابط (القناة لازم تكون عامة) وحاول مرة ثانية.', 422, 'PANEL_REFUSED');
      }
      await c.orders.updateOne({ _id: insertedId }, { $set: { status: 'processing', providerOrderId: String(res.order), updatedAt: new Date() } });
      return { ok: true, cost, order: String(insertedId) };
    }

    default:
      throw new ApiError(`أمر غير معروف (${path}): حدّث البوت وجرّب مرة ثانية`, 404, 'NOT_FOUND');
  }
}


// Groups the panel's Telegram services into the kinds the store sells, cheapest first.
const AUTO = [
  { key: 'members', cat: 'أعضاء', name: 'أعضاء قناة أو كروب', test: (n) => /member|subscriber/.test(n) && !/premium|online|target|country|bot ?start|ai /.test(n) },
  { key: 'members_refill', cat: 'أعضاء', name: 'أعضاء ثابتين (مع تعويض)', test: (n, v) => /member|subscriber/.test(n) && !/premium|online|target|country|bot ?start/.test(n) && (v.refill || /refill|no ?drop|non ?drop|zero ?drop/.test(n)) },
  { key: 'premium', cat: 'أعضاء', name: 'أعضاء بريميوم ⭐', test: (n) => /premium/.test(n) && /member|subscriber/.test(n) && !/target|country|keyword|search/.test(n) },
  { key: 'views', cat: 'مشاهدات', name: 'مشاهدات منشور', test: (n) => /view/.test(n) && !/story|auto|future|last ?\d{2,}|multi|reaction|ads/.test(n) },
  { key: 'views_last', cat: 'مشاهدات', name: 'مشاهدات لآخر المنشورات', test: (n) => /view/.test(n) && /last ?\d{1,3}/.test(n) && !/last ?1\b/.test(n) && !/story|auto|future/.test(n) },
  { key: 'reactions', cat: 'تفاعلات', name: 'تفاعلات عشوائية', test: (n) => /reaction/.test(n) && !/premium|negative|custom/.test(n) },
  { key: 'reactions_premium', cat: 'تفاعلات', name: 'تفاعلات بريميوم', test: (n) => /reaction/.test(n) && /premium/.test(n) && !/negative/.test(n) },
  { key: 'shares', cat: 'تحويلات', name: 'تحويلات (مشاركة المنشور)', test: (n) => /share|forward/.test(n) && !/story/.test(n) },
  { key: 'comments', cat: 'تعليقات', name: 'تعليقات عشوائية', test: (n) => /comment/.test(n) && !/custom/.test(n) },
  { key: 'boost', cat: 'تعزيزات', name: 'تعزيزات قناة (فتح الستوري)', test: (n) => /boost/.test(n) && !/private/.test(n) },
  { key: 'votes', cat: 'تصويت', name: 'تصويت على استفتاء', test: (n) => /vote|poll/.test(n) },
  { key: 'story', cat: 'ستوري', name: 'مشاهدات ستوري', test: (n) => /story/.test(n) && /view/.test(n) },
  { key: 'botstart', cat: 'بوتات', name: 'ستارت للبوت', test: (n) => /bot ?start|start ?bot/.test(n) && !/premium|mini ?app/.test(n) },
];

// Names that panels use for quick services; preferred over the cheapest (often slow) one.
const FAST = /instant|fast|super ?fast|quick|speed|⚡|🚀|real ?time|start ?0|0-?\d+ ?min/i;
const SLOW = /slow|drip|gradual|delay/i;
const speedRank = (v) => (SLOW.test(v.name) ? 2 : FAST.test(v.name) ? 0 : 1);

async function autofill({ env, c }, body = {}) {
  const n = Number(body.panel) || 1;
  const list = await panel(env, 'services', {}, n);
  if (!Array.isArray(list)) throw new ApiError('اللوحة رجعت خطأ: ' + (list && list.error ? list.error : 'غير معروف'), 502);
  const tgList = list.filter((v) => {
    const n = `${v.name} ${v.category}`.toLowerCase();
    const type = String(v.type || 'Default').toLowerCase();
    return /telegram|\btg\b|تيليجرام|تلگرام/.test(n) && (type === 'default' || type === '') && Number(v.rate) > 0;
  });
  const mult = Number((await getSettings(c)).price_multiplier) || 600;
  const have = new Set((await c.services.find({ autoKey: { $ne: null } }).project({ autoKey: 1 }).toArray()).map((v) => v.autoKey));
  const t = new Date();
  const added = [];
  for (const g of AUTO) {
    if (have.has(g.key)) continue;
    // Fastest kind first (instant/fast in the name), then the cheapest of those.
    const best = tgList
      .filter((v) => g.test(`${v.name} ${v.category}`.toLowerCase(), v))
      .sort((a, b) => speedRank(a) - speedRank(b) || Number(a.rate) - Number(b.rate))[0];
    if (!best) continue;
    await c.services.insertOne({
      autoKey: g.key, panel: n, providerServiceId: Number(best.service), providerName: String(best.name).slice(0, 160),
      name: g.name, category: g.cat, desc: '', pointsPer1000: nicePrice(Number(best.rate) * mult), min: Math.max(1, Number(best.min) || 1), max: Math.min(Number(best.max) || 100000, 100000),
      providerRate: Number(best.rate), active: true, sort: AUTO.indexOf(g), createdAt: t, updatedAt: t,
    });
    added.push(g.name);
  }
  return { added, scanned: tgList.length };
}

// ---------- admin side
export async function handleStoreAdmin(x, path, body) {
  const { env, c } = x;
  const t = new Date();
  switch (path) {
    case 'store/panel': {
      const list = panels(env);
      if (!list.length) {
        const e = await panel(env, 'balance').catch((err) => ({ error: err.message }));
        return { panels: [], error: e.error || 'ماكو لوحة مضبوطة' };
      }
      const out = await Promise.all(list.map(async (p) => {
        const bal = await panel(env, 'balance', {}, p.n).catch((err) => ({ error: err.message }));
        return { n: p.n, name: p.name, balance: bal.balance ?? null, currency: bal.currency || 'USD', error: bal.error || null };
      }));
      return { panels: out, error: null };
    }
    case 'store/autofill':
      return autofill(x, body);
    case 'store/autoprice': {
      // points per 1000 = panel cost ($ per 1000) × multiplier, rounded to friendly numbers.
      const mult = Number(body.multiplier) || Number((await getSettings(c)).price_multiplier) || 600;
      const nice = nicePrice;
      const list = await c.services.find({ providerRate: { $gt: 0 } }).toArray();
      for (const v of list) {
        await c.services.updateOne({ _id: v._id }, { $set: { pointsPer1000: nice(v.providerRate * mult), active: true, updatedAt: t } });
      }
      return { ok: true, priced: list.length };
    }
    case 'store/search': {
      // The panel's catalogue is big; return only the matches.
      const q = String(body.q || '').trim().toLowerCase();
      const pn = Number(body.panel) || 1;
      const list = await panel(env, 'services', {}, pn);
      if (!Array.isArray(list)) throw new ApiError('اللوحة رجعت خطأ: ' + (list && list.error ? list.error : 'غير معروف'), 502);
      const words = q.split(/\s+/).filter(Boolean);
      const found = list
        .filter((v) => {
          const hay = `${v.service} ${v.name} ${v.category}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        })
        .sort((a, b) => Number(a.rate) - Number(b.rate))
        .slice(0, 40)
        .map((v) => ({ id: v.service, panel: pn, name: v.name, category: v.category, rate: Number(v.rate), min: Number(v.min), max: Number(v.max), type: v.type || 'Default', refill: !!v.refill, fast: FAST.test(v.name) && !SLOW.test(v.name) }));
      return { total: list.length, found };
    }
    case 'store/services': {
      const list = await c.services.find({}).sort({ sort: 1, createdAt: 1 }).toArray();
      return { services: list.map((v) => ({ ...serviceView(v), linkKind: v.linkKind || null, active: !!v.active, providerServiceId: v.providerServiceId, panel: v.panel || 1, providerRate: v.providerRate, providerName: v.providerName || null })), panels: panels(env).map((p) => ({ n: p.n, name: p.name })) };
    }
    case 'store/add': {
      const providerServiceId = Number(body.providerServiceId);
      const pointsPer1000 = round3(Number(body.price));
      const min = Math.floor(Number(body.min)), max = Math.floor(Number(body.max));
      const name = String(body.name || '').trim();
      const category = CATEGORIES.includes(body.category) ? body.category : 'أخرى';
      if (!providerServiceId) throw new ApiError('رقم الخدمة باللوحة مطلوب', 422);
      if (!name) throw new ApiError('اكتب اسم الخدمة', 422);
      if (!(pointsPer1000 > 0)) throw new ApiError('سعر النقاط لكل 1000 لازم يكون أكبر من صفر', 422);
      if (!(min >= 1) || !(max >= min)) throw new ApiError('الحد الأدنى والأعلى غلط', 422);
      await c.services.insertOne({
        providerServiceId, panel: [1, 2, 3].includes(Number(body.panel)) ? Number(body.panel) : 1, name, category, desc: String(body.desc || '').trim().slice(0, 200), pointsPer1000, min, max,
        providerRate: Number(body.rate) || null, linkKind: LINK_KINDS.includes(body.linkKind) ? body.linkKind : null, active: true, sort: Date.now(), createdAt: t, updatedAt: t,
      });
      return { ok: true };
    }
    case 'store/update': {
      const $set = { updatedAt: t };
      if (body.active !== undefined) $set.active = !!body.active;
      if (body.linkKind !== undefined) $set.linkKind = LINK_KINDS.includes(body.linkKind) ? body.linkKind : null;
      if (body.price !== undefined) {
        const p = round3(Number(body.price));
        if (!(p > 0)) throw new ApiError('السعر لازم يكون أكبر من صفر', 422);
        $set.pointsPer1000 = p;
        const cur = await c.services.findOne({ _id: oid(body.id) });
        if (cur && !(cur.pointsPer1000 > 0)) $set.active = true; // first price → goes on sale
      }
      if ($set.active === true && body.price === undefined) {
        const cur = await c.services.findOne({ _id: oid(body.id) });
        if (cur && !(cur.pointsPer1000 > 0)) throw new ApiError('حط سعر الخدمة أولاً', 422);
      }
      await c.services.updateOne({ _id: oid(body.id) }, { $set });
      return { ok: true };
    }
    case 'store/delete': {
      await c.services.deleteOne({ _id: oid(body.id) });
      return { ok: true };
    }
    case 'store/orders': {
      const list = await c.orders.find({}).sort({ createdAt: -1 }).limit(40).toArray();
      return { orders: list.map((o) => ({ ...orderView(o), user: o.telegramId, error: o.error || null })) };
    }
    default:
      throw new ApiError(`أمر غير معروف (${path}): حدّث البوت وجرّب مرة ثانية`, 404, 'NOT_FOUND');
  }
}

// ---------- cron: follow orders, refund what wasn't delivered, tell the member
export async function runOrders({ env, c }) {
  for (const p of panels(env)) await runPanelOrders(env, c, p.n);
}

async function runPanelOrders(env, c, n) {
  const filter = { status: 'processing', providerOrderId: { $ne: null }, ...(n === 1 ? { panel: { $in: [1, null] } } : { panel: n }) };
  const open = await c.orders.find(filter).sort({ updatedAt: 1 }).limit(100).toArray();
  if (!open.length) return;
  let res;
  try {
    res = await panel(env, 'status', { orders: open.map((o) => o.providerOrderId).join(',') }, n);
  } catch { return; }
  if (!res || typeof res !== 'object') return;
  for (const o of open) {
    const st = res[o.providerOrderId];
    if (!st || st.error) {
      await c.orders.updateOne({ _id: o._id }, { $set: { updatedAt: new Date() } });
      continue;
    }
    const status = panelStatus(st.status);
    const remains = Math.max(0, Math.min(o.quantity, Number(st.remains) || 0));
    if (status === 'processing') {
      await c.orders.updateOne({ _id: o._id }, { $set: { remains, updatedAt: new Date() } });
      continue;
    }
    // Finished: move it out of "processing" once, then refund and notify.
    const refund = status === 'canceled' ? o.cost : status === 'partial' ? round3((o.cost * remains) / o.quantity) : 0;
    const done = await c.orders.updateOne({ _id: o._id, status: 'processing' }, { $set: { status, remains, refunded: refund, updatedAt: new Date() } });
    if (!done.modifiedCount) continue;
    if (refund > 0) await addPoints(c, o.telegramId, refund, `استرجاع: ${o.serviceName}${status === 'partial' ? ' (جزئي)' : ''}`);
    const msg = status === 'completed'
      ? `✅ اكتمل طلبك: <b>${escapeHtml(o.serviceName)}</b> × ${o.quantity}`
      : status === 'partial'
        ? `⚠️ طلبك <b>${escapeHtml(o.serviceName)}</b> اكتمل جزئياً، ورجعتلك <b>${refund}</b> نقطة عن الباقي.`
        : `❌ انلغى طلبك <b>${escapeHtml(o.serviceName)}</b> ورجعتلك <b>${refund}</b> نقطة.`;
    await sendMessage(env, c, o.telegramId, msg);
  }
}

