// Mini App API for members. Every call is signed with Telegram initData.
import { baghdadDay, displayName, getSettings, isAdmin, now, pointsOps, round3, upsertUser } from './db.js';
import { missingForcedChats, newCaptcha, parseRefToken, qualifyReferral, refLink, registerReferral } from './logic.js';
import { checkMember } from './tg.js';

const DAY = 24 * 3600 * 1000;

export class ApiError extends Error {
  constructor(message, status = 400, code = 'ERROR') { super(message); this.status = status; this.code = code; }
}

function dailyState(user, s) {
  const rewards = String(s.daily_rewards).split(',').map(Number).filter((n) => n >= 0);
  const last = user.daily_last || 0;
  const elapsed = now() - last;
  const canClaim = !last || elapsed >= DAY;
  // Missing a day (more than 48h) restarts the streak.
  const broken = last && elapsed >= 2 * DAY;
  const nextDay = broken || !user.daily_day ? 1 : (user.daily_day % rewards.length) + 1;
  return { rewards, day: canClaim ? nextDay : user.daily_day, canClaim, nextAt: canClaim ? null : last + DAY };
}

function adsState(user, s) {
  const today = baghdadDay();
  const used = user.ad_day === today ? user.ad_count : 0;
  const limit = Number(s.ad_daily_limit) || 0;
  return { blockId: s.adsgram_block_id || null, reward: Number(s.ad_reward) || 0, left: Math.max(0, limit - used), limit };
}

/** Runs the gates; returns { user, gate } where gate is null when the user may use the app. */
async function enter(env, auth, s) {
  const { user, isNew } = await upsertUser(env.DB, auth.user);
  if (isNew) await registerReferral(env.DB, user, parseRefToken(auth.startParam), true);
  const admin = await isAdmin(env, user.id);
  if (user.is_banned) return { user, admin, gate: { type: 'banned', reason: user.ban_reason || null } };
  if (s.maintenance === '1' && !admin) return { user, admin, gate: { type: 'maintenance' } };
  if (!user.captcha_ok) return { user, admin, gate: { type: 'captcha', captcha: await newCaptcha(env.DB, user.id) } };
  const missing = await missingForcedChats(env, user);
  if (missing.length) return { user, admin, gate: { type: 'forced', chats: missing } };
  return { user, admin, gate: null };
}

async function requireUser(env, auth) {
  const s = await getSettings(env.DB);
  const { user, admin, gate } = await enter(env, auth, s);
  if (gate) throw new ApiError('أكمل خطوات الدخول أولاً', 403, 'GATE');
  return { user, admin, s };
}

export async function handleApi(env, ctx, path, body, auth) {
  const db = env.DB;
  switch (path) {
    case 'me': {
      const s = await getSettings(db);
      const { user, admin, gate } = await enter(env, auth, s);
      if (gate) return { gate };
      ctx.waitUntil(qualifyReferral(env, user).catch(() => {}));
      const [refs, tasks] = await Promise.all([
        db.prepare("SELECT COUNT(*) AS n FROM referrals WHERE referrer = ? AND status = 'qualified'").bind(user.id).first(),
        db.prepare('SELECT COUNT(*) AS n FROM user_tasks WHERE user_id = ? AND revoked = 0').bind(user.id).first(),
      ]);
      return {
        gate: null,
        isAdmin: !!admin,
        user: { id: user.id, name: displayName(user), firstName: user.first_name, username: user.username, photo: user.photo_url, points: round3(user.points) },
        stats: { refs: refs.n, tasks: tasks.n },
        daily: dailyState(user, s),
        ads: adsState(user, s),
        refLink: refLink(env, user),
        newsChannel: s.news_channel || null,
      };
    }

    case 'captcha': {
      const { user } = await upsertUser(db, auth.user);
      const row = await db.prepare('SELECT * FROM captcha WHERE user_id = ?').bind(user.id).first();
      if (!row) return { ok: false, captcha: await newCaptcha(db, user.id) };
      if (Number(body.answer) === row.answer) {
        await db.batch([
          db.prepare('UPDATE users SET captcha_ok = 1 WHERE id = ?').bind(user.id),
          db.prepare('DELETE FROM captcha WHERE user_id = ?').bind(user.id),
        ]);
        return { ok: true };
      }
      return { ok: false, captcha: await newCaptcha(db, user.id) };
    }

    case 'forced/check': {
      const { user } = await upsertUser(db, auth.user);
      const missing = await missingForcedChats(env, user, { force: true });
      return { ok: missing.length === 0, chats: missing };
    }

    case 'daily/claim': {
      const { user, s } = await requireUser(env, auth);
      const d = dailyState(user, s);
      if (!d.canClaim) throw new ApiError('استلمت جائزة اليوم، ارجع باچر', 409, 'ALREADY');
      const reward = round3(d.rewards[d.day - 1] || 0);
      // The daily_last condition stops two taps at once from paying twice.
      const res = await db.prepare('UPDATE users SET daily_day = ?, daily_last = ? WHERE id = ? AND COALESCE(daily_last, 0) = ?')
        .bind(d.day, now(), user.id, user.daily_last || 0).run();
      if (!res.meta.changes) throw new ApiError('استلمت جائزة اليوم، ارجع باچر', 409, 'ALREADY');
      if (reward > 0) await db.batch(pointsOps(db, user.id, reward, `الدخول اليومي - اليوم ${d.day}`));
      return { ok: true, reward, day: d.day };
    }

    case 'tasks': {
      const { user, s } = await requireUser(env, auth);
      const { results } = await db.prepare(
        `SELECT t.id, t.type, t.title, t.url, t.reward,
                CASE WHEN ut.revoked = 0 THEN 1 ELSE 0 END AS done
         FROM tasks t LEFT JOIN user_tasks ut ON ut.task_id = t.id AND ut.user_id = ?
         WHERE t.active = 1 ORDER BY done ASC, t.id DESC`
      ).bind(user.id).all();
      return { tasks: results.map((t) => ({ ...t, done: !!t.done })), linkWait: Number(s.link_task_wait) || 10, ads: adsState(user, s) };
    }

    case 'tasks/start': {
      const { user } = await requireUser(env, auth);
      await db.prepare('INSERT INTO task_starts(user_id, task_id, at) VALUES(?, ?, ?) ON CONFLICT DO NOTHING')
        .bind(user.id, Number(body.id), now()).run();
      return { ok: true };
    }

    case 'tasks/claim': {
      const { user, s } = await requireUser(env, auth);
      const task = await db.prepare('SELECT * FROM tasks WHERE id = ? AND active = 1').bind(Number(body.id)).first();
      if (!task) throw new ApiError('المهمة غير موجودة', 404, 'NOT_FOUND');
      const prev = await db.prepare('SELECT revoked FROM user_tasks WHERE user_id = ? AND task_id = ?').bind(user.id, task.id).first();
      if (prev && !prev.revoked) throw new ApiError('أخذت نقاط هاي المهمة من قبل', 409, 'ALREADY');

      if (task.type === 'link') {
        const st = await db.prepare('SELECT at FROM task_starts WHERE user_id = ? AND task_id = ?').bind(user.id, task.id).first();
        const wait = (Number(s.link_task_wait) || 10) * 1000;
        if (!st) throw new ApiError('افتح الرابط أولاً', 403, 'NOT_DONE');
        if (now() - st.at < wait) throw new ApiError(`انتظر ${Math.ceil((wait - (now() - st.at)) / 1000)} ثانية بعد`, 403, 'WAIT');
      } else {
        const r = await checkMember(env, task.chat_id, user.id);
        if (r.unavailable) throw new ApiError('تعذر التحقق حالياً، حاول بعد شوية', 503, 'UNAVAILABLE');
        if (!r.member) throw new ApiError(task.type === 'folder' ? 'أضف المجلد واشترك بقنواته أولاً' : 'اشترك بالقناة أولاً ثم اضغط تحقق', 403, 'NOT_DONE');
      }
      const reward = round3(task.reward);
      const ins = prev
        ? db.prepare('UPDATE user_tasks SET revoked = 0, reward = ?, created_at = ? WHERE user_id = ? AND task_id = ? AND revoked = 1').bind(reward, now(), user.id, task.id)
        : db.prepare('INSERT INTO user_tasks(user_id, task_id, reward, created_at) VALUES(?, ?, ?, ?) ON CONFLICT DO NOTHING').bind(user.id, task.id, reward, now());
      const [res] = await db.batch([ins]);
      if (!res.meta.changes) throw new ApiError('أخذت نقاط هاي المهمة من قبل', 409, 'ALREADY');
      if (reward > 0) await db.batch(pointsOps(db, user.id, reward, `مهمة: ${task.title}`));
      return { ok: true, reward };
    }

    case 'ads/claim': {
      // Used only when ADSGRAM_REWARD_KEY isn't set (Adsgram's server callback is safer).
      if (env.ADSGRAM_REWARD_KEY) return { ok: true, viaCallback: true };
      const { user, s } = await requireUser(env, auth);
      if (user.ad_last && now() - user.ad_last < 15000) throw new ApiError('شوية شوية 🙂', 429, 'SLOW');
      return creditAd(env, user, s);
    }

    case 'referrals': {
      const { user } = await requireUser(env, auth);
      const [counts, recent, top] = await Promise.all([
        db.prepare(`SELECT SUM(status = 'qualified') AS q, SUM(status = 'pending') AS p, COALESCE(SUM(CASE WHEN status='qualified' THEN rewarded END),0) AS earned
                    FROM referrals WHERE referrer = ?`).bind(user.id).first(),
        db.prepare(`SELECT r.status, r.created_at, u.username, u.first_name FROM referrals r LEFT JOIN users u ON u.id = r.invitee
                    WHERE r.referrer = ? ORDER BY r.created_at DESC LIMIT 20`).bind(user.id).all(),
        db.prepare(`SELECT r.referrer AS id, COUNT(*) AS n, u.username, u.first_name FROM referrals r LEFT JOIN users u ON u.id = r.referrer
                    WHERE r.status = 'qualified' GROUP BY r.referrer ORDER BY n DESC LIMIT 10`).all(),
      ]);
      const s = await getSettings(db);
      return {
        link: refLink(env, user),
        reward: Number(s.referral_reward) || 0,
        qualified: counts.q || 0, pending: counts.p || 0, earned: round3(counts.earned || 0),
        recent: recent.results.map((r) => ({ name: displayName(r), status: r.status, at: r.created_at })),
        top: top.results.map((r) => ({ name: displayName(r), n: r.n, me: r.id === user.id })),
      };
    }

    case 'history': {
      const { user } = await requireUser(env, auth);
      const { results } = await db.prepare('SELECT amount, reason, created_at FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT 60').bind(user.id).all();
      return { items: results };
    }

    default:
      throw new ApiError('Not found', 404, 'NOT_FOUND');
  }
}

/** One watched ad = points, up to the daily limit. */
export async function creditAd(env, user, s) {
  const db = env.DB;
  const today = baghdadDay();
  const limit = Number(s.ad_daily_limit) || 0;
  const reward = round3(Number(s.ad_reward) || 0);
  const [res] = await db.batch([
    db.prepare(`UPDATE users SET ad_count = CASE WHEN ad_day = ? THEN ad_count + 1 ELSE 1 END, ad_day = ?, ad_last = ?
                WHERE id = ? AND (ad_day IS NOT ? OR ad_count < ?)`).bind(today, today, now(), user.id, today, limit),
  ]);
  if (!res.meta.changes) throw new ApiError('خلصت إعلانات اليوم، ارجع باچر', 429, 'LIMIT');
  if (reward > 0) await db.batch(pointsOps(db, user.id, reward, 'مشاهدة إعلان'));
  return { ok: true, reward };
}
