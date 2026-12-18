// The whole bot in the chat: inline buttons + typing. Every action calls the same handlers as the
// Mini App (handleApi), so rules, prices and checks are identical in both.
import { ApiError, handleApi } from './api.js';
import { escapeHtml, tg } from './tg.js';
import { periodStats, range, statsText } from './notify.js';

const fmt = (n) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 3 });
// Button colors (Telegram's "style": success = green, primary = blue, danger = red). Older apps just show them plain.
const STYLE = [
  [/^(✅|🎁 استلم|⭐ ادفع|🚀|📤)/, 'success'],
  [/^(❌|⛔|🗑)/, 'danger'],
  [/^(💰 تجميع|⚡ الرشق|⚡ طلب|📈 التمويل|📈 قنوات|📈 تمويل|📈 موّل|💰 اشترك|🎯 المهام|🔥 الدخول|📢 اشترك|🔗 افتح|📁 أضف|⭐ شحن|🏆|📱|💬)/, 'primary'],
];
const styleOf = (text) => (STYLE.find(([re]) => re.test(text)) || [])[1];
const withStyle = (b) => { const st = styleOf(b.text); return st ? { ...b, style: st } : b; };
const btn = (text, data) => withStyle({ text, callback_data: data });
const url = (text, u) => withStyle({ text, url: u });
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
    async show(text, rows) {
      const markup = { inline_keyboard: rows };
      if (ctx.messageId) {
        const r = await tg(x.env, 'editMessageText', { chat_id: chatId, message_id: ctx.messageId, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: markup });
        if (r.ok || /not modified/i.test(r.description || '')) return;
      }
      const r = await tg(x.env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: markup });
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
  const rows = [
    [btn('💰 تجميع النقاط', 'collect'), btn('⚡ الرشق', 'rashq')],
    [btn('📈 التمويل', 'fund'), btn('⭐ شحن نقاط', 'stars')],
    [btn('👤 حسابي', 'acct'), btn('📦 طلباتي', 'orders')],
  ];
  if (me.leaderboard) rows.push([btn('🏆 المتصدرين', 'top:refs')]);
  if (ctx.appUrl) rows.push([withStyle({ text: '📱 فتح التطبيق', web_app: { url: ctx.appUrl } })]);
  const last = [];
  if (me.support) last.push(url('💬 الدعم', `https://t.me/${me.support}`));
  if (me.isAdmin) last.push(btn('📊 الإحصائيات', 'stats:today'));
  if (last.length) rows.push(last);
  await ctx.show(`🏠 <b>القائمة الرئيسية</b>\n\n👋 أهلاً ${escapeHtml(me.user.name)}\n💰 رصيدك: <b>${fmt(me.user.points)}</b> نقطة${levelLine(me)}${bonusLine(me.bonus)}\n\nاختار من الأزرار 👇`, rows);
}

const STAT_TABS = [['today', 'اليوم'], ['yesterday', 'أمس'], ['week', 'الأسبوع'], ['lastweek', 'الأسبوع الماضي'], ['month', 'الشهر'], ['lastmonth', 'الشهر الماضي']];
async function stats(ctx, me, name) {
  if (!me.isAdmin) return home(ctx, me);
  const r = range(STAT_TABS.some(([k]) => k === name) ? name : 'today');
  const st = await periodStats(ctx.c, r.from, r.to);
  const tabs = STAT_TABS.map(([k, l]) => btn(k === name ? `• ${l} •` : l, `stats:${k}`));
  await ctx.show(statsText(r.title, st), [tabs.slice(0, 3), tabs.slice(3), back()]);
}

async function collect(ctx, me) {
  await ctx.show(`💰 <b>تجميع النقاط</b>\nرصيدك: <b>${fmt(me.user.points)}</b> نقطة${bonusLine(me.bonus)}\n\nاختار طريقة 👇`, [
    [btn('🔥 الدخول اليومي', 'daily'), btn('🎯 المهام', 'tasks:0')],
    [btn('📈 قنوات ممولة', 'fearn:0'), btn('👥 الإحالات', 'refs')],
    [btn('⭐ شحن بالنجوم', 'stars')],
    back(),
  ]);
}

async function daily(ctx, me) {
  const d = me.daily;
  const streak = d.rewards.map((r, i) => (d.canClaim ? (i + 1 < d.day ? '✅' : i + 1 === d.day ? '🎁' : '▫️') : i + 1 <= d.day ? '✅' : '▫️') + fmt(r)).join(' ');
  if (d.canClaim) {
    return ctx.show(`🔥 <b>الدخول اليومي</b> · اليوم ${d.day} من ${d.rewards.length}\n\n${streak}\n\nجائزتك جاهزة: <b>${fmt(d.rewards[d.day - 1])}</b> نقطة`, [[btn('🎁 استلم', 'dclaim')], back('collect')]);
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
  await ctx.show(`👥 <b>الإحالات</b>\n\nعن كل صديق يدخل من رابطك ويكمل الاشتراك تاخذ <b>${fmt(r.reward)}</b> نقطة.\n\n🔗 رابطك:\n<code>${escapeHtml(r.link || '—')}</code>\n\n✅ محسوبة: ${r.qualified} · ⏳ بالانتظار: ${r.pending} · 💰 ربحت: ${fmt(r.earned)}\n\n🏆 <b>أكثر الداعين</b>\n${top}`, rows);
}

async function stars(ctx, me) {
  const r = await ctx.api('store');
  if (!r.stars || !r.stars.enabled) return ctx.show('⭐ الشحن بالنجوم متوقف حالياً.', [back()]);
  await setState(ctx.c, ctx.from.id, 'stars');
  const q = [10, 50, 100, 250, 500, 1000].filter((n) => n >= r.stars.min).map((n) => btn(`⭐ ${fmt(n)}`, `st:${n}`));
  await ctx.show(`⭐ <b>شحن نقاط بالنجوم</b>\n\nكل نجمة = <b>${fmt(r.stars.rate)}</b> نقطة، وتنضاف فوراً.\nرصيدك: ${fmt(me.user.points)} نقطة\n\n✍️ <b>اكتب عدد النجوم</b> اللي تريده (من ${fmt(r.stars.min)})، أو اختار:`, [q.slice(0, 3), q.slice(3), back()]);
}

async function starsInvoice(ctx, n) {
  const r = await ctx.api('stars/invoice', { stars: n });
  await clearState(ctx.c, ctx.from.id);
  await ctx.show(`⭐ <b>شحن ${fmt(r.stars)} نجمة</b>\nراح توصلك <b>${fmt(r.points)}</b> نقطة.\n\nاضغط ادفع 👇`, [[url(`⭐ ادفع ${fmt(r.stars)}`, r.link)], back('stars', '🔙 غيّر العدد')]);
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
  const lines = r.orders.slice(0, 10).map((o) => `${ORDER[o.status] || o.status} · ${escapeHtml(o.service)} × ${fmt(o.quantity)} · ${fmt(o.cost)} نقطة${o.refunded ? ` (رجع ${fmt(o.refunded)})` : ''}`).join('\n') || 'ما سويت طلبات بعد.';
  await ctx.show(`📦 <b>طلبات الرشق</b>\n\n${lines}`, [[btn('⚡ طلب جديد', 'rashq')], back()]);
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
  const rows = list.map((v) => [btn(`${v.name} · ${fmt(v.price)} / 1000`, `rs:${v.id}`)]);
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
  const cost = Math.max(0.001, Math.round((n / 1000) * v.price * 1000) / 1000);
  await setState(ctx.c, ctx.from.id, 'r_ok', { ...data, quantity: n });
  const enough = r.points >= cost;
  await ctx.show(`🧾 <b>تأكيد الطلب</b>\n\n⚡ ${escapeHtml(v.name)}\n🔗 ${escapeHtml(data.link)}${data.title ? ` (${escapeHtml(data.title)})` : ''}\n🔢 الكمية: ${fmt(n)}\n💰 الكلفة: <b>${fmt(cost)}</b> نقطة\n👛 رصيدك: ${fmt(r.points)}${enough ? '\n\n⚠️ تأكد من الرابط، الطلب يبدي مباشرة وما ينلغي.' : '\n\n❌ نقاطك ما تكفي.'}`,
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
  const rows = r.mine.filter((k) => k.status === 'active').slice(0, 5).map((k) => [btn(`⛔ إلغاء ${k.title}`.slice(0, 40), `fc:${k.id}`)]);
  rows.push([btn('📈 تمويل جديد', 'fmake')], back('fund'));
  await ctx.show(`📊 <b>تمويلاتي</b>\n\n${lines}`, rows);
}

// ---------- routing
const COMMANDS = { '/start': 'home', '/menu': 'home', '/points': 'collect', '/rashq': 'rashq', '/fund': 'fund', '/stars': 'stars', '/me': 'acct', '/orders': 'orders', '/ref': 'refs', '/top': 'top:refs', '/stats': 'stats:today', '/support': 'support' };

async function route(ctx, me, data) {
  const [cmd, a, b] = data.split(':');
  switch (cmd) {
    case 'home': await clearState(ctx.c, ctx.from.id); return home(ctx, me);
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
      return ctx.show(`🚀 <b>انطلب!</b>\nانخصمت ${fmt(r.cost)} نقطة. يوصلك إشعار لما يكمل.`, [[btn('📦 طلباتي', 'orders'), btn('⚡ طلب ثاني', 'rashq')], back()]);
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
    case 'support':
      if (!me.support) return home(ctx, me);
      return ctx.show(`💬 <b>الدعم</b>\n\nعندك سؤال أو مشكلة؟ راسلنا على @${escapeHtml(me.support)}`, [[url('💬 راسل الدعم', `https://t.me/${me.support}`)], back()]);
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
  if (st.step === 'f_qty' || st.step === 'f_ok') { await fundConfirm(ctx, { ...st.data, target: Number(t.replace(/[^\d]/g, '')) }); return true; }
  return false;
}

/** Entry for private messages (after /start referral handling) and for button presses. */
export async function handleChat(x, update, appUrl) {
  if (update.callback_query) {
    const q = update.callback_query;
    if (!q.message || q.message.chat.type !== 'private') return tg(x.env, 'answerCallbackQuery', { callback_query_id: q.id });
    const ctx = makeCtx(x, q.from, q.message.chat.id, q.message.message_id, q.id, appUrl);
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
    if (COMMANDS[cmd]) return route(ctx, me, COMMANDS[cmd]);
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
  { command: 'rashq', description: '⚡ الرشق' },
  { command: 'fund', description: '📈 التمويل' },
  { command: 'stars', description: '⭐ شحن نقاط بالنجوم' },
  { command: 'orders', description: '📦 طلباتي' },
  { command: 'me', description: '👤 حسابي' },
  { command: 'top', description: '🏆 المتصدرين' },
  { command: 'support', description: '💬 الدعم' },
];
