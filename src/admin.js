// Admin API (owner + developers), used by the admin tab of the Mini App.
import { DEFAULT_SETTINGS, displayName, getSettings, isAdmin, now, pointsOps, round3, setSetting } from './db.js';
import { ApiError } from './api.js';
import { normalizeChat, resolveChatAsAdmin, tg } from './tg.js';

const num = (v, name) => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ApiError(`${name} لازم يكون رقم`, 422);
  return n;
};

async function findUser(db, q) {
  const s = String(q || '').trim().replace(/^@/, '');
  if (!s) throw new ApiError('اكتب الآيدي أو اليوزر', 422);
  const u = /^\d+$/.test(s)
    ? await db.prepare('SELECT * FROM users WHERE id = ?').bind(Number(s)).first()
    : await db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').bind(s).first();
  if (!u) throw new ApiError('المستخدم غير موجود', 404);
  return u;
}

export async function handleAdmin(env, path, body, auth) {
  const db = env.DB;
  const role = await isAdmin(env, auth.user.id);
  if (!role) throw new ApiError('للمشرفين فقط', 403, 'FORBIDDEN');
  const me = auth.user.id;

  switch (path) {
    case 'stats': {
      const day = Date.now() - 24 * 3600 * 1000;
      const r = await db.prepare(
        `SELECT COUNT(*) AS users, SUM(created_at > ?) AS new24, SUM(last_seen > ?) AS active24,
                SUM(bot_blocked) AS blocked, ROUND(SUM(points), 2) AS points FROM users`
      ).bind(day, day).first();
      const refs = await db.prepare("SELECT COUNT(*) AS n FROM referrals WHERE status = 'qualified'").first();
      const tasks = await db.prepare('SELECT COUNT(*) AS n FROM user_tasks WHERE revoked = 0').first();
      return { ...r, refs: refs.n, taskClaims: tasks.n, role };
    }

    // ---------- tasks
    case 'tasks/list': {
      const { results } = await db.prepare(
        `SELECT t.*, (SELECT COUNT(*) FROM user_tasks ut WHERE ut.task_id = t.id AND ut.revoked = 0) AS done FROM tasks t ORDER BY t.id DESC`
      ).all();
      return { tasks: results };
    }
    case 'tasks/add': {
      const type = ['channel', 'folder', 'link'].includes(body.type) ? body.type : 'channel';
      const reward = round3(num(body.reward, 'النقاط'));
      if (reward < 0) throw new ApiError('النقاط لازم تكون صفر أو أكثر', 422);
      let chatId = null, url = String(body.url || '').trim() || null, title = String(body.title || '').trim();
      if (type === 'link') {
        if (!/^https?:\/\//i.test(url || '')) throw new ApiError('اكتب رابط يبدأ بـ https://', 422);
      } else {
        const chat = await resolveChatAsAdmin(env, body.chat);
        if (!chat.ok) throw new ApiError(chat.error, 422);
        chatId = chat.id;
        if (type === 'folder') {
          if (!/^https:\/\/t\.me\/(addlist|joinchat)\//i.test(url || '')) throw new ApiError('رابط المجلد لازم يبدأ بـ https://t.me/addlist/', 422);
        } else {
          url = url || chat.url;
          if (!url) throw new ApiError('القناة خاصة: حط رابط الدعوة بخانة الرابط', 422);
        }
        title = title || chat.title;
      }
      if (!title) throw new ApiError('اكتب عنوان المهمة', 422);
      const r = await db.prepare('INSERT INTO tasks(type, title, chat_id, url, reward, active, created_at) VALUES(?, ?, ?, ?, ?, 1, ?)')
        .bind(type, title, chatId, url, reward, now()).run();
      return { ok: true, id: r.meta.last_row_id };
    }
    case 'tasks/update': {
      const id = Number(body.id);
      if (body.active !== undefined) await db.prepare('UPDATE tasks SET active = ? WHERE id = ?').bind(body.active ? 1 : 0, id).run();
      if (body.reward !== undefined) await db.prepare('UPDATE tasks SET reward = ? WHERE id = ?').bind(round3(num(body.reward, 'النقاط')), id).run();
      if (body.title) await db.prepare('UPDATE tasks SET title = ? WHERE id = ?').bind(String(body.title).trim(), id).run();
      return { ok: true };
    }
    case 'tasks/delete': {
      const id = Number(body.id);
      await db.batch([
        db.prepare('DELETE FROM tasks WHERE id = ?').bind(id),
        db.prepare('DELETE FROM user_tasks WHERE task_id = ?').bind(id),
        db.prepare('DELETE FROM task_starts WHERE task_id = ?').bind(id),
      ]);
      return { ok: true };
    }

    // ---------- forced subscription
    case 'forced/list': {
      const { results } = await db.prepare('SELECT * FROM forced_chats ORDER BY rowid').all();
      return { chats: results };
    }
    case 'forced/add': {
      const chat = await resolveChatAsAdmin(env, body.chat);
      if (!chat.ok) throw new ApiError(chat.error, 422);
      const url = String(body.url || '').trim() || chat.url;
      await db.prepare('INSERT INTO forced_chats(chat_id, title, url, active) VALUES(?, ?, ?, 1) ON CONFLICT(chat_id) DO UPDATE SET title = excluded.title, url = excluded.url, active = 1')
        .bind(chat.id, chat.title, url).run();
      await db.prepare('UPDATE users SET forced_ok_at = 0').run();
      return { ok: true };
    }
    case 'forced/delete': {
      await db.prepare('DELETE FROM forced_chats WHERE chat_id = ?').bind(String(body.chatId)).run();
      return { ok: true };
    }

    // ---------- users
    case 'users/find': {
      const u = await findUser(db, body.q);
      const refs = await db.prepare("SELECT COUNT(*) AS n FROM referrals WHERE referrer = ? AND status = 'qualified'").bind(u.id).first();
      return { user: { id: u.id, name: displayName(u), points: round3(u.points), banned: !!u.is_banned, banReason: u.ban_reason, refs: refs.n, blocked: !!u.bot_blocked, createdAt: u.created_at } };
    }
    case 'users/points': {
      const u = await findUser(db, body.q);
      const amount = round3(num(body.amount, 'المبلغ'));
      if (!amount) throw new ApiError('المبلغ لازم ما يكون صفر', 422);
      await db.batch(pointsOps(db, u.id, amount, String(body.reason || '').trim() || (amount > 0 ? 'إضافة من الإدارة' : 'خصم من الإدارة'), { floorZero: true }));
      const fresh = await db.prepare('SELECT points FROM users WHERE id = ?').bind(u.id).first();
      return { ok: true, points: round3(fresh.points) };
    }
    case 'users/ban': {
      const u = await findUser(db, body.q);
      if (Number(env.OWNER_ID) === u.id) throw new ApiError('ما تكدر تحظر المالك', 403);
      await db.prepare('UPDATE users SET is_banned = ?, ban_reason = ? WHERE id = ?').bind(body.ban ? 1 : 0, body.ban ? String(body.reason || '') : null, u.id).run();
      return { ok: true };
    }

    // ---------- settings
    case 'settings/get':
      return { settings: await getSettings(db) };
    case 'settings/set': {
      for (const [k, v] of Object.entries(body.settings || {})) {
        if (!(k in DEFAULT_SETTINGS)) continue;
        if (k === 'news_channel') { await setSetting(db, k, v ? normalizeChat(v) || '' : ''); continue; }
        await setSetting(db, k, String(v).trim());
      }
      return { settings: await getSettings(db) };
    }

    // ---------- admins (owner only)
    case 'admins/list': {
      const { results } = await db.prepare('SELECT a.id, a.role, u.username, u.first_name FROM admins a LEFT JOIN users u ON u.id = a.id').all();
      return { admins: results.map((a) => ({ id: a.id, role: a.role, name: displayName(a) })), ownerId: Number(env.OWNER_ID) };
    }
    case 'admins/add': {
      if (role !== 'owner') throw new ApiError('المالك بس يكدر يضيف مشرفين', 403);
      const u = await findUser(db, body.q);
      await db.prepare("INSERT INTO admins(id, role) VALUES(?, 'developer') ON CONFLICT(id) DO NOTHING").bind(u.id).run();
      return { ok: true };
    }
    case 'admins/delete': {
      if (role !== 'owner') throw new ApiError('المالك بس يكدر يحذف مشرفين', 403);
      await db.prepare('DELETE FROM admins WHERE id = ?').bind(Number(body.id)).run();
      return { ok: true };
    }

    // ---------- broadcast (sent a little every minute by the cron)
    case 'broadcast/create': {
      const text = String(body.text || '').trim();
      if (!text) throw new ApiError('اكتب الرسالة', 422);
      const running = await db.prepare("SELECT id FROM broadcasts WHERE status = 'running'").first();
      if (running) throw new ApiError('اكو إذاعة شغالة، انتظرها تخلص', 409);
      if (body.test) {
        const r = await tg(env, 'sendMessage', { chat_id: me, text, parse_mode: 'HTML' });
        if (!r.ok) throw new ApiError('الرسالة بيها خطأ بالتنسيق: ' + (r.description || ''), 422);
        return { ok: true, test: true };
      }
      await db.prepare('INSERT INTO broadcasts(text, created_by, created_at) VALUES(?, ?, ?)').bind(text, me, now()).run();
      return { ok: true };
    }
    case 'broadcast/status': {
      const b = await db.prepare('SELECT id, status, sent, failed, created_at FROM broadcasts ORDER BY id DESC LIMIT 1').first();
      const total = await db.prepare('SELECT COUNT(*) AS n FROM users WHERE bot_blocked = 0').first();
      return { last: b || null, audience: total.n };
    }
    case 'broadcast/stop': {
      await db.prepare("UPDATE broadcasts SET status = 'stopped' WHERE status = 'running'").run();
      return { ok: true };
    }

    // ---------- one-time import from the old Railway bot
    case 'import': {
      if (role !== 'owner') throw new ApiError('المالك بس يكدر ينقل البيانات', 403);
      return importStep(env, body);
    }

    default:
      throw new ApiError('Not found', 404, 'NOT_FOUND');
  }
}

const IMPORT_ORDER = ['admins', 'forced', 'tasks', 'users', 'referrals', 'user_tasks'];
const PAGE = 200;

// D1 allows only a few queries per request on the free plan, so each page goes in as ONE
// multi-row statement with escaped literal values (numbers checked, strings quoted).
function lit(v) {
  if (v === null || v === undefined || v === '') return 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new ApiError('قيمة غير صالحة بالبيانات', 422); return String(v); }
  return "'" + String(v).slice(0, 500).replace(/'/g, "''") + "'";
}
const int = (v) => { const n = Number(v); if (!Number.isSafeInteger(n)) throw new ApiError('آيدي غير صالح بالبيانات', 422); return n; };
const optInt = (v) => (v === null || v === undefined ? null : int(v));
const values = (rows) => rows.map((r) => '(' + r.map(lit).join(',') + ')').join(',');

async function importStep(env, body) {
  const db = env.DB;
  const base = String(body.url || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\//.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(base)) throw new ApiError('رابط السيرفر القديم لازم يبدأ بـ https://', 422);
  const what = IMPORT_ORDER.includes(body.what) ? body.what : 'admins';
  const skip = Math.max(0, Number(body.skip) || 0);
  const u = `${base}/api/migration/export?what=${what}&skip=${skip}&limit=${PAGE}&key=${encodeURIComponent(String(body.key || ''))}`;
  let data;
  try {
    const r = await fetch(u);
    if (r.status === 403) throw new ApiError('مفتاح النقل غلط أو MIGRATION_KEY مو مضبوط بالسيرفر القديم', 403);
    data = await r.json();
    if (!data.ok) throw new ApiError('السيرفر القديم رجع خطأ: ' + (data.code || r.status), 502);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError('ما كدرت أوصل للسيرفر القديم. تأكد من الرابط وإنه شغال.', 502);
  }
  const rows = data.rows || [];
  const t = now();
  let sql = null;
  if (!rows.length) {
    // nothing on this page
  } else if (what === 'admins') {
    sql = `INSERT INTO admins(id, role) VALUES ${values(rows.map((a) => [int(a.id), 'developer']))} ON CONFLICT(id) DO NOTHING`;
  } else if (what === 'forced') {
    sql = `INSERT INTO forced_chats(chat_id, title, url, active) VALUES ${values(rows.map((c) => [normalizeChat(c.chatId) || String(c.chatId), c.title, c.url, c.active ? 1 : 0]))}
           ON CONFLICT(chat_id) DO NOTHING`;
  } else if (what === 'tasks') {
    // Profile-name/bio tasks don't exist any more; subscription → channel.
    const list = rows.filter((k) => k.type === 'subscription' || k.type === 'folder');
    if (list.length) sql = `INSERT INTO tasks(old_id, type, title, chat_id, url, reward, active, created_at) VALUES ${values(list.map((k) => [
      String(k.oldId), k.type === 'folder' ? 'folder' : 'channel', k.title || 'مهمة', normalizeChat(k.chatId) || k.chatId, k.url, round3(k.reward || 0), k.active ? 1 : 0, t]))}
      ON CONFLICT(old_id) DO NOTHING`;
  } else if (what === 'users') {
    sql = `INSERT INTO users(id, username, first_name, last_name, photo_url, points, ref_token, is_banned, ban_reason, captcha_ok,
                             daily_day, daily_last, bot_blocked, last_seen, created_at)
      VALUES ${values(rows.map((x) => [int(x.id), x.username, x.firstName, x.lastName, x.photoUrl, round3(Number(x.points) || 0), x.refToken,
        x.isBanned ? 1 : 0, x.banReason, x.captchaOk ? 1 : 0, Number(x.dailyDay) || 0, optInt(x.dailyLast), x.botBlocked ? 1 : 0, optInt(x.lastSeen), optInt(x.createdAt) ?? t]))}
      ON CONFLICT(id) DO UPDATE SET points = excluded.points, ref_token = COALESCE(excluded.ref_token, users.ref_token),
        is_banned = excluded.is_banned, ban_reason = excluded.ban_reason, captcha_ok = MAX(users.captcha_ok, excluded.captcha_ok),
        daily_day = excluded.daily_day, daily_last = excluded.daily_last, created_at = MIN(users.created_at, excluded.created_at)`;
  } else if (what === 'referrals') {
    // Old invites keep counting but never pay again (rewardable = 0).
    sql = `INSERT INTO referrals(invitee, referrer, status, rewardable, created_at) VALUES ${values(rows.map((r) => [
      int(r.invitee), int(r.referrer), r.status === 'qualified' ? 'qualified' : r.status === 'pending' ? 'pending' : 'rejected', 0, optInt(r.createdAt) ?? t]))}
      ON CONFLICT(invitee) DO NOTHING`;
  } else if (what === 'user_tasks') {
    const { results } = await db.prepare('SELECT id, old_id, reward FROM tasks WHERE old_id IS NOT NULL').all();
    const map = new Map(results.map((r) => [r.old_id, r]));
    const list = rows.filter((ut) => map.has(ut.taskOldId));
    if (list.length) sql = `INSERT INTO user_tasks(user_id, task_id, reward, created_at) VALUES ${values(list.map((ut) => {
      const task = map.get(ut.taskOldId);
      return [int(ut.userId), task.id, task.reward, optInt(ut.at) ?? t];
    }))} ON CONFLICT DO NOTHING`;
  }
  if (sql) await db.prepare(sql).run();
  if (what === 'referrals' && rows.length) {
    await db.prepare(`UPDATE users SET referred_by = (SELECT referrer FROM referrals WHERE invitee = users.id)
                      WHERE referred_by IS NULL AND id IN (${rows.map((r) => int(r.invitee)).join(',')})`).run();
  }

  const nextSkip = skip + rows.length;
  const doneWhat = rows.length === 0 || nextSkip >= Number(data.total || 0);
  const nextWhat = doneWhat ? IMPORT_ORDER[IMPORT_ORDER.indexOf(what) + 1] || null : what;
  return { what, imported: rows.length, total: data.total, next: nextWhat ? { what: nextWhat, skip: doneWhat ? 0 : nextSkip } : null };
}
