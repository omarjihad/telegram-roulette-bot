// Admin API (owner + developers), used by the admin tab of the Mini App.
import { applyEconomy, addPoints, displayName, escRe, getSettings, isAdmin, oid, round3, setSettings } from './db.js';
import { ApiError, TASK_TYPES, taskView } from './api.js';
import { escapeHtml, normalizeChat, resolveChatAsAdmin, sendMessage, tg } from './tg.js';
import { handleStoreAdmin, panel } from './store.js';
import { periodStats, range } from './notify.js';

// Asks the panel to cancel an order too (not every service allows it; errors are ignored).
const panelCancel = (env, orderId, n) => panel(env, 'cancel', { orders: String(orderId) }, n || 1);
import { handleFundAdmin } from './fund.js';
import { applyRefund, syncStars } from './stars.js';
import { couponView, createCoupon, grantVip, profitStats, vipMembers } from './money.js';
import { audit, auditList, runBackup, testProof } from './extras.js';
import { ticketsAdmin } from './tickets.js';
import { updatesAdmin } from './updates.js';
import { SEGMENTS, broadcastView, createBroadcast, parseButtons, prepButtons, segmentQuery, sendOne } from './broadcast.js';
import { campaignStats } from './fund.js';
import { exportUsers, statsSeries } from './insights.js';

// Admin calls that only read; everything else goes to the audit log.
const READ_ONLY = new Set([
  'stats', 'stats/period', 'stats/series', 'tasks/list', 'forced/list', 'users/find', 'stars/list', 'settings/get', 'admins/list',
  'broadcast/status', 'vip/list', 'updates/list', 'coupons/list', 'audit/list', 'transfers/list', 'tickets/list', 'fund/list', 'fund/stats',
  'store/panel', 'store/services', 'store/search', 'store/orders',
]);

const payView = (p) => ({ chargeId: p.chargeId, stars: p.stars, points: p.points, refunded: !!p.refunded, at: new Date(p.createdAt).getTime() });
const adminOrderView = (o) => ({ id: String(o._id), service: o.serviceName, quantity: o.quantity, cost: o.cost, refunded: o.refunded || 0, status: o.status, link: o.link, at: new Date(o.createdAt).getTime() });

const num = (v, name) => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ApiError(`${name} لازم يكون رقم`, 422);
  return n;
};

async function findUser(c, q) {
  const s = String(q || '').trim().replace(/^@/, '');
  if (!s) throw new ApiError('اكتب الآيدي أو اليوزر', 422);
  const u = /^\d+$/.test(s)
    ? await c.users.findOne({ telegramId: Number(s) })
    : await c.users.findOne({ username: { $regex: `^${escRe(s)}$`, $options: 'i' } });
  if (!u) throw new ApiError('المستخدم غير موجود', 404);
  return u;
}

export async function handleAdmin(x, path, body, auth) {
  const { env, c } = x;
  const role = await isAdmin(env, c, auth.user.id);
  if (!role) throw new ApiError('للمشرفين فقط', 403, 'FORBIDDEN');
  const out = await adminCall(x, path, body, auth, role);
  if (!READ_ONLY.has(path) && path !== 'updates/upload' && path !== 'broadcast/photo' && !(path === 'broadcast/create' && body.test)) {
    await audit(c, { telegramId: auth.user.id, username: auth.user.username, firstName: auth.user.first_name }, path, body);
  }
  return out;
}

async function adminCall(x, path, body, auth, role) {
  const { env, c } = x;
  const me = auth.user.id;
  const t = new Date();

  if (path === 'fund/stats') {
    const k = await c.campaigns.findOne({ _id: oid(body.id) });
    if (!k) throw new ApiError('غير موجود', 404);
    return { stats: await campaignStats(c, k) };
  }
  if (path.startsWith('store/')) return handleStoreAdmin(x, path, body);
  if (path.startsWith('fund/')) return handleFundAdmin(x, path, body);
  if (path.startsWith('tickets/')) return ticketsAdmin(x, path, body, auth.user);
  if (path.startsWith('updates/')) return updatesAdmin(x, path, body, auth.user);

  switch (path) {
    case 'stats': {
      const day = new Date(Date.now() - 24 * 3600 * 1000);
      const [users, new24, active24, blocked, pts, refs, taskClaims, stars] = await Promise.all([
        c.users.countDocuments({}),
        c.users.countDocuments({ createdAt: { $gt: day } }),
        c.users.countDocuments({ lastSeenAt: { $gt: day } }),
        c.users.countDocuments({ botBlocked: true }),
        c.users.aggregate([{ $group: { _id: null, sum: { $sum: '$spinPoints' } } }]).toArray(),
        c.referrals.countDocuments({ status: 'qualified' }),
        c.usertasks.countDocuments({ isRevoked: { $ne: true } }),
        c.payments.aggregate([{ $group: { _id: null, sum: { $sum: '$stars' } } }]).toArray(),
      ]);
      return { users, new24, active24, blocked, points: round3(pts[0] ? pts[0].sum : 0), refs, taskClaims, stars: stars[0] ? stars[0].sum : 0, role };
    }

    case 'stats/period': {
      const r = range(String(body.range || 'today'));
      const [st, profit] = await Promise.all([periodStats(c, r.from, r.to), profitStats(c, await getSettings(c), r.from, r.to)]);
      return { title: r.title, ...st, profit };
    }
    case 'stats/series':
      return statsSeries(c, Math.min(90, Math.max(7, Number(body.days) || 30)));

    // ---------- gift / discount codes
    case 'coupons/list': {
      const list = await c.coupons.find({}).sort({ createdAt: -1 }).limit(60).toArray();
      return { coupons: list.map((k) => couponView(k)) };
    }
    case 'coupons/create': {
      const code = await createCoupon(c, body, me);
      return { ok: true, code, link: env.BOT_USERNAME ? `https://t.me/${String(env.BOT_USERNAME).replace(/^@/, '')}?start=code_${code}` : null };
    }
    case 'coupons/toggle': {
      await c.coupons.updateOne({ _id: String(body.code) }, { $set: { active: !!body.active } });
      return { ok: true };
    }
    case 'coupons/delete': {
      await c.coupons.deleteOne({ _id: String(body.code) });
      return { ok: true };
    }

    // ---------- VIP by hand (gift a month, or end it)
    case 'users/vip': {
      // q 'me' (or empty with self) = the admin themself.
      const u = String(body.q || '').trim() === 'me' || body.self ? await c.users.findOne({ telegramId: auth.user.id }) : await findUser(c, body.q);
      if (!u) throw new ApiError('افتح البوت مرة وحدة أولاً', 404);
      const r = await grantVip(x, auth.user, u, body.days === 'forever' ? 'forever' : Number(body.days) || 0, { notify: body.notify !== false && u.telegramId !== auth.user.id });
      return { ok: true, ...r, name: displayName(u), id: u.telegramId };
    }
    case 'vip/list': return vipMembers(c);

    // ---------- transfers between members
    case 'transfers/list': {
      const list = await c.transfers.find({}).sort({ createdAt: -1 }).limit(60).toArray();
      const ids = [...new Set(list.flatMap((r) => [r.from, r.to]))];
      const people = new Map((await c.users.find({ telegramId: { $in: ids } }).project({ telegramId: 1, username: 1, firstName: 1, lastName: 1 }).toArray()).map((u) => [u.telegramId, u]));
      const fees = await c.transfers.aggregate([{ $group: { _id: null, fee: { $sum: '$fee' }, amount: { $sum: '$amount' }, n: { $sum: 1 } } }]).toArray();
      return {
        total: fees[0] ? { n: fees[0].n, amount: round3(fees[0].amount), fee: round3(fees[0].fee) } : { n: 0, amount: 0, fee: 0 },
        transfers: list.map((r) => ({ from: displayName(people.get(r.from)), fromId: r.from, to: displayName(people.get(r.to)), toId: r.to, amount: r.amount, fee: r.fee, at: new Date(r.createdAt).getTime() })),
      };
    }

    // ---------- audit log, backup, proofs channel, export
    case 'audit/list':
      if (role !== 'owner') throw new ApiError('المالك بس يشوف سجل المشرفين', 403);
      return auditList(c, body);
    case 'backup/now': {
      if (role !== 'owner') throw new ApiError('المالك بس', 403);
      const r = await runBackup(x, { force: true });
      if (!r) throw new ApiError('حدد وين توصل النسخة (OWNER_ID أو قناة النسخ)', 422);
      return { ok: true, text: 'بدت النسخة: يوصلك ملف لكل قسم كل دقيقة 💾' };
    }
    case 'proofs/test':
      return testProof(x);
    case 'users/export': {
      const seg = SEGMENTS[body.segment] ? body.segment : 'all';
      return exportUsers(x, me, seg, segmentQuery(seg));
    }

    // ---------- tasks
    case 'tasks/list': {
      const tasks = await c.tasks.find({ taskType: { $in: TASK_TYPES } }).sort({ createdAt: -1 }).toArray();
      const counts = await c.usertasks.aggregate([{ $match: { isRevoked: { $ne: true } } }, { $group: { _id: '$task', n: { $sum: 1 } } }]).toArray();
      const byTask = new Map(counts.map((r) => [String(r._id), r.n]));
      return { tasks: tasks.map((k) => ({ ...taskView(k), active: !!k.isActive, done: byTask.get(String(k._id)) || 0 })) };
    }
    case 'tasks/add': {
      const type = ['channel', 'folder', 'link'].includes(body.type) ? body.type : 'channel';
      const reward = round3(num(body.reward, 'النقاط'));
      if (reward < 0) throw new ApiError('النقاط لازم تكون صفر أو أكثر', 422);
      let url = String(body.url || '').trim() || null;
      let title = String(body.title || '').trim();
      const doc = { taskType: type === 'channel' ? 'subscription' : type, rewardPoints: reward, isActive: true, createdBy: me, createdAt: t, updatedAt: t, chatType: 'unknown' };
      if (type === 'link') {
        if (!/^https?:\/\//i.test(url || '')) throw new ApiError('اكتب رابط يبدأ بـ https://', 422);
        doc.url = url;
        doc.chatId = `link:${Date.now()}`;
      } else {
        const chat = await resolveChatAsAdmin(env, body.chat);
        if (!chat.ok) throw new ApiError(chat.error, 422);
        doc.chatType = chat.type === 'channel' ? 'channel' : 'group';
        if (type === 'folder') {
          if (!/^https:\/\/t\.me\/(addlist|joinchat)\//i.test(url || '')) throw new ApiError('رابط المجلد لازم يبدأ بـ https://t.me/addlist/', 422);
          doc.chatId = `folder:${me}:${Date.now()}`;
          doc.verificationChatId = chat.id;
          doc.folderLink = url;
        } else {
          url = url || chat.url;
          if (!url) throw new ApiError('القناة خاصة: حط رابط الدعوة بخانة الرابط', 422);
          doc.chatId = chat.id;
          doc.inviteLink = url;
        }
        title = title || chat.title;
      }
      if (!title) throw new ApiError('اكتب عنوان المهمة', 422);
      doc.title = title;
      const r = await c.tasks.insertOne(doc);
      return { ok: true, id: String(r.insertedId) };
    }
    case 'tasks/update': {
      const id = oid(body.id);
      const $set = { updatedAt: t };
      if (body.active !== undefined) $set.isActive = !!body.active;
      if (body.reward !== undefined) $set.rewardPoints = round3(num(body.reward, 'النقاط'));
      if (body.title) $set.title = String(body.title).trim();
      await c.tasks.updateOne({ _id: id }, { $set });
      return { ok: true };
    }
    case 'tasks/delete': {
      const id = oid(body.id);
      await c.tasks.deleteOne({ _id: id });
      await c.usertasks.deleteMany({ task: id });
      await c.starts.deleteMany({ task: String(body.id) });
      return { ok: true };
    }

    // ---------- forced subscription
    case 'forced/list': {
      const chats = await c.forced.find({}).toArray();
      return { chats: chats.map((ch) => ({ chat_id: ch.chatId, title: ch.title, url: ch.inviteLink, active: ch.isActive })) };
    }
    case 'forced/add': {
      const chat = await resolveChatAsAdmin(env, body.chat);
      if (!chat.ok) throw new ApiError(chat.error, 422);
      const url = String(body.url || '').trim() || chat.url;
      await c.forced.updateOne(
        { chatId: chat.id },
        { $set: { title: chat.title, inviteLink: url, type: chat.type === 'channel' ? 'channel' : 'group', isActive: true, updatedAt: t }, $setOnInsert: { addedBy: me, createdAt: t } },
        { upsert: true },
      );
      await c.users.updateMany({ mfForcedOkAt: { $gt: 0 } }, { $set: { mfForcedOkAt: 0 } });
      return { ok: true };
    }
    case 'forced/delete': {
      await c.forced.deleteOne({ chatId: String(body.chatId) });
      return { ok: true };
    }

    // ---------- users
    case 'users/find': {
      const u = await findUser(c, body.q);
      const id = u.telegramId;
      const ledgerSum = await c.ledger.aggregate([{ $match: { telegramId: id } }, { $group: { _id: null, sum: { $sum: '$amount' }, n: { $sum: 1 } } }]).toArray();
      const [refs, payments, orders, ledger, campaigns, tasks] = await Promise.all([
        c.referrals.countDocuments({ referrerTelegramId: id, status: 'qualified' }),
        c.payments.find({ telegramId: id }).sort({ createdAt: -1 }).limit(10).toArray(),
        c.orders.find({ telegramId: id }).sort({ createdAt: -1 }).limit(10).toArray(),
        c.ledger.find({ telegramId: id }).sort({ createdAt: -1 }).limit(30).toArray(),
        c.campaigns.countDocuments({ ownerId: id }),
        c.usertasks.countDocuments({ telegramId: id, isRevoked: { $ne: true } }),
      ]);
      return {
        user: {
          id, name: displayName(u), points: round3(u.spinPoints), banned: !!u.isBanned, banReason: u.banReason || null, refs, blocked: !!u.botBlocked,
          campaigns, tasks, ledgerSum: round3(ledgerSum[0] ? ledgerSum[0].sum : 0), ledgerCount: ledgerSum[0] ? ledgerSum[0].n : 0, createdAt: u.createdAt ? new Date(u.createdAt).getTime() : null, lastSeen: u.lastSeenAt ? new Date(u.lastSeenAt).getTime() : null,
          payments: payments.map(payView), orders: orders.map(adminOrderView), ledger: ledger.map((l) => ({ amount: l.amount, reason: l.reason, at: new Date(l.createdAt).getTime() })),
        },
      };
    }
    case 'users/message': {
      const u = await findUser(c, body.q);
      const text = String(body.text || '').trim();
      if (!text) throw new ApiError('اكتب الرسالة', 422);
      const r = await sendMessage(env, c, u.telegramId, `📩 <b>رسالة من الإدارة</b>\n\n${escapeHtml(text)}`);
      if (!r.ok) throw new ApiError(r.error_code === 403 ? 'المستخدم حاظر البوت' : 'ما وصلت: ' + (r.description || ''), 422);
      return { ok: true };
    }

    // ---------- Telegram Stars payments
    case 'stars/list': {
      const list = await c.payments.find({}).sort({ createdAt: -1 }).limit(40).toArray();
      const people = await c.users.find({ telegramId: { $in: list.map((p) => p.telegramId) } }).project({ telegramId: 1, username: 1, firstName: 1 }).toArray();
      const byId = new Map(people.map((p) => [p.telegramId, p]));
      const total = await c.payments.aggregate([{ $match: { refunded: { $ne: true } } }, { $group: { _id: null, stars: { $sum: '$stars' } } }]).toArray();
      return { total: total[0] ? total[0].stars : 0, payments: list.map((p) => ({ ...payView(p), user: displayName(byId.get(p.telegramId)), userId: p.telegramId })) };
    }
    case 'stars/refund': {
      // Gives the stars back through Telegram and takes the points back (the balance may go below zero).
      const p = await c.payments.findOne({ chargeId: String(body.chargeId) });
      if (!p) throw new ApiError('الدفعة غير موجودة', 404);
      if (p.refunded) throw new ApiError('هاي الدفعة مرجّعة من قبل', 409);
      const r = await tg(env, 'refundStarPayment', { user_id: p.telegramId, telegram_payment_charge_id: p.chargeId });
      // Already refunded somewhere else? Still take the points back.
      if (!r.ok && !/ALREADY_REFUNDED/i.test(r.description || '')) throw new ApiError('تيليجرام رفض الإرجاع: ' + (r.description || ''), 422);
      await applyRefund(x, p.chargeId, { by: me });
      return { ok: true };
    }
    case 'stars/sync': {
      const r = await syncStars(x);
      return { ok: true, fixed: r.refunded, credited: r.credited };
    }

    // ---------- rashq orders: give the points back by hand
    case 'orders/refund': {
      const o = await c.orders.findOne({ _id: oid(body.id) });
      if (!o) throw new ApiError('الطلب غير موجود', 404);
      const left = round3(o.cost - (o.refunded || 0));
      if (left <= 0) throw new ApiError('نقاط هذا الطلب راجعة من قبل', 409);
      const once = await c.orders.updateOne(
        { _id: o._id, status: o.status, refunded: o.refunded ? o.refunded : { $in: [0, null] } },
        { $set: { status: 'canceled', refunded: o.cost, refundedBy: me, updatedAt: t } },
      );
      if (!once.modifiedCount) throw new ApiError('الطلب تغيّر هسه، حدّث الصفحة وشوفه', 409);
      if (o.providerOrderId) await panelCancel(env, o.providerOrderId, o.panel).catch(() => {});
      await addPoints(c, o.telegramId, left, `استرجاع من الإدارة: ${o.serviceName}`);
      await sendMessage(env, c, o.telegramId, `↩️ رجعتلك <b>${left}</b> نقطة عن طلب <b>${escapeHtml(o.serviceName)}</b>.`);
      return { ok: true, refund: left };
    }
    case 'users/points': {
      const u = await findUser(c, body.q);
      const amount = round3(num(body.amount, 'المبلغ'));
      if (!amount) throw new ApiError('المبلغ لازم ما يكون صفر', 422);
      const reason = String(body.reason || '').trim() || (amount > 0 ? 'إضافة من الإدارة' : 'خصم من الإدارة');
      await addPoints(c, u.telegramId, amount, reason, { floorZero: true });
      if (body.notify) {
        await sendMessage(env, c, u.telegramId, amount > 0 ? `🎁 انضافت لك <b>${amount}</b> نقطة من الإدارة.\n${escapeHtml(reason)}` : `➖ انخصمت منك <b>${-amount}</b> نقطة من الإدارة.\n${escapeHtml(reason)}`);
      }
      const fresh = await c.users.findOne({ _id: u._id });
      return { ok: true, points: round3(fresh.spinPoints) };
    }
    case 'users/ban': {
      const u = await findUser(c, body.q);
      if (Number(env.OWNER_ID) === u.telegramId) throw new ApiError('ما تكدر تحظر المالك', 403);
      await c.users.updateOne({ _id: u._id }, body.ban
        ? { $set: { isBanned: true, banReason: String(body.reason || ''), bannedAt: t, bannedBy: me } }
        : { $set: { isBanned: false, banReason: null, bannedAt: null } });
      return { ok: true };
    }

    // ---------- settings
    case 'settings/get':
      return { settings: await getSettings(c) };
    case 'settings/set': {
      const v = { ...(body.settings || {}) };
      if ('news_channel' in v) v.news_channel = v.news_channel ? normalizeChat(v.news_channel) || '' : '';
      await setSettings(c, v);
      return { settings: await getSettings(c) };
    }

    case 'economy/apply': {
      if (role !== 'owner') throw new ApiError('المالك بس يكدر يغيّر نظام النقاط', 403);
      const r = await applyEconomy(c, { tasks: !!body.tasks });
      return { ok: true, ...r, settings: await getSettings(c) };
    }

    // ---------- admins (owner only)
    case 'admins/list': {
      const admins = await c.admins.find({}).toArray();
      const people = await c.users.find({ telegramId: { $in: admins.map((a) => a.telegramId) } }).toArray();
      const byId = new Map(people.map((p) => [p.telegramId, p]));
      return { admins: admins.map((a) => ({ id: a.telegramId, role: a.role, name: displayName(byId.get(a.telegramId) || { username: a.username }) })), ownerId: Number(env.OWNER_ID) };
    }
    case 'admins/add': {
      if (role !== 'owner') throw new ApiError('المالك بس يكدر يضيف مشرفين', 403);
      const u = await findUser(c, body.q);
      await c.admins.updateOne({ telegramId: u.telegramId }, { $setOnInsert: { telegramId: u.telegramId, username: u.username || null, role: 'developer', addedBy: me, createdAt: t, updatedAt: t } }, { upsert: true });
      return { ok: true };
    }
    case 'admins/delete': {
      if (role !== 'owner') throw new ApiError('المالك بس يكدر يحذف مشرفين', 403);
      await c.admins.deleteOne({ telegramId: Number(body.id) });
      return { ok: true };
    }

    // ---------- broadcast (sent a little every minute by the cron): text or photo, buttons, segment, time
    case 'broadcast/create': {
      const text = String(body.text || '').trim();
      const photo = String(body.photo || '').trim() || null;
      if (!text && !photo) throw new ApiError('اكتب الرسالة', 422);
      if (photo && !/^https:\/\//i.test(photo) && !/^[\w-]{20,}$/.test(photo)) throw new ApiError('ارفع الصورة مرة ثانية', 422);
      if (text.length > (photo ? 1024 : 4096)) throw new ApiError(photo ? 'الكلام ويا الصورة أقصى شي 1024 حرف' : 'الرسالة طويلة (أقصى شي 4096 حرف)', 422);
      const b = { text, photo, buttons: parseButtons(body.buttons), openBtn: body.openBtn !== false, segment: body.segment };
      if (body.test) {
        const r = await sendOne(env, { ...b, buttons: await prepButtons(c, b.buttons) }, me);
        if (!r.ok) throw new ApiError('الرسالة بيها خطأ: ' + (r.description || ''), 422);
        return { ok: true, test: true };
      }
      return createBroadcast(x, b, me);
    }
    case 'broadcast/photo': { // a picture from the admin's phone → Telegram file_id, reused for every member
      const m = String(body.data || '').match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
      if (!m) throw new ApiError('الصورة لازم تكون JPG أو PNG', 422);
      const bytes = Uint8Array.from(atob(m[2]), (ch) => ch.charCodeAt(0));
      if (bytes.length > 4.5 * 1024 * 1024) throw new ApiError('الصورة كبيرة، اختار وحدة أصغر', 422);
      const form = new FormData();
      form.append('chat_id', String(me));
      form.append('caption', '🖼 صورة الإذاعة (تنحذف تلقائياً)');
      form.append('disable_notification', 'true');
      form.append('photo', new Blob([bytes], { type: 'image/' + m[1] }), 'broadcast.' + (m[1] === 'jpeg' ? 'jpg' : m[1]));
      let r;
      try { r = await (await fetch(`${env.TG_API_BASE || 'https://api.telegram.org'}/bot${env.BOT_TOKEN}/sendPhoto`, { method: 'POST', body: form })).json(); }
      catch (e) { r = { ok: false, description: String(e) }; }
      if (!r.ok || !r.result || !r.result.photo) throw new ApiError('ما كدرت أرفع الصورة: ' + (r.description || 'افتح البوت مرة ودز /start'), 422);
      await tg(env, 'deleteMessage', { chat_id: me, message_id: r.result.message_id });
      return { ok: true, photo: r.result.photo[r.result.photo.length - 1].file_id };
    }
    case 'broadcast/count': {
      const seg = SEGMENTS[body.segment] ? body.segment : 'all';
      return { count: await c.users.countDocuments(segmentQuery(seg)) };
    }
    case 'broadcast/status': {
      const list = await c.broadcasts.find({}).sort({ createdAt: -1 }).limit(8).toArray();
      const audience = await c.users.countDocuments(segmentQuery('all'));
      const last = list.find((b) => b.status !== 'scheduled') || null;
      return {
        last: last ? { status: last.status, sent: last.sent, failed: last.failed, total: last.total || null } : null, audience,
        list: list.map(broadcastView), segments: Object.entries(SEGMENTS).map(([key, title]) => ({ key, title })),
      };
    }
    case 'broadcast/stop': {
      if (body.id) await c.broadcasts.updateOne({ _id: oid(body.id), status: { $in: ['running', 'scheduled'] } }, { $set: { status: 'stopped' } });
      else await c.broadcasts.updateMany({ status: 'running' }, { $set: { status: 'stopped' } });
      return { ok: true };
    }

    // ---------- fresh start (owner only): members stay, the chosen counters go to zero
    case 'reset': {
      if (role !== 'owner') throw new ApiError('المالك بس يكدر يصفّر البوت', 403);
      if (String(body.confirm || '').trim() !== 'تصفير') throw new ApiError('اكتب كلمة: تصفير', 422);
      const backup = (name) => x.db.collection(name);
      const at = new Date();
      const copy = async (from, to) => {
        const docs = await from.find({}).toArray();
        if (docs.length) await backup(to).insertMany(docs.map(({ _id, ...d }) => ({ ...d, oldId: _id, backupAt: at })));
        return docs.length;
      };
      const done = {};
      if (body.points) {
        // Keep a copy of every balance first, so nothing is lost for good.
        const users = await c.users.find({}).project({ telegramId: 1, spinPoints: 1, dailyStreakDay: 1, dailyLastClaimAt: 1 }).toArray();
        if (users.length) await backup('mfbackup_points').insertMany(users.map(({ _id, ...d }) => ({ ...d, backupAt: at })));
        await copy(c.ledger, 'mfbackup_pointlogs');
        await c.users.updateMany({}, { $set: { spinPoints: 0, spinPointsSpent: 0, dailyStreakDay: 0, dailyLastClaimAt: null, mfAdCount: 0, mfAdDay: null } });
        await c.ledger.deleteMany({});
        done.points = users.length;
      }
      if (body.referrals) {
        done.referrals = await copy(c.referrals, 'mfbackup_referrals');
        await c.referrals.deleteMany({});
        await c.users.updateMany({}, { $set: { referredBy: null, referralMilestoneClaims: 0 } });
      }
      if (body.tasks) {
        done.tasks = await copy(c.usertasks, 'mfbackup_usertasks');
        await c.usertasks.deleteMany({});
        await c.starts.deleteMany({});
      }
      return { ok: true, done };
    }

    default:
      throw new ApiError(`أمر غير معروف (${path}): حدّث البوت وجرّب مرة ثانية`, 404, 'NOT_FOUND');
  }
}
