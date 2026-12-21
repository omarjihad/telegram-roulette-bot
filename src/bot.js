// Telegram webhook: /start, invites and join/leave events.
import { upsertUser } from './db.js';
import { onChatLeave, onNewUser, parseRefToken, revokeReferral } from './logic.js';
import { appUrl as fixAppUrl, tg } from './tg.js';
import { onPaid, onPreCheckout, onRefunded } from './stars.js';
import { onFundLeave } from './fund.js';
import { onBotRemoved } from './guard.js';
import { BOT_COMMANDS, handleChat } from './chat.js';
import { onInlineQuery } from './share.js';

// The bot's profile texts (BotFather → Edit Bot shows the same).
const DESCRIPTION = `🚀 تمويل ورشق MF

💰 اجمع نقاط ببلاش: مهام، دعوات، دخول يومي وعجلة حظ 🎡
⚡ ارشق قناتك: أعضاء، مشاهدات، تفاعلات، تعزيزات وتصويت
📈 مول قناتك بأعضاء حقيقيين يشتركون عن جد
⭐ اشحن بالنجوم ويا بونص لحد 20%، أو صير VIP 👑

اضغط ابدأ 👇`;
const SHORT = '⚡ رشق تيليجرام بالنقاط المجانية: أعضاء، مشاهدات، تفاعلات + تمويل قنوات بأعضاء حقيقيين 📈';

export async function webhookSecret(env) {
  if (env.WEBHOOK_SECRET) return env.WEBHOOK_SECRET;
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('wh:' + env.BOT_TOKEN));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
}


const IN = new Set(['creator', 'administrator', 'member', 'restricted']);

export async function handleUpdate(x, update, appUrl) {
  const { env, c } = x;

  if (update.pre_checkout_query) return onPreCheckout(x, update.pre_checkout_query);
  if (update.message?.successful_payment) return onPaid(x, update.message);
  if (update.message?.refunded_payment) return onRefunded(x, update.message);

  if (update.inline_query) return onInlineQuery(x, update.inline_query);
  if (update.callback_query) return handleChat(x, update, appUrl);

  if (update.message?.chat?.type === 'private' && update.message.from) {
    const msg = update.message;
    const text = msg.text || '';
    if (text.startsWith('/start')) {
      // Invites only count for brand-new users, so register them before anything else.
      const { user, isNew } = await upsertUser(c, msg.from);
      if (isNew) await onNewUser(env, c, user, parseRefToken(text.split(/\s+/)[1] || ''));
    }
    return handleChat(x, update, appUrl);
  }

  // The user blocked / unblocked the bot.
  if (update.my_chat_member?.chat?.type === 'private') {
    const m = update.my_chat_member;
    const blocked = m.new_chat_member.status === 'kicked';
    await c.users.updateOne({ telegramId: m.from.id }, { $set: { botBlocked: blocked } });
    if (blocked) await revokeReferral(env, c, m.from.id);
    return;
  }

  // The bot itself was removed from a channel/group, or lost its admin rights there.
  if (update.my_chat_member) {
    const m = update.my_chat_member;
    if (['left', 'kicked'].includes(m.new_chat_member.status) || (m.old_chat_member.status === 'administrator' && m.new_chat_member.status !== 'administrator')) await onBotRemoved(x, m.chat);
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
    allowed_updates: ['message', 'callback_query', 'inline_query', 'my_chat_member', 'chat_member', 'pre_checkout_query'],
    drop_pending_updates: false,
  });
  results.menu = await tg(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'فتح البوت', web_app: { url: appUrl } } });
  results.commands = await tg(env, 'setMyCommands', { commands: BOT_COMMANDS });
  results.description = await tg(env, 'setMyDescription', { description: DESCRIPTION });
  results.shortDescription = await tg(env, 'setMyShortDescription', { short_description: SHORT });
  results.me = await tg(env, 'getMe');
  return results;
}
