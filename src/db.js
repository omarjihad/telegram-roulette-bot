// D1 schema, settings and small helpers shared by the whole worker.

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,            -- Telegram user id
    username TEXT, first_name TEXT, last_name TEXT, photo_url TEXT,
    points REAL NOT NULL DEFAULT 0,
    ref_token TEXT UNIQUE,
    referred_by INTEGER,
    is_banned INTEGER NOT NULL DEFAULT 0, ban_reason TEXT,
    captcha_ok INTEGER NOT NULL DEFAULT 0,
    forced_ok_at INTEGER NOT NULL DEFAULT 0,
    daily_day INTEGER NOT NULL DEFAULT 0, daily_last INTEGER,
    ad_day TEXT, ad_count INTEGER NOT NULL DEFAULT 0, ad_last INTEGER,
    bot_blocked INTEGER NOT NULL DEFAULT 0,
    last_seen INTEGER, created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS referrals (
    invitee INTEGER PRIMARY KEY,       -- a user can be invited only once
    referrer INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',   -- pending | qualified | rejected | revoked
    rewardable INTEGER NOT NULL DEFAULT 1,    -- 0 for invites imported from the old bot
    rewarded REAL NOT NULL DEFAULT 0,
    qualified_at INTEGER, created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ref_by_referrer ON referrals(referrer, status)`,
  `CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    old_id TEXT UNIQUE,
    type TEXT NOT NULL,                -- channel | folder | link
    title TEXT NOT NULL,
    chat_id TEXT,                      -- numeric id or @username checked with getChatMember
    url TEXT,
    reward REAL NOT NULL DEFAULT 1,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS user_tasks (
    user_id INTEGER NOT NULL, task_id INTEGER NOT NULL,
    reward REAL NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, task_id)
  )`,
  `CREATE INDEX IF NOT EXISTS ut_task ON user_tasks(task_id)`,
  `CREATE TABLE IF NOT EXISTS task_starts (
    user_id INTEGER NOT NULL, task_id INTEGER NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (user_id, task_id)
  )`,
  `CREATE TABLE IF NOT EXISTS forced_chats (
    chat_id TEXT PRIMARY KEY, title TEXT, url TEXT, active INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE TABLE IF NOT EXISTS admins (id INTEGER PRIMARY KEY, role TEXT NOT NULL DEFAULT 'developer')`,
  `CREATE TABLE IF NOT EXISTS ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL, amount REAL NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ledger_user ON ledger(user_id, id)`,
  `CREATE TABLE IF NOT EXISTS captcha (user_id INTEGER PRIMARY KEY, answer INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS broadcasts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL,
    cursor INTEGER NOT NULL DEFAULT 0, sent INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'running', created_by INTEGER, created_at INTEGER NOT NULL
  )`,
];

export const DEFAULT_SETTINGS = {
  maintenance: '0',
  referral_reward: '1',          // points for each qualified invite
  daily_rewards: '0.5,1,2,3,4,5,7',
  ad_reward: '0.2',
  ad_daily_limit: '10',
  adsgram_block_id: '',
  link_task_wait: '10',          // seconds a "visit link" task must stay open
  news_channel: '',              // shown on the home page, e.g. @MFROLET
};

let schemaReady = false;
export async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  schemaReady = true;
}

export async function getSettings(db) {
  const { results } = await db.prepare('SELECT key, value FROM settings').all();
  const s = { ...DEFAULT_SETTINGS };
  for (const r of results) s[r.key] = r.value;
  return s;
}

export async function setSetting(db, key, value) {
  await db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, String(value)).run();
}

export const now = () => Date.now();
export const round3 = (n) => Math.round(Number(n) * 1000) / 1000;

/** Baghdad calendar day, used for daily caps. */
export function baghdadDay(t = Date.now()) {
  return new Date(t + 3 * 3600 * 1000).toISOString().slice(0, 10);
}

export function randomToken(len = 12) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => abc[b % abc.length]).join('');
}

/** Add (or remove, with a negative amount) points and write the ledger in one batch. */
export function pointsOps(db, userId, amount, reason, { floorZero = false } = {}) {
  const amt = round3(amount);
  const upd = floorZero
    ? db.prepare('UPDATE users SET points = MAX(0, ROUND(points + ?, 3)) WHERE id = ?').bind(amt, userId)
    : db.prepare('UPDATE users SET points = ROUND(points + ?, 3) WHERE id = ?').bind(amt, userId);
  return [upd, db.prepare('INSERT INTO ledger(user_id, amount, reason, created_at) VALUES(?, ?, ?, ?)').bind(userId, amt, reason, now())];
}

export async function addPoints(db, userId, amount, reason, opts) {
  await db.batch(pointsOps(db, userId, amount, reason, opts));
}

export async function isAdmin(env, userId) {
  if (Number(env.OWNER_ID) === Number(userId)) return 'owner';
  const row = await env.DB.prepare('SELECT role FROM admins WHERE id = ?').bind(userId).first();
  return row ? row.role : null;
}

/** Creates the user on first sight; returns { user, isNew }. */
export async function upsertUser(db, tgUser) {
  const t = now();
  const created = await db.prepare(
    `INSERT INTO users(id, username, first_name, last_name, photo_url, ref_token, last_seen, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`
  ).bind(tgUser.id, tgUser.username || null, tgUser.first_name || null, tgUser.last_name || null,
    tgUser.photo_url || null, randomToken(), t, t).run();
  const isNew = created.meta.changes > 0;
  if (!isNew) {
    await db.prepare(
      `UPDATE users SET username = ?, first_name = ?, last_name = ?, photo_url = COALESCE(?, photo_url),
       last_seen = ?, bot_blocked = 0, ref_token = COALESCE(ref_token, ?) WHERE id = ?`
    ).bind(tgUser.username || null, tgUser.first_name || null, tgUser.last_name || null,
      tgUser.photo_url || null, t, randomToken(), tgUser.id).run();
  }
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').bind(tgUser.id).first();
  return { user, isNew };
}

export function displayName(u) {
  if (!u) return 'مستخدم';
  if (u.username) return '@' + u.username;
  return [u.first_name, u.last_name].filter(Boolean).join(' ') || 'مستخدم';
}
