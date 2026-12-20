// Buying points with Telegram Stars (1 star = 1 point by default).
import { addPoints, getSettings, round3 } from './db.js';
import { ApiError } from './api.js';
import { sendMessage, tg } from './tg.js';
import { notifyOwner, who } from './notify.js';
import { onVipPaid, payRefShare, starsBonusFor, starsPoints, vipView } from './money.js';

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

/** Payment done: add the points once (the charge id is unique). */
export async function onPaid(x, msg) {
  const { env, c } = x;
  const pay = msg.successful_payment;
  const p = parsePayload(pay.invoice_payload);
  if (!p || pay.currency !== 'XTR') return;
  const s = await getSettings(c);
  // A VIP payment gives no points; the share for the inviter counts its stars as points.
  const points = p.vip ? 0 : starsPoints(s, pay.total_amount, p.bonus);
  if (await c.payments.findOne({ chargeId: pay.telegram_payment_charge_id })) return; // already credited
  let payId;
  try {
    const r = await c.payments.insertOne({
      chargeId: pay.telegram_payment_charge_id, telegramId: msg.from.id, stars: pay.total_amount, points,
      kind: p.vip ? 'vip' : 'stars', bonus: p.bonus || 0, payload: pay.invoice_payload, createdAt: new Date(),
    });
    payId = r.insertedId;
  } catch { return; } // already credited
  await c.users.updateOne({ telegramId: msg.from.id }, { $set: { mfPaid: true } });
  if (p.vip) {
    await onVipPaid(x, msg, msg.from.id, s);
  } else {
    await addPoints(c, msg.from.id, points, `شحن ${pay.total_amount} ⭐${p.bonus ? ` (+${p.bonus}% بونص)` : ''}`);
    await sendMessage(env, c, msg.chat.id, `✅ وصلت ${pay.total_amount} ⭐ وانضافت <b>${points}</b> نقطة لرصيدك${p.bonus ? ` (ويا بونص ${p.bonus}% 🎁)` : ''}. شكراً لدعمك 💛`);
  }
  const share = await payRefShare(x, s, msg.from.id, round3(pay.total_amount * (Number(s.stars_rate) || 1)), payId).catch(() => null);
  await notifyOwner(env, c, 'stars', p.vip
    ? `👑 <b>اشتراك VIP</b>${pay.is_recurring && !pay.is_first_recurring ? ' (تجديد)' : ''}\n\n👤 ${who(msg.from)}\n⭐ ${pay.total_amount} نجمة${share ? `\n💸 عمولة الداعي: ${share.share} نقطة` : ''}`
    : `⭐ <b>شحن نجوم</b>\n\n👤 ${who(msg.from)}\n⭐ ${pay.total_amount} نجمة ← ${points} نقطة${p.bonus ? ` (+${p.bonus}%)` : ''}${share ? `\n💸 عمولة الداعي: ${share.share} نقطة` : ''}`);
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
  if (p.kind === 'vip') await c.users.updateOne({ telegramId: p.telegramId }, { $set: { vipUntil: new Date() } });
  if (notify) await sendMessage(env, c, p.telegramId, p.kind === 'vip' ? `↩️ رجعتلك <b>${p.stars}</b> ⭐ وانتهى اشتراك VIP.` : `↩️ رجعتلك <b>${p.stars}</b> ⭐ وانسحبت <b>${p.points}</b> نقطة من رصيدك.`);
  return true;
}

/** Telegram tells the bot about a refund with a "refunded_payment" service message. */
export async function onRefunded(x, msg) {
  const rp = msg.refunded_payment;
  if (rp && rp.currency === 'XTR') await applyRefund(x, rp.telegram_payment_charge_id);
}

/** Catches refunds the bot didn't hear about: Telegram's own list of the bot's Star transactions. */
export async function syncRefunds(x) {
  let done = 0;
  for (let offset = 0; offset < 500; offset += 100) {
    const r = await tg(x.env, 'getStarTransactions', { offset, limit: 100 });
    if (!r.ok) break;
    const list = r.result.transactions || [];
    for (const t of list) {
      // An outgoing transaction to a user with the payment's id is its refund.
      if (t.receiver && t.receiver.type === 'user' && (await applyRefund(x, t.id))) done++;
    }
    if (list.length < 100) break;
  }
  return done;
}
