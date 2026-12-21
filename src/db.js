// MongoDB access. Uses the SAME collections as the old roulette bot, so every member,
// point, invite and task stays as it is. New things live in new "mf*" collections.
import { ObjectId } from 'mongodb';

export function cols(db) {
  return {
    users: db.collection('users'),
    referrals: db.collection('referrals'),
    tasks: db.collection('tasks'),
    usertasks: db.collection('usertasks'),
    forced: db.collection('forcedchats'),
    admins: db.collection('admins'),
    oldSettings: db.collection('settings'),
    settings: db.collection('mfsettings'),
    ledger: db.collection('pointlogs'),
    captcha: db.collection('mfcaptcha'),
    starts: db.collection('mftaskstarts'),
    broadcasts: db.collection('mfbroadcasts'),
    bcpops: db.collection('mfbcpops'), // text a broadcast button shows when pressed
    services: db.collection('mfservices'),
    orders: db.collection('mforders'),
    payments: db.collection('mfpayments'),
    campaigns: db.collection('mfcampaigns'),
    joins: db.collection('mfjoins'),
    chatState: db.collection('mfchatstate'),
    lbweeks: db.collection('mflbweeks'),
    coupons: db.collection('mfcoupons'),
    couponUses: db.collection('mfcouponuses'),
    transfers: db.collection('mftransfers'),
    tickets: db.collection('mftickets'),
    audit: db.collection('mfaudit'),
    updates: db.collection('mfupdates'),
    upimgs: db.collection('mfupimgs'),
  };
}

let indexesDone = false;
export async function ensureIndexes(c) {
  if (indexesDone) return;
  indexesDone = true;
  const tries = [
    c.ledger.createIndex({ telegramId: 1, createdAt: -1 }),
    c.captcha.createIndex({ telegramId: 1 }, { unique: true }),
    c.starts.createIndex({ telegramId: 1, task: 1 }, { unique: true }),
    c.usertasks.createIndex({ telegramId: 1 }),
    c.referrals.createIndex({ referrerTelegramId: 1, status: 1 }),
    c.orders.createIndex({ telegramId: 1, createdAt: -1 }),
    c.orders.createIndex({ status: 1, updatedAt: 1 }),
    c.payments.createIndex({ chargeId: 1 }, { unique: true }),
    c.joins.createIndex({ campaignId: 1, telegramId: 1 }, { unique: true }),
    c.joins.createIndex({ telegramId: 1, chatId: 1 }),
    c.campaigns.createIndex({ status: 1, createdAt: 1 }),
    c.chatState.createIndex({ telegramId: 1 }, { unique: true }),
    // Weekly leaderboard: count by date quickly.
    c.referrals.createIndex({ qualifiedAt: 1 }),
    c.users.createIndex({ createdAt: 1 }),
    c.users.createIndex({ lastSeenAt: 1 }),
    c.campaigns.createIndex({ createdAt: 1 }),
    c.payments.createIndex({ createdAt: 1 }),
    c.ledger.createIndex({ createdAt: 1 }),
    c.usertasks.createIndex({ claimedAt: 1 }),
    c.joins.createIndex({ createdAt: 1 }),
    c.orders.createIndex({ createdAt: 1 }),
    c.orders.createIndex({ proof: 1, updatedAt: 1 }),
    c.couponUses.createIndex({ code: 1 }),
    c.transfers.createIndex({ from: 1, day: 1 }),
    c.transfers.createIndex({ createdAt: 1 }),
    c.tickets.createIndex({ telegramId: 1, status: 1 }),
    c.tickets.createIndex({ status: 1, updatedAt: -1 }),
    c.audit.createIndex({ createdAt: -1 }),
    c.users.createIndex({ dailyLastClaimAt: 1 }),
    c.users.createIndex({ vipUntil: 1 }),
    c.joins.createIndex({ campaignId: 1, createdAt: 1 }),
    c.users.createIndex({ telegramId: 1 }, { unique: true }),
    c.users.createIndex({ generalReferralToken: 1 }),
    c.referrals.createIndex({ inviteeTelegramId: 1 }, { unique: true }),
  ];
  // Existing indexes from the old bot are left alone; a clash here is harmless.
  await Promise.allSettled(tries);
}

export const DEFAULT_SETTINGS = {
  maintenance: '0',
  referral_reward: '1',
  daily_rewards: '0.1,0.1,0.2,0.2,0.3,0.3,0.8',
  link_task_wait: '10',
  news_channel: '',
  store_enabled: '1',
  store_daily_limit: '5',
  stars_enabled: '1',
  stars_rate: '1',            // points per star
  stars_min: '1',
  price_multiplier: '600',    // auto price: points per 1000 = panel cost in $ × this
  price_guard: '400',         // daily check: if a price falls under cost × this, raise it to cost × price_multiplier (0 = off)
  panel_main: '',             // the SMM panel orders go to first (1, 2 or 3); empty = panel 1
  services_synced: '',        // last day the services were refreshed from the panels (cron)
  // Support account (username without @), shown as a direct contact next to the ticket system.
  support_user: 'O1916',
  pay_user: 'O1916',          // "شحن بطرق أخرى" opens this account (empty = no button)
  tickets_enabled: '1',       // 💬 الدعم opens a ticket inside the bot; the admins answer from the bot
  // Messages to the owner and admins ('1' on, '0' off) and the daily/weekly/monthly report.
  notify_users: '1',
  notify_refs: '1',
  notify_orders: '1',
  notify_fund: '1',
  notify_stars: '1',
  notify_transfers: '1',
  notify_reports: '1',
  report_day: '',             // last day the reports were sent (cron)
  // Stars packs "stars:bonus%": the bonus of the biggest pack the amount reaches is added.
  stars_packs: '100:0,250:5,500:10,1000:15,2500:20',
  star_usd: '0.013',          // what one star pays the owner in $ (for the profit numbers)
  // A member who invited someone earns this % of every Stars top-up that person makes, for life.
  ref_share: '5',
  // VIP: monthly Stars subscription.
  vip_enabled: '1',
  vip_price: '250',           // stars per month
  vip_discount: '15',         // % off every rashq order
  vip_daily_mult: '2',        // daily reward × this
  vip_store_limit: '20',      // rashq orders a day (instead of store_daily_limit)
  vip_wheel_spins: '2',       // lucky wheel spins a day (instead of 1)
  vip_gift: '50',             // points added on every VIP payment (first month and each renewal)
  vip_earn_bonus: '20',       // % more points from tasks and funded channels
  vip_stars_bonus: '10',      // extra % on every Stars top-up (on top of the pack bonus)
  vip_fund_discount: '15',    // % off when a VIP funds their channel
  vip_transfer_fee: '0',      // transfer fee for VIP (instead of transfer_fee)
  vip_transfer_max: '30',     // points a VIP can send a day (instead of transfer_daily_max)
  // The gold wheel VIP spin instead of the normal one ("points:weight"). Empty = the normal wheel.
  vip_wheel_prizes: '0.2:28,0.3:24,0.5:18,1:13,2:9,3:5,5:2,10:1',
  // Lucky wheel: free spins every day. "points:weight" pairs.
  wheel_enabled: '1',
  wheel_prizes: '0.05:30,0.1:24,0.2:18,0.3:12,0.5:8,1:5,2:2,5:1',
  // Daily reminder (7–11 pm Baghdad) for members who haven't taken today's reward.
  remind_enabled: '1',
  // Members who haven't opened the bot for this many days get a gift to come back (0 = off).
  winback_days: '5',
  winback_gift: '0.5',
  // Sending points to a friend.
  transfer_enabled: '1',
  transfer_fee: '3',          // points taken from the sender on each transfer
  transfer_daily_max: '10',   // points a member can send a day (without the fee)
  transfer_min_days: '3',     // new members wait this many days before sending
  // Public proofs channel: every finished order is posted there (bot must be admin). Empty = off.
  proofs_channel: '',
  // Daily backup file goes to this chat (empty = the owner).
  backup_chat: '',
  backup_day: '',
  backup_step: '',
  proofs_day: '',
  fund_enabled: '1',
  fund_price: '0.7',          // التمويل: points per real member the channel owner pays
  fund_reward: '0.5',         // points the member earns for joining (the 0.2 left is the bot's fee)
  fund_min: '10',
  fund_max: '5000',
  // Levels by points earned: name:points, comma separated.
  levels: 'برونزي:0,فضي:50,ذهبي:200,ماسي:1000',
  // Weekly leaderboard prizes (1st,2nd,3rd…). Empty or 0 = no prize for that board.
  lb_enabled: '1',
  lb_refs_prizes: '10,5,3',
  lb_tasks_prizes: '5,3,2',
  lb_spend_prizes: '',
  // Daily bonus: finish this many tasks/channels in a day → extra points. 0 turns it off.
  bonus_tasks: '10',
  bonus_reward: '1',
  // Mini App colors: gold, violet, ocean, emerald.
  theme: 'gold',
};

// The recommended points system (one tap in admin). See README for the reasoning.
// 1 point = 1 star (~$0.013 to the owner), and a point buys ~$0.0016 of panel services → ~8× margin.
export const RECOMMENDED = {
  daily_rewards: '0.1,0.1,0.2,0.2,0.3,0.3,0.8',
  referral_reward: '1',
  link_task_wait: '15',
  store_daily_limit: '5',
  stars_rate: '1',
  stars_min: '1',
  price_multiplier: '600',
};
export const RECOMMENDED_TASK_REWARD = 0.25;
const ECONOMY_VERSION = 2;

/** Friendly price, always rounded UP so the margin never drops. */
export function nicePrice(p) {
  if (p < 10) return Math.max(0.5, Math.ceil(p * 2) / 2);
  if (p < 100) return Math.ceil(p);
  return Math.ceil(p / 5) * 5;
}

/** Applies the recommended points system: settings, task rewards and service prices. */
export async function applyEconomy(c, { tasks = true } = {}) {
  const $set = { ...RECOMMENDED, economy_v: ECONOMY_VERSION };
  await c.settings.updateOne({ _id: 'main' }, { $set }, { upsert: true });
  let taskCount = 0;
  if (tasks) {
    const r = await c.tasks.updateMany({ taskType: { $in: ['subscription', 'folder', 'link'] } }, { $set: { rewardPoints: RECOMMENDED_TASK_REWARD } });
    taskCount = r.modifiedCount;
  }
  const mult = Number(RECOMMENDED.price_multiplier);
  const services = await c.services.find({ providerRate: { $gt: 0 } }).toArray();
  for (const v of services) {
    await c.services.updateOne({ _id: v._id }, { $set: { pointsPer1000: nicePrice(v.providerRate * mult), active: true } });
  }
  return { tasks: taskCount, services: services.length };
}

/** Settings of the new bot; the first time they're seeded from the old bot's settings. */
export async function getSettings(c) {
  let doc = await c.settings.findOne({ _id: 'main' });
  if (!doc) {
    const old = await c.oldSettings.findOne({ singleton: 'main' }).catch(() => null);
    doc = {
      _id: 'main',
      ...DEFAULT_SETTINGS,
      maintenance: old && old.maintenanceMode ? '1' : '0',
    };
    await c.settings.updateOne({ _id: 'main' }, { $setOnInsert: doc }, { upsert: true });
  }
  // One time per version: switch everything to the recommended points system.
  if (doc.economy_v !== ECONOMY_VERSION) {
    await applyEconomy(c);
    doc = await c.settings.findOne({ _id: 'main' });
  }
  const s = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (doc[k] != null) s[k] = String(doc[k]);
  return s;
}

export async function setSettings(c, values) {
  const $set = {};
  for (const [k, v] of Object.entries(values)) if (k in DEFAULT_SETTINGS) $set[k] = String(v);
  if (Object.keys($set).length) await c.settings.updateOne({ _id: 'main' }, { $set }, { upsert: true });
}

export const now = () => Date.now();
export const round3 = (n) => Math.round(Number(n || 0) * 1000) / 1000;
export const ms = (d) => (d ? new Date(d).getTime() : 0);

export function baghdadDay(t = Date.now()) {
  return new Date(t + 3 * 3600 * 1000).toISOString().slice(0, 10);
}

export function randomToken(len = 12) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789_-';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => abc[b % abc.length]).join('');
}

export function oid(id) {
  try { return new ObjectId(String(id)); } catch { return null; }
}

/** The same text always gives the same id, so inserting it twice fails even without a unique index. */
export async function fixedId(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return new ObjectId(Array.from(new Uint8Array(d).slice(0, 12), (b) => b.toString(16).padStart(2, '0')).join(''));
}

/** Adds (or with a negative amount removes) points on users.spinPoints and logs it. */
export async function addPoints(c, telegramId, amount, reason, { floorZero = false } = {}) {
  const amt = round3(amount);
  if (!amt) return;
  // mfEarned (for levels) counts what was earned: refunds and points a friend sent don't count,
  // and sending points away doesn't lower the level.
  const earned = notEarned(reason, amt) ? 0 : amt;
  await c.users.updateOne({ telegramId }, { $inc: { spinPoints: amt, mfEarned: earned }, $set: { updatedAt: new Date() } });
  if (floorZero && amt < 0) await c.users.updateOne({ telegramId, spinPoints: { $lt: 0 } }, { $set: { spinPoints: 0 } });
  await c.ledger.insertOne({ telegramId, amount: amt, reason, createdAt: new Date() });
}

/** Ledger reasons that don't change the level (see earnedPoints in rank.js). */
export function notEarned(reason, amt) {
  const r = String(reason || '');
  if (amt > 0) return r.startsWith('استرجاع') || r.startsWith('تحويل');
  return r.startsWith('تحويل') || r.startsWith('عمولة تحويل');
}

export const isVip = (u) => !!(u && u.vipUntil && new Date(u.vipUntil).getTime() > Date.now());
/** A reward with the VIP bonus (vip_earn_bonus %) for VIP members. */
export const vipBoost = (u, s, amount) => (isVip(u) && Number(s.vip_earn_bonus) > 0 ? round3(amount * (1 + Math.min(200, Number(s.vip_earn_bonus)) / 100)) : round3(amount));

export async function isAdmin(env, c, telegramId) {
  if (Number(env.OWNER_ID) === Number(telegramId)) return 'owner';
  const row = await c.admins.findOne({ telegramId: Number(telegramId) });
  return row ? (row.role === 'owner' ? 'owner' : 'developer') : null;
}

/** Creates the user on first sight (same fields as the old bot); returns { user, isNew }. */
export async function upsertUser(c, tg) {
  const t = new Date();
  const $set = { firstName: tg.first_name || null, lastName: tg.last_name || null, username: tg.username || null, lastSeenAt: t, botBlocked: false, updatedAt: t };
  if (tg.photo_url) $set.photoUrl = tg.photo_url;
  if (!tg.username) delete $set.username;
  const res = await c.users.findOneAndUpdate(
    { telegramId: tg.id },
    {
      $set,
      $setOnInsert: {
        telegramId: tg.id, ...(tg.username ? {} : { username: null }),
        languageCode: tg.language_code || null, isBanned: false, captchaPassed: false, forcedSubOk: false,
        referredBy: null, spinPoints: 0, spinPointsSpent: 0, spinCredits: 0, spinCreditsSpent: 0, totalSpins: 0,
        bonusDailySpins: 0, guaranteedDailyPrizes: [], referralMilestoneClaims: 0, dailyPrizeBlockedNextSpin: false,
        dailyStreakDay: 0, dailyClaimedDays: [], language: null, generalReferralToken: randomToken(), createdAt: t,
      },
    },
    { upsert: true, returnDocument: 'after', includeResultMetadata: true },
  );
  const isNew = !(res.lastErrorObject && res.lastErrorObject.updatedExisting);
  let user = res.value;
  if (!user.generalReferralToken) {
    const token = randomToken();
    await c.users.updateOne({ _id: user._id, generalReferralToken: null }, { $set: { generalReferralToken: token } });
    user = await c.users.findOne({ _id: user._id });
  }
  return { user, isNew };
}

export function displayName(u) {
  if (!u) return 'مستخدم';
  if (u.username) return '@' + u.username;
  return [u.firstName, u.lastName].filter(Boolean).join(' ') || 'مستخدم';
}

export const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
