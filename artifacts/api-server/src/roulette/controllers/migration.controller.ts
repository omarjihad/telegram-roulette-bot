import type { Request, Response } from 'express';
import crypto from 'node:crypto';
import { User } from '../models/User';
import { Referral } from '../models/Referral';
import { Task } from '../models/Task';
import { UserTask } from '../models/UserTask';
import { ForcedChat } from '../models/ForcedChat';
import { Admin } from '../models/Admin';

/**
 * One-time export for moving to the new Cloudflare bot.
 * GET /api/migration/export?key=<MIGRATION_KEY>&what=users&skip=0&limit=500
 * Off unless MIGRATION_KEY is set on the server. Read-only.
 */
function keyOk(given: unknown) {
  const key = process.env.MIGRATION_KEY || '';
  if (key.length < 16 || typeof given !== 'string') return false;
  const a = Buffer.from(key);
  const b = Buffer.from(given);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const ms = (d?: Date | null) => (d ? new Date(d).getTime() : null);

export async function getMigrationExport(req: Request, res: Response) {
  if (!keyOk(req.query.key)) return res.status(403).json({ ok: false, code: 'FORBIDDEN' });
  const what = String(req.query.what || '');
  const skip = Math.max(0, Number(req.query.skip) || 0);
  const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 500));

  let rows: unknown[] = [];
  let total = 0;
  switch (what) {
    case 'users': {
      total = await User.countDocuments();
      const list = await User.find({}).sort({ _id: 1 }).skip(skip).limit(limit).lean();
      rows = list.map((u) => ({
        id: u.telegramId,
        username: u.username ?? null,
        firstName: u.firstName ?? null,
        lastName: u.lastName ?? null,
        photoUrl: u.photoUrl ?? null,
        points: u.spinPoints ?? 0,
        refToken: u.generalReferralToken ?? null,
        isBanned: !!u.isBanned,
        banReason: u.banReason ?? null,
        captchaOk: !!u.captchaPassed,
        botBlocked: !!u.botBlocked,
        dailyDay: u.dailyStreakDay ?? 0,
        dailyLast: ms(u.dailyLastClaimAt),
        lastSeen: ms(u.lastSeenAt),
        createdAt: ms(u.createdAt),
      }));
      break;
    }
    case 'referrals': {
      total = await Referral.countDocuments();
      const list = await Referral.find({}).sort({ _id: 1 }).skip(skip).limit(limit).lean();
      rows = list.map((r) => ({
        referrer: r.referrerTelegramId,
        invitee: r.inviteeTelegramId,
        status: r.status,
        createdAt: ms(r.createdAt),
      }));
      break;
    }
    case 'tasks': {
      total = await Task.countDocuments();
      const list = await Task.find({}).sort({ _id: 1 }).skip(skip).limit(limit).lean();
      rows = list.map((t) => ({
        oldId: String(t._id),
        type: t.taskType,
        title: t.title,
        chatId: t.taskType === 'folder' ? t.verificationChatId ?? null : t.chatId ?? null,
        url: t.taskType === 'folder' ? t.folderLink ?? null : t.inviteLink ?? null,
        reward: t.rewardPoints,
        active: !!t.isActive,
      }));
      break;
    }
    case 'user_tasks': {
      total = await UserTask.countDocuments({ isRevoked: false });
      const list = await UserTask.find({ isRevoked: false }).sort({ _id: 1 }).skip(skip).limit(limit).lean();
      rows = list.map((ut) => ({ userId: ut.telegramId, taskOldId: String(ut.task), at: ms(ut.claimedAt) }));
      break;
    }
    case 'forced': {
      const list = await ForcedChat.find({}).lean();
      total = list.length;
      rows = list.map((c) => ({ chatId: c.chatId, title: c.title ?? null, url: c.inviteLink ?? null, active: !!c.isActive }));
      break;
    }
    case 'admins': {
      const list = await Admin.find({}).lean();
      total = list.length;
      rows = list.map((a) => ({ id: a.telegramId, role: a.role }));
      break;
    }
    default:
      return res.status(400).json({ ok: false, code: 'BAD_WHAT' });
  }
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ ok: true, what, skip, limit, total, rows });
}
