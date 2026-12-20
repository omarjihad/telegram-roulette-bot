// Levels, the weekly leaderboard (with prizes) and the daily tasks bonus.
// Every number here comes from the settings, so the owner can change it from الإدارة.
import { addPoints, baghdadDay, displayName, round3 } from './db.js';
import { escapeHtml, sendMessage, userPhotoUrl } from './tg.js';
import { sendStaff } from './notify.js';

const H = 3600 * 1000;
const BAGHDAD = 3 * H;

// ---------- levels: based on all the points a member has earned (not spent)
/** "برونزي:0,فضي:50,ذهبي:200" → [{ name, min }] sorted by min. */
export function parseLevels(s) {
  const list = String(s.levels || '').split(',').map((p) => {
    const [name, min] = p.split(':');
    return { name: String(name || '').trim(), min: Number(min) };
  }).filter((l) => l.name && Number.isFinite(l.min) && l.min >= 0).sort((a, b) => a.min - b.min);
  return list.length ? list : [{ name: 'عضو', min: 0 }];
}

const LEVEL_ICONS = ['🥉', '🥈', '🥇', '💎', '👑', '🔥', '🚀'];

/** Points earned so far. Counted once from the history, then kept up to date by addPoints. */
export async function earnedPoints(c, user) {
  if (user.mfEarnedInit) return round3(user.mfEarned || 0);
  const [r] = await c.ledger.aggregate([
    { $match: { telegramId: user.telegramId } },
    { $group: {
      _id: null,
      plus: { $sum: { $cond: [{ $and: [{ $gt: ['$amount', 0] }, { $not: [{ $in: [{ $substrCP: [{ $ifNull: ['$reason', ''] }, 0, 5] }, ['استرج', 'تحويل']] }] }] }, '$amount', 0] } },
      // Spending (رشق / تمويل / تحويل) doesn't lower the level; taking points back (leaving a channel…) does.
      minus: { $sum: { $cond: [{ $and: [{ $lt: ['$amount', 0] }, { $not: [{ $in: [{ $substrCP: [{ $ifNull: ['$reason', ''] }, 0, 4] }, ['رشق:', 'تموي', 'تحوي', 'عمول']] }] }] }, '$amount', 0] } },
    } },
  ]).toArray();
  const earned = round3(Math.max(0, r ? r.plus + r.minus : 0));
  await c.users.updateOne({ _id: user._id }, { $set: { mfEarned: earned, mfEarnedInit: true } });
  return earned;
}

export function levelOf(s, earned) {
  const levels = parseLevels(s);
  let i = 0;
  while (i + 1 < levels.length && earned >= levels[i + 1].min) i++;
  const cur = levels[i], next = levels[i + 1] || null;
  const progress = next ? Math.max(0, Math.min(1, (earned - cur.min) / (next.min - cur.min))) : 1;
  return {
    name: cur.name, icon: LEVEL_ICONS[i] || '⭐', index: i, earned: round3(earned),
    next: next ? { name: next.name, icon: LEVEL_ICONS[i + 1] || '⭐', need: round3(next.min - earned) } : null,
    progress: Math.round(progress * 100) / 100,
  };
}

// ---------- daily bonus: finish N tasks / funded channels in one day → extra points
const dayStart = (t = Date.now()) => new Date(Date.parse(baghdadDay(t) + 'T00:00:00Z') - BAGHDAD);

export async function bonusState(c, user, s) {
  const need = Math.floor(Number(s.bonus_tasks) || 0);
  const reward = round3(Number(s.bonus_reward) || 0);
  if (!need || !reward) return null;
  const since = dayStart();
  const [a, b] = await Promise.all([
    c.usertasks.countDocuments({ telegramId: user.telegramId, claimedAt: { $gte: since }, isRevoked: { $ne: true } }),
    c.joins.countDocuments({ telegramId: user.telegramId, createdAt: { $gte: since }, revoked: false }),
  ]);
  return { need, reward, done: Math.min(a + b, need), got: user.mfBonusDay === baghdadDay() };
}

/** After a task or a funded channel: pays the bonus once a day when the count is reached. */
export async function checkBonus(c, user, s) {
  const st = await bonusState(c, user, s);
  if (!st || st.got || st.done < st.need) return st;
  const r = await c.users.updateOne({ _id: user._id, mfBonusDay: { $ne: baghdadDay() } }, { $set: { mfBonusDay: baghdadDay() } });
  if (!r.modifiedCount) return { ...st, got: true };
  await addPoints(c, user.telegramId, st.reward, `🎁 بونص ${st.need} مهام اليوم`);
  return { ...st, got: true, paid: st.reward };
}

// ---------- weekly leaderboard (the week starts Saturday 00:00 Baghdad time)
export const BOARDS = {
  refs: { title: 'الدعوات', icon: '👥', unit: 'دعوة' },
  tasks: { title: 'المهام', icon: '🎯', unit: 'مهمة' },
  spend: { title: 'الرشق', icon: '⚡', unit: 'نقطة' },
};

export function weekRange(t = Date.now()) {
  const local = new Date(t + BAGHDAD);
  const back = (local.getUTCDay() + 1) % 7; // days since Saturday
  const start = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - back) - BAGHDAD;
  return { start: new Date(start), end: new Date(start + 7 * 24 * H), key: baghdadDay(start) };
}

export function prizesOf(s, board) {
  return String(s[`lb_${board}_prizes`] || '').split(',').filter((x) => x.trim() !== '').map(Number).filter((n) => Number.isFinite(n) && n >= 0).slice(0, 10);
}

async function scores(c, board, start, end) {
  const range = { $gte: start, $lt: end };
  if (board === 'refs') {
    return c.referrals.aggregate([
      { $match: { status: 'qualified', qualifiedAt: range } },
      { $group: { _id: '$referrerTelegramId', n: { $sum: 1 } } },
    ]).toArray();
  }
  if (board === 'tasks') {
    const [a, b] = await Promise.all([
      c.usertasks.aggregate([{ $match: { claimedAt: range, isRevoked: { $ne: true } } }, { $group: { _id: '$telegramId', n: { $sum: 1 } } }]).toArray(),
      c.joins.aggregate([{ $match: { createdAt: range, revoked: false } }, { $group: { _id: '$telegramId', n: { $sum: 1 } } }]).toArray(),
    ]);
    const m = new Map();
    for (const r of [...a, ...b]) m.set(r._id, (m.get(r._id) || 0) + r.n);
    return [...m].map(([_id, n]) => ({ _id, n }));
  }
  return c.orders.aggregate([
    { $match: { createdAt: range, status: { $ne: 'failed' } } },
    { $group: { _id: '$telegramId', n: { $sum: { $subtract: ['$cost', { $ifNull: ['$refunded', 0] }] } } } },
  ]).toArray();
}

// One minute of caching keeps the page instant even with many members.
const cache = new Map();
async function ranking(c, board, week, { fresh = false } = {}) {
  const key = board + ':' + week.key;
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < 60_000) return hit.list;
  const list = (await scores(c, board, week.start, week.end))
    .filter((r) => r._id != null && r.n > 0)
    .map((r) => ({ id: r._id, n: round3(r.n) }))
    .sort((a, b) => b.n - a.n || a.id - b.id);
  cache.set(key, { at: Date.now(), list });
  return list;
}

export async function leaderboard(c, s, board, userId, env = {}) {
  if (!BOARDS[board]) board = 'refs';
  const week = weekRange();
  const list = await ranking(c, board, week);
  const top = list.slice(0, 10);
  const people = await c.users.find({ telegramId: { $in: top.map((t) => t.id) } }).project({ telegramId: 1, username: 1, firstName: 1, lastName: 1, photoUrl: 1 }).toArray();
  const byId = new Map(people.map((u) => [u.telegramId, u]));
  const mine = list.findIndex((r) => r.id === userId);
  const last = await c.lbweeks.findOne({ _id: `${board}:${weekRange(week.start.getTime() - H).key}` });
  return {
    board, boards: Object.entries(BOARDS).map(([k, v]) => ({ key: k, ...v })),
    enabled: s.lb_enabled === '1',
    endsAt: week.end.getTime(),
    prizes: prizesOf(s, board),
    top: await Promise.all(top.map(async (r, i) => {
      const u = byId.get(r.id);
      return {
        rank: i + 1, id: r.id, name: displayName(u), first: (u && (u.firstName || u.username)) || '؟', n: r.n, me: r.id === userId,
        username: (u && u.username) || null,
        photo: (u && u.photoUrl) || (env.BOT_TOKEN ? await userPhotoUrl(env, r.id) : null),
      };
    })),
    me: mine >= 0 ? { rank: mine + 1, n: list[mine].n } : { rank: null, n: 0 },
    lastWinners: last ? last.winners : [],
  };
}

// ---------- cron: pay last week's prizes once
let paidKey = null;
export async function payWeeklyPrizes(env, c, s) {
  if (s.lb_enabled !== '1') return;
  const prev = weekRange(weekRange().start.getTime() - H);
  if (paidKey === prev.key) return;
  // Prizes start with the first full week after the leaderboard was turned on, never for older weeks.
  const doc = await c.settings.findOne({ _id: 'main' }, { projection: { lb_since: 1 } });
  if (!doc || !doc.lb_since) {
    await c.settings.updateOne({ _id: 'main' }, { $set: { lb_since: weekRange().key } }, { upsert: true });
    paidKey = prev.key;
    return;
  }
  if (prev.key < doc.lb_since) { paidKey = prev.key; return; }
  for (const board of Object.keys(BOARDS)) {
    const prizes = prizesOf(s, board);
    const id = `${board}:${prev.key}`;
    try {
      await c.lbweeks.insertOne({ _id: id, board, week: prev.key, winners: [], createdAt: new Date() });
    } catch { continue; } // already paid
    if (!prizes.some((p) => p > 0)) continue;
    const list = await ranking(c, board, prev, { fresh: true });
    const winners = [];
    for (let i = 0; i < prizes.length && i < list.length; i++) {
      const p = round3(prizes[i]);
      if (!(p > 0)) continue;
      const r = list[i];
      const u = await c.users.findOne({ telegramId: r.id }, { projection: { telegramId: 1, username: 1, firstName: 1, lastName: 1 } });
      await addPoints(c, r.id, p, `🏆 المركز ${i + 1} بمتصدرين ${BOARDS[board].title}`);
      winners.push({ rank: i + 1, name: displayName(u), n: r.n, prize: p });
      await sendMessage(env, c, r.id, `🏆 <b>مبروك!</b>\nطلعت <b>المركز ${i + 1}</b> بمتصدرين ${BOARDS[board].title} هالأسبوع (${r.n} ${BOARDS[board].unit}).\n➕ انضافت لك <b>${p}</b> نقطة 🎉`);
    }
    await c.lbweeks.updateOne({ _id: id }, { $set: { winners } });
    if (winners.length) {
      await sendStaff(env, c, `🏆 انوزعت جوائز ${BOARDS[board].title}:\n` + winners.map((w) => `${w.rank}. ${escapeHtml(w.name)} · ${w.prize} نقطة`).join('\n'));
    }
  }
  paidKey = prev.key;
}
