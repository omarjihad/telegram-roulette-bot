// The whole bot in the chat: inline buttons + typing. Every action calls the same handlers as the
// Mini App (handleApi), so rules, prices and checks are identical in both.
import { ApiError, handleApi } from './api.js';
import { ObjectId } from 'mongodb';
import { escapeHtml, tg } from './tg.js';
import { periodStats, range, statsText } from './notify.js';
import { closeTicket, openTicket, rateTicket, replyTicket, ticketsAdmin } from './tickets.js';
import { SEGMENTS, createBroadcast, parseButtons, prepButtons, segmentQuery, sendOne } from './broadcast.js';
import { audit, runBackup } from './extras.js';
import { settleOrder } from './store.js';
import { exportUsers } from './insights.js';
import { handleAdmin } from './admin.js';

const fmt = (n) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 3 });
// Button colors (Telegram's "style": success = green, primary = blue, danger = red). Older apps just show them plain.
const STYLE = [
  [/^(✅|🎁 استلم|⭐ ادفع|👑 اشترك|🎡 لف|🚀|📤|💸 حوّل)/, 'success'],
  [/^(❌|⛔|🗑)/, 'danger'],
  [/^(💰 تجميع|⚡ الرشق|⚡ طلب|📈 التمويل|📈 قنوات|📈 تمويل|📈 موّل|💰 اشترك|🎯 المهام|🔥 الدخول|📢 اشترك|🔗 افتح|📁 أضف|⭐ شحن|🏆|📱|💬|🎡|👑|🎟|🔁|↩️)/, 'primary'],
];
const styleOf = (text) => (STYLE.find(([re]) => re.test(text)) || [])[1];
const withStyle = (b) => { const st = styleOf(b.text); return st ? { ...b, style: st } : b; };
const btn = (text, data) => withStyle({ text, callback_data: data });
const url = (text, u) => withStyle({ text, url: u });
// A button with a chosen color (green / blue / red), for menus laid out by hand.
const G = (text, data) => ({ text, callback_data: data, style: 'success' });
const B = (text, data) => ({ text, callback_data: data, style: 'primary' });
const D = (text, data) => ({ text, callback_data: data, style: 'danger' });
const P = (text, data) => ({ text, callback_data: data }); // plain
const back = (to = 'home', text = '🔙 رجوع') => [btn(text, to)];
const ORDER = { pending: '⏳ بالانتظار', processing: '⏳ قيد التنفيذ', completed: '✅ اكتمل', partial: '⚠️ جزئي', canceled: '❌ ملغي', failed: '❌ فشل' };
const FUND = { active: '⏳ شغال', completed: '✅ اكتمل', canceled: '⛔ ملغي' };

// ---------- state for typed answers (link, quantity, channel, stars)
const getState = (c, id) => c.chatState.findOne({ telegramId: id });
const setState = (c, id, step, data = {}) => c.chatState.updateOne({ telegramId: id }, { $set: { step, data, at: new Date() } }, { upsert: true });
const clearState = (c, id) => c.chatState.deleteOne({ telegramId: id });

/** One conversation turn: where to answer and who is asking. */
function makeCtx(x, from, chatId, messageId, callbackId, appUrl) {
  const auth = { user: from, startParam: null };
  const ctx = {
    ...x, from, chatId, messageId, callbackId, appUrl, auth,
    api: (path, body = {}) => handleApi(x, path, body, auth),
    async show(text, rows, opts = {}) {
      const markup = { inline_keyboard: rows };
      // A picture can ride along as a big link preview above the text, so every screen stays one editable message.
      const preview = opts.preview ? { link_preview_options: { url: opts.preview, prefer_large_media: true, show_above_text: true } } : { link_preview_options: { is_disabled: true } };
      if (ctx.messageId) {
        const r = await tg(x.env, 'editMessageText', { chat_id: chatId, message_id: ctx.messageId, text, parse_mode: 'HTML', ...preview, reply_markup: markup });
        if (r.ok || /not modified/i.test(r.description || '')) return;
      }
      const r = await tg(x.env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...preview, reply_markup: markup });
      if (r.ok) ctx.messageId = r.result.message_id;
    },
    async toast(text, alert = false) {
      if (ctx.callbackId) { await tg(x.env, 'answerCallbackQuery', { callback_query_id: ctx.callbackId, text, show_alert: alert }); ctx.callbackId = null; }
      else await tg(x.env, 'sendMessage', { chat_id: chatId, text });
    },
  };
  return ctx;
}

/** Runs the entry checks (ban, captcha, forced channels). Returns the profile or shows the gate. */
async function enter(ctx) {
  const me = await ctx.api('me');
  if (!me.gate) return me;
  const g = me.gate;
  if (g.type === 'banned') await ctx.show('🚫 حسابك محظور.' + (g.reason ? `\n${escapeHtml(g.reason)}` : ''), []);
  else if (g.type === 'maintenance') await ctx.show('🔧 البوت بالصيانة حالياً، ارجع بعد شوية.', []);
  else if (g.type === 'captcha') {
    const opts = g.captcha.options.map((o, i) => btn(o, `cp:${i}`));
    await ctx.show(`🤖 <b>تأكيد إنك إنسان</b>\n\n${escapeHtml(g.captcha.question)}`, [opts.slice(0, 3), opts.slice(3)]);
  } else if (g.type === 'forced') {
    const rows = g.chats.filter((ch) => ch.url).map((ch) => [url(`📢 ${ch.title}`, ch.url)]);
    rows.push([btn('✅ اشتركت، تحقق', 'fcheck')]);
    await ctx.show('📢 <b>اشترك بالقنوات أولاً</b>\nحتى تكدر تستخدم البوت لازم تشترك بهاي القنوات:', rows);
  }
  return null;
}

// ---------- level, bonus and win lines (same numbers as the Mini App)
const bar = (p, n = 10) => '▰'.repeat(Math.round(p * n)) + '▱'.repeat(n - Math.round(p * n));
function levelLine(me) {
  const L = me.level;
  if (!L) return '';
  return `\n${L.icon} المستوى: <b>${escapeHtml(L.name)}</b>` + (L.next ? `\n${bar(L.progress)} باقي ${fmt(L.next.need)} نقطة لـ${escapeHtml(L.next.name)} ${L.next.icon}` : ' · أعلى مستوى 🔥');
}
function bonusLine(b) {
  if (!b) return '';
  return b.got ? '\n🎁 بونص اليوم: ✅ أخذته' : `\n🎁 بونص اليوم: ${b.done}/${b.need} مهام → +${fmt(b.reward)} نقطة`;
}
/** "+0.5 نقطة" toast after a task/channel, with the bonus progress. */
async function winToast(ctx, r) {
  let t = `🎉 +${fmt(r.reward)} نقطة`;
  const b = r.bonus;
  if (b && b.paid) t += `\n🎁 كملت ${b.need} مهام اليوم! +${fmt(b.paid)} نقطة بونص`;
  else if (b && !b.got && b.done < b.need) t += `\n🔥 ${b.done}/${b.need} مهام اليوم · كمّل ${b.need - b.done} وتاخذ ${fmt(b.reward)} بونص`;
  await ctx.toast(t, !!(b && b.paid));
}

// ---------- screens
async function home(ctx, me) {
  // A new update the member hasn't gone through yet: show it first, to the end.
  if (me.whatsNew) return newsSlide(ctx, me.whatsNew, 0, true);
  // Laid out by topic, up to 3 a line; each line has its own color.
  const on = (x) => !!x;
  const rows = [[P(`💰 نقاطك : ${fmt(me.user.points)}`, 'pts')]];
  if (me.gift) rows.push([G(`🎁 استلم هديتك (${fmt(me.gift.points)} نقطة)`, 'gift')]);
  rows.push([B('⚡ الرشق', 'rashq'), B('📈 التمويل', 'fund'), B('📦 طلباتي', 'orders')]); // spend
  rows.push([G('💰 تجميع النقاط', 'collect'), G('🔥 الدخول اليومي', 'daily'), G('👥 الإحالات', 'refs')]); // earn
  rows.push([P('⭐ شحن نقاط', 'stars'), ...(on(me.vip && me.vip.enabled) ? [P(me.vip.active ? '👑 VIP مالتي' : '👑 صير VIP', 'vip')] : []), P('🎟 كود هدية', 'code')]); // buy
  const fun = [];
  if (me.wheel && me.wheel.enabled) fun.push(B(`🎡 العجلة${me.wheel.left ? ' 🔴' : ''}`, 'wheel'));
  if (me.leaderboard) fun.push(B('🏆 المتصدرين', 'top:refs'));
  if (me.transfer) fun.push(B('🔁 تحويل نقاط', 'xfer'));
  if (fun.length) rows.push(fun);
  rows.push([P('👤 حسابي', 'acct'), P(`🆕 التحديثات${me.news && me.news.unseen ? ' 🔴' : ''}`, 'news'), P('💬 الدعم', 'support')]); // me
  if (ctx.appUrl) rows.push([{ text: '📱 فتح التطبيق', web_app: { url: ctx.appUrl }, style: 'success' }]);
  if (me.isAdmin) rows.push([D('🛠 لوحة الأدمن', 'adm'), D('🧑‍💻 أوامر المطورين', 'dev')]);
  const vip = me.vip && me.vip.active ? ' 👑' : '';
  await ctx.show(`🏠 <b>القائمة الرئيسية</b>\n\n👋 أهلاً ${escapeHtml(me.user.name)}${vip}\n💰 رصيدك: <b>${fmt(me.user.points)}</b> نقطة${levelLine(me)}${bonusLine(me.bonus)}${me.gift ? `\n🎁 عندك هدية <b>${fmt(me.gift.points)}</b> نقطة تنتظرك!` : ''}\n\nاختار من الأزرار 👇`, rows);
}

const STAT_TABS = [['today', 'اليوم'], ['yesterday', 'أمس'], ['week', 'الأسبوع'], ['lastweek', 'الأسبوع الماضي'], ['month', 'الشهر'], ['lastmonth', 'الشهر الماضي']];
async function stats(ctx, me, name) {
  if (!me.isAdmin) return home(ctx, me);
  const r = range(STAT_TABS.some(([k]) => k === name) ? name : 'today');
  const st = await periodStats(ctx.c, r.from, r.to);
  const tabs = STAT_TABS.map(([k, l]) => btn(k === name ? `• ${l} •` : l, `stats:${k}`));
  await ctx.show(statsText(r.title, st), [tabs.slice(0, 3), tabs.slice(3), back('dev')]);
}

async function collect(ctx, me) {
  await ctx.show(`💰 <b>تجميع النقاط</b>\nرصيدك: <b>${fmt(me.user.points)}</b> نقطة${bonusLine(me.bonus)}\n\nاختار طريقة 👇`, [
    [btn('🔥 الدخول اليومي', 'daily'), btn('🎯 المهام', 'tasks:0')],
    [btn('📈 قنوات ممولة', 'fearn:0'), btn('👥 الإحالات', 'refs')],
    [btn('🎡 عجلة الحظ', 'wheel'), btn('🎟 كود هدية', 'code')],
    [btn('⭐ شحن بالنجوم', 'stars'), btn('🆕 شنو الجديد', 'news')],
    back(),
  ]);
}

// ---------- 🆕 what's new: slides with a big picture, one message edited slide by slide
const imgUrl = (ctx, img) => {
  if (!img) return null;
  if (/^https:\/\//.test(img)) return img;
  const base = ctx.env.APP_URL || ctx.appUrl;
  try { return base ? new URL(img, base).href : null; } catch { return null; }
};
async function newsSlide(ctx, u, i, forced = false) {
  const n = u.slides.length;
  i = Math.max(0, Math.min(n - 1, i));
  const sl = u.slides[i];
  const dots = u.slides.map((_, k) => (k === i ? '●' : '○')).join(' ');
  const head = i === 0 ? `🆕 <b>${forced ? 'تحديث جديد!' : escapeHtml(u.title)}</b>${forced ? ` · ${escapeHtml(u.title)}` : ''}\n\n` : '';
  const text = `${head}${sl.icon ? sl.icon + ' ' : ''}<b>${escapeHtml(sl.title)}</b>  <i>(${i + 1}/${n})</i>\n\n${escapeHtml(sl.text)}\n\n${dots}`;
  const f = forced ? 1 : 0;
  const nav = [];
  if (i > 0) nav.push(btn('➡️ السابق', `nw:${u.id}:${i - 1}:${f}`));
  if (i < n - 1) nav.push(btn(`التالي ⬅️ (${i + 2}/${n})`, `nw:${u.id}:${i + 1}:${f}`));
  const rows = [nav];
  if (i === n - 1) rows.push([btn(forced ? '🚀 يلا نبدي' : '✅ تمام', forced ? 'nwok' : 'news')]);
  if (!forced) rows.push(back('news', '🔙 التحديثات'));
  await ctx.show(text, rows.filter((r) => r.length), { preview: imgUrl(ctx, sl.img) });
}
async function newsList(ctx) {
  const { updates } = await ctx.api('updates');
  if (!updates.length) return ctx.show('🆕 <b>التحديثات</b>\n\nماكو تحديثات بعد.', [back()]);
  const day = (t) => new Date(t + 3 * 3600_000).toISOString().slice(0, 10);
  const rows = updates.slice(0, 8).map((u) => [btn(`${u.isNew ? '🔴 ' : ''}${u.title} · ${day(u.at)}`, `nw:${u.id}:0:0`)]);
  rows.push(back());
  await ctx.show(`🆕 <b>التحديثات</b>\n\nكل شي جديد ضفناه للبوت، مع شرح وصور. اختار تحديث 👇`, rows);
}

async function daily(ctx, me) {
  const d = me.daily;
  const streak = d.rewards.map((r, i) => (d.canClaim ? (i + 1 < d.day ? '✅' : i + 1 === d.day ? '🎁' : '▫️') : i + 1 <= d.day ? '✅' : '▫️') + fmt(r)).join(' ');
  if (d.canClaim) {
    const vip = me.vip && me.vip.active;
    return ctx.show(`🔥 <b>الدخول اليومي</b> · اليوم ${d.day} من ${d.rewards.length}\n\n${streak}\n\nجائزتك جاهزة: <b>${fmt(d.rewards[d.day - 1])}</b> نقطة${vip ? ' × VIP 👑' : ''}`, [[btn('🎁 استلم', 'dclaim')], back('collect')]);
  }
  const left = Math.max(0, d.nextAt - Date.now());
  const h = Math.floor(left / 3600000), m = Math.floor((left % 3600000) / 60000);
  await ctx.show(`🔥 <b>الدخول اليومي</b>\n\n${streak}\n\n✅ استلمت جائزة اليوم.\n⏳ الجائزة الجاية بعد ${h} ساعة و ${m} دقيقة.`, [back('collect')]);
}

/** Shows one item at a time: tasks or funded channels. */
async function oneByOne(ctx, kind, i) {
  if (kind === 'tasks') {
    const r = await ctx.api('tasks');
    const list = r.tasks.filter((t) => !t.done);
    if (!list.length) return ctx.show('🎯 <b>المهام</b>\n\n✅ خلصت كل المهام! ارجع بعدين.', [[btn('📈 قنوات ممولة', 'fearn:0')], back('collect')]);
    const idx = ((i % list.length) + list.length) % list.length;
    const t = list[idx];
    if (t.type === 'link') await ctx.api('tasks/start', { id: t.id }).catch(() => {});
    const go = t.type === 'link' ? '🔗 افتح الرابط' : t.type === 'folder' ? '📁 أضف المجلد' : '📢 اشترك';
    const rows = [[url(go, t.url || 'https://t.me')], [btn(t.type === 'link' ? '✅ استلم' : '✅ تحقق', `tc:${t.id}:${idx}`)]];
    if (list.length > 1) rows.push([btn('⏭ التالي', `tasks:${idx + 1}`)]);
    rows.push(back('collect'));
    const note = t.type === 'link' ? `\nافتح الرابط وانتظر ${r.linkWait} ثانية، بعدين اضغط استلم.` : '\nاشترك وارجع اضغط تحقق.';
    return ctx.show(`🎯 <b>المهمة ${idx + 1} من ${list.length}</b>\n\n<b>${escapeHtml(t.title)}</b>\n➕ ${fmt(t.reward)} نقطة\n${note}\n⚠️ إذا طلعت بعدين تنخصم.`, rows);
  }
  const r = await ctx.api('fund');
  const list = r.open;
  if (!r.cfg.enabled || !list.length) return ctx.show('📈 <b>قنوات ممولة</b>\n\n📭 ماكو قنوات هسه، ارجع بعد شوية.', [back('collect')]);
  const idx = ((i % list.length) + list.length) % list.length;
  const k = list[idx];
  const rows = [[url('📢 اشترك', k.url)], [btn('✅ تحقق', `fj:${k.id}:${idx}`)]];
  if (list.length > 1) rows.push([btn('⏭ التالي', `fearn:${idx + 1}`)]);
  rows.push(back('collect'));
  return ctx.show(`📈 <b>قناة ${idx + 1} من ${list.length}</b>\n\n<b>${escapeHtml(k.title)}</b>\n➕ ${fmt(k.reward)} نقطة\n\nاشترك وارجع اضغط تحقق. ⚠️ إذا طلعت تنخصم.`, rows);
}

async function refs(ctx) {
  const r = await ctx.api('referrals');
  const top = r.top.slice(0, 5).map((t, i) => `${i + 1}. ${escapeHtml(t.name)} — ${t.n}`).join('\n') || 'بعد ماكو أحد';
  const rows = [];
  if (r.link) rows.push([url('📤 شارك رابطك', `https://t.me/share/url?url=${encodeURIComponent(r.link)}&text=${encodeURIComponent('🚀 تعال اجمع نقاط وارشق قناتك ببلاش!')}`)]);
  rows.push(back('collect'));
  const share = r.share ? `\n💸 وتاخذ <b>${fmt(r.share)}%</b> من كل شحن نجوم يسويه صديقك، للأبد! (ربحت منها: ${fmt(r.shareEarned)})` : '';
  await ctx.show(`👥 <b>الإحالات</b>\n\nعن كل صديق يدخل من رابطك ويكمل الاشتراك تاخذ <b>${fmt(r.reward)}</b> نقطة.${share}\n\n🔗 رابطك:\n<code>${escapeHtml(r.link || '—')}</code>\n\n✅ محسوبة: ${r.qualified} · ⏳ بالانتظار: ${r.pending} · 💰 ربحت: ${fmt(r.earned)}\n\n🏆 <b>أكثر الداعين</b>\n${top}`, rows);
}

async function stars(ctx, me) {
  const r = await ctx.api('store');
  if (!r.stars || !r.stars.enabled) return ctx.show('⭐ الشحن بالنجوم متوقف حالياً.', [...(r.stars && r.stars.other ? [[url('💳 شحن بطرق أخرى', r.stars.other)]] : []), back()]);
  await setState(ctx.c, ctx.from.id, 'stars');
  const packs = (r.stars.packs || []).filter((p) => p.stars >= r.stars.min);
  const list = packs.length ? packs : [10, 50, 100, 250, 500, 1000].filter((n) => n >= r.stars.min).map((n) => ({ stars: n, bonus: 0 }));
  const q = list.slice(0, 6).map((p) => btn(`⭐ ${fmt(p.stars)}${p.bonus ? ` 🎁+${p.bonus}%` : ''}`, `st:${p.stars}`));
  const lines = packs.filter((p) => p.bonus).map((p) => `• ${fmt(p.stars)} ⭐ ← <b>${fmt(p.points)}</b> نقطة (+${p.bonus}%)`).join('\n');
  const rows = [];
  for (let i = 0; i < q.length; i += 2) rows.push(q.slice(i, i + 2));
  if (r.stars.other) rows.push([url('💳 شحن بطرق أخرى', r.stars.other)]);
  if (me.vip && me.vip.enabled && !me.vip.active) rows.push([btn('👑 صير VIP', 'vip')]);
  rows.push(back());
  await ctx.show(`⭐ <b>شحن نقاط بالنجوم</b>\n\nكل نجمة = <b>${fmt(r.stars.rate)}</b> نقطة، وتنضاف فوراً.${r.stars.vipBonus ? `\n👑 انت VIP: <b>+${r.stars.vipBonus}%</b> بونص زيادة على كل شحن (محسوب).` : r.stars.vipOffer ? `\n👑 الـ VIP ياخذ <b>+${r.stars.vipOffer}%</b> بونص زيادة على كل شحن.` : ''}${lines ? `\n\n🎁 <b>بونص الباقات:</b>\n${lines}` : ''}\n\nرصيدك: ${fmt(me.user.points)} نقطة\n✍️ <b>اكتب عدد النجوم</b> (من ${fmt(r.stars.min)})، أو اختار:`, rows);
}

async function starsInvoice(ctx, n) {
  const r = await ctx.api('stars/invoice', { stars: n });
  await clearState(ctx.c, ctx.from.id);
  await ctx.show(`⭐ <b>شحن ${fmt(r.stars)} نجمة</b>\nراح توصلك <b>${fmt(r.points)}</b> نقطة${r.bonus ? ` (ويا بونص ${r.bonus}% 🎁)` : ''}.\n\nاضغط ادفع 👇`, [[url(`⭐ ادفع ${fmt(r.stars)}`, r.link)], back('stars', '🔙 غيّر العدد')]);
}

async function account(ctx, me) {
  const h = await ctx.api('history');
  const lines = h.items.slice(0, 6).map((i) => `${i.amount >= 0 ? '➕' : '➖'} ${fmt(Math.abs(i.amount))} · ${escapeHtml(i.reason)}`).join('\n') || 'ماكو حركات بعد';
  await ctx.show(`👤 <b>حسابي</b>\n\n🆔 <code>${me.user.id}</code>\n💰 الرصيد: <b>${fmt(me.user.points)}</b> نقطة${levelLine(me)}${bonusLine(me.bonus)}\n👥 دعوات: ${me.stats.refs} · 🎯 مهام: ${me.stats.tasks}\n\n📜 <b>آخر الحركات</b>\n${lines}`, [[btn('📦 طلباتي', 'orders'), btn('👥 الإحالات', 'refs')], ...(me.leaderboard ? [[btn('🏆 المتصدرين', 'top:refs')]] : []), back()]);
}

// ---------- المتصدرين
async function top(ctx, board) {
  const r = await ctx.api('top', { board });
  const B = r.boards.find((b) => b.key === r.board) || r.boards[0];
  const medal = ['🥇', '🥈', '🥉'];
  const lines = r.top.map((p) => `${medal[p.rank - 1] || p.rank + '.'} <a href="${p.username ? `https://t.me/${p.username}` : `tg://user?id=${p.id}`}">${escapeHtml(p.name)}</a> — <b>${fmt(p.n)}</b> ${B.unit}${r.prizes[p.rank - 1] > 0 ? ` (🎁 ${fmt(r.prizes[p.rank - 1])})` : ''}${p.me ? ' ← انت' : ''}`).join('\n') || 'بعد محد بدأ هالأسبوع، كون الأول! 🏁';
  const left = Math.max(0, r.endsAt - Date.now()), d = Math.floor(left / 864e5), h = Math.floor((left % 864e5) / 36e5);
  const prizes = r.prizes.map((p, i) => (p > 0 ? `${medal[i] || i + 1 + '.'} ${fmt(p)}` : '')).filter(Boolean).join(' · ');
  const rows = [r.boards.map((b) => btn(`${b.key === r.board ? '✅ ' : ''}${b.icon} ${b.title}`, `top:${b.key}`)), back()];
  await ctx.show(`🏆 <b>المتصدرين · ${B.icon} ${escapeHtml(B.title)}</b>\nترتيب هالأسبوع · ينتهي بعد ${d} يوم و ${h} ساعة\n${prizes ? `🎁 الجوائز بالنقاط: ${prizes}\n` : ''}\n${lines}\n\n📍 ترتيبك: <b>${r.me.rank || '—'}</b> · ${fmt(r.me.n)} ${B.unit}`, rows);
}

async function orders(ctx) {
  const r = await ctx.api('store');
  const list = r.orders.slice(0, 10);
  const lines = list.map((o, i) => `${i + 1}. ${ORDER[o.status] || o.status} · ${escapeHtml(o.service)} × ${fmt(o.quantity)} · ${fmt(o.cost)} نقطة${o.refunded ? ` (رجع ${fmt(o.refunded)})` : ''}${o.cancelAsked ? ' · ⏳ طلبت إلغاء' : ''}`).join('\n') || 'ما سويت طلبات بعد.';
  const rows = [];
  list.slice(0, 5).forEach((o, i) => {
    const row = [];
    if (o.canCancel) row.push(btn(`❌ إلغاء ${i + 1}`, `oc:${o.id}`));
    if (['completed', 'partial'].includes(o.status) && o.serviceId) row.push(btn(`🔁 اطلب ${i + 1} مرة ثانية`, `ro:${o.id}`));
    if (row.length) rows.push(row);
  });
  rows.push([btn('⚡ طلب جديد', 'rashq')], back());
  await ctx.show(`📦 <b>طلبات الرشق</b>\n\n${lines}${list.some((o) => o.canCancel) ? '\n\nℹ️ الطلب اللي بعده ما بدا تكدر تلغيه وترجعلك نقاطك كاملة.' : ''}`, rows);
}

// ---------- rashq: category → service → link → quantity → confirm
async function rashq(ctx) {
  const r = await ctx.api('store');
  if (!r.services.length) return ctx.show('⚡ <b>الرشق</b>\n\n🛠 نجهّز الخدمات، ارجع قريباً.', [back()]);
  const cats = r.categories.map((k, i) => btn(k, `rc:${i}`));
  const rows = [];
  for (let i = 0; i < cats.length; i += 2) rows.push(cats.slice(i, i + 2));
  rows.push([btn('📦 طلباتي', 'orders'), btn('⭐ شحن نقاط', 'stars')]);
  rows.push(back());
  await ctx.show(`⚡ <b>الرشق</b>\nرصيدك: <b>${fmt(r.points)}</b> نقطة${r.open ? '' : '\n⛔ الرشق متوقف مؤقتاً.'}\n\nاختار القسم 👇`, rows);
}

async function rashqCategory(ctx, ci) {
  const r = await ctx.api('store');
  const cat = r.categories[ci];
  const list = r.services.filter((v) => v.category === cat);
  const rows = list.map((v) => [btn(`${v.vipOnly ? '💎 ' : ''}${v.name} · ${fmt(v.price)} / 1000${v.vipOnly ? ' · VIP' : ''}`, `rs:${v.id}`)]);
  rows.push(back('rashq'));
  await ctx.show(`⚡ <b>${escapeHtml(cat || '')}</b>\nالسعر بالنقاط لكل 1000. اختار الخدمة 👇`, rows);
}

/** Tells exactly which link the service needs, with an example, so nobody loses points. */
function linkAsk(v) {
  const L = v.link || { label: 'الرابط', example: 'https://t.me/...', hint: '', how: '' };
  return `🔗 <b>هاي الخدمة تحتاج: ${escapeHtml(L.label)}</b>\n${escapeHtml(L.hint)}\n\n✅ مثال:\n<code>${escapeHtml(L.example)}</code>${L.how ? `\n\n📋 ${escapeHtml(L.how)}` : ''}\n\n✍️ <b>دز ${escapeHtml(L.label)} هسه</b>`;
}

async function rashqService(ctx, id) {
  const r = await ctx.api('store');
  const v = r.services.find((s) => s.id === id);
  if (!v) return ctx.toast('الخدمة غير موجودة', true);
  if (v.vipOnly && !(r.vip && r.vip.active)) return ctx.show(`💎 <b>${escapeHtml(v.name)}</b>\n\nهاي الخدمة <b>حصرية لأعضاء VIP</b> 👑`, [[btn('👑 صير VIP', 'vip')], back('rashq')]);
  await setState(ctx.c, ctx.from.id, 'r_link', { service: id });
  await ctx.show(`⚡ <b>${escapeHtml(v.name)}</b>\n${v.desc ? escapeHtml(v.desc) + '\n' : ''}💲 ${fmt(v.price)} نقطة لكل 1000 · الكمية ${fmt(v.min)} – ${fmt(v.max)}\n\n${linkAsk(v)}`, [back('rashq', '❌ إلغاء')]);
}

async function rashqQty(ctx, data) {
  const r = await ctx.api('store');
  const v = r.services.find((s) => s.id === data.service);
  if (!v) return ctx.show('الخدمة انشالت، اختار غيرها.', [back('rashq')]);
  await setState(ctx.c, ctx.from.id, 'r_qty', data);
  const q = [v.min, 100, 500, 1000, 5000, 10000].filter((n, i, a) => n >= v.min && n <= v.max && a.indexOf(n) === i).slice(0, 6).map((n) => btn(fmt(n), `rq:${n}`));
  await ctx.show(`⚡ <b>${escapeHtml(v.name)}</b>\n🔗 ${escapeHtml(data.link)}\n\n✍️ <b>اكتب الكمية</b> (${fmt(v.min)} – ${fmt(v.max)}) أو اختار:\n💰 رصيدك: ${fmt(r.points)} نقطة`, [q.slice(0, 3), q.slice(3), back('rashq', '❌ إلغاء')]);
}

async function rashqConfirm(ctx, data) {
  const r = await ctx.api('store');
  const v = r.services.find((s) => s.id === data.service);
  if (!v) return ctx.show('الخدمة انشالت، اختار غيرها.', [back('rashq')]);
  const n = Math.floor(Number(data.quantity));
  if (!(n >= v.min && n <= v.max)) { await ctx.toast(`الكمية لازم بين ${fmt(v.min)} و ${fmt(v.max)}`, true); return rashqQty(ctx, data); }
  const full = Math.max(0.001, Math.round((n / 1000) * v.price * 1000) / 1000);
  const disc = r.discount && r.discount.total ? r.discount.total : 0;
  const cost = disc ? Math.max(0.001, Math.round(full * (1 - disc / 100) * 1000) / 1000) : full;
  await setState(ctx.c, ctx.from.id, 'r_ok', { ...data, quantity: n });
  const enough = r.points >= cost;
  const price = disc ? `<s>${fmt(full)}</s> <b>${fmt(cost)}</b> نقطة (خصم ${disc}%${r.discount.vip ? ' 👑' : ''}${r.discount.code ? ' 🎟' : ''})` : `<b>${fmt(cost)}</b> نقطة`;
  await ctx.show(`🧾 <b>تأكيد الطلب</b>\n\n⚡ ${escapeHtml(v.name)}\n🔗 ${escapeHtml(data.link)}${data.title ? ` (${escapeHtml(data.title)})` : ''}\n🔢 الكمية: ${fmt(n)}\n💰 الكلفة: ${price}\n👛 رصيدك: ${fmt(r.points)}${enough ? '\n\n⚠️ تأكد من الرابط، الطلب يبدي مباشرة.' : '\n\n❌ نقاطك ما تكفي.'}`,
    enough ? [[btn('✅ تأكيد الطلب', 'rok')], back('rashq', '❌ إلغاء')] : [[btn('⭐ شحن نقاط', 'stars'), btn('💰 تجميع نقاط', 'collect')], back('rashq', '❌ إلغاء')]);
}

// ---------- funding: earn / create / mine
async function fundMenu(ctx) {
  const r = await ctx.api('fund');
  if (!r.cfg.enabled) return ctx.show('📈 التمويل متوقف حالياً.', [back()]);
  await ctx.show(`📈 <b>التمويل</b> — أعضاء حقيقيين\n\n• تموّل قناتك: كل عضو بـ <b>${fmt(r.cfg.price)}</b> نقطة (${fmt(r.cfg.price * 1000)} للألف)\n• تشترك بقنوات غيرك وتاخذ <b>${fmt(r.cfg.reward)}</b> نقطة عن كل قناة`, [
    [btn('💰 اشترك واربح', 'fearn:0')], [btn('📈 موّل قناتك', 'fmake'), btn('📊 تمويلاتي', 'fmine')], back(),
  ]);
}

async function fundMake(ctx) {
  const r = await ctx.api('fund');
  const bot = r.botUsername ? '@' + String(r.botUsername).replace(/^@/, '') : 'البوت';
  await setState(ctx.c, ctx.from.id, 'f_chat');
  await ctx.show(`📈 <b>تمويل قناتك</b>\n\n1️⃣ ضيف ${escapeHtml(bot)} <b>أدمن</b> بقناتك\n2️⃣ القناة لازم تكون عامة\n\n✍️ <b>دز يوزر قناتك</b> مثل @channel`, [back('fund', '❌ إلغاء')]);
}

async function fundQty(ctx, data) {
  const r = await ctx.api('fund');
  await setState(ctx.c, ctx.from.id, 'f_qty', data);
  const q = [50, 100, 500, 1000, 5000].filter((n) => n >= r.cfg.min && n <= r.cfg.max).map((n) => btn(fmt(n), `fq:${n}`));
  await ctx.show(`📈 قناتك: <b>${escapeHtml(data.chat)}</b>\n\n✍️ <b>اكتب عدد الأعضاء</b> (${fmt(r.cfg.min)} – ${fmt(r.cfg.max)}) أو اختار:\nكل عضو بـ ${fmt(r.cfg.price)} نقطة · رصيدك ${fmt(r.points)}`, [q.slice(0, 3), q.slice(3), back('fund', '❌ إلغاء')]);
}

async function fundConfirm(ctx, data) {
  const r = await ctx.api('fund');
  const n = Math.floor(Number(data.target));
  if (!(n >= r.cfg.min && n <= r.cfg.max)) { await ctx.toast(`العدد لازم بين ${fmt(r.cfg.min)} و ${fmt(r.cfg.max)}`, true); return fundQty(ctx, data); }
  const cost = Math.round(n * r.cfg.price * 1000) / 1000;
  await setState(ctx.c, ctx.from.id, 'f_ok', { ...data, target: n });
  const enough = r.points >= cost;
  await ctx.show(`🧾 <b>تأكيد التمويل</b>\n\n📢 ${escapeHtml(data.chat)}\n👥 ${fmt(n)} عضو حقيقي\n💰 الكلفة: <b>${fmt(cost)}</b> نقطة\n👛 رصيدك: ${fmt(r.points)}${enough ? '' : '\n\n❌ نقاطك ما تكفي.'}`,
    enough ? [[btn('✅ تأكيد', 'fok')], back('fund', '❌ إلغاء')] : [[btn('⭐ شحن نقاط', 'stars')], back('fund', '❌ إلغاء')]);
}

async function fundMine(ctx) {
  const r = await ctx.api('fund');
  const lines = r.mine.slice(0, 10).map((k) => `${FUND[k.status] || k.status} · ${escapeHtml(k.title)} · ${fmt(k.joined)}/${fmt(k.target)}`).join('\n') || 'ما سويت تمويل بعد.';
  const rows = r.mine.slice(0, 5).map((k) => [btn(`📊 ${k.title}`.slice(0, 32), `fs:${k.id}`), ...(k.status === 'active' ? [btn('⛔ إلغاء', `fc:${k.id}`)] : [])]);
  rows.push([btn('📈 تمويل جديد', 'fmake')], back('fund'));
  await ctx.show(`📊 <b>تمويلاتي</b>\n\n${lines}`, rows);
}


// ---------- campaign numbers for its owner
async function fundStats(ctx, id) {
  const { stats: k } = await ctx.api('fund/stats', { id });
  const days = k.days.slice(-7).map((d) => `${d.day.slice(5)}  ${'▇'.repeat(Math.min(12, Math.ceil(d.n / Math.max(1, Math.max(...k.days.map((x) => x.n))) * 12)))} ${d.n}${d.left ? ` (−${d.left})` : ''}`).join('\n');
  await ctx.show(`📊 <b>إحصائيات التمويل</b>\n📢 ${escapeHtml(k.title)} · ${FUND[k.status] || k.status}\n\n👥 اشتركوا: <b>${fmt(k.total)}</b> من ${fmt(k.target)}\n✅ باقين: <b>${fmt(k.stayed)}</b> · 🚪 طلعوا: ${fmt(k.left)} (وانخصمت نقاطهم ورجع مكانهم)\n📈 نسبة البقاء: <b>${k.retention}%</b>\n⚡ السرعة: ${fmt(k.perHour)} عضو/ساعة${k.eta ? `\n⏳ يكمل تقريباً بعد ${k.eta < 48 ? k.eta + ' ساعة' : Math.ceil(k.eta / 24) + ' يوم'}` : ''}\n\n${days ? `<b>آخر الأيام</b>\n<code>${days}</code>` : ''}`, [[btn('🔄 تحديث', `fs:${id}`)], back('fmine')]);
}

// ---------- VIP
async function vip(ctx) {
  const { vip: v } = await ctx.api('vip');
  if (!v.enabled) return ctx.show('👑 اشتراك VIP متوقف حالياً.', [back()]);
  const P = v.perks;
  const perks = [
    P.gift ? `🎁 هدية <b>${fmt(P.gift)}</b> نقطة فوراً، وكل شهر يتجدد` : '',
    `🔻 خصم <b>${P.discount}%</b> على كل طلبات الرشق`,
    P.earn ? `💰 <b>+${P.earn}%</b> نقاط من المهام والتمويل` : '',
    P.stars ? `⭐ بونص <b>+${P.stars}%</b> على كل شحن نجوم` : '',
    P.fund ? `📈 خصم <b>${P.fund}%</b> على تمويل قناتك` : '',
    `🔥 الدخول اليومي <b>×${P.daily}</b>`,
    P.goldWheel ? `🎡 <b>العجلة الذهبية</b> (جوائز أعلى) · ${P.spins} لفات باليوم` : `🎡 <b>${P.spins}</b> لفات عجلة باليوم`,
    `💸 ${P.fee ? `تحويل بعمولة ${fmt(P.fee)} بس` : 'تحويل نقاط <b>بلا عمولة</b>'}${P.xferMax ? ` (لحد ${fmt(P.xferMax)} باليوم)` : ''}`,
    '💎 خدمات رشق <b>حصرية</b> لـ VIP',
    `⚡ <b>${P.orders}</b> طلب رشق باليوم`,
    '🎧 دعم بأولوية: تذكرتك توصل أول وحدة',
    '👑 شارة VIP جنب اسمك',
  ].filter(Boolean).join('\n');
  if (v.active) {
    const d = new Date(v.until + 3 * 3600 * 1000).toISOString().slice(0, 10);
    return ctx.show(`👑 <b>انت VIP</b> 💛\n\n${perks}\n\n📅 فعال لحد: <b>${d}</b> (يتجدد تلقائياً)\nتكدر تلغي التجديد من إعدادات تيليجرام ← النجوم.`, [back()]);
  }
  await ctx.show(`👑 <b>اشتراك VIP</b>\n\n${perks}\n\n💰 السعر: <b>${fmt(v.price)}</b> ⭐ بالشهر، يتجدد تلقائياً وتكدر تلغيه بأي وقت.`, [[btn(`👑 اشترك بـ ${fmt(v.price)} ⭐`, 'vipbuy')], back()]);
}
async function vipBuy(ctx) {
  const r = await ctx.api('vip/invoice');
  await ctx.show(`👑 <b>اشتراك VIP شهري</b> · ${fmt(r.price)} ⭐\n\nاضغط ادفع 👇 وتتفعل مزاياك فوراً.`, [[url(`⭐ ادفع ${fmt(r.price)}`, r.link)], back('vip')]);
}

// ---------- gift code
async function code(ctx) {
  await setState(ctx.c, ctx.from.id, 'code');
  await ctx.show('🎟 <b>كود هدية</b>\n\n✍️ دز الكود هنا (مثل MF-AB12C)\nالكودات تنزل بقناة البوت والمسابقات 👀', [back()]);
}
async function redeem(ctx, raw) {
  const r = await ctx.api('coupon/redeem', { code: raw });
  await clearState(ctx.c, ctx.from.id);
  await ctx.show(`${escapeHtml(r.text)} 🎉`, r.type === 'discount' ? [[btn('⚡ اطلب رشق هسه', 'rashq')], back()] : [back()]);
}

// ---------- lucky wheel
async function wheel(ctx) {
  const { wheel: w } = await ctx.api('wheel');
  if (!w.enabled) return ctx.show('🎡 العجلة متوقفة حالياً.', [back()]);
  const prizes = w.prizes.map((p) => `${fmt(p.points)} نقطة (${p.chance}%)`).join(' · ');
  const rows = w.left ? [[btn('🎡 لف العجلة', 'wspin')]] : [];
  if (!w.vip && (w.goldOffer || !w.left)) rows.push([btn(w.goldOffer ? `👑 العجلة الذهبية (لحد ${fmt(w.goldOffer)} نقطة)` : '👑 صير VIP وخذ لفات زيادة', 'vip')]);
  rows.push(back());
  await ctx.show(`${w.gold ? '👑 <b>العجلة الذهبية</b>' : '🎡 <b>عجلة الحظ</b>'}\nلفة مجانية كل يوم${w.max > 1 ? ` (${w.max} لـ VIP 👑)` : ''}\n\n🎁 الجوائز: ${prizes}\n\n${w.left ? `عندك <b>${w.left}</b> لفة 👇` : '✅ لفيت اليوم، ارجع باچر.'}`, rows);
}
async function wheelSpin(ctx) {
  const r = await ctx.api('wheel/spin');
  const frames = ['🎡 تدور… 🔄', '🎡 تدور… ⏳', '🎡 كربت… 👀'];
  for (const f of frames) { await ctx.show(f, []); await new Promise((ok) => setTimeout(ok, 450)); }
  const rows = r.left > 0 ? [[btn('🎡 لف مرة ثانية', 'wspin')]] : [];
  rows.push([btn('💰 تجميع النقاط', 'collect')], back());
  await ctx.show(r.points > 0 ? `🎉 <b>مبروك!</b>\nربحت <b>${fmt(r.points)}</b> نقطة من العجلة 🎡` : '😅 هالمرة ماكو حظ، جرّب باچر!', rows);
}

// ---------- send points to a friend
async function xfer(ctx) {
  const r = await ctx.api('transfer');
  const st = r.state;
  if (!st.enabled) return ctx.show('🔁 تحويل النقاط متوقف حالياً.', [back()]);
  const hist = r.history.slice(0, 5).map((h) => `${h.out ? '📤' : '📥'} ${fmt(h.amount)} ${h.out ? 'إلى' : 'من'} ${escapeHtml(h.name)}`).join('\n');
  if (st.openAt) {
    const h = Math.ceil((st.openAt - Date.now()) / 3600_000);
    return ctx.show(`🔁 <b>تحويل نقاط</b>\n\n🔒 التحويل يفتحلك بعد <b>${h >= 24 ? Math.ceil(h / 24) + ' يوم' : h + ' ساعة'}</b>.\nالحسابات الجديدة تنتظر ${st.minDays} أيام (حماية من الغش).`, [back()]);
  }
  await setState(ctx.c, ctx.from.id, 't_to');
  await ctx.show(`🔁 <b>تحويل نقاط لصديق</b>\n\n💰 رصيدك: ${fmt(r.points)}\n📊 حد اليوم: ${fmt(st.max)} نقطة · باقيلك <b>${fmt(st.left)}</b>\n💸 العمولة: ${fmt(st.fee)} نقطة لكل تحويل${hist ? `\n\n<b>آخر التحويلات</b>\n${hist}` : ''}\n\n✍️ <b>دز يوزر صديقك</b> (مثل @name) أو الآيدي مالته`, [back()]);
}
async function xferAmount(ctx, data) {
  const r = await ctx.api('transfer');
  await setState(ctx.c, ctx.from.id, 't_amt', data);
  const q = [1, 2, 5, 10].filter((n) => n <= r.state.left).map((n) => btn(fmt(n), `xa:${n}`));
  await ctx.show(`🔁 التحويل إلى <b>${escapeHtml(data.name)}</b>\n\n✍️ <b>اكتب كم نقطة</b> (باقيلك اليوم ${fmt(r.state.left)})\n+ عمولة ${fmt(r.state.fee)} نقطة`, [q, back('home', '❌ إلغاء')].filter((x) => x.length));
}
async function xferConfirm(ctx, data) {
  const r = await ctx.api('transfer');
  const n = Math.round(Number(data.amount) * 1000) / 1000;
  if (!(n > 0)) return xferAmount(ctx, data);
  await setState(ctx.c, ctx.from.id, 't_ok', { ...data, amount: n });
  const total = Math.round((n + r.state.fee) * 1000) / 1000;
  await ctx.show(`🧾 <b>تأكيد التحويل</b>\n\n👤 إلى: <b>${escapeHtml(data.name)}</b>\n💰 يوصله: <b>${fmt(n)}</b> نقطة\n💸 العمولة: ${fmt(r.state.fee)}\n➖ ينخصم منك: <b>${fmt(total)}</b>\n👛 رصيدك: ${fmt(r.points)}`, [[btn(`💸 حوّل ${fmt(n)}`, 'xok')], back('home', '❌ إلغاء')]);
}

// ---------- support tickets
async function support(ctx, me, ticketId = null) {
  const r = await ctx.api('support');
  const direct = r.support ? [url('💬 راسل الدعم مباشرة', `https://t.me/${r.support}`)] : [];
  if (!r.enabled) return ctx.show(`💬 <b>الدعم</b>\n\nعندك سؤال أو مشكلة؟ راسلنا 👇`, [direct, back()].filter((x) => x.length));
  const open = r.tickets.find((k) => k.status !== 'closed');
  await setState(ctx.c, ctx.from.id, 'ticket', { id: ticketId || (open && open.id) || null });
  const rows = [];
  if (r.tickets.length) rows.push([btn('📋 تذاكري', 'tks')]);
  if (direct.length) rows.push(direct);
  rows.push(back());
  await ctx.show(`💬 <b>الدعم</b>${open ? ` · تذكرتك #${open.no} ${open.status === 'answered' ? '✅ انرد عليها' : '⏳ مفتوحة'}` : ''}\n\n✍️ <b>اكتب مشكلتك هنا</b> برسالة وحدة: نص، صورة، بصمة، أي شي.\nتوصل للإدارة فوراً ويوصلك الرد هنا 👇`, rows);
}
async function myTickets(ctx) {
  const r = await ctx.api('support');
  const ST = { open: '⏳ مفتوحة', answered: '✅ انرد عليها', closed: '🔒 مسدودة' };
  const lines = r.tickets.map((k) => {
    const last = k.messages[k.messages.length - 1];
    return `#${k.no} · ${ST[k.status] || k.status}${k.rating ? ' · ' + '⭐'.repeat(k.rating) : ''}\n   ${last ? (last.from === 'staff' ? '🛟 ' : '👤 ') + escapeHtml(last.text.slice(0, 80)) : ''}`;
  }).join('\n\n') || 'ماكو تذاكر.';
  await ctx.show(`📋 <b>تذاكري</b>\n\n${lines}`, [[btn('✍️ رسالة جديدة', 'support')], back()]);
}
async function staffTickets(ctx) {
  const r = await ticketsAdmin(ctx, 'tickets/list', {}, ctx.from);
  const lines = r.tickets.slice(0, 10).map((k) => {
    const last = k.messages[k.messages.length - 1];
    return `${k.vip ? '👑 ' : ''}#${k.no} · ${k.status === 'open' ? '🔴' : '🟢'} ${escapeHtml(k.user)}\n   ${last ? escapeHtml(last.text.slice(0, 70)) : ''}`;
  }).join('\n\n') || 'ماكو تذاكر مفتوحة 🎉';
  const rows = r.tickets.slice(0, 8).map((k) => [btn(`${k.vip ? '👑 ' : ''}↩️ رد #${k.no}`, `tk:r:${k.id}`), btn(`✅ إغلاق #${k.no}`, `tk:c:${k.id}`)]);
  rows.push(back());
  await ctx.show(`🛟 <b>تذاكر الدعم</b> · ${r.open} مفتوحة${r.rating ? ` · ⭐ ${r.rating.avg} (${r.rating.n} تقييم)` : ''}\n\n${lines}`, rows);
}

// ---------- broadcast composer (admins): any message → copied by the bot or forwarded from you, buttons, who gets it
async function bcStart(ctx, me) {
  if (!me.isAdmin) return home(ctx, me);
  await setState(ctx.c, ctx.from.id, 'bc_msg');
  await ctx.show('📣 <b>إذاعة جديدة</b>\n\nدز الرسالة اللي تريد توصل للأعضاء: نص، صورة، فيديو، بصمة، أي شي.\nأو حوّل للبوت منشور من قناة.\n\nبعدها تختار: البوت ينسخها ويدزها باسمه، لو يحولها مثل ما هي من حسابك.', [back('home', '❌ إلغاء')]);
}
async function bcMode(ctx) {
  await ctx.show('📨 <b>شلون توصل الرسالة؟</b>\n\n📋 <b>نسخ:</b> البوت يدزها باسمه، بدون «Forwarded from»، وتكدر تضيف أزرار تحتها.\n\n↪️ <b>تحويل:</b> توصل محوّلة من حسابك (أو من القناة اللي حولتها منها) ويطلع فوكها «Forwarded from». تيليجرام ما يسمح بأزرار ويا التحويل.',
    [[btn('📋 نسخ باسم البوت', 'bcm:copy')], [btn('↪️ تحويل من حسابي', 'bcm:fwd')], back('home', '❌ إلغاء')]);
}
async function bcButtons(ctx) {
  await ctx.show('🔘 <b>تريد أزرار تحت الرسالة؟</b>\n\nاكتب كل زر بسطر: <b>اسم الزر - الرابط أو المحتوى</b>\n<code>اشترك بالقناة - https://t.me/channel</code>\n<code>شنو الجائزة؟ - 10 نقاط لأول 50 واحد</code>\n\n🔗 إذا رابط: الزر يفتحه.\n💬 إذا كلام: يطلع للعضو بنافذة من يدوس الزر.\nوزرين بنفس السطر افصلهم بـ |\n\nزر «🚀 فتح البوت» ينضاف تلقائياً.', [[btn('⏭ بدون أزرار', 'bcb')], back('home', '❌ إلغاء')]);
}
async function bcSegment(ctx) {
  const counts = await Promise.all(Object.keys(SEGMENTS).map((k) => ctx.c.users.countDocuments(segmentQuery(k))));
  const rows = Object.entries(SEGMENTS).map(([k, t], i) => [btn(`${t} · ${fmt(counts[i])}`, `bcs:${k}`)]);
  rows.push(back('home', '❌ إلغاء'));
  await ctx.show('👥 <b>لمن توصل؟</b>', rows);
}
async function bcPreview(ctx, d) {
  const b = d.forward ? { forward: d.forward } : { copy: d.copy, buttons: await prepButtons(ctx.c, d.buttons), openBtn: true };
  await sendOne(ctx.env, b, ctx.chatId);
  ctx.messageId = null; // show the summary under the preview
  const n = await ctx.c.users.countDocuments(segmentQuery(d.segment));
  await ctx.show(`☝️ هاي معاينة الرسالة، هيچ توصل للأعضاء.\n\n📨 الطريقة: <b>${d.forward ? '↪️ تحويل من حسابك' : '📋 نسخ باسم البوت'}</b>\n👥 توصل لـ: <b>${SEGMENTS[d.segment]}</b> (${fmt(n)})\n⚡ تنرسل 40 رسالة بالدقيقة تقريباً`, [[btn('✅ ابدأ الإذاعة', 'bcgo')], back('home', '❌ إلغاء')]);
}

// ---------- 👑 VIP for anyone (admins): /givevip @user 30 · /givevip me forever · /givevip 123 0
const VIP_DAYS = [['7', '7 أيام'], ['30', 'شهر'], ['90', '3 أشهر'], ['365', 'سنة'], ['forever', '♾ دائم']];
async function giveVip(ctx, me, who, days) {
  const auth = { user: ctx.from };
  try {
    const r = await handleAdmin(ctx, 'users/vip', { q: who, days: days === 'forever' || days === 'دائم' ? 'forever' : Number(days) || 0 }, auth);
    const when = r.forever ? '♾ دائم' : r.until ? `لحد ${new Date(r.until + 3 * 3600_000).toISOString().slice(0, 10)}` : '⛔ انتهى';
    await ctx.show(`👑 <b>${r.until ? 'تفعّل VIP' : 'انشال VIP'}</b>\n\n👤 ${escapeHtml(r.name)} (<code>${r.id}</code>)\n📅 ${when}${r.until && r.id !== ctx.from.id ? '\n📩 وصله إشعار بالهدية' : ''}`, [[B('👑 منح VIP ثاني', 'av'), B('👥 أعضاء VIP', 'vipadm')], ADM_BACK]);
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    await ctx.show(`❌ ${escapeHtml(e.message)}`, [back('vipadm')]);
  }
}
async function vipAdmin(ctx) {
  const r = await handleAdmin(ctx, 'vip/list', {}, { user: ctx.from });
  const SRC = { paid: '⭐', gift: '🎁', other: '•' };
  const lines = r.members.slice(0, 15).map((m) => `${SRC[m.source]} ${escapeHtml(m.name)} · ${m.forever ? '♾ دائم' : new Date(m.until + 3 * 3600_000).toISOString().slice(0, 10)}`).join('\n') || 'ماكو أعضاء VIP بعد.';
  await ctx.show(`👑 <b>أعضاء VIP</b> · ${r.total}\n⭐ دافع · 🎁 هدية من الإدارة\n\n${lines}\n\n<b>تفعيل لأي شخص:</b>\n<code>/givevip @user 30</code> (أيام)\n<code>/givevip 123456 forever</code> (دائم)\n<code>/givevip @user 0</code> (إنهاء)\n\n<b>لنفسك</b> 👇`,
    [VIP_DAYS.slice(0, 3).map(([d, t]) => G(t, `gv:${d}`)), VIP_DAYS.slice(3).map(([d, t]) => G(t, `gv:${d}`)), [B('👑 منح VIP لشخص', 'av')], ADM_BACK]);
}

// ---------- 🛠 admin panel (admins + owner): broadcast, forced channels, give/take points, VIP, codes, bans
const adm = (ctx, path, body) => handleAdmin(ctx, path, body, { user: ctx.from });
const ADM_BACK = [B('🛠 لوحة الأدمن', 'adm'), P('🏠 الرئيسية', 'home')];
async function adminPanel(ctx, me) {
  await clearState(ctx.c, ctx.from.id);
  const [users, forced, vips] = await Promise.all([
    ctx.c.users.countDocuments({}), ctx.c.forced.countDocuments({ isActive: { $ne: false } }), ctx.c.users.countDocuments({ vipUntil: { $gt: new Date() } }),
  ]);
  await ctx.show(`🛠 <b>لوحة الأدمن</b>\n\n👥 الأعضاء: <b>${fmt(users)}</b> · 👑 VIP: <b>${fmt(vips)}</b> · 📢 قنوات إجبارية: <b>${fmt(forced)}</b>\n\nاختار 👇`, [
    [G('📣 الإذاعة', 'bc'), G('📢 الاشتراك الإجباري', 'afs')],
    [B('➕ منح نقاط', 'ap:1'), D('➖ خصم نقاط', 'ap:-1')],
    [B('👑 منح VIP', 'av'), B('👥 أعضاء VIP', 'vipadm')],
    [P('🎟 كود هدية جديد', 'acp'), P('🔍 معلومات عضو', 'au'), P('📩 رسالة لعضو', 'am')],
    [D('🚫 حظر عضو', 'ab:1'), G('✅ فك حظر', 'ab:0')],
    [D('🧑‍💻 أوامر المطورين', 'dev'), P('🔙 رجوع', 'home')],
  ]);
}
async function devPanel(ctx, me) {
  await clearState(ctx.c, ctx.from.id);
  const rows = [
    [B('📊 الإحصائيات', 'stats:today'), B('🛟 تذاكر الدعم', 'tks:staff')],
    [P('📤 تصدير الأعضاء', 'export'), ...(me.role === 'owner' ? [P('💾 نسخة احتياطية', 'backup')] : [])],
  ];
  if (ctx.appUrl) rows.push([{ text: '⚙️ لوحة الإدارة الكاملة (التطبيق)', web_app: { url: ctx.appUrl + (ctx.appUrl.includes('?') ? '&' : '?') + 'tab=admin' }, style: 'success' }]);
  rows.push(ADM_BACK);
  await ctx.show(`🧑‍💻 <b>أوامر المطورين</b>\n\n<b>أوامر تكتبها بالمحادثة:</b>\n/broadcast · إذاعة\n/givevip @user 30 · VIP (forever = دائم، 0 = إنهاء)\n/stats · الإحصائيات\n/tickets · تذاكر الدعم\n/export · تصدير الأعضاء${me.role === 'owner' ? '\n/backup · نسخة احتياطية' : ''}\n\nالمهام وخدمات الرشق والإعدادات من لوحة الإدارة الكاملة بالتطبيق.`, rows);
}
const ASK = {
  a_pts: (d) => d.q ? `${d.sign > 0 ? '➕ <b>منح نقاط</b>' : '➖ <b>خصم نقاط</b>'} لـ <code>${d.q}</code>\n\nدز العدد، وإذا تريد السبب بعده:\n<code>10 هدية مسابقة</code>`
    : `${d.sign > 0 ? '➕ <b>منح نقاط</b>' : '➖ <b>خصم نقاط</b>'}\n\nدز اليوزر أو الآيدي والعدد، وإذا تريد السبب بعدهم:\n<code>@user 10 هدية مسابقة</code>\n\nيوصله إشعار بالبوت.`,
  a_vip: () => '👑 <b>منح VIP</b>\n\nدز اليوزر أو الآيدي والمدة:\n<code>@user 30</code> (أيام)\n<code>@user forever</code> (دائم)\n<code>@user 0</code> (إنهاء)\n<code>me forever</code> (لنفسك)',
  a_cp: (d) => `🎟 <b>كود ${d.type === 'discount' ? 'خصم' : 'نقاط'} جديد</b>\n\nدز ${d.type === 'discount' ? 'نسبة الخصم %' : 'عدد النقاط'} وعدد الاستخدامات، وإذا تريد عدد الأيام والكود نفسه:\n<code>${d.type === 'discount' ? '20' : '5'} 50</code>\n<code>${d.type === 'discount' ? '20' : '5'} 50 7 EID2027</code>`,
  a_ord: () => '🔢 <b>رقم الطلب</b>\n\nانسخ رقم الطلب من صفحة الطلبات باللوحة ودزه هنا:',
  a_find: () => '🔍 <b>معلومات عضو</b>\n\nدز اليوزر أو الآيدي:',
  a_msg: () => '📩 <b>رسالة لعضو</b>\n\nدز اليوزر أو الآيدي، وبعده بنفس الرسالة الكلام:\n<code>@user هلا، طلبك اكتمل</code>',
  a_ban: (d) => d.ban ? '🚫 <b>حظر عضو</b>\n\nدز اليوزر أو الآيدي، وإذا تريد السبب بعده:\n<code>@user غش بالإحالات</code>' : '✅ <b>فك حظر</b>\n\nدز اليوزر أو الآيدي:',
  a_fadd: () => '📢 <b>إضافة قناة إجبارية</b>\n\nأول شي ضيف البوت أدمن بالقناة أو الكروب.\nبعدها دز يوزرها (<code>@channel</code>) أو آيديها، أو حوّل منشور منها هنا.\n\nإذا القناة خاصة، دز الآيدي ورابط الدعوة بعده:\n<code>-100123456 https://t.me/+abc</code>',
};
async function askAdmin(ctx, step, data = {}) {
  await setState(ctx.c, ctx.from.id, step, data);
  await ctx.show(ASK[step](data), [[P('❌ إلغاء', 'adm')]]);
}
async function userCard(ctx, q) {
  const { user: u } = await adm(ctx, 'users/find', { q });
  const day = (t) => (t ? new Date(t + 3 * 3600_000).toISOString().slice(0, 10) : '—');
  await ctx.show(`👤 <b>${escapeHtml(u.name)}</b> (<code>${u.id}</code>)\n\n💰 النقاط: <b>${fmt(u.points)}</b>\n👥 الإحالات: ${fmt(u.refs)} · 🎯 المهام: ${fmt(u.tasks)} · 📈 تمويلات: ${fmt(u.campaigns)}\n📅 دخل: ${day(u.createdAt)} · آخر ظهور: ${day(u.lastSeen)}${u.banned ? `\n🚫 <b>محظور</b>${u.banReason ? ': ' + escapeHtml(u.banReason) : ''}` : ''}${u.blocked ? '\n⛔ حاظر البوت' : ''}`, [
    [B('➕ منح نقاط', `ap:1:${u.id}`), D('➖ خصم نقاط', `ap:-1:${u.id}`)],
    [B('👑 VIP شهر', `avu:${u.id}:30`), B('👑 VIP دائم', `avu:${u.id}:forever`), P('⛔ إنهاء VIP', `avu:${u.id}:0`)],
    [u.banned ? G('✅ فك الحظر', `abu:${u.id}:0`) : D('🚫 حظر', `abu:${u.id}:1`)],
    ADM_BACK,
  ]);
}
async function forcedPanel(ctx) {
  await clearState(ctx.c, ctx.from.id);
  const { chats } = await adm(ctx, 'forced/list', {});
  const lines = chats.map((ch, i) => `${i + 1}. ${ch.active === false ? '⏸' : '✅'} ${escapeHtml(ch.title || ch.chat_id)} <code>${ch.chat_id}</code>`).join('\n') || 'ماكو قنوات إجبارية هسه.';
  const rows = chats.slice(0, 10).map((ch) => [P(`🗑 حذف ${String(ch.title || ch.chat_id).slice(0, 28)}`, `afd:${ch.chat_id}`)]);
  rows.unshift([G('➕ إضافة قناة', 'afa')]);
  rows.push(ADM_BACK);
  await ctx.show(`📢 <b>الاشتراك الإجباري</b>\n\nالأعضاء لازم يشتركون بهاي القنوات قبل ما يستخدمون البوت:\n\n${lines}`, rows);
}
const splitWho = (t) => { const m = String(t).trim().match(/^(\S+)\s*([\s\S]*)$/); return m ? [m[1], m[2].trim()] : ['', '']; };
/** Admin typing steps. Returns true if used. */
async function adminTyped(ctx, me, st, msg) {
  if (!st.step.startsWith('a_') || !me.isAdmin) return false;
  const t = String(msg.text || msg.caption || '').trim();
  try {
    if (st.step === 'a_fadd') {
      const fc = msg.forward_from_chat || (msg.forward_origin && msg.forward_origin.chat);
      const [chat, link] = fc ? [String(fc.id), ''] : splitWho(t);
      if (!chat) return true;
      await adm(ctx, 'forced/add', { chat, url: link });
      await forcedPanel(ctx);
      return true;
    }
    if (!t) { await ctx.show('✍️ دز كلام مو صورة أو ملف.', [[P('❌ إلغاء', 'adm')]]); return true; }
    if (st.step === 'a_pts') {
      const d = st.data;
      const [who, rest] = d.q ? [String(d.q), t] : splitWho(t);
      const [num, reason] = splitWho(rest);
      const n = Number(String(num).replace(/[^\d.]/g, ''));
      if (!(n > 0)) { await ctx.show('❌ اكتب العدد صح، مثلاً: <code>' + (d.q ? '10' : '@user 10') + '</code>', [[P('❌ إلغاء', 'adm')]]); return true; }
      const r = await adm(ctx, 'users/points', { q: who, amount: d.sign > 0 ? n : -n, reason, notify: true });
      await clearState(ctx.c, ctx.from.id);
      await ctx.show(`${d.sign > 0 ? '➕ انضافت' : '➖ انخصمت'} <b>${fmt(n)}</b> نقطة ${d.sign > 0 ? 'لـ' : 'من'} <code>${escapeHtml(who)}</code>\n💰 رصيده هسه: <b>${fmt(r.points)}</b>\n📩 وصله إشعار.`, [[P('🔁 مرة ثانية', `ap:${d.sign}`), ...ADM_BACK]]);
      return true;
    }
    if (st.step === 'a_vip') {
      const [who, days] = splitWho(t);
      await clearState(ctx.c, ctx.from.id);
      await giveVip(ctx, me, who, days || '30');
      return true;
    }
    if (st.step === 'a_cp') {
      const [value, uses, days, code] = t.split(/\s+/);
      const r = await adm(ctx, 'coupons/create', { type: st.data.type, value: Number(value), maxUses: Number(uses) || 1, days: Number(days) || 0, code: code || '' });
      await clearState(ctx.c, ctx.from.id);
      await ctx.show(`🎟 <b>انعمل الكود</b>\n\n<code>${r.code}</code>\n${st.data.type === 'discount' ? `خصم ${fmt(value)}%` : `${fmt(value)} نقطة`} · ${fmt(Number(uses) || 1)} استخدام${Number(days) > 0 ? ` · ينتهي بعد ${days} يوم` : ''}${r.link ? `\n\n🔗 رابط مباشر:\n${r.link}` : ''}`, [[P('🎟 كود ثاني', 'acp'), ...ADM_BACK]]);
      return true;
    }
    if (st.step === 'a_ord') {
      await settleOrder(ctx, st.data.id, 'n', t.replace(/^#/, ''));
      await clearState(ctx.c, ctx.from.id);
      await audit(ctx.c, { telegramId: ctx.from.id, username: ctx.from.username, firstName: ctx.from.first_name }, 'orders/settle', { id: st.data.id, number: t });
      await ctx.show('✅ انربط الطلب برقمه، والبوت يتابعه من هسه ويبلغ العضو لما يكمل.', [ADM_BACK]);
      return true;
    }
    if (st.step === 'a_find') { await clearState(ctx.c, ctx.from.id); await userCard(ctx, t); return true; }
    if (st.step === 'a_msg') {
      const [who, text] = splitWho(t);
      if (!text) { await ctx.show('❌ اكتب الرسالة بعد اليوزر: <code>@user الكلام</code>', [[P('❌ إلغاء', 'adm')]]); return true; }
      await adm(ctx, 'users/message', { q: who, text });
      await clearState(ctx.c, ctx.from.id);
      await ctx.show(`✅ وصلت رسالتك لـ <code>${escapeHtml(who)}</code>`, [[P('📩 رسالة ثانية', 'am'), ...ADM_BACK]]);
      return true;
    }
    if (st.step === 'a_ban') {
      const [who, reason] = splitWho(t);
      await adm(ctx, 'users/ban', { q: who, ban: !!st.data.ban, reason });
      await clearState(ctx.c, ctx.from.id);
      await ctx.show(st.data.ban ? `🚫 انحظر <code>${escapeHtml(who)}</code>` : `✅ انفك الحظر عن <code>${escapeHtml(who)}</code>`, [ADM_BACK]);
      return true;
    }
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    await ctx.show(`❌ ${escapeHtml(e.message)}\n\nجرّب مرة ثانية، أو ألغي:`, [[P('❌ إلغاء', 'adm')]]);
    return true;
  }
  return false;
}

// ---------- start parameters (t.me/bot?start=…)
async function startParam(ctx, me, p) {
  if (!p) return false;
  if (p.startsWith('code_')) {
    try { await redeem(ctx, p.slice(5)); } catch (e) { if (!(e instanceof ApiError)) throw e; await ctx.show(`❌ ${escapeHtml(e.message)}`, [back()]); }
    return true;
  }
  const map = { news: 'news', store: 'rashq', rashq: 'rashq', wheel: 'wheel', vip: 'vip', support: 'support', fund: 'fund', stars: 'stars', gift: 'gift', refs: 'refs', transfer: 'xfer' };
  if (map[p]) { await route(ctx, me, map[p]); return true; }
  return false;
}

// ---------- routing
const COMMANDS = {
  '/start': 'home', '/menu': 'home', '/points': 'collect', '/rashq': 'rashq', '/fund': 'fund', '/stars': 'stars', '/me': 'acct', '/orders': 'orders',
  '/ref': 'refs', '/top': 'top:refs', '/stats': 'stats:today', '/support': 'support', '/code': 'code', '/wheel': 'wheel', '/vip': 'vip', '/send': 'xfer',
  '/tickets': 'tks:staff', '/news': 'news', '/broadcast': 'bc', '/export': 'export', '/backup': 'backup', '/admin': 'adm', '/dev': 'dev',
};

async function route(ctx, me, data) {
  const [cmd, a, b] = data.split(':');
  switch (cmd) {
    case 'home': await clearState(ctx.c, ctx.from.id); return home(ctx, me);
    case 'news': return newsList(ctx);
    case 'nw': {
      const { updates } = await ctx.api('updates');
      const u = updates.find((x) => x.id === a);
      if (!u) return newsList(ctx);
      return newsSlide(ctx, u, Number(b) || 0, data.split(':')[3] === '1');
    }
    case 'nwok': {
      await ctx.api('updates/seen');
      return home(ctx, await ctx.api('me'));
    }
    case 'collect': await clearState(ctx.c, ctx.from.id); return collect(ctx, me);
    case 'daily': return daily(ctx, me);
    case 'dclaim': {
      const r = await ctx.api('daily/claim');
      await ctx.toast(`🎉 انضافت ${fmt(r.reward)} نقطة`);
      return daily(ctx, await ctx.api('me'));
    }
    case 'tasks': return oneByOne(ctx, 'tasks', Number(a) || 0);
    case 'tc': {
      const r = await ctx.api('tasks/claim', { id: a });
      await winToast(ctx, r);
      return oneByOne(ctx, 'tasks', Number(b) || 0);
    }
    case 'fearn': return oneByOne(ctx, 'fund', Number(a) || 0);
    case 'fj': {
      const r = await ctx.api('fund/join', { id: a });
      await winToast(ctx, r);
      return oneByOne(ctx, 'fund', Number(b) || 0);
    }
    case 'refs': return refs(ctx);
    case 'top': return top(ctx, a || 'refs');
    case 'stats': return stats(ctx, me, a || 'today');
    case 'stars': return stars(ctx, me);
    case 'st': return starsInvoice(ctx, Number(a));
    case 'acct': await clearState(ctx.c, ctx.from.id); return account(ctx, me);
    case 'orders': return orders(ctx);
    case 'rashq': await clearState(ctx.c, ctx.from.id); return rashq(ctx);
    case 'rc': return rashqCategory(ctx, Number(a) || 0);
    case 'rs': return rashqService(ctx, a);
    case 'rq': {
      const st = await getState(ctx.c, ctx.from.id);
      if (!st || !st.data.link) return rashq(ctx);
      return rashqConfirm(ctx, { ...st.data, quantity: Number(a) });
    }
    case 'rok': {
      const st = await getState(ctx.c, ctx.from.id);
      if (!st || st.step !== 'r_ok') return rashq(ctx);
      const r = await ctx.api('store/order', { service: st.data.service, link: st.data.link, quantity: st.data.quantity });
      await clearState(ctx.c, ctx.from.id);
      return ctx.show(r.review ? `⏳ <b>طلبك قيد المراجعة</b>\nاللوحة تأخرت بالرد، والإدارة تتأكد منه. إذا ما وصل ترجعلك نقاطك (${fmt(r.cost)}) كاملة.` : `🚀 <b>انطلب!</b>\nانخصمت ${fmt(r.cost)} نقطة. يوصلك إشعار لما يكمل.`, [[btn('📦 طلباتي', 'orders'), btn('⚡ طلب ثاني', 'rashq')], back()]);
    }
    case 'fund': await clearState(ctx.c, ctx.from.id); return fundMenu(ctx);
    case 'fmake': return fundMake(ctx);
    case 'fmine': return fundMine(ctx);
    case 'fq': {
      const st = await getState(ctx.c, ctx.from.id);
      if (!st || !st.data.chat) return fundMake(ctx);
      return fundConfirm(ctx, { ...st.data, target: Number(a) });
    }
    case 'fok': {
      const st = await getState(ctx.c, ctx.from.id);
      if (!st || st.step !== 'f_ok') return fundMenu(ctx);
      const r = await ctx.api('fund/create', { chat: st.data.chat, target: st.data.target });
      await clearState(ctx.c, ctx.from.id);
      return ctx.show(`📈 <b>بدأ التمويل!</b>\nانخصمت ${fmt(r.cost)} نقطة. يوصلك إشعار لما يكمل.`, [[btn('📊 تمويلاتي', 'fmine')], back()]);
    }
    case 'fc': {
      const r = await ctx.api('fund/cancel', { id: a });
      await ctx.toast(`↩️ رجعتلك ${fmt(r.refund)} نقطة`, true);
      return fundMine(ctx);
    }
    case 'support': return support(ctx, me);
    case 'tks': return a === 'staff' && me.isAdmin ? staffTickets(ctx) : myTickets(ctx);
    case 'tk': {
      const [, act, id, n] = data.split(':');
      if (act === 'u') return support(ctx, me, id);
      if (act === 's') { const r = await rateTicket(ctx, ctx.from, id, n); await ctx.toast(r.ok ? 'شكراً على تقييمك 💛' : 'قيّمتها من قبل'); return ctx.show('💛 شكراً لتقييمك، يساعدنا نصير أحسن.', [back()]); }
      if (act === 'r') {
        if (!me.isAdmin) return home(ctx, me);
        await setState(ctx.c, ctx.from.id, 'tk_reply', { id });
        ctx.messageId = null;
        return ctx.show('↩️ <b>دز ردك هسه</b> (نص، صورة، بصمة…) ويوصل للعضو مثل ما هو.', [back('home', '❌ إلغاء')]);
      }
      if (act === 'c') {
        const r = await closeTicket(ctx, id, me.isAdmin ? { byStaff: true } : { userId: ctx.from.id });
        await ctx.toast(r.ok ? `✅ انغلقت تذكرة #${r.no}` : 'التذكرة مسدودة من قبل');
        return me.isAdmin ? staffTickets(ctx) : home(ctx, me);
      }
      return home(ctx, me);
    }
    case 'oc': {
      const r = await ctx.api('store/cancel', { id: a });
      await ctx.toast(r.text, true);
      return orders(ctx);
    }
    case 'ro': {
      const r = await ctx.api('store/reorder', { id: a });
      return rashqConfirm(ctx, { service: r.service, link: r.link, quantity: r.quantity });
    }
    case 'fs': return fundStats(ctx, a);
    case 'vip': await clearState(ctx.c, ctx.from.id); return vip(ctx);
    case 'vipbuy': return vipBuy(ctx);
    case 'code': return code(ctx);
    case 'wheel': await clearState(ctx.c, ctx.from.id); return wheel(ctx);
    case 'wspin': return wheelSpin(ctx);
    case 'gift': {
      if (!me.gift) return home(ctx, me);
      const r = await ctx.api('gift/claim');
      await ctx.toast(`🎁 انضافت ${fmt(r.points)} نقطة! أهلاً برجعتك 💛`, true);
      return home(ctx, await ctx.api('me'));
    }
    case 'remind': {
      await ctx.api('remind', { on: a === 'on' });
      await ctx.toast(a === 'on' ? '🔔 رجعت التذكيرات' : '🔕 تمام، ما راح أذكرك بعد', true);
      return home(ctx, me);
    }
    case 'xfer': return xfer(ctx);
    case 'xa': {
      const st = await getState(ctx.c, ctx.from.id);
      if (!st || !st.data.to) return xfer(ctx);
      return xferConfirm(ctx, { ...st.data, amount: Number(a) });
    }
    case 'xok': {
      const st = await getState(ctx.c, ctx.from.id);
      if (!st || st.step !== 't_ok') return xfer(ctx);
      const r = await ctx.api('transfer/send', { to: st.data.to, amount: st.data.amount });
      await clearState(ctx.c, ctx.from.id);
      return ctx.show(`✅ <b>تم التحويل!</b>\nوصل <b>${fmt(r.amount)}</b> نقطة لـ ${escapeHtml(r.to)} 💛${r.left != null ? `\nباقيلك اليوم: ${fmt(r.left)}` : ''}`, [[btn('🔁 تحويل ثاني', 'xfer')], back()]);
    }
    // admins
    case 'bc': return bcStart(ctx, me);
    case 'bcm': { // copy or forward
      const st = await getState(ctx.c, ctx.from.id);
      if (!me.isAdmin || !st || !st.data.msg) return bcStart(ctx, me);
      if (a === 'fwd') { await setState(ctx.c, ctx.from.id, 'bc_seg', { forward: st.data.msg }); return bcSegment(ctx); }
      await setState(ctx.c, ctx.from.id, 'bc_btn', { copy: st.data.msg });
      return bcButtons(ctx);
    }
    case 'bcb': {
      const st = await getState(ctx.c, ctx.from.id);
      if (!me.isAdmin || !st || !st.data.copy) return bcStart(ctx, me);
      await setState(ctx.c, ctx.from.id, 'bc_seg', { ...st.data, buttons: [] });
      return bcSegment(ctx);
    }
    case 'bcs': {
      const st = await getState(ctx.c, ctx.from.id);
      if (!me.isAdmin || !st || !(st.data.copy || st.data.forward)) return bcStart(ctx, me);
      const d = { ...st.data, segment: SEGMENTS[a] ? a : 'all' };
      await setState(ctx.c, ctx.from.id, 'bc_ok', d);
      return bcPreview(ctx, d);
    }
    case 'bcgo': {
      const st = await getState(ctx.c, ctx.from.id);
      if (!me.isAdmin || !st || st.step !== 'bc_ok') return bcStart(ctx, me);
      const r = await createBroadcast(ctx, { copy: st.data.copy || null, forward: st.data.forward || null, buttons: st.data.buttons || [], segment: st.data.segment }, ctx.from.id);
      await clearState(ctx.c, ctx.from.id);
      return ctx.show(`🚀 <b>بدت الإذاعة</b> لـ ${fmt(r.total)} عضو. توصلك رسالة لما تخلص.`, [back()]);
    }
    case 'export': {
      if (!me.isAdmin) return home(ctx, me);
      const r = await exportUsers(ctx, ctx.from.id, 'all', segmentQuery('all'));
      return ctx.toast(r.text);
    }
    case 'pts': {
      const L = me.level;
      return ctx.toast(`💰 رصيدك: ${fmt(me.user.points)} نقطة${L ? `\n${L.icon} المستوى ${L.name}${L.next ? `\nباقي ${fmt(L.next.need)} نقطة لـ${L.next.name}` : ''}` : ''}`, true);
    }
    // 🛠 admin panel
    case 'oz': { // what to do with a stuck order (sent to the admins by store.js)
      if (!me.isAdmin) return home(ctx, me);
      if (a === 'n') return askAdmin(ctx, 'a_ord', { id: b });
      const admin = { telegramId: ctx.from.id, username: ctx.from.username, firstName: ctx.from.first_name };
      try {
        if (a === 'r') {
          const r = await handleAdmin(ctx, 'orders/refund', { id: b }, ctx.auth);
          return ctx.show(`↩️ رجعت <b>${fmt(r.refund)}</b> نقطة للعضو.`, [ADM_BACK]);
        }
        await settleOrder(ctx, b, 'd');
        await audit(ctx.c, admin, 'orders/settle', { id: b });
        return ctx.show('✅ انحسب الطلب مكتمل ووصل إشعار للعضو.', [ADM_BACK]);
      } catch (e) { return ctx.toast(e.message, true); }
    }
    case 'adm': return me.isAdmin ? adminPanel(ctx, me) : home(ctx, me);
    case 'dev': return me.isAdmin ? devPanel(ctx, me) : home(ctx, me);
    case 'ap': return me.isAdmin ? askAdmin(ctx, 'a_pts', { sign: a === '-1' ? -1 : 1, q: b || null }) : home(ctx, me);
    case 'av': return me.isAdmin ? askAdmin(ctx, 'a_vip') : home(ctx, me);
    case 'avu': { if (!me.isAdmin) return home(ctx, me); await giveVip(ctx, me, a, b); return; }
    case 'acp': return me.isAdmin ? ctx.show('🎟 <b>كود هدية جديد</b>\n\nشنو نوع الكود؟', [[G('💰 نقاط', 'acpt:points'), B('🔻 خصم على الرشق', 'acpt:discount')], ADM_BACK]) : home(ctx, me);
    case 'acpt': return me.isAdmin ? askAdmin(ctx, 'a_cp', { type: a === 'discount' ? 'discount' : 'points' }) : home(ctx, me);
    case 'au': return me.isAdmin ? askAdmin(ctx, 'a_find') : home(ctx, me);
    case 'am': return me.isAdmin ? askAdmin(ctx, 'a_msg') : home(ctx, me);
    case 'ab': return me.isAdmin ? askAdmin(ctx, 'a_ban', { ban: a === '1' }) : home(ctx, me);
    case 'abu': {
      if (!me.isAdmin) return home(ctx, me);
      await adm(ctx, 'users/ban', { q: a, ban: b === '1' });
      await ctx.toast(b === '1' ? '🚫 انحظر' : '✅ انفك الحظر');
      return userCard(ctx, a);
    }
    case 'afs': return me.isAdmin ? forcedPanel(ctx) : home(ctx, me);
    case 'afa': return me.isAdmin ? askAdmin(ctx, 'a_fadd') : home(ctx, me);
    case 'afd': {
      if (!me.isAdmin) return home(ctx, me);
      await adm(ctx, 'forced/delete', { chatId: data.slice(4) });
      await ctx.toast('🗑 انحذفت');
      return forcedPanel(ctx);
    }
    case 'gv': { // admin: VIP for themselves from the buttons
      if (!me.isAdmin) return home(ctx, me);
      return giveVip(ctx, me, 'me', a);
    }
    case 'vipadm': {
      if (!me.isAdmin) return home(ctx, me);
      return vipAdmin(ctx);
    }
    case 'backup': {
      if (!me.isAdmin || me.role !== 'owner') return home(ctx, me);
      await runBackup(ctx, { force: true });
      return ctx.show('💾 بدت النسخة الاحتياطية: يوصلك ملف لكل قسم كل دقيقة.', [back()]);
    }
    default: return home(ctx, me);
  }
}

/** Typed text while a step is waiting for an answer. Returns true if it was used. */
async function typed(ctx, me, text) {
  const st = await getState(ctx.c, ctx.from.id);
  if (!st) return false;
  const t = text.trim();
  if (st.step === 'stars') {
    const n = Math.floor(Number(t.replace(/[^\d]/g, '')));
    if (!n) { await ctx.show('✍️ اكتب رقم، مثلاً 150', [back('stars')]); return true; }
    await starsInvoice(ctx, n); return true;
  }
  if (st.step === 'r_link') {
    try {
      const r = await ctx.api('store/check-link', { service: st.data.service, link: t });
      if (r.fixed) await tg(ctx.env, 'sendMessage', { chat_id: ctx.chatId, text: `ℹ️ ${r.fixed}:\n${r.link}`, disable_web_page_preview: true });
      await rashqQty(ctx, { ...st.data, link: r.link, title: r.title || null });
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      const store = await ctx.api('store');
      const v = store.services.find((x) => x.id === st.data.service);
      await ctx.show(`❌ ${escapeHtml(e.message)}\n\n${v ? linkAsk(v) : ''}`, [back('rashq', '❌ إلغاء')]);
    }
    return true;
  }
  if (st.step === 'r_qty' || st.step === 'r_ok') { await rashqConfirm(ctx, { ...st.data, quantity: Number(t.replace(/[^\d]/g, '')) }); return true; }
  if (st.step === 'f_chat') { await fundQty(ctx, { chat: t }); return true; }
  if (st.step === 'code') {
    try { await redeem(ctx, t); } catch (e) { if (!(e instanceof ApiError)) throw e; await ctx.show(`❌ ${escapeHtml(e.message)}\n\n✍️ جرّب كود ثاني:`, [back()]); }
    return true;
  }
  if (st.step === 't_to') {
    try {
      const r = await ctx.api('transfer/check', { to: t });
      await xferAmount(ctx, { to: String(r.to.id), name: r.to.name });
    } catch (e) { if (!(e instanceof ApiError)) throw e; await ctx.show(`❌ ${escapeHtml(e.message)}\n\n✍️ دز اليوزر أو الآيدي مرة ثانية:`, [back()]); }
    return true;
  }
  if (st.step === 't_amt' || st.step === 't_ok') { await xferConfirm(ctx, { ...st.data, amount: Number(t.replace(/[^\d.]/g, '')) }); return true; }
  if (st.step === 'bc_btn') {
    try {
      const buttons = parseButtons(t);
      await setState(ctx.c, ctx.from.id, 'bc_seg', { ...st.data, buttons });
      await bcSegment(ctx);
    } catch (e) { if (!(e instanceof ApiError)) throw e; await ctx.show(`❌ ${escapeHtml(e.message)}`, [[btn('⏭ بدون أزرار', 'bcb')], back('home', '❌ إلغاء')]); }
    return true;
  }
  if (st.step === 'f_qty' || st.step === 'f_ok') { await fundConfirm(ctx, { ...st.data, target: Number(t.replace(/[^\d]/g, '')) }); return true; }
  return false;
}

/** Steps that take any kind of message (photo, voice…), not only text. Returns true if used. */
async function anyMessage(ctx, me, msg) {
  const st = await getState(ctx.c, ctx.from.id);
  if (!st) return false;
  if (await adminTyped(ctx, me, st, msg)) return true;
  if (st.step === 'ticket') {
    const r = await openTicket(ctx, { telegramId: ctx.from.id, ...ctx.from, firstName: ctx.from.first_name, lastName: ctx.from.last_name }, { msg, ticketId: st.data.id });
    await setState(ctx.c, ctx.from.id, 'ticket', { id: r.id });
    await ctx.show(`✅ <b>وصلت رسالتك</b> · تذكرة #${r.no}\nيوصلك الرد هنا بأقرب وقت. تكدر تضيف تفاصيل ثانية برسالة جديدة.`, [[btn('📋 تذاكري', 'tks')], back()]);
    return true;
  }
  if (st.step === 'tk_reply' && me.isAdmin) {
    const r = await replyTicket(ctx, ctx.from, st.data.id, { msg });
    await clearState(ctx.c, ctx.from.id);
    await ctx.show(`✅ وصل ردك على تذكرة #${r.no}`, [[btn('🛟 التذاكر', 'tks:staff')], back()]);
    return true;
  }
  if (st.step === 'bc_msg' && me.isAdmin) {
    await setState(ctx.c, ctx.from.id, 'bc_mode', { msg: { chat: msg.chat.id, id: msg.message_id } });
    await bcMode(ctx);
    return true;
  }
  return false;
}

/** Entry for private messages (after /start referral handling) and for button presses. */
export async function handleChat(x, update, appUrl) {
  if (update.callback_query) {
    const q = update.callback_query;
    if (!q.message || q.message.chat.type !== 'private') return tg(x.env, 'answerCallbackQuery', { callback_query_id: q.id });
    const ctx = makeCtx(x, q.from, q.message.chat.id, q.message.message_id, q.id, appUrl);
    if (String(q.data || '').startsWith('bp:')) { // a broadcast button that shows text
      let pop = null;
      try { pop = await x.c.bcpops.findOne({ _id: new ObjectId(q.data.slice(3)) }); } catch (_) { /* bad id */ }
      return tg(x.env, 'answerCallbackQuery', { callback_query_id: q.id, text: pop ? pop.text : '…', show_alert: true });
    }
    try {
      if (q.data && q.data.startsWith('cp:')) {
        const r = await ctx.api('captcha', { answer: Number(q.data.slice(3)) });
        await ctx.toast(r.ok ? '✅ تمام' : '❌ غلط، جرّب مرة ثانية', !r.ok);
      } else if (q.data === 'fcheck') {
        const r = await ctx.api('forced/check');
        if (!r.ok) await ctx.toast('بعدك ما مشترك بكل القنوات', true);
      }
      const me = await enter(ctx);
      if (me && !['cp', 'fcheck'].includes(String(q.data).split(':')[0])) await route(ctx, me, String(q.data || 'home'));
      else if (me) await home(ctx, me);
    } catch (e) {
      await ctx.toast(e instanceof ApiError ? e.message : 'صار خطأ، حاول مرة ثانية', true);
      if (!(e instanceof ApiError)) console.error('chat', e);
    }
    if (ctx.callbackId) await tg(x.env, 'answerCallbackQuery', { callback_query_id: ctx.callbackId });
    return;
  }

  const msg = update.message;
  const ctx = makeCtx(x, msg.from, msg.chat.id, null, null, appUrl);
  try {
    const me = await enter(ctx);
    if (!me) return;
    const text = msg.text || '';
    const cmd = text.split(/[\s@]/)[0];
    if (cmd === '/start' && (await startParam(ctx, me, text.split(/\s+/)[1] || ''))) return;
    if (cmd === '/givevip' && me.isAdmin) {
      const [, who, days] = text.trim().split(/\s+/);
      return who ? giveVip(ctx, me, who, days || '30') : vipAdmin(ctx);
    }
    if (COMMANDS[cmd]) return route(ctx, me, COMMANDS[cmd]);
    if (await anyMessage(ctx, me, msg)) return;
    if (text && (await typed(ctx, me, text))) return;
    return home(ctx, me);
  } catch (e) {
    await tg(x.env, 'sendMessage', { chat_id: msg.chat.id, text: e instanceof ApiError ? '❌ ' + e.message : 'صار خطأ، حاول مرة ثانية' });
    if (!(e instanceof ApiError)) console.error('chat', e);
  }
}

export const BOT_COMMANDS = [
  { command: 'start', description: '🏠 القائمة الرئيسية' },
  { command: 'points', description: '💰 تجميع النقاط' },
  { command: 'news', description: '🆕 شنو الجديد بالبوت' },
  { command: 'rashq', description: '⚡ الرشق' },
  { command: 'fund', description: '📈 التمويل' },
  { command: 'stars', description: '⭐ شحن نقاط بالنجوم' },
  { command: 'orders', description: '📦 طلباتي' },
  { command: 'me', description: '👤 حسابي' },
  { command: 'top', description: '🏆 المتصدرين' },
  { command: 'wheel', description: '🎡 عجلة الحظ' },
  { command: 'vip', description: '👑 اشتراك VIP' },
  { command: 'code', description: '🎟 كود هدية' },
  { command: 'send', description: '🔁 تحويل نقاط لصديق' },
  { command: 'support', description: '💬 الدعم' },
];
