// Broadcasts: text, photo or any message copied as is (video, voice, album caption…), with link
// buttons, to a chosen group of members, now or at a set time. Sent a slice every minute by the cron.
import { ApiError } from './api.js';
import { appUrl as fixAppUrl, tg } from './tg.js';

const DAY = 24 * 3600 * 1000;
export const SEGMENTS = {
  all: 'كل الأعضاء',
  active: 'النشطين (آخر 7 أيام)',
  inactive: 'الغايبين (أكثر من 7 أيام)',
  new: 'الجدد (آخر 7 أيام)',
  vip: 'أعضاء VIP 👑',
  rich: 'عندهم 5 نقاط أو أكثر',
  buyers: 'اللي شحنوا بالنجوم',
};

export function segmentQuery(seg, now = Date.now()) {
  const base = { botBlocked: { $ne: true }, isBanned: { $ne: true } };
  switch (seg) {
    case 'active': return { ...base, lastSeenAt: { $gt: new Date(now - 7 * DAY) } };
    case 'inactive': return { ...base, lastSeenAt: { $lt: new Date(now - 7 * DAY) } };
    case 'new': return { ...base, createdAt: { $gt: new Date(now - 7 * DAY) } };
    case 'vip': return { ...base, vipUntil: { $gt: new Date(now) } };
    case 'rich': return { ...base, spinPoints: { $gte: 5 } };
    case 'buyers': return { ...base, mfPaid: true };
    default: return base;
  }
}

const LINK = /^(https?:\/\/\S+|tg:\/\/\S+)$/i;
/** One button: a link opens it, anything else is text that pops up when the button is pressed. */
function oneButton(text, value) {
  text = String(text || '').trim(); value = String(value || '').trim();
  if (!text || !value) throw new ApiError('كل زر يحتاج اسم ورابط أو محتوى', 422);
  if (text.length > 40) throw new ApiError(`اسم الزر طويل: "${text.slice(0, 20)}…" (أقصى شي 40 حرف)`, 422);
  if (/^@\w{4,}$/.test(value)) value = 'https://t.me/' + value.slice(1);
  if (/^t\.me\//i.test(value)) value = 'https://' + value;
  if (LINK.test(value)) return { text, url: value };
  if (value.length > 190) throw new ApiError(`محتوى زر «${text}» طويل (أقصى شي 190 حرف)`, 422);
  return { text, popup: value };
}

/**
 * Buttons from the Mini App ([{text, value, same}] — same = next to the one before) or from the chat
 * ("name - link or text" lines, two on a line with |) → inline keyboard rows.
 */
export function parseButtons(raw) {
  const rows = [];
  if (Array.isArray(raw)) {
    for (const b of raw.slice(0, 12)) {
      if (!b || (!String(b.text || '').trim() && !String(b.value || '').trim())) continue;
      const btn = oneButton(b.text, b.value);
      if (b.same && rows.length && rows[rows.length - 1].length < 3) rows[rows.length - 1].push(btn); else rows.push([btn]);
    }
    return rows;
  }
  for (const line of String(raw || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 8)) {
    const row = [];
    for (const part of line.split('|').slice(0, 3)) {
      const m = part.trim().match(/^(.{1,40}?)\s+[-–—]\s+(.+)$/s) || part.trim().match(/^(.{1,40}?)\s*[-–—]\s*(https?:\/\/\S+|tg:\/\/\S+)$/);
      if (!m) throw new ApiError(`زر غلط: "${part.trim()}". اكتبه بالشكل: اسم الزر - الرابط أو المحتوى`, 422);
      row.push(oneButton(m[1], m[2]));
    }
    rows.push(row);
  }
  return rows;
}

/** Text buttons get a callback that shows their text; saved once so the callback stays short. */
export async function prepButtons(c, rows) {
  const out = [];
  for (const row of rows || []) {
    const r2 = [];
    for (const b of row) {
      if (b.popup) {
        const r = await c.bcpops.insertOne({ text: b.popup, createdAt: new Date() });
        r2.push({ text: b.text, callback_data: 'bp:' + String(r.insertedId) });
      } else r2.push(b.callback_data ? b : { text: b.text, url: b.url });
    }
    out.push(r2);
  }
  return out;
}

export function markup(env, b) {
  const rows = [...(b.buttons || [])];
  const app = fixAppUrl(env, null);
  if (b.openBtn !== false && app) rows.push([{ text: '🚀 فتح البوت', web_app: { url: app } }]);
  return rows.length ? { reply_markup: { inline_keyboard: rows } } : {};
}

/** Sends one broadcast message to one chat (also used for the test send). */
export function sendOne(env, b, chatId) {
  if (b.forward) return tg(env, 'forwardMessage', { chat_id: chatId, from_chat_id: b.forward.chat, message_id: b.forward.id });
  const kb = markup(env, b);
  if (b.copy) return tg(env, 'copyMessage', { chat_id: chatId, from_chat_id: b.copy.chat, message_id: b.copy.id, ...kb });
  if (b.photo) return tg(env, 'sendPhoto', { chat_id: chatId, photo: b.photo, caption: b.text || '', parse_mode: 'HTML', ...kb });
  return tg(env, 'sendMessage', { chat_id: chatId, text: b.text, parse_mode: 'HTML', disable_web_page_preview: !b.preview, ...kb });
}

/** Saves a broadcast: starts at once, or waits for its time. */
export async function createBroadcast({ c }, b, by) {
  b = { ...b, buttons: await prepButtons(c, b.buttons) };
  const at = b.scheduleAt ? new Date(b.scheduleAt) : null;
  if (at && !(at.getTime() > Date.now() - 60_000)) throw new ApiError('الوقت لازم يكون بالمستقبل', 422);
  const scheduled = at && at.getTime() > Date.now() + 60_000;
  if (!scheduled && (await c.broadcasts.findOne({ status: 'running' }))) throw new ApiError('اكو إذاعة شغالة، انتظرها تخلص أو جدولها لوقت ثاني', 409);
  const seg = SEGMENTS[b.segment] ? b.segment : 'all';
  const total = await c.users.countDocuments(segmentQuery(seg));
  const doc = {
    text: b.text || '', photo: b.photo || null, copy: b.copy || null, forward: b.forward || null, buttons: b.buttons || [], openBtn: b.openBtn !== false, preview: !!b.preview,
    segment: seg, total, scheduleAt: scheduled ? at : null, cursor: 0, sent: 0, failed: 0,
    status: scheduled ? 'scheduled' : 'running', createdBy: by, createdAt: new Date(), startedAt: scheduled ? null : new Date(),
  };
  const r = await c.broadcasts.insertOne(doc);
  return { ok: true, id: String(r.insertedId), total, scheduled: !!scheduled, at: scheduled ? at.getTime() : null };
}

/** Every minute: start a scheduled broadcast whose time came, then send the next slice. */
export async function runBroadcast({ env, c }) {
  let b = await c.broadcasts.findOne({ status: 'running' });
  if (!b) {
    const due = await c.broadcasts.findOne({ status: 'scheduled', scheduleAt: { $lte: new Date() } }, { sort: { scheduleAt: 1 } });
    if (!due) return;
    await c.broadcasts.updateOne({ _id: due._id, status: 'scheduled' }, { $set: { status: 'running', startedAt: new Date(), total: await c.users.countDocuments(segmentQuery(due.segment)) } });
    b = await c.broadcasts.findOne({ _id: due._id });
    if (b.createdBy) await tg(env, 'sendMessage', { chat_id: b.createdBy, text: `📣 بدت الإذاعة المجدولة (${b.total} عضو).` });
  }
  // Free plan: ~50 outgoing requests per run, so 40 messages a minute. Raise BROADCAST_BATCH on a paid plan.
  const batch = Math.min(Number(env.BROADCAST_BATCH) || 40, 900);
  const users = await c.users.find({ ...segmentQuery(b.segment), telegramId: { $gt: b.cursor } })
    .sort({ telegramId: 1 }).limit(batch).project({ telegramId: 1 }).toArray();
  if (!users.length) {
    await c.broadcasts.updateOne({ _id: b._id }, { $set: { status: 'done', doneAt: new Date() } });
    if (b.createdBy) await tg(env, 'sendMessage', { chat_id: b.createdBy, text: `✅ خلصت الإذاعة: وصلت لـ ${b.sent} عضو، وفشلت ${b.failed}.` });
    return;
  }
  const sent = await Promise.all(users.map((u) => sendOne(env, b, u.telegramId)));
  const blocked = users.filter((u, i) => !sent[i].ok && sent[i].error_code === 403).map((u) => u.telegramId);
  const ok = sent.filter((r) => r.ok).length;
  await c.broadcasts.updateOne({ _id: b._id }, { $set: { cursor: users[users.length - 1].telegramId }, $inc: { sent: ok, failed: users.length - ok } });
  if (blocked.length) await c.users.updateMany({ telegramId: { $in: blocked } }, { $set: { botBlocked: true } });
}

export const broadcastView = (b) => ({
  id: String(b._id), status: b.status, sent: b.sent, failed: b.failed, total: b.total || null, segment: b.segment || 'all',
  kind: b.forward ? 'forward' : b.copy ? 'copy' : b.photo ? 'photo' : 'text', text: String(b.text || '').slice(0, 80),
  scheduleAt: b.scheduleAt ? new Date(b.scheduleAt).getTime() : null, at: new Date(b.createdAt).getTime(),
});
