// التمويل: members pay points for REAL members; other members join the channel to earn points.
// Each campaign: owner pays target × price up front; every verified join pays the joiner a reward,
// the difference stays as the bot's fee. Leaving the channel takes the reward back and reopens the slot.
import { addPoints, displayName, isVip, oid, round3, vipBoost } from './db.js';
import { ApiError } from './api.js';
import { checkMember, escapeHtml, resolveChatAsAdmin, sendMessage } from './tg.js';
import { notifyOwner, who } from './notify.js';

const fundCfg = (s) => ({
  enabled: s.fund_enabled === '1',
  price: round3(Number(s.fund_price) || 0.7),       // points the channel owner pays per member
  reward: round3(Number(s.fund_reward) || 0.5),     // points the joiner earns
  min: Math.max(1, Number(s.fund_min) || 10),
  max: Math.max(1, Number(s.fund_max) || 5000),
});

const campaignView = (k) => ({
  id: String(k._id), title: k.title, url: k.url, target: k.target, joined: k.target - k.remaining,
  remaining: k.remaining, cost: k.cost, refunded: k.refunded || 0, status: k.status, at: new Date(k.createdAt).getTime(),
  left: k.left || 0, done: k.status === 'completed' && k.doneAt ? new Date(k.doneAt).getTime() : null,
});

const DAY = 24 * 3600 * 1000;
const OFF = 3 * 3600 * 1000; // Baghdad

/** Numbers for one campaign: joins, leaves, how many stayed, and joins per day. */
export async function campaignStats(c, k) {
  const [total, left, perDay, firstLast] = await Promise.all([
    c.joins.countDocuments({ campaignId: k._id }),
    c.joins.countDocuments({ campaignId: k._id, revoked: true }),
    c.joins.aggregate([
      { $match: { campaignId: k._id } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: { $add: ['$createdAt', OFF] } } }, n: { $sum: 1 }, left: { $sum: { $cond: ['$revoked', 1, 0] } } } },
      { $sort: { _id: 1 } },
    ]).toArray(),
    c.joins.aggregate([{ $match: { campaignId: k._id } }, { $group: { _id: null, a: { $min: '$createdAt' }, b: { $max: '$createdAt' } } }]).toArray(),
  ]);
  const stayed = total - left;
  const span = firstLast[0] ? Math.max(1, (new Date(firstLast[0].b) - new Date(firstLast[0].a)) / 3600_000) : 0;
  return {
    ...campaignView(k),
    total, left, stayed,
    retention: total ? Math.round((stayed / total) * 1000) / 10 : 100,
    perHour: span ? Math.round((total / span) * 10) / 10 : 0,
    days: perDay.slice(-14).map((d) => ({ day: d._id, n: d.n, left: d.left })),
    eta: k.status === 'active' && span && total ? Math.ceil(k.remaining / Math.max(0.01, total / span)) : null, // hours
  };
}

/** Active campaigns this user can still join (not their own, not joined before). */
export async function openCampaigns(c, user, limit = 30) {
  const mine = await c.joins.find({ telegramId: user.telegramId }).project({ campaignId: 1 }).toArray();
  const skip = mine.map((j) => j.campaignId);
  const list = await c.campaigns
    .find({ status: 'active', ownerId: { $ne: user.telegramId }, _id: { $nin: skip }, remaining: { $gt: 0 } })
    .sort({ createdAt: 1 }).limit(limit).toArray();
  return list.map((k) => ({ id: String(k._id), title: k.title, url: k.url, reward: k.rewardPerJoin, photo: '/photo/' + encodeURIComponent(k.chatId) }));
}

export async function handleFund(x, path, body, user, s) {
  const { env, c } = x;
  const cfg = fundCfg(s);
  switch (path) {
    case 'fund': {
      const [open, mine] = await Promise.all([
        openCampaigns(c, user),
        c.campaigns.find({ ownerId: user.telegramId }).sort({ createdAt: -1 }).limit(20).toArray(),
      ]);
      const vip = isVip(user);
      const off = vip ? Math.max(0, Math.min(90, Number(s.vip_fund_discount) || 0)) : 0;
      const my = { ...cfg, price: round3(cfg.price * (1 - off / 100)), reward: vipBoost(user, s, cfg.reward), basePrice: cfg.price, baseReward: cfg.reward, off, vip,
        offer: !vip && s.vip_enabled === '1' ? { off: Number(s.vip_fund_discount) || 0, earn: Number(s.vip_earn_bonus) || 0 } : null };
      return { cfg: my, points: round3(user.spinPoints), open, mine: mine.map(campaignView), botUsername: env.BOT_USERNAME || null };
    }

    case 'fund/create': {
      if (!cfg.enabled) throw new ApiError('التمويل متوقف حالياً', 403, 'CLOSED');
      const target = Math.floor(Number(body.target));
      if (!(target >= cfg.min && target <= cfg.max)) throw new ApiError(`عدد الأعضاء لازم بين ${cfg.min} و ${cfg.max}`, 422);
      const chat = await resolveChatAsAdmin(env, body.chat);
      if (!chat.ok) throw new ApiError(chat.error + (env.BOT_USERNAME ? ` (ضيف @${String(env.BOT_USERNAME).replace(/^@/, '')} أدمن بقناتك)` : ''), 422);
      if (!chat.url) throw new ApiError('القناة لازم تكون عامة (بيها يوزر)', 422);
      if (await c.campaigns.findOne({ chatId: chat.id, status: 'active' })) throw new ApiError('هاي القناة عندها تمويل شغال، انتظره يكمل', 409);
      // VIP pay less per member; refunds use the price they paid.
      const off = isVip(user) ? Math.max(0, Math.min(90, Number(s.vip_fund_discount) || 0)) : 0;
      const price = round3(cfg.price * (1 - off / 100));
      const cost = round3(target * price);
      const paid = await c.users.updateOne({ _id: user._id, spinPoints: { $gte: cost } }, { $inc: { spinPoints: -cost } });
      if (!paid.modifiedCount) throw new ApiError(`نقاطك ما تكفي: تحتاج ${cost} نقطة`, 402, 'NO_POINTS');
      const t = new Date();
      const { insertedId } = await c.campaigns.insertOne({
        ownerId: user.telegramId, chatId: chat.id, title: chat.title, url: chat.url, target, remaining: target,
        pricePerMember: price, rewardPerJoin: cfg.reward, cost, vipOff: off, refunded: 0, status: 'active', createdAt: t, updatedAt: t,
      });
      await c.ledger.insertOne({ telegramId: user.telegramId, amount: -cost, reason: `تمويل: ${chat.title} × ${target}`, createdAt: t });
      await notifyOwner(env, c, 'fund', `📈 <b>تمويل جديد</b>\n\n👤 ${who(user)}\n📢 <a href="${escapeHtml(chat.url)}">${escapeHtml(chat.title)}</a>\n👥 ${target.toLocaleString('en-US')} عضو · 💰 ${cost} نقطة`);
      return { ok: true, id: String(insertedId), cost, off };
    }

    case 'fund/cancel': {
      const k = await c.campaigns.findOne({ _id: oid(body.id), ownerId: user.telegramId });
      if (!k) throw new ApiError('التمويل غير موجود', 404);
      const r = await c.campaigns.updateOne({ _id: k._id, status: 'active' }, { $set: { status: 'canceled', updatedAt: new Date() } });
      if (!r.modifiedCount) throw new ApiError('هذا التمويل مو شغال', 409);
      const fresh = await c.campaigns.findOne({ _id: k._id });
      const refund = round3(fresh.remaining * fresh.pricePerMember);
      if (refund > 0) {
        await c.campaigns.updateOne({ _id: k._id }, { $set: { refunded: refund } });
        await addPoints(c, user.telegramId, refund, `استرجاع تمويل: ${k.title}`);
      }
      return { ok: true, refund };
    }

    case 'fund/stats': {
      const k = await c.campaigns.findOne({ _id: oid(body.id), ownerId: user.telegramId });
      if (!k) throw new ApiError('التمويل غير موجود', 404);
      return { stats: await campaignStats(c, k) };
    }

    case 'fund/join': {
      if (!cfg.enabled) throw new ApiError('التمويل متوقف حالياً', 403, 'CLOSED');
      const k = await c.campaigns.findOne({ _id: oid(body.id) });
      if (!k || k.status !== 'active' || k.remaining <= 0) throw new ApiError('هذا التمويل اكتمل، جرّب غيره', 409, 'DONE');
      if (k.ownerId === user.telegramId) throw new ApiError('ما تكدر تاخذ نقاط من تمويلك', 403);
      if (await c.joins.findOne({ campaignId: k._id, telegramId: user.telegramId })) throw new ApiError('أخذت نقاط هاي القناة من قبل', 409, 'ALREADY');
      const m = await checkMember(env, k.chatId, user.telegramId);
      if (m.unavailable) throw new ApiError('تعذر التحقق، حاول بعد شوية', 503);
      if (!m.member) throw new ApiError('اشترك بالقناة أولاً ثم اضغط تحقق', 403, 'NOT_DONE');
      // VIP earn more; the join keeps the amount so leaving takes back exactly that.
      const reward = vipBoost(user, s, k.rewardPerJoin);
      // Take a slot first; if none is left, nobody gets paid.
      const slot = await c.campaigns.updateOne({ _id: k._id, status: 'active', remaining: { $gt: 0 } }, { $inc: { remaining: -1 }, $set: { updatedAt: new Date() } });
      if (!slot.modifiedCount) throw new ApiError('هذا التمويل اكتمل، جرّب غيره', 409, 'DONE');
      try {
        await c.joins.insertOne({ campaignId: k._id, chatId: k.chatId, telegramId: user.telegramId, reward, revoked: false, createdAt: new Date() });
      } catch {
        await c.campaigns.updateOne({ _id: k._id }, { $inc: { remaining: 1 } });
        throw new ApiError('أخذت نقاط هاي القناة من قبل', 409, 'ALREADY');
      }
      await addPoints(c, user.telegramId, reward, `اشتراك: ${k.title}${reward > k.rewardPerJoin ? ' (👑 VIP)' : ''}`);
      const after = await c.campaigns.findOne({ _id: k._id });
      if (after.remaining <= 0 && after.status === 'active') {
        await c.campaigns.updateOne({ _id: k._id, status: 'active' }, { $set: { status: 'completed', doneAt: new Date(), updatedAt: new Date() } });
        await sendMessage(env, c, k.ownerId, `✅ اكتمل تمويل <b>${escapeHtml(k.title)}</b>: وصلت ${k.target} عضو حقيقي 🎉`);
      }
      return { ok: true, reward, vip: reward > k.rewardPerJoin };
    }

    default:
      throw new ApiError(`أمر غير معروف (${path})`, 404, 'NOT_FOUND');
  }
}

/**
 * A member left a funded channel: take the reward back (even below zero: they got it for
 * staying) and give the slot back to the campaign.
 */
export async function onFundLeave(env, c, chat, userId) {
  const joins = await c.joins.find({ telegramId: userId, chatId: String(chat.id), revoked: false }).toArray();
  for (const j of joins) {
    const r = await c.joins.updateOne({ _id: j._id, revoked: false }, { $set: { revoked: true, revokedAt: new Date() } });
    if (!r.modifiedCount) continue;
    if (j.reward > 0) await addPoints(c, userId, -j.reward, `مغادرة: ${chat.title || ''}`);
    const k = await c.campaigns.findOne({ _id: j.campaignId });
    if (k && (k.status === 'active' || k.status === 'completed')) {
      await c.campaigns.updateOne({ _id: k._id }, { $inc: { remaining: 1, left: 1 }, $set: { status: 'active', updatedAt: new Date() } });
    } else if (k) {
      await c.campaigns.updateOne({ _id: k._id }, { $inc: { left: 1 } });
    }
    const u = await c.users.findOne({ telegramId: userId }, { projection: { spinPoints: 1 } });
    const bal = round3(u ? u.spinPoints : 0);
    await sendMessage(env, c, userId, `⚠️ غادرت <b>${escapeHtml(chat.title || '')}</b> فانخصمت <b>${j.reward}</b> نقطة.`
      + (bal < 0 ? `\n\n🔻 رصيدك صار <b>${bal}</b> (بالسالب). سوّي مهام أو ادعُ أصدقاء حتى يرجع موجب.` : `\nرصيدك هسه: <b>${bal}</b>`));
  }
}

// ---------- admin
export async function handleFundAdmin(x, path, body) {
  const { c } = x;
  if (path === 'fund/list') {
    const list = await c.campaigns.find({}).sort({ createdAt: -1 }).limit(40).toArray();
    const owners = await c.users.find({ telegramId: { $in: list.map((k) => k.ownerId) } }).project({ telegramId: 1, username: 1, firstName: 1 }).toArray();
    const byId = new Map(owners.map((u) => [u.telegramId, u]));
    return { campaigns: list.map((k) => ({ ...campaignView(k), owner: displayName(byId.get(k.ownerId)) })) };
  }
  if (path === 'fund/stop') {
    // Admin stop: refund the owner what's left.
    const k = await c.campaigns.findOne({ _id: oid(body.id) });
    if (!k) throw new ApiError('غير موجود', 404);
    const r = await c.campaigns.updateOne({ _id: k._id, status: 'active' }, { $set: { status: 'canceled', updatedAt: new Date() } });
    if (r.modifiedCount) {
      const refund = round3(k.remaining * k.pricePerMember);
      if (refund > 0) { await c.campaigns.updateOne({ _id: k._id }, { $set: { refunded: refund } }); await addPoints(c, k.ownerId, refund, `استرجاع تمويل: ${k.title}`); }
    }
    return { ok: true };
  }
  throw new ApiError(`أمر غير معروف (${path})`, 404, 'NOT_FOUND');
}

