// Mini App API for members. Every call is signed with Telegram initData.
import { addPoints, baghdadDay, displayName, getSettings, isAdmin, ms, now, oid, round3, upsertUser } from './db.js';
import { chatUrl, missingForcedChats, newCaptcha, parseRefToken, qualifyReferral, refLink, registerReferral } from './logic.js';
import { checkMember } from './tg.js';
import { handleStore } from './store.js';
import { createStarsInvoice } from './stars.js';
import { handleFund, openCampaigns } from './fund.js';

const DAY = 24 * 3600 * 1000;
export const TASK_TYPES = ['subscription', 'folder', 'link'];

export class ApiError extends Error {
  constructor(message, status = 400, code = 'ERROR') { super(message); this.status = status; this.code = code; }
}

function dailyState(user, s) {
  const rewards = String(s.daily_rewards).split(',').map(Number).filter((n) => Number.isFinite(n) && n >= 0);
  const last = ms(user.dailyLastClaimAt);
  const elapsed = now() - last;
  const canClaim = !last || elapsed >= DAY;
  const broken = last && elapsed >= 2 * DAY; // missed a day → streak restarts
  const cur = Number(user.dailyStreakDay) || 0;
  const nextDay = broken || !cur ? 1 : (cur % rewards.length) + 1;
  return { rewards, day: canClaim ? nextDay : Math.min(cur, rewards.length) || 1, canClaim, nextAt: canClaim ? null : last + DAY };
}

function adsState(user, s) {
  const used = user.mfAdDay === baghdadDay() ? Number(user.mfAdCount) || 0 : 0;
  const limit = Number(s.ad_daily_limit) || 0;
  return { blockId: s.adsgram_block_id || null, reward: Number(s.ad_reward) || 0, left: Math.max(0, limit - used), limit };
}

export function taskView(t) {
  const url = t.taskType === 'folder' ? t.folderLink : t.taskType === 'link' ? t.url : chatUrl(t.chatId, t.inviteLink);
  return { id: String(t._id), type: t.taskType === 'subscription' ? 'channel' : t.taskType, title: t.title, url: url || null, reward: round3(t.rewardPoints) };
}

/** Runs the gates; gate is null when the user may use the app. */
async function enter(x, auth, s) {
  const { env, c } = x;
  const { user, isNew } = await upsertUser(c, auth.user);
  if (isNew) await registerReferral(c, user, parseRefToken(auth.startParam), true);
  const admin = await isAdmin(env, c, user.telegramId);
  if (user.isBanned) return { user, admin, gate: { type: 'banned', reason: user.banReason || null } };
  if (s.maintenance === '1' && !admin) return { user, admin, gate: { type: 'maintenance' } };
  if (!user.captchaPassed) return { user, admin, gate: { type: 'captcha', captcha: await newCaptcha(c, user.telegramId) } };
  const missing = await missingForcedChats(env, c, user);
  if (missing.length) return { user, admin, gate: { type: 'forced', chats: missing } };
  return { user, admin, gate: null };
}

async function requireUser(x, auth) {
  const s = await getSettings(x.c);
  const { user, admin, gate } = await enter(x, auth, s);
  if (gate) throw new ApiError('أكمل خطوات الدخول أولاً', 403, 'GATE');
  return { user, admin, s };
}

export async function handleApi(x, path, body, auth) {
  const { env, c } = x;
  switch (path) {
    case 'me': {
      const s = await getSettings(c);
      const { user, admin, gate } = await enter(x, auth, s);
      if (gate) return { gate };
      await qualifyReferral(env, c, user).catch(() => {});
      const [refs, tasks] = await Promise.all([
        c.referrals.countDocuments({ referrerTelegramId: user.telegramId, status: 'qualified' }),
        c.usertasks.countDocuments({ telegramId: user.telegramId, isRevoked: { $ne: true } }),
      ]);
      return {
        gate: null,
        isAdmin: !!admin,
        user: { id: user.telegramId, name: displayName(user), firstName: user.firstName, username: user.username, photo: user.photoUrl || null, points: round3(user.spinPoints) },
        stats: { refs, tasks },
        daily: dailyState(user, s),
        ads: adsState(user, s),
        refLink: refLink(env, user),
        newsChannel: s.news_channel || null,
      };
    }

    case 'captcha': {
      const { user } = await upsertUser(c, auth.user);
      const row = await c.captcha.findOne({ telegramId: user.telegramId });
      if (row && Number(body.answer) === row.answer) {
        await c.users.updateOne({ _id: user._id }, { $set: { captchaPassed: true, captchaPassedAt: new Date() } });
        await c.captcha.deleteOne({ telegramId: user.telegramId });
        return { ok: true };
      }
      return { ok: false, captcha: await newCaptcha(c, user.telegramId) };
    }

    case 'forced/check': {
      const { user } = await upsertUser(c, auth.user);
      const missing = await missingForcedChats(env, c, user, { force: true });
      return { ok: missing.length === 0, chats: missing };
    }

    case 'daily/claim': {
      const { user, s } = await requireUser(x, auth);
      const d = dailyState(user, s);
      if (!d.canClaim) throw new ApiError('استلمت جائزة اليوم، ارجع باچر', 409, 'ALREADY');
      const reward = round3(d.rewards[d.day - 1] || 0);
      // Matching the old claim time stops two taps at once from paying twice.
      const r = await c.users.updateOne(
        { _id: user._id, dailyLastClaimAt: user.dailyLastClaimAt || null },
        { $set: { dailyStreakDay: d.day, dailyLastClaimAt: new Date() } },
      );
      if (!r.modifiedCount) throw new ApiError('استلمت جائزة اليوم، ارجع باچر', 409, 'ALREADY');
      await addPoints(c, user.telegramId, reward, `الدخول اليومي - اليوم ${d.day}`);
      return { ok: true, reward, day: d.day };
    }

    case 'tasks': {
      const { user, s } = await requireUser(x, auth);
      const [tasks, mine] = await Promise.all([
        c.tasks.find({ isActive: true, taskType: { $in: TASK_TYPES } }).sort({ createdAt: -1 }).toArray(),
        c.usertasks.find({ telegramId: user.telegramId }).toArray(),
      ]);
      const done = new Set(mine.filter((u) => !u.isRevoked).map((u) => String(u.task)));
      const list = tasks.map((t) => ({ ...taskView(t), done: done.has(String(t._id)) })).sort((a, b) => a.done - b.done);
      const fund = s.fund_enabled === '1' ? await openCampaigns(c, user, 15) : [];
      return { tasks: list, fund, linkWait: Number(s.link_task_wait) || 10, ads: adsState(user, s) };
    }

    case 'tasks/start': {
      const { user } = await requireUser(x, auth);
      await c.starts.updateOne({ telegramId: user.telegramId, task: String(body.id) }, { $setOnInsert: { at: now() } }, { upsert: true });
      return { ok: true };
    }

    case 'tasks/claim': {
      const { user, s } = await requireUser(x, auth);
      const id = oid(body.id);
      const task = id && (await c.tasks.findOne({ _id: id, isActive: true }));
      if (!task || !TASK_TYPES.includes(task.taskType)) throw new ApiError('المهمة غير موجودة', 404, 'NOT_FOUND');
      const prev = await c.usertasks.findOne({ telegramId: user.telegramId, task: task._id });
      if (prev && !prev.isRevoked) throw new ApiError('أخذت نقاط هاي المهمة من قبل', 409, 'ALREADY');

      if (task.taskType === 'link') {
        const st = await c.starts.findOne({ telegramId: user.telegramId, task: String(task._id) });
        const wait = (Number(s.link_task_wait) || 10) * 1000;
        if (!st) throw new ApiError('افتح الرابط أولاً', 403, 'NOT_DONE');
        if (now() - st.at < wait) throw new ApiError(`انتظر ${Math.ceil((wait - (now() - st.at)) / 1000)} ثانية بعد`, 403, 'WAIT');
      } else {
        const chat = task.taskType === 'folder' ? task.verificationChatId : task.chatId;
        const r = await checkMember(env, chat, user.telegramId);
        if (r.unavailable) throw new ApiError('تعذر التحقق حالياً، حاول بعد شوية', 503, 'UNAVAILABLE');
        if (!r.member) throw new ApiError(task.taskType === 'folder' ? 'أضف المجلد واشترك بقنواته أولاً' : 'اشترك بالقناة أولاً ثم اضغط تحقق', 403, 'NOT_DONE');
      }
      const reward = round3(task.rewardPoints);
      const t = new Date();
      let ok;
      if (prev) {
        const r = await c.usertasks.updateOne({ _id: prev._id, isRevoked: true }, { $set: { isRevoked: false, revokedAt: null, lastVerifiedAt: t, claimedAt: t, rewardPoints: reward } });
        ok = r.modifiedCount > 0;
      } else {
        try {
          await c.usertasks.insertOne({ user: user._id, task: task._id, telegramId: user.telegramId, claimedAt: t, lastVerifiedAt: t, isRevoked: false, revokedAt: null, rewardPoints: reward, createdAt: t, updatedAt: t });
          ok = true;
        } catch { ok = false; } // unique (user, task): a second tap at the same moment
      }
      if (!ok) throw new ApiError('أخذت نقاط هاي المهمة من قبل', 409, 'ALREADY');
      await addPoints(c, user.telegramId, reward, `مهمة: ${task.title}`);
      return { ok: true, reward };
    }

    case 'ads/claim': {
      // Only used when ADSGRAM_REWARD_KEY isn't set (Adsgram's server callback is safer).
      if (env.ADSGRAM_REWARD_KEY) return { ok: true, viaCallback: true };
      const { user, s } = await requireUser(x, auth);
      if (user.mfAdLast && now() - user.mfAdLast < 15000) throw new ApiError('شوية شوية 🙂', 429, 'SLOW');
      return creditAd(c, user, s);
    }

    case 'referrals': {
      const { user, s } = await requireUser(x, auth);
      const me = user.telegramId;
      const [q, p, earnedAgg, recent, top] = await Promise.all([
        c.referrals.countDocuments({ referrerTelegramId: me, status: 'qualified' }),
        c.referrals.countDocuments({ referrerTelegramId: me, status: 'pending' }),
        c.referrals.aggregate([{ $match: { referrerTelegramId: me, status: 'qualified' } }, { $group: { _id: null, sum: { $sum: '$mfReward' } } }]).toArray(),
        c.referrals.find({ referrerTelegramId: me }).sort({ createdAt: -1 }).limit(20).toArray(),
        c.referrals.aggregate([{ $match: { status: 'qualified' } }, { $group: { _id: '$referrerTelegramId', n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 10 }]).toArray(),
      ]);
      const ids = [...new Set([...recent.map((r) => r.inviteeTelegramId), ...top.map((t) => t._id)])];
      const people = await c.users.find({ telegramId: { $in: ids } }).project({ telegramId: 1, username: 1, firstName: 1, lastName: 1 }).toArray();
      const byId = new Map(people.map((u) => [u.telegramId, u]));
      return {
        link: refLink(env, user),
        reward: Number(s.referral_reward) || 0,
        qualified: q, pending: p, earned: round3(earnedAgg[0] ? earnedAgg[0].sum : 0),
        recent: recent.map((r) => ({ name: displayName(byId.get(r.inviteeTelegramId)), status: r.status === 'rejected' && r.revokedReason ? 'revoked' : r.status, at: ms(r.createdAt) })),
        top: top.map((t) => ({ name: displayName(byId.get(t._id)), n: t.n, me: t._id === me })),
      };
    }

    case 'history': {
      const { user } = await requireUser(x, auth);
      const items = await c.ledger.find({ telegramId: user.telegramId }).sort({ createdAt: -1 }).limit(60).toArray();
      return { items: items.map((i) => ({ amount: i.amount, reason: i.reason, created_at: ms(i.createdAt) })) };
    }

    case 'fund':
    case 'fund/create':
    case 'fund/cancel':
    case 'fund/join': {
      const { user, s } = await requireUser(x, auth);
      return handleFund(x, path, body, user, s);
    }

    case 'stars/invoice': {
      const { user, s } = await requireUser(x, auth);
      return createStarsInvoice(x, user, s, body);
    }

    case 'store':
    case 'store/order': {
      const { user, s } = await requireUser(x, auth);
      return handleStore(x, path, body, user, s);
    }

    default:
      throw new ApiError(`أمر غير معروف (${path}): حدّث البوت وجرّب مرة ثانية`, 404, 'NOT_FOUND');
  }
}

/** One watched ad = points, up to the daily limit. */
export async function creditAd(c, user, s) {
  const today = baghdadDay();
  const limit = Number(s.ad_daily_limit) || 0;
  const reward = round3(Number(s.ad_reward) || 0);
  let r = await c.users.updateOne({ _id: user._id, mfAdDay: today, mfAdCount: { $lt: limit } }, { $inc: { mfAdCount: 1 }, $set: { mfAdLast: now() } });
  if (!r.modifiedCount && limit > 0) {
    r = await c.users.updateOne({ _id: user._id, mfAdDay: { $ne: today } }, { $set: { mfAdDay: today, mfAdCount: 1, mfAdLast: now() } });
  }
  if (!r.modifiedCount) throw new ApiError('خلصت إعلانات اليوم، ارجع باچر', 429, 'LIMIT');
  await addPoints(c, user.telegramId, reward, 'مشاهدة إعلان');
  return { ok: true, reward };
}
