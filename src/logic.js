// Rules shared by the bot and the Mini App: invites, forced subscription, captcha, leave events.
import { addPoints, displayName, getSettings, now, round3 } from './db.js';
import { checkMember, escapeHtml, sendMessage } from './tg.js';

export function parseRefToken(startParam) {
  const m = String(startParam || '').match(/^ref_([A-Za-z0-9_-]{4,40})$/);
  return m ? m[1] : null;
}

/** Same link format as the old bot, so links people already shared keep working. */
export function refLink(env, user) {
  const bot = String(env.BOT_USERNAME || '').replace(/^@/, '');
  if (!bot || !user.generalReferralToken) return null;
  const payload = `ref_${user.generalReferralToken}`;
  return env.APP_SHORT_NAME
    ? `https://t.me/${bot}/${env.APP_SHORT_NAME}?startapp=${payload}`
    : `https://t.me/${bot}?start=${payload}`;
}

/** Only brand-new users can be invited, and only once. */
export async function registerReferral(c, invitee, token, isNew) {
  if (!isNew || !token) return 'skip';
  const referrer = await c.users.findOne({ generalReferralToken: token });
  if (!referrer || referrer.telegramId === invitee.telegramId) return 'skip';
  if (await c.referrals.findOne({ inviteeTelegramId: invitee.telegramId })) return 'skip';
  const t = new Date();
  try {
    await c.referrals.insertOne({
      referrer: referrer._id, referrerTelegramId: referrer.telegramId,
      invitee: invitee._id, inviteeTelegramId: invitee.telegramId,
      status: 'pending', rewardGranted: false, source: 'mf', mfReward: 0,
      forcedSubOkAt: null, captchaOkAt: null, qualifiedAt: null, creditedTaskId: null, revokedReason: null, revokedAt: null,
      createdAt: t, updatedAt: t,
    });
  } catch { return 'skip'; } // unique invitee
  await c.users.updateOne({ _id: invitee._id }, { $set: { referredBy: referrer._id } });
  return 'registered';
}

/** Called once the invitee passed the captcha and joined the forced chats. */
export async function qualifyReferral(env, c, invitee) {
  const t = new Date();
  const ref = await c.referrals.findOneAndUpdate(
    { inviteeTelegramId: invitee.telegramId, status: 'pending' },
    { $set: { status: 'qualified', qualifiedAt: t, captchaOkAt: t, forcedSubOkAt: t, updatedAt: t } },
    { returnDocument: 'after' },
  );
  // Invites from the old bot keep counting but never pay a second time.
  if (!ref || ref.source !== 'mf') return;
  const s = await getSettings(c);
  const reward = round3(Number(s.referral_reward) || 0);
  if (reward > 0) {
    await c.referrals.updateOne({ _id: ref._id }, { $set: { rewardGranted: true, mfReward: reward } });
    await addPoints(c, ref.referrerTelegramId, reward, `دعوة ${displayName(invitee)}`);
  }
  await sendMessage(env, c, ref.referrerTelegramId,
    `🎉 صديقك <b>${escapeHtml(displayName(invitee))}</b> دخل عن طريق رابطك!` + (reward > 0 ? `\n➕ انضافت لك <b>${reward}</b> نقطة.` : ''));
}

/** Invitee blocked the bot: the invite stops counting and its reward is taken back. */
export async function revokeReferral(env, c, inviteeId) {
  const ref = await c.referrals.findOne({ inviteeTelegramId: inviteeId, status: { $in: ['pending', 'qualified'] } });
  if (!ref) return;
  await c.referrals.updateOne({ _id: ref._id }, { $set: { status: 'rejected', revokedReason: 'blocked_bot', revokedAt: new Date(), updatedAt: new Date() } });
  if (ref.status !== 'qualified') return;
  const back = round3(ref.mfReward || 0);
  if (back > 0) await addPoints(c, ref.referrerTelegramId, -back, 'إلغاء دعوة (حظر البوت)', { floorZero: true });
  await sendMessage(env, c, ref.referrerTelegramId, `⚠️ أحد المدعوين حظر البوت، فانلغت دعوته${back > 0 ? ` وانخصمت ${back} نقطة` : ''}.`);
}

export function chatUrl(chatId, inviteLink) {
  if (inviteLink) return inviteLink;
  return String(chatId || '').startsWith('@') ? `https://t.me/${String(chatId).slice(1)}` : null;
}

/** Forced chats the user hasn't joined (cached 10 minutes once everything is fine). */
export async function missingForcedChats(env, c, user, { force = false } = {}) {
  if (!force && user.mfForcedOkAt && now() - user.mfForcedOkAt < 10 * 60 * 1000) return [];
  const chats = await c.forced.find({ isActive: true }).toArray();
  const checks = await Promise.all(chats.map((ch) => checkMember(env, ch.chatId, user.telegramId)));
  // A chat we can't check (bot removed, etc.) never locks users out.
  const missing = chats.filter((ch, i) => !checks[i].member && !checks[i].unavailable);
  if (!missing.length) await c.users.updateOne({ _id: user._id }, { $set: { mfForcedOkAt: now(), forcedSubOk: true } });
  return missing.map((ch) => ({ title: ch.title || ch.chatId, url: chatUrl(ch.chatId, ch.inviteLink) }));
}

// ---- Captcha: tap the named emoji.
const CAPTCHA = [['🍎', 'التفاحة'], ['🚗', 'السيارة'], ['⚽', 'الكرة'], ['🐱', 'القطة'], ['🌙', 'القمر'], ['🔑', 'المفتاح'], ['🎁', 'الهدية'], ['🍌', 'الموزة']];
export async function newCaptcha(c, telegramId) {
  const pool = [...CAPTCHA].sort(() => Math.random() - 0.5).slice(0, 6);
  const answer = Math.floor(Math.random() * pool.length);
  await c.captcha.updateOne({ telegramId }, { $set: { answer, at: new Date() } }, { upsert: true });
  return { question: `اضغط على ${pool[answer][1]}`, options: pool.map((p) => p[0]) };
}

// ---- Someone left a channel: take back the points of the tasks for that channel.
export async function onChatLeave(env, c, chat, userId) {
  await c.users.updateOne({ telegramId: userId }, { $set: { mfForcedOkAt: 0 } });
  // Few tasks exist, so match in code (old tasks may store '@Name' in any letter case).
  const ids = new Set([String(chat.id)]);
  if (chat.username) ids.add('@' + chat.username.toLowerCase());
  const all = await c.tasks.find({ taskType: { $in: ['subscription', 'folder'] } }).toArray();
  const tasks = all.filter((t) => ids.has(String(t.chatId || '').toLowerCase()) || ids.has(String(t.verificationChatId || '').toLowerCase()));
  if (!tasks.length) return;
  const byId = new Map(tasks.map((t) => [String(t._id), t]));
  const claimed = await c.usertasks.find({ telegramId: userId, isRevoked: { $ne: true }, task: { $in: tasks.map((t) => t._id) } }).toArray();
  let total = 0;
  for (const ut of claimed) {
    const r = await c.usertasks.updateOne({ _id: ut._id, isRevoked: { $ne: true } }, { $set: { isRevoked: true, revokedAt: new Date() } });
    if (!r.modifiedCount) continue;
    const task = byId.get(String(ut.task));
    const reward = round3(ut.rewardPoints != null ? ut.rewardPoints : task ? task.rewardPoints : 0);
    if (reward > 0) { await addPoints(c, userId, -reward, `مغادرة: ${task ? task.title : ''}`, { floorZero: true }); total += reward; }
  }
  if (total > 0) await sendMessage(env, c, userId, `⚠️ غادرت <b>${escapeHtml(chat.title || '')}</b> فانخصمت <b>${round3(total)}</b> نقطة. ارجع اشترك وطالب بالمهمة من جديد.`);
}
