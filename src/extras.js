// Engagement and safety: the daily lucky wheel, sending points to a friend, the "come back" gift,
// daily-reward reminders, the proofs channel, the admin audit log and the daily backup.
import { BSON } from 'mongodb';
import { addPoints, baghdadDay, displayName, escRe, getSettings, isVip, round3, setSettings } from './db.js';
const goldOn = (user, s) => isVip(user) && String(s.vip_wheel_prizes || '').trim() !== '';
import { ApiError } from './api.js';
import { appUrl as fixAppUrl, escapeHtml, sendMessage, tg } from './tg.js';
import { notifyOwner, who } from './notify.js';

const DAY = 24 * 3600 * 1000;
const fmt = (n) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 3 });
const baghdadHour = (t = Date.now()) => new Date(t + 3 * 3600 * 1000).getUTCHours();

/** t.me link that opens the bot (or its Mini App) with a start parameter. */
export function botLink(env, start = '') {
  const bot = String(env.BOT_USERNAME || '').replace(/^@/, '');
  if (!bot) return null;
  if (env.APP_SHORT_NAME) return `https://t.me/${bot}/${env.APP_SHORT_NAME}${start ? `?startapp=${start}` : ''}`;
  return `https://t.me/${bot}${start ? `?start=${start}` : ''}`;
}
const openButton = (env, text = '🚀 فتح البوت') => {
  const url = fixAppUrl(env, null);
  return url ? { reply_markup: { inline_keyboard: [[{ text, web_app: { url } }]] } } : {};
};

// ======================================================= lucky wheel
/** "0.05:30,0.1:24" → [{ points, weight }] */
export function wheelPrizes(s, gold = false) {
  return String((gold ? s.vip_wheel_prizes : s.wheel_prizes) || '').split(',').map((p) => {
    const [a, b] = p.split(':');
    return { points: round3(Number(a)), weight: Math.max(0, Number(b) || 0) };
  }).filter((p) => p.points >= 0 && p.weight > 0).slice(0, 12);
}

export function wheelState(user, s) {
  const max = isVip(user) ? Math.max(1, Number(s.vip_wheel_spins) || 1) : 1;
  const day = baghdadDay();
  const used = user.mfWheel && user.mfWheel.day === day ? user.mfWheel.n || 0 : 0;
  const gold = goldOn(user, s) && wheelPrizes(s, true).length >= 2;
  const prizes = wheelPrizes(s, gold);
  const total = prizes.reduce((a, p) => a + p.weight, 0) || 1;
  return {
    enabled: s.wheel_enabled === '1' && prizes.length >= 2,
    left: Math.max(0, max - used), max, vip: isVip(user), gold,
    goldOffer: !isVip(user) && s.vip_enabled === '1' && wheelPrizes(s, true).length >= 2 ? Math.max(...wheelPrizes(s, true).map((p) => p.points)) : 0,
    prizes: prizes.map((p) => ({ points: p.points, chance: Math.round((p.weight / total) * 1000) / 10 })),
  };
}

export async function spinWheel({ c }, user, s) {
  const st = wheelState(user, s);
  if (!st.enabled) throw new ApiError('العجلة متوقفة حالياً', 403, 'CLOSED');
  const day = baghdadDay();
  // Take a spin atomically: today's counter below the max, or a new day.
  let r = await c.users.updateOne({ _id: user._id, 'mfWheel.day': day, 'mfWheel.n': { $lt: st.max } }, { $inc: { 'mfWheel.n': 1 } });
  if (!r.modifiedCount) r = await c.users.updateOne({ _id: user._id, 'mfWheel.day': { $ne: day } }, { $set: { mfWheel: { day, n: 1 } } });
  if (!r.modifiedCount) {
    throw new ApiError(st.vip ? 'خلصت لفاتك اليوم، ارجع باچر 🎡' : 'لفيت اليوم 🎡 ارجع باچر، أو صير VIP وخذ لفات زيادة 👑', 409, 'ALREADY');
  }
  const prizes = wheelPrizes(s, st.gold);
  const total = prizes.reduce((a, p) => a + p.weight, 0);
  let pick = (crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32) * total;
  let index = 0;
  for (; index < prizes.length - 1; index++) { pick -= prizes[index].weight; if (pick < 0) break; }
  const points = prizes[index].points;
  if (points > 0) await addPoints(c, user.telegramId, points, st.gold ? 'العجلة الذهبية 👑' : 'عجلة الحظ 🎡');
  return { ok: true, index, points, left: st.left - 1, gold: st.gold };
}

// ======================================================= send points to a friend
export function transferCfg(s, user = null) {
  const vip = isVip(user);
  return {
    enabled: s.transfer_enabled === '1',
    fee: round3(Number(vip ? s.vip_transfer_fee : s.transfer_fee) || 0),
    max: round3(Number(vip ? s.vip_transfer_max : s.transfer_daily_max) || 0),
    minDays: Math.max(0, Number(s.transfer_min_days) || 0),
    vip,
  };
}

export function transferState(user, s) {
  const cfg = transferCfg(s, user);
  const day = baghdadDay();
  const sent = user.mfXfer && user.mfXfer.day === day ? round3(user.mfXfer.sum) : 0;
  const age = user.createdAt ? Date.now() - new Date(user.createdAt).getTime() : 0;
  const waitMs = Math.max(0, cfg.minDays * DAY - age);
  return { ...cfg, sentToday: sent, left: cfg.max ? Math.max(0, round3(cfg.max - sent)) : null, openAt: waitMs ? Date.now() + waitMs : null };
}

async function findUser(c, raw) {
  const v = String(raw || '').trim().replace(/^https?:\/\/t\.me\//i, '').replace(/^@/, '');
  if (!v) return null;
  if (/^\d{1,15}$/.test(v)) return c.users.findOne({ telegramId: Number(v) });
  if (!/^[A-Za-z0-9_]{3,32}$/.test(v)) return null;
  return c.users.findOne({ username: { $regex: `^${escRe(v)}$`, $options: 'i' } });
}

/** Looks the friend up before sending, so the member sees who gets the points. */
export async function transferPreview({ c }, user, s, body) {
  const to = await findUser(c, body.to);
  if (!to || to.isBanned) throw new ApiError('ما لكيت هذا الشخص بالبوت. لازم يكون فاتح البوت مرة وحدة على الأقل.', 404, 'NO_USER');
  if (to.telegramId === user.telegramId) throw new ApiError('ما تكدر تحول لنفسك 😅', 422);
  return { to: { id: to.telegramId, name: displayName(to) }, fee: transferCfg(s, user).fee };
}

export async function transferPoints(x, user, s, body) {
  const { env, c } = x;
  const st = transferState(user, s);
  if (!st.enabled) throw new ApiError('التحويل متوقف حالياً', 403, 'CLOSED');
  if (user.isBanned) throw new ApiError('حسابك محظور', 403);
  if (st.openAt) {
    const h = Math.ceil((st.openAt - Date.now()) / 3600_000);
    throw new ApiError(`التحويل يفتحلك بعد ${h >= 24 ? Math.ceil(h / 24) + ' يوم' : h + ' ساعة'} من دخولك للبوت (حماية من الغش)`, 403, 'TOO_NEW');
  }
  const amount = round3(Number(body.amount));
  if (!(amount >= 0.01)) throw new ApiError('اكتب عدد نقاط صحيح (أقل شي 0.01)', 422);
  if (st.max && amount > st.left + 1e-9) {
    throw new ApiError(st.left > 0 ? `باقيلك اليوم ${fmt(st.left)} نقطة بس (الحد ${fmt(st.max)} باليوم)` : `وصلت حد التحويل اليومي (${fmt(st.max)} نقطة)، ارجع باچر`, 429, 'LIMIT');
  }
  const { to } = await transferPreview(x, user, s, body);
  const target = await c.users.findOne({ telegramId: to.id });
  const total = round3(amount + st.fee);
  const day = baghdadDay();
  // One atomic step: enough points and still under today's limit, then take them.
  const filter = { _id: user._id, spinPoints: { $gte: total - 1e-9 } };
  if (st.max) filter.$or = [{ 'mfXfer.day': { $ne: day } }, { 'mfXfer.sum': { $lte: round3(st.max - amount) + 1e-9 } }];
  const paid = await c.users.updateOne(filter, [{
    $set: {
      spinPoints: { $subtract: ['$spinPoints', total] },
      mfXfer: { $cond: [{ $eq: ['$mfXfer.day', day] }, { day, sum: { $add: ['$mfXfer.sum', amount] } }, { day, sum: amount }] },
    },
  }]);
  if (!paid.modifiedCount) {
    const fresh = await c.users.findOne({ _id: user._id });
    if ((fresh.spinPoints || 0) < total) throw new ApiError(`نقاطك ما تكفي: تحتاج ${fmt(total)} (${fmt(amount)} + عمولة ${fmt(st.fee)})`, 402, 'NO_POINTS');
    throw new ApiError('وصلت حد التحويل اليومي، ارجع باچر', 429, 'LIMIT');
  }
  const t = new Date();
  await c.ledger.insertOne({ telegramId: user.telegramId, amount: -amount, reason: `تحويل إلى ${displayName(target)}`, createdAt: t });
  if (st.fee > 0) await c.ledger.insertOne({ telegramId: user.telegramId, amount: -st.fee, reason: 'عمولة تحويل', createdAt: t });
  await addPoints(c, to.id, amount, `تحويل من ${displayName(user)}`);
  await c.transfers.insertOne({ from: user.telegramId, to: to.id, amount, fee: st.fee, day, createdAt: t });
  await sendMessage(env, c, to.id, `🎁 <b>وصلتك نقاط!</b>\n<b>${escapeHtml(displayName(user))}</b> حولّك <b>${fmt(amount)}</b> نقطة 💛`, openButton(env)).catch(() => {});
  await notifyOwner(env, c, 'transfers', `🔁 <b>تحويل نقاط</b>\n\nمن: ${who(user)}\nإلى: ${who(target)}\n💰 ${fmt(amount)} نقطة + عمولة ${fmt(st.fee)}`);
  return { ok: true, amount, fee: st.fee, to: to.name, left: st.max ? round3(st.left - amount) : null };
}

export async function transferHistory(c, user) {
  const list = await c.transfers.find({ $or: [{ from: user.telegramId }, { to: user.telegramId }] }).sort({ createdAt: -1 }).limit(20).toArray();
  const ids = [...new Set(list.map((t) => (t.from === user.telegramId ? t.to : t.from)))];
  const people = new Map((await c.users.find({ telegramId: { $in: ids } }).project({ telegramId: 1, username: 1, firstName: 1, lastName: 1 }).toArray()).map((u) => [u.telegramId, u]));
  return list.map((t) => {
    const out = t.from === user.telegramId;
    return { out, name: displayName(people.get(out ? t.to : t.from)), amount: t.amount, fee: out ? t.fee : 0, at: new Date(t.createdAt).getTime() };
  });
}

// ======================================================= come-back gift
export const giftOf = (user) => (user.mfGift && new Date(user.mfGift.until).getTime() > Date.now() ? { points: user.mfGift.points, until: new Date(user.mfGift.until).getTime() } : null);

export async function claimGift({ c }, user) {
  const g = giftOf(user);
  if (!g) throw new ApiError('ماكو هدية هسه', 404);
  const r = await c.users.updateOne({ _id: user._id, 'mfGift.until': user.mfGift.until }, { $unset: { mfGift: '' } });
  if (!r.modifiedCount) throw new ApiError('استلمت الهدية من قبل', 409);
  await addPoints(c, user.telegramId, g.points, 'هدية رجوعك 🎁');
  return { ok: true, points: g.points };
}

// ======================================================= cron: reminders + come-back messages
// Up to ~35 messages a minute (Workers free plan: 50 outgoing requests per run).
export async function runOutreach({ env, c }) {
  const s = await getSettings(c);
  const hour = baghdadHour();
  const day = baghdadDay();
  const now = Date.now();
  let budget = Math.min(Number(env.OUTREACH_BATCH) || 35, 400);

  // 1) The daily reward is waiting and the streak breaks soon (evening, Baghdad).
  if (s.remind_enabled === '1' && hour >= 19 && hour <= 22) {
    const list = await c.users.find({
      dailyLastClaimAt: { $lte: new Date(now - DAY), $gt: new Date(now - 2 * DAY + 3600_000) },
      mfRemindDay: { $ne: day }, mfNoRemind: { $ne: true }, botBlocked: { $ne: true }, isBanned: { $ne: true },
    }).project({ telegramId: 1, dailyStreakDay: 1 }).limit(Math.ceil(budget * 0.6)).toArray();
    if (list.length) {
      await c.users.updateMany({ _id: { $in: list.map((u) => u._id) } }, { $set: { mfRemindDay: day } });
      await Promise.all(list.map((u) => sendMessage(env, c, u.telegramId,
        `⏰ <b>جائزتك اليومية تنتظرك!</b>\n\nأنت باليوم <b>${Number(u.dailyStreakDay) || 1}</b> من السلسلة 🔥 إذا ما تستلم قبل باچر ترجع السلسلة من الأول.`,
        { reply_markup: { inline_keyboard: [[{ text: '🎁 استلم هسه', callback_data: 'daily' }], [{ text: '🔕 لا تذكرني', callback_data: 'remind:off' }]] } }).catch(() => {})));
      budget -= list.length;
    }
  }

  // 2) Members who stopped coming get a small gift to come back (once a month at most).
  const days = Number(s.winback_days) || 0;
  const gift = round3(Number(s.winback_gift) || 0);
  if (days > 0 && gift > 0 && budget > 0 && hour >= 12 && hour <= 21) {
    const list = await c.users.find({
      lastSeenAt: { $lt: new Date(now - days * DAY), $gt: new Date(now - 90 * DAY) },
      captchaPassed: true, botBlocked: { $ne: true }, isBanned: { $ne: true },
      $or: [{ mfWinbackAt: null }, { mfWinbackAt: { $lt: new Date(now - 30 * DAY) } }],
    }).project({ telegramId: 1, firstName: 1 }).limit(budget).toArray();
    if (list.length) {
      await c.users.updateMany({ _id: { $in: list.map((u) => u._id) } }, { $set: { mfWinbackAt: new Date(), mfGift: { points: gift, until: new Date(now + 7 * DAY) } } });
      await Promise.all(list.map((u) => sendMessage(env, c, u.telegramId,
        `💛 <b>اشتقنالك ${escapeHtml(u.firstName || '')}!</b>\n\nخليتلك هدية <b>${fmt(gift)}</b> نقطة 🎁 ادخل استلمها قبل 7 أيام.\nوصارت عدنا أشياء جديدة: عجلة الحظ 🎡 وأكواد هدايا 🎟`,
        openButton(env, '🎁 استلم هديتك')).catch(() => {})));
    }
  }
}

// ======================================================= proofs channel
const mask = (v) => {
  const t = String(v || '').replace(/^@/, '');
  if (t.length <= 2) return t[0] ? t[0] + '*' : '***';
  return t[0] + '*'.repeat(Math.min(4, t.length - 2)) + t[t.length - 1];
};
const maskLink = (link) => String(link || '').replace(/^https?:\/\//, '').replace(/(t\.me\/)([A-Za-z0-9_]+)/, (_, a, b) => a + mask(b)).replace(/\/\d+$/, '/…').slice(0, 40);
const took = (a, b) => {
  const m = Math.max(1, Math.round((new Date(b) - new Date(a)) / 60000));
  return m < 60 ? `${m} دقيقة` : m < 1440 ? `${Math.round(m / 6) / 10} ساعة` : `${Math.round(m / 144) / 10} يوم`;
};

export function proofText(o, u) {
  const done = o.status === 'partial' ? o.quantity - (o.remains || 0) : o.quantity;
  return `✅ <b>طلب جديد اكتمل</b>\n\n📦 ${escapeHtml(o.serviceName)}\n🔢 الكمية: <b>${fmt(done)}</b>\n👤 الزبون: ${escapeHtml(mask(u ? (u.username || u.firstName) : ''))}\n🔗 ${escapeHtml(maskLink(o.link))}\n⏱ خلص خلال: ${took(o.createdAt, o.doneAt || o.updatedAt)}`;
}

/** Cron: posts up to 3 finished orders a minute, and a daily summary at night. */
export async function runProofs({ env, c }) {
  const s = await getSettings(c);
  const chat = String(s.proofs_channel || '').trim();
  if (!chat) {
    await c.orders.updateMany({ proof: 'pending' }, { $set: { proof: 'off' } });
    return;
  }
  const list = await c.orders.find({ proof: 'pending' }).sort({ updatedAt: 1 }).limit(3).toArray();
  const link = botLink(env, 'store');
  const kb = link ? { reply_markup: { inline_keyboard: [[{ text: '⚡ اطلب انت هم', url: link }]] } } : {};
  for (const o of list) {
    const r = await c.orders.updateOne({ _id: o._id, proof: 'pending' }, { $set: { proof: 'sent' } });
    if (!r.modifiedCount) continue;
    const u = await c.users.findOne({ telegramId: o.telegramId }, { projection: { username: 1, firstName: 1 } });
    const res = await tg(env, 'sendMessage', { chat_id: chat, text: proofText(o, u), parse_mode: 'HTML', disable_web_page_preview: true, ...kb });
    if (!res.ok) await c.orders.updateOne({ _id: o._id }, { $set: { proof: 'failed' } });
  }
  // Night summary (23:00 Baghdad), once a day.
  const day = baghdadDay();
  if (baghdadHour() === 23 && s.proofs_day !== day) {
    await setSettings(c, { proofs_day: day });
    const agg = await c.orders.aggregate([
      { $match: { day, status: { $in: ['completed', 'partial'] } } },
      { $group: { _id: null, n: { $sum: 1 }, q: { $sum: { $subtract: ['$quantity', { $ifNull: ['$remains', 0] }] } } } },
    ]).toArray();
    if (agg[0] && agg[0].n) {
      await tg(env, 'sendMessage', { chat_id: chat, parse_mode: 'HTML', ...kb,
        text: `📊 <b>حصيلة اليوم</b>\n\n✅ ${fmt(agg[0].n)} طلب اكتمل\n🚀 ${fmt(agg[0].q)} (أعضاء/مشاهدات/تفاعلات) انرشقت\n\nكلها بالنقاط المجانية من البوت 💛` });
    }
  }
}

export async function testProof({ env, c }) {
  const s = await getSettings(c);
  const chat = String(s.proofs_channel || '').trim();
  if (!chat) throw new ApiError('اكتب يوزر أو آيدي قناة الإثباتات أولاً', 422);
  const link = botLink(env, 'store');
  const res = await tg(env, 'sendMessage', { chat_id: chat, parse_mode: 'HTML', disable_web_page_preview: true,
    text: `🧪 <b>تجربة قناة الإثباتات</b>\nإذا شايف هاي الرسالة فكلشي تمام ✅\nمن هسه كل طلب رشق يكمل ينشر هنا تلقائياً.`,
    ...(link ? { reply_markup: { inline_keyboard: [[{ text: '⚡ اطلب انت هم', url: link }]] } } : {}) });
  if (!res.ok) throw new ApiError('ما كدرت أنشر: ضيف البوت أدمن بالقناة (صلاحية النشر). ' + (res.description || ''), 422);
  return { ok: true };
}

// ======================================================= admin audit log
const SECRET = /token|key|password|secret/i;
export async function audit(c, admin, action, body) {
  const detail = {};
  for (const [k, v] of Object.entries(body || {})) {
    if (SECRET.test(k)) continue;
    detail[k] = typeof v === 'string' ? v.slice(0, 200) : v && typeof v === 'object' ? JSON.stringify(v).slice(0, 300) : v;
  }
  await c.audit.insertOne({ by: admin.telegramId, byName: displayName(admin), action, detail, createdAt: new Date() }).catch(() => {});
}

export async function auditList(c, body) {
  const q = {};
  if (body.by) q.by = Number(body.by);
  const list = await c.audit.find(q).sort({ createdAt: -1 }).limit(Math.min(200, Number(body.limit) || 80)).toArray();
  return { items: list.map((a) => ({ by: a.by, name: a.byName, action: a.action, detail: a.detail, at: new Date(a.createdAt).getTime() })) };
}

// ======================================================= daily backup (one collection per minute)
const BACKUP = ['users', 'referrals', 'tasks', 'usertasks', 'forced', 'admins', 'settings', 'services', 'orders', 'payments', 'campaigns', 'joins', 'coupons', 'couponUses', 'transfers', 'tickets', 'updates', 'lbweeks', 'ledger'];

async function gzip(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function sendDocument(env, chatId, name, bytes, caption, type = 'application/gzip') {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('caption', caption);
  form.append('parse_mode', 'HTML');
  form.append('document', new Blob([bytes], { type }), name);
  const base = env.TG_API_BASE || 'https://api.telegram.org';
  try {
    const r = await fetch(`${base}/bot${env.BOT_TOKEN}/sendDocument`, { method: 'POST', body: form });
    return await r.json();
  } catch (e) {
    return { ok: false, description: String(e) };
  }
}

/** Dumps one collection as gzip Extended JSON (mongoimport --jsonArray reads it back). */
export async function backupOne(env, c, key, chat) {
  const col = c[key];
  const name = col.collectionName;
  // The points history can be huge: keep the last 30 days of it.
  const q = key === 'ledger' ? { createdAt: { $gte: new Date(Date.now() - 30 * DAY) } } : {};
  const docs = await col.find(q).toArray();
  const bytes = await gzip(BSON.EJSON.stringify(docs, { relaxed: false }));
  const day = baghdadDay();
  return sendDocument(env, chat, `${day}_${name}.json.gz`, bytes,
    `💾 نسخة احتياطية ${day}\n<code>${name}</code> · ${fmt(docs.length)} سجل${key === 'ledger' ? ' (آخر 30 يوم)' : ''}`);
}

export async function runBackup({ env, c }, { force = false } = {}) {
  const s = await getSettings(c);
  const chat = String(s.backup_chat || env.OWNER_ID || '').trim();
  if (!chat) return null;
  const day = baghdadDay();
  let step = Number(s.backup_step) || 0;
  if (force) step = 0;
  else if (s.backup_day !== day) {
    if (baghdadHour() !== 4) return null; // starts at 4 am Baghdad
    step = 0;
  } else if (step >= BACKUP.length) return null;
  if (step === 0) await setSettings(c, { backup_day: day });
  const key = BACKUP[step];
  await setSettings(c, { backup_step: String(step + 1) });
  const res = await backupOne(env, c, key, chat);
  if (!res.ok) console.error('backup', key, res.description);
  return { key, ok: !!res.ok };
}
