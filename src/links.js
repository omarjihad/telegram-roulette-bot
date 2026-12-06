// What link each rashq service needs, and checking/fixing what the member typed, so nobody loses
// points on a wrong link. Used by the Mini App and the chat bot (same server rules for both).
import { tg } from './tg.js';

export const LINK_HELP = {
  channel: {
    label: 'رابط القناة',
    example: 'https://t.me/Xmtjr',
    hint: 'رابط القناة نفسها بدون رقم منشور. القناة لازم تكون عامة (بيها يوزر).',
    how: 'افتح القناة ← اضغط على اسمها فوك ← انسخ الرابط أو اليوزر',
  },
  post: {
    label: 'رابط المنشور',
    example: 'https://t.me/Xmtjr/2271',
    hint: 'لازم يكون رابط منشور واحد وبآخره رقم المنشور. القناة لازم تكون عامة.',
    how: 'اضغط مطولاً على المنشور ← نسخ الرابط (Copy Link)',
  },
  story: {
    label: 'رابط الستوري',
    example: 'https://t.me/Xmtjr/s/5',
    hint: 'رابط ستوري وحدة من قناة عامة، بيه /s/ ورقم الستوري.',
    how: 'افتح الستوري ← مشاركة ← نسخ الرابط',
  },
  bot: {
    label: 'رابط البوت',
    example: 'https://t.me/MfRuLiTbot?start=123',
    hint: 'رابط البوت (اليوزر ينتهي بـ bot). إذا عندك رابط إحالة حطه كامل مع ?start=',
    how: 'افتح البوت ← اضغط على اسمه ← انسخ الرابط',
  },
  any: { label: 'الرابط', example: 'https://t.me/Xmtjr', hint: 'حط الرابط الكامل.', how: '' },
};

const KIND_BY_AUTO = {
  members: 'channel', members_refill: 'channel', premium: 'channel', views_last: 'channel', boost: 'channel',
  views: 'post', reactions: 'post', reactions_premium: 'post', shares: 'post', comments: 'post', votes: 'post',
  story: 'story', botstart: 'bot',
};
const KIND_BY_CAT = {
  'أعضاء': 'channel', 'تعزيزات': 'channel', 'مشاهدات': 'post', 'تفاعلات': 'post', 'تحويلات': 'post',
  'تعليقات': 'post', 'تصويت': 'post', 'ستوري': 'story', 'بوتات': 'bot',
};
export const LINK_KINDS = Object.keys(LINK_HELP);

export function linkKind(service) {
  if (service.linkKind && LINK_HELP[service.linkKind]) return service.linkKind;
  return KIND_BY_AUTO[service.autoKey] || KIND_BY_CAT[service.category] || 'any';
}

const bad = (error) => ({ ok: false, error });
const RESERVED = new Set(['joinchat', 'addlist', 'share', 'proxy', 'socks', 'c', 's', 'boost', 'addstickers', 'addemoji', 'iv', 'login', 'setlanguage', 'invoice']);

/**
 * Cleans up what was typed (adds https://, @name → link, telegram.me → t.me, strips spaces and
 * trailing slashes) and checks it fits the service. Returns { ok, link, fixed?, error? }.
 */
export function normalizeLink(kind, raw) {
  const ex = LINK_HELP[kind] || LINK_HELP.any;
  let s = String(raw || '').trim().replace(/\s+/g, '');
  if (!s) return bad(`حط ${ex.label}. مثال: ${ex.example}`);
  if (s.length > 300) return bad('الرابط طويل هواية');
  if (/^@[A-Za-z0-9_]{4,32}$/.test(s)) s = 'https://t.me/' + s.slice(1);
  s = s.replace(/^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\//i, 'https://t.me/');
  if (kind === 'any') return /^https?:\/\/\S+$/i.test(s) ? { ok: true, link: s } : bad(`حط رابط كامل. مثال: ${ex.example}`);
  if (!s.startsWith('https://t.me/')) return bad(`هذا مو رابط تيليجرام. لازم ${ex.label} مثل: ${ex.example}`);

  const u = new URL(s);
  const parts = u.pathname.split('/').filter(Boolean);
  const first = parts[0] || '';
  if (first.startsWith('+') || first === 'joinchat' || first === 'c') return bad('هذا رابط قناة خاصة. الرشق يشتغل بس على القنوات العامة (اللي بيها يوزر).');
  if (!/^[A-Za-z0-9_]{4,32}$/.test(first) || RESERVED.has(first.toLowerCase())) return bad(`الرابط مو صحيح. لازم ${ex.label} مثل: ${ex.example}`);
  const base = `https://t.me/${first}`;

  if (kind === 'channel') {
    if (/bot$/i.test(first)) return bad(`هذا رابط بوت مو قناة. لازم ${ex.label} مثل: ${ex.example}`);
    // A post link given for a channel service: keep the channel part.
    return { ok: true, link: base, fixed: parts.length > 1 || u.search ? 'شلت رقم المنشور، الخدمة تحتاج رابط القناة بس' : null };
  }
  if (kind === 'post') {
    if (parts[1] === 's') return bad(`هذا رابط ستوري. لازم ${ex.label} مثل: ${ex.example}`);
    if (!/^\d+$/.test(parts[1] || '')) return bad(`هذا رابط القناة بدون منشور. لازم ${ex.label} وبآخره رقم المنشور مثل: ${ex.example}`);
    return { ok: true, link: `${base}/${parts[1]}`, fixed: parts.length > 2 || u.search ? 'رتبت الرابط' : null };
  }
  if (kind === 'story') {
    if (parts[1] !== 's' || !/^\d+$/.test(parts[2] || '')) return bad(`لازم ${ex.label} مثل: ${ex.example}`);
    return { ok: true, link: `${base}/s/${parts[2]}` };
  }
  if (kind === 'bot') {
    if (!/bot$/i.test(first)) return bad(`يوزر البوت لازم ينتهي بـ bot. مثال: ${ex.example}`);
    const start = u.searchParams.get('start');
    return { ok: true, link: start ? `${base}?start=${encodeURIComponent(start)}` : base };
  }
  return { ok: true, link: s };
}

/** For channel/post/story links: make sure the public channel exists (catches typos before paying). */
export async function checkLinkExists(env, kind, link) {
  if (!['channel', 'post', 'story'].includes(kind)) return { ok: true };
  const name = link.split('/')[3];
  const r = await tg(env, 'getChat', { chat_id: '@' + name });
  if (r.ok) return { ok: true, title: r.result.title || r.result.first_name || name, type: r.result.type };
  if (r.error_code === 400) return { ok: false, error: `ما لكيت @${name}. تأكد من اليوزر وإن القناة عامة.` };
  return { ok: true }; // Telegram didn't answer: don't block the order on that.
}
