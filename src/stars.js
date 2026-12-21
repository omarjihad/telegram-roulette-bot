// Buying points with Telegram Stars (1 star = 1 point by default).
import { addPoints, getSettings, isVip, round3 } from './db.js';
import { ApiError } from './api.js';
import { sendMessage, tg } from './tg.js';
import { notifyOwner, who } from './notify.js';
import { isForever, onVipPaid, payRefShare, starsBonusFor, starsPoints, vipView } from './money.js';

// stars:<user>:<stars>:<nonce>[:<bonus %>]  or  vip:<user>:<nonce>
const parsePayload = (p) => {
  const v = String(p || '').match(/^vip:(\d+):[A-Za-z0-9]+$/);
  if (v) return { vip: true, userId: Number(v[1]) };
  const m = String(p || '').match(/^stars:(\d+):(\d+):[A-Za-z0-9]+(?::(\d+))?$/);
  return m ? { userId: Number(m[1]), stars: Number(m[2]), bonus: Number(m[3] || 0) } : null;
};

/** Mini App: make an invoice link the app opens with Telegram.WebApp.openInvoice. */
export async function createStarsInvoice(x, user, s, body) {
  if (s.stars_enabled !== '1') throw new ApiError('الشحن بالنجوم متوقف حالياً', 403, 'CLOSED');
  const stars = Math.floor(Number(body.stars));
  const min = Number(s.stars_min) || 1;
  if (!Number.isFinite(stars) || stars < min || stars > 10000) throw new ApiError(`اختار عدد نجوم بين ${min} و 10000`, 422);
  const bonus = starsBonusFor(s, stars, user);
  const points = starsPoints(s, stars, bonus);
  const nonce = Math.random().toString(36).slice(2, 10);
  const r = await tg(x.env, 'createInvoiceLink', {
    title: `شحن ${points} نقطة`,
    description: `تنضاف ${points} نقطة لرصيدك بالبوت مباشرة بعد الدفع.${bonus ? ` (فيها بونص ${bonus}% 🎁)` : ''}`,
    payload: `stars:${user.telegramId}:${stars}:${nonce}:${bonus}`,
    currency: 'XTR',
    prices: [{ label: `${points} نقطة`, amount: stars }],
  });
  if (!r.ok) throw new ApiError('ما كدرت أسوي فاتورة: ' + (r.description || ''), 502);
  return { link: r.result, stars, points, bonus };
}

/** Telegram asks if the payment may go ahead (must be answered within 10 seconds). */
export async function onPreCheckout({ env, c }, q) {
  const p = parsePayload(q.invoice_payload);
  let error = null;
  if (!p || q.currency !== 'XTR' || q.from.id !== p.userId || (!p.vip && q.total_amount !== p.stars)) error = 'الفاتورة غير صالحة، سوّ وحدة جديدة من البوت.';
  else {
    const s = await getSettings(c);
    const user = await c.users.findOne({ telegramId: p.userId });
    if (!user || user.isBanned) error = 'حسابك ما يكدر يشحن.';
    else if (p.vip ? !vipView(s, user).enabled : s.stars_enabled !== '1') error = 'الشحن متوقف حالياً.';
  }
  await tg(env, 'answerPreCheckoutQuery', error ? { pre_checkout_query_id: q.id, ok: false, error_message: error } : { pre_checkout_query_id: q.id, ok: true });
}

/** Payment done (Telegram's message). */
export async function onPaid(x, msg) {
  return creditPayment(x, msg.from, msg.successful_payment);
}

/**
 * Credits one payment exactly once. The points (or the VIP time) and the charge id are saved on the
 * member in one step, so a crash in the middle neither loses the payment nor pays it twice; syncStars
 * finishes what a crash left open. Returns true if this call credited it.
 */
export async function creditPayment(x, from, pay) {
  const { env, c } = x;
  const p = parsePayload(pay.invoice_payload);
  if (!p || pay.currency !== 'XTR') return false;
  const charge = String(pay.telegram_payment_charge_id);
  const old = await c.payments.findOne({ chargeId: charge });
  if (old && old.credited !== false) return false; // done (older records have no flag)
  const s = await getSettings(c);
  // A VIP payment gives no points; the share for the inviter counts its stars as points.
  const points = p.vip ? 0 : starsPoints(s, pay.total_amount, p.bonus);
  const gift = p.vip ? round3(Number(s.vip_gift) || 0) : 0;
  let row = old;
  if (!row) {
    row = {
      chargeId: charge, telegramId: from.id, stars: pay.total_amount, points, gift,
      kind: p.vip ? 'vip' : 'stars', bonus: p.bonus || 0, payload: pay.invoice_payload, credited: false, createdAt: new Date(),
    };
    try { row._id = (await c.payments.insertOne(row)).insertedId; } catch { return false; } // another call is on it
  }
  const mine = p.vip
    ? await onVipPaid(x, pay, from.id, row.gift || 0, charge)
    : (await c.users.updateOne(
      { telegramId: from.id, mfCharges: { $ne: charge } },
      { $inc: { spinPoints: row.points, mfEarned: row.points }, $set: { mfPaid: true, updatedAt: new Date() }, $push: { mfCharges: { $each: [charge], $slice: -50 } } },
    )).modifiedCount > 0;
  if (!mine && !(await c.users.findOne({ telegramId: from.id, mfCharges: charge }))) return false; // no such member: stays open
  if (mine && !p.vip) await c.ledger.insertOne({ telegramId: from.id, amount: row.points, reason: `شحن ${pay.total_amount} ⭐${p.bonus ? ` (+${p.bonus}% بونص)` : ''}`, createdAt: new Date() });
  await c.payments.updateOne({ _id: row._id }, { $set: { credited: true } });
  if (!mine) return false;
  if (!p.vip) await sendMessage(env, c, from.id, `✅ وصلت ${pay.total_amount} ⭐ وانضافت <b>${row.points}</b> نقطة لرصيدك${p.bonus ? ` (ويا بونص ${p.bonus}% 🎁)` : ''}. شكراً لدعمك 💛`);
  const share = await payRefShare(x, s, from.id, round3(pay.total_amount * (Number(s.stars_rate) || 1)), row._id).catch(() => null);
  await notifyOwner(env, c, 'stars', p.vip
    ? `👑 <b>اشتراك VIP</b>${pay.is_recurring && !pay.is_first_recurring ? ' (تجديد)' : ''}\n\n👤 ${who(from)}\n⭐ ${pay.total_amount} نجمة${share ? `\n💸 عمولة الداعي: ${share.share} نقطة` : ''}`
    : `⭐ <b>شحن نجوم</b>\n\n👤 ${who(from)}\n⭐ ${pay.total_amount} نجمة ← ${row.points} نقطة${p.bonus ? ` (+${p.bonus}%)` : ''}${share ? `\n💸 عمولة الداعي: ${share.share} نقطة` : ''}`);
  return true;
}

async function oldGift(c, p) {
  const at = new Date(p.createdAt).getTime();
  const row = await c.ledger.findOne({ telegramId: p.telegramId, reason: { $regex: '^هدية اشتراك VIP' }, createdAt: { $gte: new Date(at - 60_000), $lte: new Date(at + 120_000) } });
  return row ? row.amount : 0;
}

/**
 * A Stars payment was refunded (by the admin button, by Telegram, or from any other tool):
 * mark it once and take its points back. The balance may go below zero if they were already spent.
 */
export async function applyRefund({ env, c }, chargeId, { by = null, notify = true } = {}) {
  const p = await c.payments.findOne({ chargeId: String(chargeId) });
  if (!p) return false;
  const r = await c.payments.updateOne({ _id: p._id, refunded: { $ne: true } }, { $set: { refunded: true, refundedAt: new Date(), refundedBy: by } });
  if (!r.modifiedCount) return false;
  if (p.points) await addPoints(c, p.telegramId, -p.points, `إرجاع ${p.stars} ⭐ (انسحبت النقاط)`);
  // The inviter's share of that payment goes back too.
  if (p.shareTo && p.share) await addPoints(c, p.shareTo, -p.share, 'إلغاء عمولة (الشحن رجع)');
  let gift = 0;
  if (p.kind === 'vip') {
    // The month's gift points go back too (payments saved before the gift was recorded: read it from the points log).
    gift = p.gift != null ? p.gift : await oldGift(c, p);
    if (gift > 0) await addPoints(c, p.telegramId, -gift, 'إرجاع هدية VIP (انرجعت النجوم)');
    // Take this month off; days or a permanent VIP the admins gave stay.
    const u = await c.users.findOne({ telegramId: p.telegramId });
    if (isVip(u) && !isForever(u)) await c.users.updateOne({ _id: u._id }, { $set: { vipUntil: new Date(Math.max(Date.now(), new Date(u.vipUntil).getTime() - 30 * 864e5)) } });
  }
  if (notify) await sendMessage(env, c, p.telegramId, p.kind === 'vip' ? `↩️ رجعتلك <b>${p.stars}</b> ⭐ وانلغى شهر VIP مالتها${gift > 0 ? `، وانسحبت هدية الـ <b>${gift}</b> نقطة` : ''}.` : `↩️ رجعتلك <b>${p.stars}</b> ⭐ وانسحبت <b>${p.points}</b> نقطة من رصيدك.`);
  return true;
}

/** Telegram tells the bot about a refund with a "refunded_payment" service message. */
export async function onRefunded(x, msg) {
  const rp = msg.refunded_payment;
  if (rp && rp.currency === 'XTR') await applyRefund(x, rp.telegram_payment_charge_id);
}

const CREDIT_MAX_AGE = 3 * 864e5; // older missing payments may have been settled by hand
const CREDIT_MIN_AGE = 90_000;    // give the normal message time to arrive first

/**
 * Compares Telegram's own list of the bot's Star transactions with ours (cron, every 5 minutes):
 * a payment that never got credited is credited, and a refund the bot didn't hear about is applied.
 * Telegram lists the oldest first, so the place reached is remembered and only new ones are read.
 */
export async function syncStars(x) {
  const { env, c } = x;
  const doc = await c.settings.findOne({ _id: 'stars' });
  let offset = (doc && doc.offset) || 0;
  const out = { credited: 0, refunded: 0 };
  let keep = true; // may the saved place move forward?
  for (let page = 0; page < 5; page++) {
    const r = await tg(env, 'getStarTransactions', { offset, limit: 100 });
    if (!r.ok) break;
    const list = r.result.transactions || [];
    if (!list.length) break;
    if (list[0].date > list[list.length - 1].date) keep = false; // newest first: always read from the start
    const rows = new Map((await c.payments.find({ chargeId: { $in: list.map((t) => String(t.id)) } }).toArray()).map((p) => [p.chargeId, p]));
    // An outgoing transaction to a user with the payment's id is its refund.
    const refunded = new Set(list.filter((t) => t.receiver && t.receiver.type === 'user').map((t) => String(t.id)));
    for (const t of list) {
      const id = String(t.id), age = Date.now() - t.date * 1000, row = rows.get(id);
      if (!t.source || t.source.type !== 'user' || !t.source.user || !parsePayload(t.source.invoice_payload)) continue;
      if ((row && row.credited !== false) || refunded.has(id) || age > CREDIT_MAX_AGE) continue;
      if (age < CREDIT_MIN_AGE) { keep = false; continue; }
      const period = Number(t.source.subscription_period) || 0;
      const again = period ? await c.payments.countDocuments({ telegramId: t.source.user.id, kind: 'vip', credited: { $ne: false } }) : 0;
      try {
        if (await creditPayment(x, t.source.user, {
          currency: 'XTR', total_amount: t.amount, invoice_payload: t.source.invoice_payload, telegram_payment_charge_id: id,
          ...(period ? { subscription_expiration_date: t.date + period, is_recurring: true, is_first_recurring: !again } : {}),
        })) out.credited++;
      } catch (e) { keep = false; console.error('credit', e); }
    }
    for (const id of refunded) if (!rows.get(id) || !rows.get(id).refunded) if (await applyRefund(x, id)) out.refunded++;
    if (list.length < 100) break;
    offset += 100;
    if (keep) await c.settings.updateOne({ _id: 'stars' }, { $set: { offset } }, { upsert: true });
  }
  return out;
}
