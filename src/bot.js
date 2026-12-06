// Telegram webhook: /start, invites and join/leave events.
import { displayName, getSettings, upsertUser } from './db.js';
import { onChatLeave, parseRefToken, registerReferral, revokeReferral } from './logic.js';
import { appUrl as fixAppUrl, escapeHtml, sendMessage, tg } from './tg.js';
import { onPaid, onPreCheckout } from './stars.js';
import { onFundLeave } from './fund.js';

export async function webhookSecret(env) {
  if (env.WEBHOOK_SECRET) return env.WEBHOOK_SECRET;
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('wh:' + env.BOT_TOKEN));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
}

function openButton(appUrl, text = '🚀 فتح البوت') {
  return appUrl ? { reply_markup: { inline_keyboard: [[{ text, web_app: { url: appUrl } }]] } } : {};
}

const IN = new Set(['creator', 'administrator', 'member', 'restricted']);

export async function handleUpdate(x, update, appUrl) {
  const { env, c } = x;

  if (update.pre_checkout_query) return onPreCheckout(x, update.pre_checkout_query);
  if (update.message?.successful_payment) return onPaid(x, update.message);

  if (update.message?.chat?.type === 'private' && update.message.from) {
    const msg = update.message;
    const text = msg.text || '';
    const { user, isNew } = await upsertUser(c, msg.from);
    if (text.startsWith('/start')) {
      const payload = text.split(/\s+/)[1] || '';
      await registerReferral(c, user, parseRefToken(payload), isNew);
    }
    if (user.isBanned) return sendMessage(env, c, msg.chat.id, '🚫 أنت محظور من استخدام هذا البوت.');
    const s = await getSettings(c);
    if (s.maintenance === '1' && Number(env.OWNER_ID) !== user.telegramId) {
      return sendMessage(env, c, msg.chat.id, '🔧 البوت بالصيانة حالياً، ارجع بعد شوية.');
    }
    const welcome =
      `أهلاً <b>${escapeHtml(displayName(user))}</b> 👋\n\n` +
      '🎯 سوِّ المهام واجمع نقاط\n🔥 ادخل كل يوم واستلم جائزتك\n👥 ادعُ أصدقاءك وخذ نقاط عن كل واحد\n\n' +
      '🚀 اصرف نقاطك على رشق قناتك: أعضاء، مشاهدات، تفاعلات وغيرها!';
    const res = await sendMessage(env, c, msg.chat.id, welcome, openButton(appUrl));
    // If the button is refused (bad APP_URL), still answer without it.
    if (!res.ok && res.error_code === 400) {
      console.error('start reply refused:', res.description);
      await sendMessage(env, c, msg.chat.id, welcome);
    }
    return res;
  }

  // The user blocked / unblocked the bot.
  if (update.my_chat_member?.chat?.type === 'private') {
    const m = update.my_chat_member;
    const blocked = m.new_chat_member.status === 'kicked';
    await c.users.updateOne({ telegramId: m.from.id }, { $set: { botBlocked: blocked } });
    if (blocked) await revokeReferral(env, c, m.from.id);
    return;
  }

  // Someone left a channel/group where the bot is admin.
  if (update.chat_member) {
    const m = update.chat_member;
    const was = IN.has(m.old_chat_member.status) && (m.old_chat_member.status !== 'restricted' || m.old_chat_member.is_member);
    const now = IN.has(m.new_chat_member.status) && (m.new_chat_member.status !== 'restricted' || m.new_chat_member.is_member);
    if (was && !now) {
      await onChatLeave(env, c, m.chat, m.new_chat_member.user.id);
      await onFundLeave(env, c, m.chat, m.new_chat_member.user.id);
    }
    return;
  }
}

/** Points the bot at this worker and sets the menu button. Opened once from the browser. */
export async function setupBot(env, origin) {
  const appUrl = fixAppUrl(env, origin);
  const results = {};
  results.webhook = await tg(env, 'setWebhook', {
    url: origin + '/tg',
    secret_token: await webhookSecret(env),
    allowed_updates: ['message', 'my_chat_member', 'chat_member', 'pre_checkout_query'],
    drop_pending_updates: false,
  });
  results.menu = await tg(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'فتح البوت', web_app: { url: appUrl } } });
  results.commands = await tg(env, 'setMyCommands', { commands: [{ command: 'start', description: 'تشغيل البوت' }] });
  results.me = await tg(env, 'getMe');
  return results;
}
