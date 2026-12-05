// Rules shared by the bot and the Mini App: invites, forced subscription, captcha, leave events.
import { addPoints, displayName, getSettings, now, pointsOps, round3 } from './db.js';
import { checkMember, escapeHtml, sendMessage } from './tg.js';

export function parseRefToken(startParam) {
  const m = String(startParam || '').match(/^ref_([A-Za-z0-9_-]{4,40})$/);
  return m ? m[1] : null;
}

export function refLink(env, user) {
  const bot = (env.BOT_USERNAME || '').replace(/^@/, '');
  const payload = `ref_${user.ref_token}`;
  if (!bot) return null;
  return env.APP_SHORT_NAME
    ? `https://t.me/${bot}/${env.APP_SHORT_NAME}?startapp=${payload}`
    : `https://t.me/${bot}?start=${payload}`;
}

/** Only brand-new users can be invited, and only once. */
export async function registerReferral(db, invitee, token, isNew) {
  if (!isNew || !token) return 'skip';
  const referrer = await db.prepare('SELECT id FROM users WHERE ref_token = ?').bind(token).first();
  if (!referrer || referrer.id === invitee.id) return 'skip';
  const res = await db.prepare('INSERT INTO referrals(invitee, referrer, created_at) VALUES(?, ?, ?) ON CONFLICT(invitee) DO NOTHING')
    .bind(invitee.id, referrer.id, now()).run();
  if (res.meta.changes) await db.prepare('UPDATE users SET referred_by = ? WHERE id = ?').bind(referrer.id, invitee.id).run();
  return res.meta.changes ? 'registered' : 'skip';
}

/** Called once the invitee passed the captcha and joined the forced chats. */
export async function qualifyReferral(env, invitee) {
  const db = env.DB;
  const ref = await db.prepare("SELECT * FROM referrals WHERE invitee = ? AND status = 'pending'").bind(invitee.id).first();
  if (!ref) return;
  const upd = await db.prepare("UPDATE referrals SET status = 'qualified', qualified_at = ? WHERE invitee = ? AND status = 'pending'")
    .bind(now(), invitee.id).run();
  if (!upd.meta.changes || !ref.rewardable) return;
  const s = await getSettings(db);
  const reward = round3(Number(s.referral_reward) || 0);
  if (reward > 0) {
    await db.batch([
      ...pointsOps(db, ref.referrer, reward, `دعوة ${displayName(invitee)}`),
      db.prepare('UPDATE referrals SET rewarded = ? WHERE invitee = ?').bind(reward, invitee.id),
    ]);
  }
  await sendMessage(env, ref.referrer,
    `🎉 صديقك <b>${escapeHtml(displayName(invitee))}</b> دخل عن طريق رابطك!` + (reward > 0 ? `\n➕ انضافت لك <b>${reward}</b> نقطة.` : ''));
}

/** Invitee blocked the bot: the invite stops counting and its reward is taken back. */
export async function revokeReferral(env, inviteeId) {
  const db = env.DB;
  const ref = await db.prepare("SELECT * FROM referrals WHERE invitee = ? AND status IN ('pending','qualified')").bind(inviteeId).first();
  if (!ref) return;
  const ops = [db.prepare("UPDATE referrals SET status = 'revoked' WHERE invitee = ?").bind(inviteeId)];
  if (ref.status === 'qualified' && ref.rewarded > 0) ops.push(...pointsOps(db, ref.referrer, -ref.rewarded, 'إلغاء دعوة (حظر البوت)', { floorZero: true }));
  await db.batch(ops);
  if (ref.status === 'qualified') {
    await sendMessage(env, ref.referrer, `⚠️ أحد المدعوين حظر البوت، فانحسبت دعوته${ref.rewarded > 0 ? ` وانخصمت ${ref.rewarded} نقطة` : ''}.`);
  }
}

/** Returns the forced chats the user hasn't joined (cached for 10 minutes when all is fine). */
export async function missingForcedChats(env, user, { force = false } = {}) {
  if (!force && user.forced_ok_at && now() - user.forced_ok_at < 10 * 60 * 1000) return [];
  const { results: chats } = await env.DB.prepare('SELECT * FROM forced_chats WHERE active = 1').all();
  const checks = await Promise.all(chats.map((c) => checkMember(env, c.chat_id, user.id)));
  // A chat we can't check (bot removed, etc.) never blocks users.
  const missing = chats.filter((c, i) => !checks[i].member && !checks[i].unavailable);
  if (!missing.length) await env.DB.prepare('UPDATE users SET forced_ok_at = ? WHERE id = ?').bind(now(), user.id).run();
  return missing.map((c) => ({ title: c.title || c.chat_id, url: c.url || (c.chat_id.startsWith('@') ? `https://t.me/${c.chat_id.slice(1)}` : null) }));
}

// ---- Captcha: pick the emoji that was named.
const CAPTCHA = [['🍎', 'التفاحة'], ['🚗', 'السيارة'], ['⚽', 'الكرة'], ['🐱', 'القطة'], ['🌙', 'القمر'], ['🔑', 'المفتاح'], ['🎁', 'الهدية'], ['🍌', 'الموزة']];
export async function newCaptcha(db, userId) {
  const pool = [...CAPTCHA].sort(() => Math.random() - 0.5).slice(0, 6);
  const answer = Math.floor(Math.random() * pool.length);
  await db.prepare('INSERT INTO captcha(user_id, answer, tries) VALUES(?, ?, 0) ON CONFLICT(user_id) DO UPDATE SET answer = excluded.answer')
    .bind(userId, answer).run();
  return { question: `اضغط على ${pool[answer][1]}`, options: pool.map((p) => p[0]) };
}

// ---- Someone left a channel: take back the points of the task that channel belongs to.
export async function onChatLeave(env, chat, userId) {
  const db = env.DB;
  // Re-check forced chats on the next app open.
  await db.prepare('UPDATE users SET forced_ok_at = 0 WHERE id = ?').bind(userId).run();
  const ids = [String(chat.id)];
  if (chat.username) ids.push('@' + chat.username.toLowerCase());
  const marks = ids.map(() => '?').join(',');
  const { results } = await db.prepare(
    `SELECT ut.task_id, ut.reward, t.title FROM user_tasks ut JOIN tasks t ON t.id = ut.task_id
     WHERE ut.user_id = ? AND ut.revoked = 0 AND LOWER(t.chat_id) IN (${marks})`
  ).bind(userId, ...ids).all();
  if (!results.length) return;
  const ops = [];
  let total = 0;
  for (const r of results) {
    ops.push(db.prepare('UPDATE user_tasks SET revoked = 1 WHERE user_id = ? AND task_id = ?').bind(userId, r.task_id));
    if (r.reward > 0) { ops.push(...pointsOps(db, userId, -r.reward, `مغادرة: ${r.title}`, { floorZero: true })); total += r.reward; }
  }
  await db.batch(ops);
  if (total > 0) await sendMessage(env, userId, `⚠️ غادرت <b>${escapeHtml(chat.title || '')}</b> فانخصمت <b>${round3(total)}</b> نقطة. ارجع اشترك وطالب بالمهمة من جديد.`);
}

export { addPoints };
