// Rashq store ("الرشق"): members spend points on SMM services (members, views, reactions, boosts…).
// Orders go to an SMM panel through the standard "API v2" (SMM8 by default; any v2 panel works).
import { addPoints, baghdadDay, getSettings, isVip, nicePrice, oid, round3, setSettings } from './db.js';
import { discountOf, starsView, vipView } from './money.js';
import { ApiError } from './api.js';
import { escapeHtml, sendMessage } from './tg.js';
import { notifyOwner, sendStaff, who } from './notify.js';
import { LINK_HELP, LINK_KINDS, checkLinkExists, linkKind, normalizeLink } from './links.js';

export const CATEGORIES = ['أعضاء', 'مشاهدات', 'تفاعلات', 'تحويلات', 'تعليقات', 'تعزيزات', 'تصويت', 'ستوري', 'بوتات', 'أخرى'];
const ACTIVE = ['pending', 'processing'];
// Orders made after this day record which panel they were sent to.
const TRACKED_FROM = new Date('2026-12-23T00:00:00Z');

// ---------- SMM panels (API v2). Up to 3: SMM_API_KEY (+SMM_API_URL), SMM2_API_URL + SMM2_API_KEY, SMM3_…
// Orders go to the main panel (setting panel_main) and move to the next one when it runs out of money.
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

/** Panel numbers in the order orders try them: the main one (setting panel_main), then the rest. */
export function panelOrder(env, s = {}) {
  const list = panels(env).map((p) => p.n);
  const main = Number(s.panel_main) || 0;
  return list.includes(main) ? [main, ...list.filter((n) => n !== main)] : list;
}
const panelName = (env, n) => (panelConf(env, n) || {}).name || `لوحة ${n}`;

// A panel that said "not enough funds" is skipped for a few minutes so orders don't wait on it.
const dry = new Map(); // panel n → until (ms)
const DRY_MS = 5 * 60_000;
const alive = new Map(); // panel n → last time it answered (ms)
const warned = new Map(); // panel n → last owner warning (ms)
const NO_FUNDS = /fund|balance|money|insufficient|not enough|رصيد/i;
const BAD_SERVICE = /service|disabled|not active|inactive|unavailable/i;
const BAD_INPUT = /link|url|username|quantity|min|max|active order|private/i;

export async function panel(env, action, params = {}, n = 1) {
  const conf = panelConf(env, Number(n) || 1);
  if (!conf) {
    throw new ApiError(Number(n) > 1
      ? `اللوحة ${n} مو مضبوطة: ضيف SMM${n}_API_URL و SMM${n}_API_KEY بإعدادات الـ Worker`
      : 'البوت ما يشوف SMM_API_KEY: ضيفه بالـ Worker من Settings ← Variables and Secrets (مو Build variables) كـ Secret، واضغط Deploy', 503, 'NO_PANEL');
  }
  const body = new URLSearchParams({ key: conf.key, action, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) });
  let data, status = 0;
  try {
    const r = await fetch(conf.url, { signal: AbortSignal.timeout(25_000), method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
    status = r.status;
    data = await r.json();
  } catch {
    const e = new ApiError(`لوحة الرشق (${conf.name}) ما ترد حالياً`, 502, 'PANEL_DOWN');
    // Refused before the panel worked on it (blocked, too many requests, site unreachable)?
    e.notReceived = (status >= 400 && status < 500 && status !== 408) || [521, 523, 525, 526].includes(status);
    throw e;
  }
  alive.set(conf.n, Date.now());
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
  return { id: String(s._id), name: s.name, category: s.category, desc: s.desc || '', price: round3(s.pointsPer1000), min: s.min, max: s.max, kind, link: LINK_HELP[kind], vipOnly: !!s.vipOnly };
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
// Not started yet (nothing delivered) → the member may ask to cancel it.
const canCancel = (o) => o.status === 'processing' && !o.cancelAsked && !!o.providerOrderId && (o.remains == null || o.remains >= o.quantity);
export const orderView = (o) => ({
  id: String(o._id), serviceId: o.serviceId ? String(o.serviceId) : null, service: o.serviceName, link: o.link, quantity: o.quantity, cost: o.cost,
  status: o.status, remains: o.remains ?? null, refunded: o.refunded || 0, discount: o.discount || 0, at: new Date(o.createdAt).getTime(),
  canCancel: canCancel(o), cancelAsked: !!o.cancelAsked,
});
/** Orders a member may place a day (VIP get more). */
export const dailyLimitOf = (user, s) => (isVip(user) ? Number(s.vip_store_limit) || 0 : Number(s.store_daily_limit) || 0);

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
        dailyLimit: dailyLimitOf(user, s),
        discount: discountOf(user, s),
        vip: vipView(s, user),
        stars: starsView(s, user),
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
      if (service.vipOnly && !isVip(user)) throw new ApiError('هاي الخدمة حصرية لأعضاء VIP 👑', 403, 'VIP_ONLY');
      const { link } = await prepareLink(env, service, body.link);

      const limit = dailyLimitOf(user, s);
      if (limit) {
        const today = await c.orders.countDocuments({ telegramId: user.telegramId, day: baghdadDay() });
        if (today >= limit) throw new ApiError(`وصلت حد الطلبات اليومي (${limit})، ارجع باچر`, 429, 'LIMIT');
      }
      if (await c.orders.findOne({ telegramId: user.telegramId, serviceId: service._id, link, status: { $in: ACTIVE } })) {
        throw new ApiError('عندك طلب شغال على نفس الرابط بنفس الخدمة، انتظره يخلص', 409, 'DUPLICATE');
      }

      // VIP and a discount code lower the price; the code is used up by this order.
      const disc = discountOf(user, s);
      const full = orderCost(service, quantity);
      const cost = disc.total ? Math.max(0.001, round3(full * (1 - disc.total / 100))) : full;
      if (disc.code) {
        const used = await c.users.updateOne({ _id: user._id, 'mfCoupon.code': disc.codeName }, { $unset: { mfCoupon: '' } });
        if (!used.modifiedCount) throw new ApiError('صار تغيير بالخصم، جرّب مرة ثانية', 409);
      }
      // Take the points first (only if the balance covers it), then place the order.
      const paid = await c.users.updateOne({ _id: user._id, spinPoints: { $gte: cost } }, { $inc: { spinPoints: -cost } });
      if (!paid.modifiedCount) {
        if (disc.code) await c.users.updateOne({ _id: user._id }, { $set: { mfCoupon: user.mfCoupon } });
        throw new ApiError(`نقاطك ما تكفي: تحتاج ${cost} نقطة`, 402, 'NO_POINTS');
      }
      const t = new Date();
      const order = {
        telegramId: user.telegramId, serviceId: service._id, serviceName: service.name, providerServiceId: service.providerServiceId, panel: service.panel || 1,
        link, quantity, cost, full, discount: disc.total, coupon: disc.codeName, status: 'pending', providerOrderId: null, remains: null, refunded: 0, day: baghdadDay(), createdAt: t, updatedAt: t,
      };
      const { insertedId } = await c.orders.insertOne(order);
      await c.ledger.insertOne({ telegramId: user.telegramId, amount: -cost, reason: `رشق: ${service.name} × ${quantity}`, createdAt: t });

      const placed = await placeOrder(env, c, service, link, quantity, s, (n) => c.orders.updateOne({ _id: insertedId }, { $set: { sentTo: n, updatedAt: new Date() } }));
      if (placed.unsure) {
        // The panel may have taken it: no second panel and no refund until an admin looks.
        await askStaff(env, c, { ...order, _id: insertedId, sentTo: placed.panel }, 'اللوحة ما ردّت بعد ما اندز الطلب، فما أدري وصلها لو لا.');
        return { ok: true, cost, full, discount: disc.total, order: String(insertedId), review: true };
      }
      if (!placed.order) {
        // No panel took it: give everything back.
        await c.orders.updateOne({ _id: insertedId }, { $set: { status: 'failed', error: String(placed.error || 'unknown').slice(0, 200), refunded: cost, updatedAt: new Date() } });
        await addPoints(c, user.telegramId, cost, `استرجاع: ${service.name} (فشل الطلب)`);
        // The discount code wasn't really used: give it back.
        if (disc.code) await c.users.updateOne({ _id: user._id }, { $set: { mfCoupon: user.mfCoupon } });
        if (placed.busy) throw new ApiError('الرشق مشغول هسه ورجعت نقاطك، جرّب بعد شوية.', 503, 'PANEL_BUSY');
        throw new ApiError('ما انقبل الطلب ورجعت نقاطك. تأكد من الرابط (القناة لازم تكون عامة) وحاول مرة ثانية.', 422, 'PANEL_REFUSED');
      }
      await c.orders.updateOne({ _id: insertedId }, { $set: { status: 'processing', providerOrderId: String(placed.order), panel: placed.panel, providerServiceId: placed.providerServiceId, usd: placed.usd, updatedAt: new Date() } });
      await notifyOwner(env, c, 'orders', `⚡ <b>طلب رشق جديد</b>\n\n👤 ${who(user)}\n📦 ${escapeHtml(service.name)} × <b>${quantity.toLocaleString('en-US')}</b>\n🔗 ${escapeHtml(link)}\n💰 ${cost} نقطة${disc.total ? ` (خصم ${disc.total}%)` : ''} · 🏪 ${escapeHtml(panelName(env, placed.panel))} (#${escapeHtml(placed.order)})`);
      return { ok: true, cost, full, discount: disc.total, order: String(insertedId) };
    }

    case 'store/cancel': {
      // Only an order that hasn't started can be canceled, and only if the panel agrees.
      const o = await c.orders.findOne({ _id: oid(body.id), telegramId: user.telegramId });
      if (!o) throw new ApiError('الطلب غير موجود', 404);
      return cancelOrder(x, o);
    }

    default:
      throw new ApiError(`أمر غير معروف (${path}): حدّث البوت وجرّب مرة ثانية`, 404, 'NOT_FOUND');
  }
}


/** Asks the panel to cancel an order that hasn't started; the cron then refunds it in full. */
export async function cancelOrder({ env, c }, o) {
  if (!canCancel(o)) throw new ApiError(o.cancelAsked ? 'طلبت إلغاءه من قبل، انتظر شوية' : 'الطلب بدا أو خلص، ما ينلغي', 409, 'NO_CANCEL');
  let res = null;
  try { res = await panel(env, 'cancel', { orders: String(o.providerOrderId) }, o.panel || 1); } catch { res = null; }
  const row = Array.isArray(res) ? res.find((r) => String(r.order) === String(o.providerOrderId)) || res[0] : res;
  const v = row && row.cancel;
  const ok = !!row && !row.error && (v === 1 || v === true || v === '1' || (v != null && typeof v !== 'object' && v !== 0 && v !== '0') || row.success === true);
  if (!ok) throw new ApiError('هاي الخدمة ما تقبل إلغاء، أو الطلب بدا ينفذ', 409, 'NO_CANCEL');
  await c.orders.updateOne({ _id: o._id }, { $set: { cancelAsked: true, updatedAt: new Date(0) } }); // checked first on the next run
  return { ok: true, text: '⏳ انطلب الإلغاء. أول ما اللوحة تأكده ترجعلك نقاطك كاملة ويوصلك إشعار.' };
}

// Where a service can be ordered: its saved routes (one per panel, filled by "جيب الخدمات"),
// or for a service added by hand, just its own panel.
function routesOf(service) {
  if (Array.isArray(service.routes) && service.routes.length) return service.routes;
  return [{ panel: service.panel || 1, providerServiceId: service.providerServiceId, providerRate: service.providerRate, min: service.min, max: service.max }];
}

/**
 * Sends the order to the main panel; if that panel is out of money, down, or no longer has the
 * service, tries the next one. Returns { order, panel, providerServiceId } or { error, busy }.
 * If the reply to a sent order is lost it returns { unsure, panel }: trying another panel could buy it twice.
 */
async function placeOrder(env, c, service, link, quantity, s, onSend = async () => {}) {
  const order = panelOrder(env, s);
  const rank = (n) => { const i = order.indexOf(n); return i < 0 ? 99 : i; };
  const usable = routesOf(service)
    .filter((r) => panelConf(env, r.panel) && r.providerServiceId && (!r.min || quantity >= r.min) && (!r.max || quantity <= r.max))
    .sort((a, b) => rank(a.panel) - rank(b.panel));
  // Panels that just ran dry go last (they may have been topped up since).
  const now = Date.now();
  const tries = [...usable.filter((r) => !(dry.get(r.panel) > now)), ...usable.filter((r) => dry.get(r.panel) > now)];
  let error = 'ماكو لوحة تقبل هالطلب', busy = !tries.length;
  for (let i = 0; i < tries.length; i++) {
    const r = tries[i];
    let res;
    if (Date.now() - (alive.get(r.panel) || 0) > 10_000) {
      // Quiet for a while: make sure it answers before sending, so a panel that is down is skipped safely.
      try { await panel(env, 'balance', {}, r.panel); } catch (e) { error = e.message; busy = true; continue; }
    }
    await onSend(r.panel);
    try {
      res = await panel(env, 'add', { service: r.providerServiceId, link, quantity }, r.panel);
    } catch (e) {
      alive.delete(r.panel);
      if (!e.notReceived) return { unsure: true, panel: r.panel };
      error = e.message; busy = true;
      continue; // it never got there → next one
    }
    // An answer without an order number or an error says nothing about the order.
    if (!res || (!res.order && !res.error)) return { unsure: true, panel: r.panel };
    if (res && res.order) {
      dry.delete(r.panel);
      const rate = r.providerRate ?? service.providerRate ?? null;
      return { order: res.order, panel: r.panel, providerServiceId: r.providerServiceId, usd: rate != null ? Math.round(((rate * quantity) / 1000) * 10000) / 10000 : null };
    }
    error = String((res && res.error) || 'unknown');
    if (NO_FUNDS.test(error)) {
      busy = true;
      dry.set(r.panel, Date.now() + DRY_MS);
      await warnOwner(env, c, r.panel, tries[i + 1] && tries[i + 1].panel);
      continue;
    }
    if (BAD_SERVICE.test(error) && !BAD_INPUT.test(error)) { busy = false; continue; }
    return { error, busy: false }; // bad link or quantity: another panel would refuse it too
  }
  return { error, busy };
}

// Tells the owner once an hour per panel that its balance ran out (and where orders go now).
async function warnOwner(env, c, n, next) {
  if (Date.now() - (warned.get(n) || 0) < 3600_000) return;
  warned.set(n, Date.now());
  const msg = `⚠️ رصيد لوحة الرشق <b>${escapeHtml(panelName(env, n))}</b> خلص!\n` + (next
    ? `الطلبات هسه تروح تلقائياً لـ <b>${escapeHtml(panelName(env, next))}</b>. اشحنها وترجع الطلبات إلها لحالها.`
    : 'ماكو لوحة ثانية بيها رصيد، فالطلبات واكفة. اشحنها حتى ترجع تشتغل.');
  await sendStaff(env, c, msg);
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
  { key: 'members_arab', cat: 'أعضاء', name: 'أعضاء عرب 🇮🇶', test: (n) => /member|subscriber/.test(n) && /arab|iraq/.test(n) && !/premium|bot ?start/.test(n) },
  { key: 'views_premium', cat: 'مشاهدات', name: 'مشاهدات من حسابات بريميوم ⭐', test: (n) => /view/.test(n) && /premium/.test(n) && !/story|auto|future/.test(n) },
  { key: 'reactions_positive', cat: 'تفاعلات', name: 'تفاعلات إيجابية 👍❤️🔥', test: (n) => /reaction/.test(n) && /positive|👍|❤|🔥|like|heart|fire/.test(n) && !/negative|premium|story/.test(n) },
  { key: 'story_reactions', cat: 'ستوري', name: 'تفاعلات ستوري', test: (n) => /story/.test(n) && /reaction|like/.test(n) },
  { key: 'botstart', cat: 'بوتات', name: 'ستارت للبوت', test: (n) => /bot ?start|start ?bot/.test(n) && !/premium|mini ?app/.test(n) },
];

// Names that panels use for quick services; preferred over the cheapest (often slow) one.
const FAST = /instant|fast|super ?fast|quick|speed|⚡|🚀|real ?time|start ?0|0-?\d+ ?min/i;
const SLOW = /slow|drip|gradual|delay/i;
const speedRank = (v) => (SLOW.test(v.name) ? 2 : FAST.test(v.name) ? 0 : 1);

const telegramOnly = (list) => list.filter((v) => {
  const n = `${v.name} ${v.category}`.toLowerCase();
  const type = String(v.type || 'Default').toLowerCase();
  return /telegram|\btg\b|تيليجرام|تلگرام/.test(n) && (type === 'default' || type === '') && Number(v.rate) > 0;
});
// Fastest kind first (instant/fast in the name), then the cheapest of those.
const pickBest = (list, g) => list
  .filter((v) => g.test(`${v.name} ${v.category}`.toLowerCase(), v))
  .sort((a, b) => speedRank(a) - speedRank(b) || Number(a.rate) - Number(b.rate))[0];
const toRoute = (n, v) => ({ panel: n, providerServiceId: Number(v.service), providerName: String(v.name).slice(0, 160), providerRate: Number(v.rate), min: Math.max(1, Number(v.min) || 1), max: Math.min(Number(v.max) || 100000, 100000) });

/**
 * Reads every panel's catalogue and, for each kind the store sells, picks the best service on each
 * panel. The main panel's choice is used first; the others are the fallbacks. New kinds are added
 * (and priced) only when addNew is set; prices of existing services are never changed here.
 */
export async function syncServices({ env, c }, { addNew = true } = {}) {
  const s = await getSettings(c);
  const order = panelOrder(env, s);
  if (!order.length) throw new ApiError('ماكو لوحة مضبوطة', 503, 'NO_PANEL');
  const lists = await Promise.all(order.map((n) => panel(env, 'services', {}, n).then((l) => (Array.isArray(l) ? telegramOnly(l) : null)).catch(() => null)));
  const okPanels = order.filter((_, i) => lists[i]);
  if (!okPanels.length) throw new ApiError('اللوحات ما رجعت خدمات، جرّب بعد شوية', 502);
  const mult = Number(s.price_multiplier) || 600;
  const existing = new Map((await c.services.find({ autoKey: { $ne: null } }).toArray()).map((v) => [v.autoKey, v]));
  const t = new Date();
  const added = [], updated = [];
  for (const g of AUTO) {
    const cur = existing.get(g.key);
    if (!cur && !addNew) continue;
    const routes = [];
    order.forEach((n, i) => {
      if (lists[i]) { const best = pickBest(lists[i], g); if (best) routes.push(toRoute(n, best)); return; }
      // Panel didn't answer: keep what we had for it.
      const old = cur && routesOf(cur).find((r) => r.panel === n);
      if (old) routes.push(old);
    });
    if (!routes.length) continue;
    const first = routes[0];
    // A range every panel accepts, so a fallback never refuses the quantity.
    let min = Math.max(...routes.map((r) => r.min || 1)), max = Math.min(...routes.map((r) => r.max || 100000));
    if (min > max) ({ min, max } = first);
    const set = { routes, panel: first.panel, providerServiceId: first.providerServiceId, providerName: first.providerName, providerRate: first.providerRate, min, max, updatedAt: t };
    if (cur) {
      await c.services.updateOne({ _id: cur._id }, { $set: set });
      updated.push(g.name);
    } else {
      await c.services.insertOne({ autoKey: g.key, name: g.name, category: g.cat, desc: '', pointsPer1000: nicePrice(first.providerRate * mult), active: true, sort: AUTO.indexOf(g), createdAt: t, ...set });
      added.push(g.name);
    }
  }
  const raised = await guardPrices(env, c, s);
  return { added, updated, raised: raised.length, scanned: lists.reduce((a, l) => a + (l ? l.length : 0), 0), panels: okPanels.map((n) => panelName(env, n)) };
}

/**
 * Margin protection: if a panel raised its price so a service's points no longer cover
 * cost × price_guard, the price goes up to cost × price_multiplier and the admins are told.
 * The cost is the dearest panel the order could go to (the fallback may cost more).
 */
export async function guardPrices(env, c, s) {
  const guard = Number(s.price_guard) || 0;
  if (guard <= 0) return [];
  const mult = Math.max(guard, Number(s.price_multiplier) || 600);
  const raised = [];
  for (const v of await c.services.find({ active: true, pointsPer1000: { $gt: 0 } }).toArray()) {
    const cost = Math.max(0, ...routesOf(v).map((r) => Number(r.providerRate) || 0));
    if (!(cost > 0) || v.pointsPer1000 >= cost * guard) continue;
    const price = nicePrice(cost * mult);
    if (price <= v.pointsPer1000) continue;
    await c.services.updateOne({ _id: v._id }, { $set: { pointsPer1000: price, updatedAt: new Date() } });
    raised.push({ name: v.name, from: v.pointsPer1000, to: price, cost });
  }
  if (raised.length) {
    await sendStaff(env, c, '🛡 <b>حماية الربح</b>\nاللوحة غلّت أسعار، فرفعت أسعار هالخدمات حتى ما تبيع بخسارة:\n\n'
      + raised.map((r) => `• ${escapeHtml(r.name)}: ${r.from} ← <b>${r.to}</b> نقطة/1000 (كلفتك $${r.cost})`).join('\n'));
  }
  return raised;
}

// Once a day (cron): refresh the routes, so a service a panel removed is replaced on its own.
export async function dailyServiceSync(x) {
  const { c } = x;
  const day = baghdadDay();
  const s = await getSettings(c);
  if (s.services_synced === day || !panels(x.env).length) return;
  await setSettings(c, { services_synced: day });
  if (!(await c.services.countDocuments({ autoKey: { $ne: null } }))) return;
  await syncServices(x, { addNew: false });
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
      return syncServices(x, { addNew: true });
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
      return { services: list.map((v) => ({ ...serviceView(v), linkKind: v.linkKind || null, active: !!v.active, providerServiceId: v.providerServiceId, panel: v.panel || 1, vipOnly: !!v.vipOnly, providerRate: v.providerRate, providerName: v.providerName || null, routes: routesOf(v).map((r) => ({ panel: r.panel, name: panelName(env, r.panel), rate: r.providerRate ?? null })) })), panels: panels(env).map((p) => ({ n: p.n, name: p.name })), main: panelOrder(env, await getSettings(c))[0] || 1 };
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
      if (body.vipOnly !== undefined) $set.vipOnly = !!body.vipOnly;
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

// ---------- orders that got stuck
/** Asks the admins what happened to an order, once. The buttons are handled in chat.js (oz:…). */
async function askStaff(env, c, o, why) {
  const r = await c.orders.updateOne({ _id: o._id, asked: { $ne: true } }, { $set: { asked: true, updatedAt: new Date() } });
  if (!r.modifiedCount) return;
  const n = o.sentTo || o.panel || 1;
  const rows = [[{ text: '↩️ ما وصل/ما اشتغل: رجّع النقاط', callback_data: `oz:r:${o._id}`, style: 'danger' }]];
  rows.push([{ text: o.providerOrderId ? '✅ اكتمل' : '✅ وصل: اكتب رقمه', callback_data: `oz:${o.providerOrderId ? 'd' : 'n'}:${o._id}`, style: 'success' }]);
  await sendStaff(env, c, `🧐 <b>طلب يحتاج تشوفه</b>\n\n${why}\n\n👤 <code>${o.telegramId}</code>\n📦 ${escapeHtml(o.serviceName)} × <b>${o.quantity}</b>\n🔗 ${escapeHtml(o.link)}\n💰 ${o.cost} نقطة\n🏪 ${escapeHtml(panelName(env, n))}${o.providerOrderId ? ` · رقمه <code>${escapeHtml(o.providerOrderId)}</code>` : ''}\n\nافتح طلباتك باللوحة ودوّر على الرابط، وبعدها اختار:`, { reply_markup: { inline_keyboard: rows } });
}

async function rescueOrders(env, c) {
  const now = Date.now();
  // Points taken but the worker stopped before finishing.
  const pending = await c.orders.find({ status: 'pending', asked: { $ne: true }, updatedAt: { $lt: new Date(now - 5 * 60_000) } }).sort({ updatedAt: 1 }).limit(3).toArray();
  for (const o of pending) {
    // Orders from before sentTo existed can't tell if they were sent: an admin decides.
    if (o.sentTo || o.createdAt < TRACKED_FROM) { await askStaff(env, c, o, 'الطلب وقف بالنص، وما أدري وصل اللوحة لو لا.'); continue; }
    const r = await c.orders.updateOne({ _id: o._id, status: 'pending', sentTo: null }, { $set: { status: 'failed', error: 'stopped before sending', refunded: o.cost, updatedAt: new Date() } });
    if (!r.modifiedCount) continue;
    await addPoints(c, o.telegramId, o.cost, `استرجاع: ${o.serviceName} (ما اندز الطلب)`);
    await sendMessage(env, c, o.telegramId, `↩️ طلبك <b>${escapeHtml(o.serviceName)}</b> ما اندز بسبب خلل، ورجعتلك <b>${o.cost}</b> نقطة. تكدر تطلب مرة ثانية.`);
  }
  const lost = await c.orders.find({
    status: 'processing', asked: { $ne: true },
    $or: [{ unknownSince: { $lt: new Date(now - 24 * 3600_000), $ne: null } }, { createdAt: { $lt: new Date(now - 7 * 24 * 3600_000) } }],
  }).sort({ createdAt: 1 }).limit(3).toArray();
  for (const o of lost) await askStaff(env, c, o, o.unknownSince ? 'اللوحة صارلها يوم ما تعرف رقم هذا الطلب.' : 'هذا الطلب صارله أكثر من 7 أيام وما اكتمل.');
}

/** An admin's answer: 'n' the panel took it (with its order number), 'd' it was delivered. */
export async function settleOrder({ env, c }, id, how, number) {
  const o = await c.orders.findOne({ _id: oid(id) });
  if (!o) throw new ApiError('الطلب غير موجود', 404);
  const t = new Date();
  let r;
  if (how === 'n') {
    if (!/^\d{1,20}$/.test(String(number || ''))) throw new ApiError('رقم الطلب لازم أرقام بس', 422);
    // If it ran on a fallback panel, that is the one to follow.
    const n = o.sentTo || o.panel || 1;
    r = await c.orders.updateOne({ _id: o._id, status: 'pending' }, { $set: { status: 'processing', providerOrderId: String(number), panel: n, updatedAt: new Date(0) } });
  } else {
    r = await c.orders.updateOne({ _id: o._id, status: 'processing' }, { $set: { status: 'completed', remains: 0, doneAt: t, proof: 'off', updatedAt: t } });
  }
  if (!r.modifiedCount) throw new ApiError('هذا الطلب انحسم من قبل', 409);
  if (how !== 'n') await sendMessage(env, c, o.telegramId, `✅ اكتمل طلبك: <b>${escapeHtml(o.serviceName)}</b> × ${o.quantity}`);
  return { ok: true };
}

// ---------- cron: follow orders, refund what wasn't delivered, tell the member
export async function runOrders({ env, c }) {
  await rescueOrders(env, c).catch((e) => console.error('rescue', e));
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
      // The panel doesn't know this order: remember since when (rescueOrders tells the admins after a day).
      await c.orders.updateOne({ _id: o._id }, { $set: { updatedAt: new Date(), unknownSince: o.unknownSince || new Date() } });
      continue;
    }
    const status = panelStatus(st.status);
    const remains = Math.max(0, Math.min(o.quantity, Number(st.remains) || 0));
    if (status === 'processing') {
      await c.orders.updateOne({ _id: o._id }, { $set: { remains, updatedAt: new Date(), unknownSince: null } });
      continue;
    }
    // Finished: move it out of "processing" once, then refund and notify.
    const refund = status === 'canceled' ? o.cost : status === 'partial' ? round3((o.cost * remains) / o.quantity) : 0;
    // A delivered order (fully or partly) goes to the proofs channel, if one is set.
    const proof = status === 'completed' || (status === 'partial' && remains < o.quantity) ? 'pending' : null;
    const done = await c.orders.updateOne({ _id: o._id, status: 'processing' }, { $set: { status, remains, refunded: refund, doneAt: new Date(), proof, updatedAt: new Date() } });
    if (!done.modifiedCount) continue;
    if (refund > 0) await addPoints(c, o.telegramId, refund, `استرجاع: ${o.serviceName}${status === 'partial' ? ' (جزئي)' : ''}`);
    const msg = status === 'completed'
      ? `✅ اكتمل طلبك: <b>${escapeHtml(o.serviceName)}</b> × ${o.quantity}`
      : status === 'partial'
        ? `⚠️ طلبك <b>${escapeHtml(o.serviceName)}</b> اكتمل جزئياً، ورجعتلك <b>${refund}</b> نقطة عن الباقي.`
        : o.cancelAsked
          ? `✅ انلغى طلبك <b>${escapeHtml(o.serviceName)}</b> مثل ما طلبت، ورجعتلك <b>${refund}</b> نقطة كاملة.`
          : `❌ انلغى طلبك <b>${escapeHtml(o.serviceName)}</b> ورجعتلك <b>${refund}</b> نقطة.`;
    await sendMessage(env, c, o.telegramId, msg);
  }
}

