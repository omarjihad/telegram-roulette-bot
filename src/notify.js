// Messages to the owner and admins: new members, invites, rashq orders, funding, stars, and daily/weekly/monthly reports.
// Each kind can be turned off from admin (settings notify_*). Sends never slow the member down or fail their action.
import { baghdadDay, getSettings, round3, setSettings } from './db.js';
import { escapeHtml, sendMessage } from './tg.js';

const fmt = (n) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 3 });

/** "@user · Name · ID", linked to the profile. */
export function who(u) {
  if (!u) return '—';
  const id = u.telegramId ?? u.id;
  const name = [u.firstName ?? u.first_name, u.lastName ?? u.last_name].filter(Boolean).join(' ') || 'بدون اسم';
  const at = u.username ? ` (@${escapeHtml(u.username)})` : '';
  return `<a href="tg://user?id=${Number(id)}">${escapeHtml(name)}</a>${at} · <code>${Number(id)}</code>`;
}

/** The owner and every admin added from الإدارة ← المشرفين (each once). */
export async function staffIds(env, c) {
  const ids = new Set();
  if (Number(env.OWNER_ID)) ids.add(Number(env.OWNER_ID));
  const admins = await c.admins.find({}).project({ telegramId: 1 }).toArray().catch(() => []);
  for (const a of admins) if (Number(a.telegramId)) ids.add(Number(a.telegramId));
  return [...ids];
}

/** Sends the same message to the owner and all admins. */
export async function sendStaff(env, c, text, extra = {}) {
  const ids = await staffIds(env, c);
  await Promise.all(ids.map((id) => sendMessage(env, c, id, text, extra).catch(() => {})));
}

/** Sends to the owner and admins if that kind is on. kind: users | refs | orders | fund | stars | reports */
export async function notifyOwner(env, c, kind, text) {
  try {
    const s = await getSettings(c);
    if (s[`notify_${kind}`] === '0') return;
    await sendStaff(env, c, text);
  } catch (e) {
    console.error('notify', e);
  }
}

// ---------- statistics for a time range [from, to)
const sum = async (col, match, field) => {
  const r = await col.aggregate([{ $match: match }, { $group: { _id: null, n: { $sum: 1 }, s: { $sum: field } } }]).toArray();
  return r[0] ? { n: r[0].n, s: round3(r[0].s) } : { n: 0, s: 0 };
};

export async function periodStats(c, from, to) {
  const at = (f = 'createdAt') => ({ [f]: { $gte: from, $lt: to } });
  const [users, active, refs, tasks, joins, orders, failed, camps, stars, given, total, blocked] = await Promise.all([
    c.users.countDocuments(at()),
    c.users.countDocuments(at('lastSeenAt')),
    c.referrals.countDocuments({ status: 'qualified', ...at('qualifiedAt') }),
    c.usertasks.countDocuments({ ...at('claimedAt'), isRevoked: { $ne: true } }),
    c.joins.countDocuments({ ...at(), revoked: { $ne: true } }),
    sum(c.orders, { ...at(), status: { $ne: 'failed' } }, { $subtract: ['$cost', { $ifNull: ['$refunded', 0] }] }),
    c.orders.countDocuments({ ...at(), status: 'failed' }),
    sum(c.campaigns, at(), { $subtract: ['$cost', { $ifNull: ['$refunded', 0] }] }),
    sum(c.payments, { ...at(), refunded: { $ne: true } }, '$stars'),
    // Points members earned (tasks, invites, daily, prizes…): not refunds, not stars top-ups.
    sum(c.ledger, { ...at(), amount: { $gt: 0 }, reason: { $not: /^(استرجاع|شحن)/ } }, '$amount'),
    c.users.estimatedDocumentCount(),
    c.users.countDocuments({ botBlocked: true }),
  ]);
  return { users, active, refs, tasks, joins, orders: orders.n, ordersPoints: orders.s, failed, camps: camps.n, campsPoints: camps.s, starsCount: stars.n, stars: stars.s, given: given.s, total, blocked };
}

export function statsText(title, st) {
  return [
    `📊 <b>${title}</b>`,
    '',
    `👤 أعضاء جدد: <b>${fmt(st.users)}</b>`,
    `🟢 دخلوا البوت: <b>${fmt(st.active)}</b>`,
    `👥 إحالات محسوبة: <b>${fmt(st.refs)}</b>`,
    `🎯 مهام انسوت: <b>${fmt(st.tasks)}</b>`,
    `📈 اشتراكات بالقنوات الممولة: <b>${fmt(st.joins)}</b>`,
    '',
    `⚡ طلبات رشق: <b>${fmt(st.orders)}</b> · ${fmt(st.ordersPoints)} نقطة${st.failed ? ` · ❌ فشل ${fmt(st.failed)}` : ''}`,
    `📢 تمويلات جديدة: <b>${fmt(st.camps)}</b> · ${fmt(st.campsPoints)} نقطة`,
    `⭐ شحن نجوم: <b>${fmt(st.stars)}</b> نجمة (${fmt(st.starsCount)} عملية)`,
    `🎁 نقاط ربحها الأعضاء: <b>${fmt(st.given)}</b>`,
    '',
    `👥 كل الأعضاء: <b>${fmt(st.total)}</b> · 🚫 حاظرين البوت: ${fmt(st.blocked)}`,
  ].join('\n');
}

// ---------- periods in Baghdad time (UTC+3)
const OFF = 3 * 3600 * 1000;
const DAY = 24 * 3600 * 1000;
/** Start of the Baghdad day that contains t, as a Date. */
export const dayStart = (t = Date.now()) => new Date(Math.floor((t + OFF) / DAY) * DAY - OFF);
/** Saturday 00:00 Baghdad of the week that contains t (same week as the leaderboard). */
export const weekStart = (t = Date.now()) => {
  const d = dayStart(t);
  const wd = new Date(d.getTime() + OFF).getUTCDay(); // 6 = Saturday
  return new Date(d.getTime() - ((wd + 1) % 7) * DAY);
};
export const monthStart = (t = Date.now()) => {
  const b = new Date(t + OFF);
  return new Date(Date.UTC(b.getUTCFullYear(), b.getUTCMonth(), 1) - OFF);
};

/** Named ranges used by admin and the chat: today, yesterday, week, lastweek, month, lastmonth. */
export function range(name, t = Date.now()) {
  const today = dayStart(t), wk = weekStart(t), mo = monthStart(t);
  switch (name) {
    case 'yesterday': return { from: new Date(today - DAY), to: today, title: 'إحصائيات أمس' };
    case 'week': return { from: wk, to: new Date(t), title: 'إحصائيات هذا الأسبوع' };
    case 'lastweek': return { from: new Date(wk - 7 * DAY), to: wk, title: 'إحصائيات الأسبوع الماضي' };
    case 'month': return { from: mo, to: new Date(t), title: 'إحصائيات هذا الشهر' };
    case 'lastmonth': return { from: monthStart(mo.getTime() - 1), to: mo, title: 'إحصائيات الشهر الماضي' };
    default: return { from: today, to: new Date(t), title: 'إحصائيات اليوم' };
  }
}

/**
 * Cron: after midnight Baghdad, sends yesterday's report; on Saturday also last week's;
 * on the 1st also last month's. Runs once per day (setting report_day).
 */
export async function sendReports(env, c) {
  const day = baghdadDay();
  const s = await getSettings(c);
  if (s.report_day === day) return;
  // The first run only marks the day, so a new deploy doesn't send a report at a random hour.
  await setSettings(c, { report_day: day });
  if (!s.report_day || s.notify_reports === '0') return;
  const t = Date.now();
  const list = ['yesterday'];
  if (weekStart(t).getTime() === dayStart(t).getTime()) list.push('lastweek');
  if (monthStart(t).getTime() === dayStart(t).getTime()) list.push('lastmonth');
  for (const name of list) {
    const r = range(name, t);
    const st = await periodStats(c, r.from, r.to);
    const label = name === 'yesterday' ? `${r.title} (${baghdadDay(r.from.getTime())})` : r.title;
    await sendStaff(env, c, statsText(label, st));
  }
}

// ---------- event messages
export function newUserText(user, referrer, total) {
  return `🆕 <b>عضو جديد دخل البوت</b> <i>(إشعار للإدارة)</i>\n\n👤 ${who(user)}` +
    (referrer ? `\n\n👥 <b>دخل من رابط:</b> ${who(referrer)}\n<i>الدعوة تنحسب لهذا العضو مو إلك، بعد ما يكمل المدعو الاشتراك الإجباري.</i>` : '\n\n🔗 دخل بدون رابط دعوة.') +
    (total ? `\n\n📊 عدد الأعضاء: <b>${fmt(total)}</b>` : '');
}
