// Watches the chats the bot must be an admin in. When it is removed from one, whatever depended on
// that chat stops by itself (forced subscription, tasks, funding) and the admins are told.
import { closeCampaign } from './fund.js';
import { sendStaff } from './notify.js';
import { botId, escapeHtml, sendMessage, tg } from './tg.js';

const idsOf = (chat) => {
  const ids = new Set([String(chat.id)]);
  if (chat.username) ids.add('@' + String(chat.username).toLowerCase());
  return ids;
};
const has = (ids, v) => ids.has(String(v || '').toLowerCase());

/** The bot can no longer check members of this chat. Safe to call more than once. */
export async function onBotRemoved({ env, c }, chat) {
  const ids = idsOf(chat);
  const t = new Date();
  const [forced, tasks, camps] = await Promise.all([
    c.forced.find({ isActive: true }).toArray(),
    c.tasks.find({ isActive: true, taskType: { $in: ['subscription', 'folder'] } }).toArray(),
    c.campaigns.find({ chatId: String(chat.id), status: 'active' }).toArray(),
  ]);
  const lines = [];
  let title = chat.title;
  for (const f of forced.filter((v) => has(ids, v.chatId))) {
    const r = await c.forced.updateOne({ _id: f._id, isActive: true }, { $set: { isActive: false, botRemovedAt: t, updatedAt: t } });
    if (r.modifiedCount) { title = title || f.title; lines.push('📢 انلغى من <b>الاشتراك الإجباري</b>'); }
  }
  for (const k of tasks.filter((v) => has(ids, v.chatId) || has(ids, v.verificationChatId))) {
    const r = await c.tasks.updateOne({ _id: k._id, isActive: true }, { $set: { isActive: false, botRemovedAt: t, updatedAt: t } });
    if (r.modifiedCount) { title = title || k.title; lines.push(`🎯 توقفت مهمة <b>${escapeHtml(k.title)}</b>`); }
  }
  for (const k of camps) {
    const refund = await closeCampaign(c, k, { botRemovedAt: t });
    if (refund == null) continue;
    title = title || k.title;
    lines.push(`📈 انلغى <b>التمويل</b> ورجعت ${refund} نقطة لصاحبه`);
    await sendMessage(env, c, k.ownerId, `⛔ انلغى تمويل <b>${escapeHtml(k.title)}</b> لأن البوت انشال من أدمنية القناة.${refund > 0 ? `\n↩️ رجعتلك <b>${refund}</b> نقطة عن الأعضاء الباقين.` : ''}\n\nتريد تكمل؟ رجّع البوت أدمن وسوّي تمويل جديد.`);
  }
  if (!lines.length) return false;
  await sendStaff(env, c, `🚨 <b>البوت انشال من قناة!</b>\n\n📍 ${escapeHtml(title || chat.id)}\n\n${lines.join('\n')}\n\nإذا صار بالغلط: رجّع البوت أدمن وضيف القناة أو شغّل المهمة من جديد.`);
  return true;
}

/** Once an hour: catches chats the bot lost without hearing about it. Up to 25 chats a run. */
export async function checkChats(x, hour = new Date().getUTCHours()) {
  const { env, c } = x;
  const [forced, tasks, camps] = await Promise.all([
    c.forced.find({ isActive: true }).toArray(),
    c.tasks.find({ isActive: true, taskType: { $in: ['subscription', 'folder'] } }).toArray(),
    c.campaigns.find({ status: 'active' }).project({ chatId: 1 }).toArray(),
  ]);
  const all = [...new Set([...forced.map((f) => f.chatId), ...tasks.map((t) => (t.taskType === 'folder' ? t.verificationChatId : t.chatId)), ...camps.map((k) => k.chatId)].filter(Boolean).map(String))];
  const pages = Math.max(1, Math.ceil(all.length / 25));
  const page = hour % pages;
  let lost = 0;
  for (const id of all.slice(page * 25, page * 25 + 25)) {
    const r = await tg(env, 'getChatMember', { chat_id: id, user_id: botId(env) });
    const gone = r.ok
      ? ['left', 'kicked'].includes(r.result.status)
      : (r.error_code === 403 && /kicked|not a member/i.test(r.description || '')) || (r.error_code === 400 && /chat not found|member list is inaccessible/i.test(r.description || ''));
    if (!gone) continue;
    if (await onBotRemoved(x, id.startsWith('@') ? { id, username: id.slice(1) } : { id })) lost++;
  }
  return lost;
}
