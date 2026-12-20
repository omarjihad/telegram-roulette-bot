// "What's new": every bot update comes with slides (picture + title + explanation). A member who
// hasn't seen the newest one gets it full screen when they open the bot (Mini App or chat) and goes
// through it to the end; after that it lives in the 🆕 التحديثات section.
// Updates come from two places: the ones shipped with the code (RELEASES) and the ones admins write
// in the admin panel (mfupdates, with their pictures in mfupimgs).
import { BSON } from 'mongodb';
import { oid } from './db.js';
import { ApiError } from './api.js';

const T = (s) => Date.parse(s);

/** Shipped with the code. Newest first. Pictures are in public/art/news/. */
export const RELEASES = [
  {
    id: 'v9', at: T('2026-12-20T12:00:00+03:00'), title: 'تحديث MF الكبير 🚀',
    slides: [
      { icon: '🚀', img: '/art/news/v9-01.jpg', title: 'أكبر تحديث بتاريخ البوت',
        text: 'جبنالكم أكثر من 30 ميزة جديدة: اشتراك VIP، وعجلة الحظ، وتحويل النقاط، وأكواد الهدايا، وباقات نجوم بيها بونص، والدعم داخل البوت، وهواي أشياء ثانية.\n\nاكمل الشرح للنهاية حتى تعرف شلون تستفاد من كل وحدة 👈' },
      { icon: '👑', img: '/art/news/v9-02.jpg', title: 'اشتراك VIP',
        text: 'اشتراك شهري بالنجوم يعطيك:\n• 🎁 هدية نقاط فوراً وكل شهر\n• 🔻 خصم على كل طلبات الرشق\n• 💰 نقاط أكثر من المهام والقنوات\n• ⭐ بونص زيادة على شحن النجوم\n• 📈 خصم على تمويل قناتك\n• 🎡 العجلة الذهبية ولفات أكثر\n• 💸 تحويل بلا عمولة\n• 💎 خدمات رشق حصرية\n• 🎧 دعم بأولوية، وشارة 👑\n\nمن الرئيسية اضغط «صير VIP». يتجدد كل شهر وتكدر تلغيه بأي وقت.' },
      { icon: '🎡', img: '/art/news/v9-03.jpg', title: 'عجلة الحظ',
        text: 'كل يوم عندك لفة مجانية، والجائزة تنضاف لرصيدك فوراً.\n\nأعضاء VIP يلفون العجلة الذهبية: جوائزها أعلى بكثير، وعدهم أكثر من لفة باليوم.\n\nتلكاها بالرئيسية ← 🎡 عجلة الحظ.' },
      { icon: '⭐', img: '/art/news/v9-04.jpg', title: 'باقات النجوم ويا بونص',
        text: 'كل ما تشحن أكثر تاخذ بونص أكبر، لحد +20% نقاط زيادة.\n\nاضغط «شحن» واختار الباقة، وتشوف بالضبط شكد نقطة توصلك قبل ما تدفع. النقاط تنضاف أول ما يكمل الدفع.' },
      { icon: '💸', img: '/art/news/v9-05.jpg', title: 'تحويل النقاط لصديق',
        text: 'حول نقاط لأي واحد بالبوت باليوزر أو الآيدي.\n\n• العمولة 3 نقاط، والحد 10 نقاط باليوم\n• الحساب الجديد يكدر يحول بعد 3 أيام (حماية من الغش)\n• VIP يحول بلا عمولة وبحد أعلى\n\nبالرئيسية ← 🔁 حوّل نقاط.' },
      { icon: '🎟', img: '/art/news/v9-06.jpg', title: 'أكواد الهدايا والخصم',
        text: 'نوزع أكواد بالقناة: بعضها يعطيك نقاط، وبعضها خصم على طلب رشق.\n\nاكتب الكود بالرئيسية ← 🎟 كود هدية، أو افتح رابط الكود مباشرة.\n\nوإذا غبت عن البوت أيام، توصلك هدية ترجعك 🎁' },
      { icon: '⚡', img: '/art/news/v9-07.jpg', title: 'الرشق صار أقوى',
        text: '• 🔁 «مثله»: تعيد نفس الطلب بضغطة\n• ❌ تكدر تلغي الطلب اللي بعده ما بدى وترجعلك نقاطك كاملة\n• خدمات جديدة: أعضاء عرب، ومشاهدات بريميوم، وتفاعلات إيجابية، وتفاعلات ستوري\n• 💎 خدمات حصرية لـ VIP\n\nكل طلب يكمل ينشر بقناة الإثباتات.' },
      { icon: '📈', img: '/art/news/v9-08.jpg', title: 'إحصائيات تمويل قناتك',
        text: 'بكل تمويل اضغط 📊 وتشوف:\n• كم واحد اشترك، وكم طلع\n• نسبة اللي بقوا\n• السرعة بالساعة، ومتى يكمل تقريباً\n• رسم لكل يوم\n\nواللي يطلع من قناتك تنخصم نقاطه ويرجع مكانه لغيره، فتوصلك أعضاء حقيقيين.' },
      { icon: '💬', img: '/art/news/v9-09.jpg', title: 'الدعم داخل البوت',
        text: 'اكتب مشكلتك (نص أو صورة أو بصمة) من زر 💬 الدعم، وتوصل للإدارة فوراً، والرد يوصلك هنا بالبوت.\n\nتكدر تتابع تذاكرك وتقيّم الخدمة بعد ما تنحل.' },
      { icon: '🔗', img: '/art/news/v9-10.jpg', title: 'دعوة أصدقائك صارت أسهل',
        text: '• 🖼 بطاقة دعوة جاهزة تشاركها بأي محادثة\n• 📲 تنشرها ستوري بضغطة\n• ✍️ اكتب @MfRuLiTbot بأي محادثة ويطلع كرت دعوتك\n• 💸 وتاخذ 5% من كل نجوم يشحنها اللي دعيته، طول العمر\n\nمن صفحة الدعوات.' },
      { icon: '🆕', img: '/art/news/v9-11.jpg', title: 'قسم التحديثات',
        text: 'كل تحديث جديد راح تلكاه بقسم 🆕 التحديثات: بالرئيسية، وبكل الصفحات، وبالمحادثة بالأمر /news.\n\nيلا نبدي! 🚀' },
    ],
  },
];

const view = (u, seenAt = 0) => ({
  id: String(u.id || u._id), title: u.title, at: u.at instanceof Date ? u.at.getTime() : Number(u.at),
  slides: (u.slides || []).map((s) => ({ icon: s.icon || '', title: s.title || '', text: s.text || '', img: s.img || null })),
  isNew: (u.at instanceof Date ? u.at.getTime() : Number(u.at)) > seenAt,
});

/** All updates, newest first. */
export async function allUpdates(c, seenAt = 0) {
  const mine = await c.updates.find({ published: true }).sort({ at: -1 }).limit(30).toArray();
  return [...RELEASES, ...mine].map((u) => view(u, seenAt)).filter((u) => u.slides.length).sort((a, b) => b.at - a.at);
}

const seenOf = (user) => Math.max(Number(user.mfNewsSeen) || 0, 0);

/** For `me`: is there an update this member has to see now? New members skip what came before them. */
export async function newsState(c, user) {
  const list = await allUpdates(c, seenOf(user));
  const latest = list[0] || null;
  if (!latest) return { latest: null, unseen: 0, show: null };
  const joined = user.createdAt ? new Date(user.createdAt).getTime() : 0;
  const unseen = list.filter((u) => u.isNew && u.at > joined).length;
  return {
    latest: { id: latest.id, title: latest.title, at: latest.at },
    unseen,
    // Full screen only for the newest one, and only if it's not older than the member.
    show: latest.isNew && latest.at > joined ? latest : null,
  };
}

export async function markSeen(c, user) {
  const list = await allUpdates(c);
  const at = list[0] ? list[0].at : Date.now();
  await c.users.updateOne({ _id: user._id }, { $max: { mfNewsSeen: at } });
  return { ok: true };
}

// ---------- admin
const cleanSlides = (slides) => (Array.isArray(slides) ? slides : []).slice(0, 15).map((s) => ({
  icon: String(s.icon || '').slice(0, 8), title: String(s.title || '').trim().slice(0, 80), text: String(s.text || '').trim().slice(0, 1500),
  img: /^\/(api\/upimg\/[a-f0-9]{24}|art\/[\w./-]+)$/.test(String(s.img || '')) || /^https:\/\/[^\s"'<>]+$/.test(String(s.img || '')) ? String(s.img) : null,
})).filter((s) => s.title || s.text);

export async function updatesAdmin({ c }, path, body, admin) {
  switch (path) {
    case 'updates/list': {
      const mine = await c.updates.find({}).sort({ at: -1 }).limit(30).toArray();
      return {
        builtin: RELEASES.map((u) => ({ id: u.id, title: u.title, at: u.at, slides: u.slides.length })),
        mine: mine.map((u) => ({ ...view(u), published: !!u.published })),
      };
    }
    case 'updates/save': {
      const title = String(body.title || '').trim().slice(0, 80);
      const slides = cleanSlides(body.slides);
      if (!title) throw new ApiError('اكتب عنوان التحديث', 422);
      if (!slides.length) throw new ApiError('ضيف شريحة وحدة على الأقل', 422);
      const t = new Date();
      const set = { title, slides, updatedAt: t, by: admin.id };
      if (body.publish) { set.published = true; set.at = t; } // publishing makes it the newest: everyone sees it on their next open
      if (body.id) {
        await c.updates.updateOne({ _id: oid(body.id) }, { $set: set });
        return { ok: true, id: body.id };
      }
      const r = await c.updates.insertOne({ published: false, at: t, createdAt: t, ...set });
      return { ok: true, id: String(r.insertedId) };
    }
    case 'updates/delete': {
      const u = await c.updates.findOne({ _id: oid(body.id) });
      if (u) {
        const imgs = (u.slides || []).map((s) => String(s.img || '').match(/^\/api\/upimg\/([a-f0-9]{24})$/)).filter(Boolean).map((m) => oid(m[1]));
        if (imgs.length) await c.upimgs.deleteMany({ _id: { $in: imgs } });
        await c.updates.deleteOne({ _id: u._id });
      }
      return { ok: true };
    }
    case 'updates/upload': {
      // The app sends a JPEG it already made smaller (data URL).
      const m = String(body.data || '').match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
      if (!m) throw new ApiError('الصورة غير صالحة', 422);
      const bytes = Buffer.from(m[2], 'base64');
      if (bytes.length > 900 * 1024) throw new ApiError('الصورة كبيرة (أكثر من 900KB)', 413);
      const r = await c.upimgs.insertOne({ type: 'image/' + m[1], data: new BSON.Binary(bytes), at: new Date() });
      return { ok: true, url: `/api/upimg/${r.insertedId}` };
    }
    default:
      throw new ApiError(`أمر غير معروف (${path})`, 404, 'NOT_FOUND');
  }
}

/** GET /api/upimg/<id>: a picture an admin uploaded for an update. */
export async function serveImage(c, id) {
  const _id = oid(id);
  const doc = _id && (await c.upimgs.findOne({ _id }));
  if (!doc) return new Response('not found', { status: 404 });
  const bytes = doc.data && doc.data.buffer ? doc.data.buffer : doc.data;
  return new Response(bytes, { headers: { 'content-type': doc.type || 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable' } });
}
