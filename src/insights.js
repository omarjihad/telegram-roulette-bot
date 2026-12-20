// Numbers for the admin charts (per day) and the members export (CSV file sent in the chat).
import { displayName, round3 } from './db.js';
import { ApiError } from './api.js';
import { sendDocument } from './extras.js';
import { dayStart } from './notify.js';

const DAY = 24 * 3600 * 1000;
const OFF = 3 * 3600 * 1000; // Baghdad
const dayKey = (field) => ({ $dateToString: { format: '%Y-%m-%d', date: { $add: [`$${field}`, OFF] } } });

async function perDay(col, field, from, match = {}, sum = null) {
  const rows = await col.aggregate([
    { $match: { ...match, [field]: { $gte: from } } },
    { $group: { _id: dayKey(field), n: { $sum: sum ? `$${sum}` : 1 } } },
  ]).toArray();
  return new Map(rows.map((r) => [r._id, r.n]));
}

/** One value per day for the last `days` days (Baghdad dates). */
export async function statsSeries(c, days) {
  const from = new Date(dayStart().getTime() - (days - 1) * DAY);
  const keys = Array.from({ length: days }, (_, i) => new Date(from.getTime() + i * DAY + OFF).toISOString().slice(0, 10));
  const [users, refs, orders, stars, tasks, joins] = await Promise.all([
    perDay(c.users, 'createdAt', from),
    perDay(c.referrals, 'qualifiedAt', from, { status: 'qualified' }),
    perDay(c.orders, 'createdAt', from, { status: { $ne: 'failed' } }),
    perDay(c.payments, 'createdAt', from, { refunded: { $ne: true } }, 'stars'),
    perDay(c.usertasks, 'claimedAt', from),
    perDay(c.joins, 'createdAt', from),
  ]);
  const pick = (m) => keys.map((k) => round3(m.get(k) || 0));
  return { days: keys, series: { users: pick(users), refs: pick(refs), orders: pick(orders), stars: pick(stars), tasks: pick(tasks), joins: pick(joins) } };
}

const csvCell = (v) => {
  const t = v == null ? '' : String(v);
  return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const iso = (d) => (d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') : '');

/** Members as a CSV file (opens in Excel / Google Sheets), sent to the admin's chat. */
export async function exportUsers({ env, c }, adminId, seg, query) {
  const list = await c.users.find(query).project({
    telegramId: 1, username: 1, firstName: 1, lastName: 1, spinPoints: 1, mfEarned: 1, createdAt: 1, lastSeenAt: 1, vipUntil: 1, isBanned: 1, botBlocked: 1, mfPaid: 1,
  }).sort({ createdAt: 1 }).limit(300000).toArray();
  if (!list.length) throw new ApiError('ماكو أعضاء بهالفئة', 404);
  const head = ['id', 'username', 'name', 'points', 'earned', 'joined', 'last_seen', 'vip_until', 'paid_stars', 'banned', 'blocked_bot'];
  const lines = [head.join(',')];
  for (const u of list) {
    lines.push([u.telegramId, u.username ? '@' + u.username : '', displayName({ firstName: u.firstName, lastName: u.lastName }), round3(u.spinPoints), round3(u.mfEarned),
      iso(u.createdAt), iso(u.lastSeenAt), u.vipUntil && new Date(u.vipUntil) > new Date() ? iso(u.vipUntil) : '', u.mfPaid ? 1 : 0, u.isBanned ? 1 : 0, u.botBlocked ? 1 : 0].map(csvCell).join(','));
  }
  // The BOM makes Excel read Arabic names correctly.
  const bytes = new TextEncoder().encode('\uFEFF' + lines.join('\n'));
  const name = `members_${seg}_${new Date(Date.now() + OFF).toISOString().slice(0, 10)}.csv`;
  const r = await sendDocument(env, adminId, name, bytes, `📤 تصدير الأعضاء · ${list.length.toLocaleString('en-US')} عضو`, 'text/csv');
  if (!r.ok) throw new ApiError('ما كدرت أرسل الملف: ' + (r.description || ''), 502);
  return { ok: true, count: list.length, text: `📤 وصلك الملف بالخاص (${list.length} عضو)` };
}
