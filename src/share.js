// Sharing the bot: the invite card (Mini App share sheet + story) and inline mode (@bot in any chat).
import { getSettings } from './db.js';
import { ApiError } from './api.js';
import { refLink } from './logic.js';
import { appUrl as fixAppUrl, tg } from './tg.js';

const CAPTION = (link, reward) =>
  `🚀 <b>تمويل ورشق MF</b>\n\nاجمع نقاط ببلاش 🎁 وارشق قناتك: أعضاء، مشاهدات، تفاعلات ⚡\nمول قناتك بأعضاء حقيقيين 📈\n\n👇 ادخل من رابطي وابدأ ببلاش`;

/** Both a photo card and a plain text invite, with the member's own invite link. */
export function inviteResults(env, user, s) {
  const link = refLink(env, user) || (env.BOT_USERNAME ? `https://t.me/${String(env.BOT_USERNAME).replace(/^@/, '')}` : null);
  if (!link) return [];
  const base = fixAppUrl(env, null);
  const kb = { inline_keyboard: [[{ text: '🚀 ادخل البوت', url: link }]] };
  const caption = CAPTION(link, Number(s.referral_reward) > 0);
  const out = [];
  if (base) {
    out.push({ type: 'photo', id: 'card', photo_url: base + 'art/invite.jpg', thumbnail_url: base + 'art/invite-thumb.jpg', photo_width: 1280, photo_height: 720, title: '🎴 بطاقة الدعوة', description: 'صورة مع رابطك', caption, parse_mode: 'HTML', reply_markup: kb });
  }
  out.push({
    type: 'article', id: 'text', title: '🔗 رابط دعوتك', description: 'رسالة دعوة برابطك الخاص',
    ...(base ? { thumbnail_url: base + 'art/invite-thumb.jpg' } : {}),
    input_message_content: { message_text: caption, parse_mode: 'HTML', link_preview_options: { is_disabled: true } }, reply_markup: kb,
  });
  return out;
}

/** Mini App: a ready message the member sends anywhere with WebApp.shareMessage. */
export async function prepareShare({ env, c }, user, kind) {
  const s = await getSettings(c);
  const results = inviteResults(env, user, s);
  const result = results.find((r) => r.type === (kind === 'text' ? 'article' : 'photo')) || results[0];
  if (!result) throw new ApiError('رابط الدعوة مو جاهز (BOT_USERNAME مو مضبوط)', 503);
  const r = await tg(env, 'savePreparedInlineMessage', { user_id: user.telegramId, result, allow_user_chats: true, allow_group_chats: true, allow_channel_chats: true });
  const base = fixAppUrl(env, null);
  return {
    id: r.ok ? r.result.id : null, error: r.ok ? null : r.description || 'unknown',
    link: refLink(env, user), story: base ? base + 'art/story.jpg' : null,
  };
}

/** Inline mode: typing @bot in any chat offers the invite card. */
export async function onInlineQuery({ env, c }, q) {
  // Only members get their invite card (someone new opens the bot first, so the invite counts).
  const user = await c.users.findOne({ telegramId: q.from.id });
  const s = await getSettings(c);
  await tg(env, 'answerInlineQuery', {
    inline_query_id: q.id, results: user ? inviteResults(env, user, s) : [], is_personal: true, cache_time: 60,
    button: { text: '🚀 افتح البوت', start_parameter: 'inline' },
  });
}
