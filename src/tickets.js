// Support tickets inside the bot: the member writes (text, photo, voice, anything), every admin gets
// it with "reply" and "close" buttons, the reply goes back to the member, and they rate the help.
import { displayName, isVip, oid } from './db.js';
import { ApiError } from './api.js';
import { escapeHtml, sendMessage, tg } from './tg.js';
import { staffIds, who } from './notify.js';

const preview = (m) => (m.text || m.caption || (m.photo ? '🖼 صورة' : m.voice ? '🎤 بصمة' : m.video ? '🎬 فيديو' : m.document ? '📎 ملف' : m.sticker ? '🙂 ملصق' : '…')).slice(0, 500);

async function nextNo(c) {
  const r = await c.settings.findOneAndUpdate({ _id: 'ticket_seq' }, { $inc: { n: 1 } }, { upsert: true, returnDocument: 'after' });
  const doc = r && r.value !== undefined ? r.value : r;
  return (doc && doc.n) || 1;
}

const view = (k) => ({
  id: String(k._id), no: k.no, status: k.status, rating: k.rating || null, vip: !!k.vip, at: new Date(k.createdAt).getTime(), updatedAt: new Date(k.updatedAt).getTime(),
  messages: (k.messages || []).slice(-30).map((m) => ({ from: m.from, text: m.text, at: new Date(m.at).getTime() })),
});

export async function myTickets(c, user) {
  const list = await c.tickets.find({ telegramId: user.telegramId }).sort({ updatedAt: -1 }).limit(10).toArray();
  return list.map(view);
}

const staffKb = (k) => ({ inline_keyboard: [[{ text: `↩️ رد #${k.no}`, callback_data: `tk:r:${k._id}`, style: 'primary' }, { text: '✅ إغلاق', callback_data: `tk:c:${k._id}`, style: 'success' }]] });
const userKb = (k) => ({ inline_keyboard: [[{ text: '↩️ رد', callback_data: `tk:u:${k._id}`, style: 'primary' }, { text: '✅ انحلت', callback_data: `tk:c:${k._id}`, style: 'success' }]] });

/**
 * A member's message to support. From the chat `msg` is the Telegram message (copied as is to the
 * admins); from the Mini App only `text`. Adds to the open ticket, or opens a new one.
 */
export async function openTicket({ env, c }, user, { text, msg, ticketId } = {}) {
  const body = msg ? preview(msg) : String(text || '').trim().slice(0, 2000);
  if (!body) throw new ApiError('اكتب رسالتك', 422);
  const t = new Date();
  let k = ticketId ? await c.tickets.findOne({ _id: oid(ticketId), telegramId: user.telegramId }) : null;
  if (!k || k.status === 'closed') k = await c.tickets.findOne({ telegramId: user.telegramId, status: { $ne: 'closed' } });
  const isNew = !k;
  if (isNew) {
    // A little flood protection: at most 3 new tickets a day.
    const today = await c.tickets.countDocuments({ telegramId: user.telegramId, createdAt: { $gt: new Date(Date.now() - 24 * 3600_000) } });
    if (today >= 3) throw new ApiError('فتحت 3 تذاكر اليوم، انتظر رد الدعم 🙏', 429);
    const no = await nextNo(c);
    const doc = { no, telegramId: user.telegramId, status: 'open', vip: isVip(user), messages: [{ from: 'user', text: body, at: t }], createdAt: t, updatedAt: t };
    const r = await c.tickets.insertOne(doc);
    k = { ...doc, _id: r.insertedId };
  } else {
    await c.tickets.updateOne({ _id: k._id }, { $push: { messages: { $each: [{ from: 'user', text: body, at: t }], $slice: -100 } }, $set: { status: 'open', vip: isVip(user), updatedAt: t } });
  }
  const head = `${isVip(user) ? '👑 <b>VIP · أولوية</b>\n' : ''}${isNew ? '🆕' : '💬'} <b>تذكرة #${k.no}</b>${isNew ? ' جديدة' : ''}\n👤 ${who(user)}`;
  for (const id of await staffIds(env, c)) {
    if (msg) {
      await tg(env, 'sendMessage', { chat_id: id, text: head, parse_mode: 'HTML' });
      await tg(env, 'copyMessage', { chat_id: id, from_chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: staffKb(k) });
    } else {
      await tg(env, 'sendMessage', { chat_id: id, text: `${head}\n\n${escapeHtml(body)}`, parse_mode: 'HTML', reply_markup: staffKb(k) });
    }
  }
  return { ok: true, id: String(k._id), no: k.no, isNew };
}

/** An admin's reply (chat message copied, or text from the Mini App). */
export async function replyTicket({ env, c }, admin, id, { text, msg } = {}) {
  const k = await c.tickets.findOne({ _id: oid(id) });
  if (!k) throw new ApiError('التذكرة غير موجودة', 404);
  const body = msg ? preview(msg) : String(text || '').trim().slice(0, 3000);
  if (!body) throw new ApiError('اكتب الرد', 422);
  const head = `📩 <b>رد الدعم</b> على تذكرتك #${k.no}`;
  let r;
  if (msg) {
    await tg(env, 'sendMessage', { chat_id: k.telegramId, text: head, parse_mode: 'HTML' });
    r = await tg(env, 'copyMessage', { chat_id: k.telegramId, from_chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: userKb(k) });
  } else {
    r = await sendMessage(env, c, k.telegramId, `${head}\n\n${escapeHtml(body)}`, { reply_markup: userKb(k) });
  }
  if (!r.ok) throw new ApiError(r.error_code === 403 ? 'العضو حاظر البوت، ما وصل الرد' : 'ما وصل الرد: ' + (r.description || ''), 422);
  await c.tickets.updateOne({ _id: k._id }, { $push: { messages: { $each: [{ from: 'staff', by: admin.id, byName: displayName(admin), text: body, at: new Date() }], $slice: -100 } }, $set: { status: 'answered', updatedAt: new Date() } });
  // Tell the other admins it's answered, so two people don't reply.
  for (const sid of await staffIds(env, c)) {
    if (sid !== admin.id) await tg(env, 'sendMessage', { chat_id: sid, text: `✅ تذكرة #${k.no} انرد عليها من ${escapeHtml(displayName(admin))}`, parse_mode: 'HTML' });
  }
  return { ok: true, no: k.no };
}

export async function closeTicket({ env, c }, id, { byStaff = false, userId = null } = {}) {
  const q = { _id: oid(id), status: { $ne: 'closed' } };
  if (userId) q.telegramId = userId;
  const k = await c.tickets.findOneAndUpdate(q, { $set: { status: 'closed', closedAt: new Date(), updatedAt: new Date() } }, { returnDocument: 'after' });
  const doc = k && k.value !== undefined ? k.value : k;
  if (!doc) return { ok: false };
  const stars = [1, 2, 3, 4, 5].map((n) => ({ text: '⭐'.repeat(n), callback_data: `tk:s:${doc._id}:${n}` }));
  await sendMessage(env, c, doc.telegramId, `✅ <b>انغلقت تذكرتك #${doc.no}</b>${byStaff ? ' من الدعم' : ''}.\n\nشلون كانت خدمة الدعم؟ قيّمنا 👇`, { reply_markup: { inline_keyboard: [stars.slice(0, 3), stars.slice(3)] } });
  return { ok: true, no: doc.no };
}

export async function rateTicket({ env, c }, user, id, n) {
  const rating = Math.max(1, Math.min(5, Math.floor(Number(n)) || 0));
  const r = await c.tickets.findOneAndUpdate({ _id: oid(id), telegramId: user.id ?? user.telegramId, rating: null }, { $set: { rating } }, { returnDocument: 'after' });
  const doc = r && r.value !== undefined ? r.value : r;
  if (!doc) return { ok: false };
  const ids = await staffIds(env, c);
  await Promise.all(ids.map((sid) => tg(env, 'sendMessage', { chat_id: sid, text: `${'⭐'.repeat(rating)} تقييم تذكرة #${doc.no}` })));
  return { ok: true, rating };
}

// ---------- admin (Mini App)
export async function ticketsAdmin(x, path, body, admin) {
  const { c } = x;
  if (path === 'tickets/list') {
    const status = ['open', 'answered', 'closed'].includes(body.status) ? body.status : null;
    const list = await c.tickets.find(status ? { status } : { status: { $ne: 'closed' } }).sort({ vip: -1, updatedAt: -1 }).limit(40).toArray();
    const people = new Map((await c.users.find({ telegramId: { $in: list.map((k) => k.telegramId) } }).project({ telegramId: 1, username: 1, firstName: 1, lastName: 1 }).toArray()).map((u) => [u.telegramId, u]));
    const [open, rated] = await Promise.all([
      c.tickets.countDocuments({ status: 'open' }),
      c.tickets.aggregate([{ $match: { rating: { $gt: 0 } } }, { $group: { _id: null, avg: { $avg: '$rating' }, n: { $sum: 1 } } }]).toArray(),
    ]);
    return { open, rating: rated[0] ? { avg: Math.round(rated[0].avg * 10) / 10, n: rated[0].n } : null, tickets: list.map((k) => ({ ...view(k), user: displayName(people.get(k.telegramId)), userId: k.telegramId })) };
  }
  if (path === 'tickets/reply') return replyTicket(x, admin, body.id, { text: body.text });
  if (path === 'tickets/close') return closeTicket(x, body.id, { byStaff: true });
  throw new ApiError(`أمر غير معروف (${path})`, 404, 'NOT_FOUND');
}
