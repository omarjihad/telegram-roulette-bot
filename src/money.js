// Money features: Stars packs with bonus, VIP (monthly Stars subscription), the inviter's share of
// every top-up, gift/discount codes, and the owner's profit numbers.
import { addPoints, baghdadDay, displayName, isVip, round3 } from './db.js';
import { ApiError } from './api.js';
import { escapeHtml, sendMessage, tg } from './tg.js';

const DAY = 24 * 3600 * 1000;
const fmt = (n) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 3 });

// ---------- Stars packs: "100:0,250:5,500:10" → [{ stars, bonus }]
export function starsPacks(s) {
  return String(s.stars_packs || '').split(',').map((p) => {
    const [a, b] = p.split(':');
    return { stars: Math.floor(Number(a)), bonus: Math.max(0, Math.min(100, Number(b) || 0)) };
  }).filter((p) => p.stars > 0).sort((a, b) => a.stars - b.stars);
}
/** Bonus % for an amount: the biggest pack it reaches. */
export function starsBonus(s, stars) {
  let bonus = 0;
  for (const p of starsPacks(s)) if (stars >= p.stars) bonus = p.bonus;
  return bonus;
}
export const starsPoints = (s, stars, bonus) => round3(stars * (Number(s.stars_rate) || 1) * (1 + (bonus || 0) / 100));

/** Pack bonus + the VIP extra bonus. */
export const starsBonusFor = (s, stars, user) => Math.min(200, starsBonus(s, stars) + (isVip(user) ? Math.max(0, Number(s.vip_stars_bonus) || 0) : 0));

/** "شحن بطرق أخرى": opens the owner's account with the member's id already typed. */
export function payLink(s, user) {
  const u = String(s.pay_user || '').trim().replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{4,32}$/.test(u)) return null;
  return `https://t.me/${u}?text=${encodeURIComponent(`مرحبا، اريد اشحن نقاط ببوت MF${user ? `\nالآيدي مالتي: ${user.telegramId}` : ''}`)}`;
}

export function starsView(s, user = null) {
  const vip = isVip(user) ? Math.max(0, Number(s.vip_stars_bonus) || 0) : 0;
  return {
    other: payLink(s, user),
    enabled: s.stars_enabled === '1', rate: Number(s.stars_rate) || 1, min: Number(s.stars_min) || 1, vipBonus: vip,
    vipOffer: !vip && s.vip_enabled === '1' ? Number(s.vip_stars_bonus) || 0 : 0,
    packs: starsPacks(s).map((p) => ({ ...p, bonus: Math.min(200, p.bonus + vip), packBonus: p.bonus, points: starsPoints(s, p.stars, Math.min(200, p.bonus + vip)) })),
  };
}

// ---------- VIP
export function vipView(s, user) {
  return {
    enabled: s.vip_enabled === '1',
    active: isVip(user),
    until: user && user.vipUntil ? new Date(user.vipUntil).getTime() : null,
    price: Math.max(1, Math.floor(Number(s.vip_price) || 250)),
    perks: {
      discount: Number(s.vip_discount) || 0,
      daily: Number(s.vip_daily_mult) || 1,
      orders: Number(s.vip_store_limit) || 0,
      spins: Number(s.vip_wheel_spins) || 1,
      gift: round3(Number(s.vip_gift) || 0),
      earn: Number(s.vip_earn_bonus) || 0,
      stars: Number(s.vip_stars_bonus) || 0,
      fund: Number(s.vip_fund_discount) || 0,
      fee: round3(Number(s.vip_transfer_fee) || 0),
      xferMax: round3(Number(s.vip_transfer_max) || 0),
      goldWheel: String(s.vip_wheel_prizes || '').trim() !== '',
      exclusive: 0,
      priority: true,
    },
    // What a normal member has, for the comparison table.
    normal: {
      fee: round3(Number(s.transfer_fee) || 0),
      xferMax: round3(Number(s.transfer_daily_max) || 0),
      orders: Number(s.store_daily_limit) || 0,
    },
  };
}

export async function createVipInvoice({ env }, user, s) {
  const v = vipView(s, user);
  if (!v.enabled) throw new ApiError('اشتراك VIP متوقف حالياً', 403, 'CLOSED');
  const nonce = Math.random().toString(36).slice(2, 10);
  const r = await tg(env, 'createInvoiceLink', {
    title: '👑 اشتراك VIP شهري',
    description: `${v.perks.gift ? `هدية ${v.perks.gift} نقطة كل شهر، ` : ''}خصم ${v.perks.discount}% على الرشق، +${v.perks.earn}% من المهام، بونص ${v.perks.stars}% على الشحن، العجلة الذهبية، وتحويل بلا عمولة. يتجدد كل شهر ويتلغى من إعدادات تيليجرام.`.slice(0, 255),
    payload: `vip:${user.telegramId}:${nonce}`,
    currency: 'XTR',
    prices: [{ label: 'VIP شهر', amount: v.price }],
    subscription_period: 2592000,
  });
  if (!r.ok) throw new ApiError('ما كدرت أسوي فاتورة: ' + (r.description || ''), 502);
  return { link: r.result, price: v.price };
}

/** VIP paid (first month or a renewal): extends it and adds the gift, once per charge id. */
export async function onVipPaid({ env, c }, pay, userId, gift, charge) {
  const user = await c.users.findOne({ telegramId: userId });
  const from = user && isVip(user) ? new Date(user.vipUntil).getTime() : Date.now();
  const until = pay.subscription_expiration_date ? pay.subscription_expiration_date * 1000 : from + 30 * DAY;
  const r = await c.users.updateOne({ telegramId: userId, mfCharges: { $ne: charge } }, {
    $set: { vipUntil: new Date(Math.max(until, from)), vipSince: user && user.vipSince ? user.vipSince : new Date(), mfPaid: true, updatedAt: new Date() },
    $inc: { spinPoints: gift, mfEarned: gift },
    $push: { mfCharges: { $each: [charge], $slice: -50 } },
  });
  if (!r.modifiedCount) return false;
  if (gift > 0) await c.ledger.insertOne({ telegramId: userId, amount: gift, reason: 'هدية اشتراك VIP 👑', createdAt: new Date() });
  const g = gift > 0 ? `\n🎁 وانضافت <b>${fmt(gift)}</b> نقطة هدية لرصيدك.` : '';
  await sendMessage(env, c, userId, pay.is_recurring && !pay.is_first_recurring
    ? `👑 تجدد اشتراك VIP مالتك لشهر ثاني. شكراً لدعمك 💛${g}`
    : `👑 <b>مبروك! صرت VIP</b>${g}\n\nخصم على الرشق والتمويل، ونقاط أكثر من المهام، وبونص على الشحن، والعجلة الذهبية، وتحويل بلا عمولة، ودعم بأولوية، وخدمات حصرية، وشارة 👑.\nيتجدد كل شهر، وتكدر تلغيه من إعدادات تيليجرام ← النجوم.`);
  return true;
}

// ---------- the inviter earns a share of every top-up
export async function payRefShare({ env, c }, s, payerId, basePoints, payId) {
  const pct = Number(s.ref_share) || 0;
  if (pct <= 0 || !(basePoints > 0)) return null;
  const ref = await c.referrals.findOne({ inviteeTelegramId: payerId, status: 'qualified' });
  if (!ref) return null;
  const share = round3((basePoints * pct) / 100);
  if (!(share > 0)) return null;
  const payer = await c.users.findOne({ telegramId: payerId });
  await addPoints(c, ref.referrerTelegramId, share, `عمولة: شحن ${displayName(payer)}`);
  await c.referrals.updateOne({ _id: ref._id }, { $inc: { shareEarned: share } });
  if (payId) await c.payments.updateOne({ _id: payId }, { $set: { shareTo: ref.referrerTelegramId, share } });
  await sendMessage(env, c, ref.referrerTelegramId,
    `💸 <b>عمولة جديدة!</b>\nصديقك <b>${escapeHtml(displayName(payer))}</b> شحن بالنجوم، وانضافتلك <b>${fmt(share)}</b> نقطة (${pct}%).\nكل ما يشحن أي واحد دعيته، تاخذ عمولتك 🔥`).catch(() => {});
  return { to: ref.referrerTelegramId, share };
}

// ---------- gift / discount codes
export const normCode = (c) => String(c || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
const randomCode = () => 'MF-' + Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');

export const couponView = (k, uses = null) => ({
  code: k._id, type: k.type, value: k.value, maxUses: k.maxUses, used: k.used || 0, active: !!k.active,
  expiresAt: k.expiresAt ? new Date(k.expiresAt).getTime() : null, at: new Date(k.createdAt).getTime(), uses,
});

export async function createCoupon(c, body, by) {
  const code = normCode(body.code) || randomCode();
  const type = body.type === 'discount' ? 'discount' : 'points';
  const value = round3(Number(body.value));
  if (!(value > 0)) throw new ApiError(type === 'discount' ? 'نسبة الخصم لازم أكبر من صفر' : 'النقاط لازم أكبر من صفر', 422);
  if (type === 'discount' && value > 90) throw new ApiError('أعلى خصم 90%', 422);
  const maxUses = Math.max(1, Math.floor(Number(body.maxUses) || 1));
  const days = Number(body.days) || 0;
  try {
    await c.coupons.insertOne({ _id: code, type, value, maxUses, used: 0, active: true, expiresAt: days > 0 ? new Date(Date.now() + days * DAY) : null, createdBy: by, createdAt: new Date() });
  } catch { throw new ApiError('هذا الكود موجود، اختار غيره', 409); }
  return code;
}

/** Uses a code. Points codes pay at once; discount codes wait for the next rashq order (7 days). */
export async function redeemCoupon({ c }, user, raw) {
  const code = normCode(raw);
  if (!code) throw new ApiError('اكتب الكود', 422);
  const k = await c.coupons.findOne({ _id: code });
  if (!k || !k.active) throw new ApiError('الكود غلط أو منتهي', 404, 'BAD_CODE');
  if (k.expiresAt && new Date(k.expiresAt).getTime() < Date.now()) throw new ApiError('الكود انتهت صلاحيته', 410, 'BAD_CODE');
  if (await c.couponUses.findOne({ _id: `${code}:${user.telegramId}` })) throw new ApiError('استخدمت هذا الكود من قبل', 409, 'USED');
  if ((k.used || 0) >= k.maxUses) throw new ApiError('الكود خلص، سبقوك عليه 😅', 410, 'BAD_CODE');
  try {
    await c.couponUses.insertOne({ _id: `${code}:${user.telegramId}`, code, telegramId: user.telegramId, at: new Date() });
  } catch { throw new ApiError('استخدمت هذا الكود من قبل', 409, 'USED'); }
  const r = await c.coupons.updateOne({ _id: code, active: true, used: { $lt: k.maxUses } }, { $inc: { used: 1 } });
  if (!r.modifiedCount) {
    await c.couponUses.deleteOne({ _id: `${code}:${user.telegramId}` });
    throw new ApiError('الكود خلص، سبقوك عليه 😅', 410, 'BAD_CODE');
  }
  if (k.type === 'discount') {
    await c.users.updateOne({ _id: user._id }, { $set: { mfCoupon: { code, pct: k.value, until: new Date(Date.now() + 7 * DAY) } } });
    return { ok: true, type: 'discount', value: k.value, code, text: `🎟 تفعّل خصم ${fmt(k.value)}% على طلب الرشق الجاي (صالح 7 أيام)` };
  }
  await addPoints(c, user.telegramId, k.value, `كود هدية ${code}`);
  return { ok: true, type: 'points', value: k.value, code, text: `🎁 انضافت ${fmt(k.value)} نقطة لرصيدك` };
}

/** The member's discount on rashq: VIP and a waiting discount code together (at most 90%). */
export function discountOf(user, s) {
  const vip = isVip(user) ? Math.max(0, Math.min(90, Number(s.vip_discount) || 0)) : 0;
  const k = user.mfCoupon && new Date(user.mfCoupon.until).getTime() > Date.now() ? Math.max(0, Math.min(90, Number(user.mfCoupon.pct) || 0)) : 0;
  const total = Math.min(90, Math.round((1 - (1 - vip / 100) * (1 - k / 100)) * 1000) / 10);
  return { vip, code: k, codeName: k ? user.mfCoupon.code : null, total };
}

// ---------- profit: what Stars brought in against what the panels cost
export async function profitStats(c, s, from, to) {
  const starUsd = Number(s.star_usd) || 0.013;
  const [stars, orders, services] = await Promise.all([
    c.payments.aggregate([{ $match: { createdAt: { $gte: from, $lt: to }, refunded: { $ne: true } } }, { $group: { _id: null, s: { $sum: '$stars' } } }]).toArray(),
    c.orders.find({ createdAt: { $gte: from, $lt: to }, status: { $nin: ['failed', 'canceled'] } }).project({ usd: 1, serviceId: 1, quantity: 1, remains: 1, status: 1, cost: 1, refunded: 1 }).toArray(),
    c.services.find({}).project({ providerRate: 1 }).toArray(),
  ]);
  const rate = new Map(services.map((v) => [String(v._id), Number(v.providerRate) || 0]));
  let cost = 0;
  for (const o of orders) {
    // Older orders have no saved cost: use the service's current panel price.
    const full = o.usd != null ? o.usd : ((rate.get(String(o.serviceId)) || 0) * o.quantity) / 1000;
    const done = o.status === 'partial' && o.quantity ? Math.max(0, o.quantity - (o.remains || 0)) / o.quantity : 1;
    cost += full * done;
  }
  const income = (stars[0] ? stars[0].s : 0) * starUsd;
  return { income: Math.round(income * 100) / 100, cost: Math.round(cost * 100) / 100, profit: Math.round((income - cost) * 100) / 100 };
}

export const todayKey = () => baghdadDay();

// ---------- VIP given by the admins (to anyone, themselves included)
const FOREVER = Date.UTC(2099, 11, 31);
export const isForever = (u) => !!(u && u.vipUntil && new Date(u.vipUntil).getTime() >= FOREVER - DAY);

/**
 * days > 0 adds days (on top of what's left), 'forever' makes it permanent, 0 ends it.
 * Returns { until, forever }.
 */
export async function grantVip({ env, c }, admin, u, days, { notify = true } = {}) {
  const t = new Date();
  if (days === 'forever' || days === 'دائم' || Number(days) >= 36500) {
    await c.users.updateOne({ _id: u._id }, { $set: { vipUntil: new Date(FOREVER), vipSince: u.vipSince || t, vipGift: { by: admin.id, at: t, days: 'forever' } } });
    if (notify) await sendMessage(env, c, u.telegramId, `👑 <b>هدية من الإدارة!</b>\n\nصرت <b>VIP دائم</b> 💛 كل مزايا VIP مفتوحة إلك للأبد:\n🔻 خصم على الرشق · 💰 نقاط أكثر · ⭐ بونص شحن · 🎡 العجلة الذهبية · 💸 تحويل أرخص · 💎 خدمات حصرية`);
    return { until: FOREVER, forever: true };
  }
  const n = Math.floor(Number(days) || 0);
  if (n <= 0) {
    await c.users.updateOne({ _id: u._id }, { $set: { vipUntil: null }, $unset: { vipGift: '', vipSince: '' } });
    return { until: null, forever: false };
  }
  if (isForever(u)) return { until: FOREVER, forever: true }; // already forever: days can't shorten it (end it first)
  const from = isVip(u) && !isForever(u) ? new Date(u.vipUntil).getTime() : Date.now();
  const until = from + n * DAY;
  await c.users.updateOne({ _id: u._id }, { $set: { vipUntil: new Date(until), vipSince: u.vipSince || t, vipGift: { by: admin.id, at: t, days: n } } });
  if (notify) await sendMessage(env, c, u.telegramId, `👑 <b>هدية من الإدارة!</b>\n\nصرت <b>VIP</b> لمدة <b>${n}</b> يوم 🎉\n🔻 خصم على الرشق · 💰 نقاط أكثر · ⭐ بونص شحن · 🎡 العجلة الذهبية · 💸 تحويل أرخص · 💎 خدمات حصرية`);
  return { until, forever: false };
}

export async function vipMembers(c) {
  const now = new Date();
  const list = await c.users.find({ vipUntil: { $gt: now } }).sort({ vipUntil: -1 }).limit(100).project({ telegramId: 1, username: 1, firstName: 1, lastName: 1, vipUntil: 1, vipSince: 1, vipGift: 1 }).toArray();
  const paid = new Set((await c.payments.distinct('telegramId', { kind: 'vip', refunded: { $ne: true }, telegramId: { $in: list.map((u) => u.telegramId) } })));
  return {
    total: list.length,
    members: list.map((u) => ({
      id: u.telegramId, name: displayName(u), until: new Date(u.vipUntil).getTime(), forever: isForever(u),
      source: paid.has(u.telegramId) ? 'paid' : u.vipGift ? 'gift' : 'other',
    })),
  };
}

/** For the VIP page: what being VIP gave this member so far. */
export async function vipStats(c, user) {
  if (!isVip(user)) return null;
  const since = user.vipSince ? new Date(user.vipSince) : new Date(0);
  const [disc, gifts] = await Promise.all([
    c.orders.aggregate([{ $match: { telegramId: user.telegramId, createdAt: { $gte: since }, full: { $gt: 0 } } }, { $group: { _id: null, s: { $sum: { $subtract: ['$full', '$cost'] } } } }]).toArray(),
    c.ledger.aggregate([{ $match: { telegramId: user.telegramId, createdAt: { $gte: since }, reason: { $regex: 'VIP' } } }, { $group: { _id: null, s: { $sum: '$amount' } } }]).toArray(),
  ]);
  const forever = isForever(user);
  return {
    saved: round3(disc[0] ? disc[0].s : 0),
    extra: round3(gifts[0] ? gifts[0].s : 0),
    forever,
    daysLeft: forever ? null : Math.max(0, Math.ceil((new Date(user.vipUntil).getTime() - Date.now()) / DAY)),
    since: since.getTime(),
    gift: !!user.vipGift,
  };
}
