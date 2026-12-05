# بوت MF على Cloudflare

البوت كله يشتغل على Cloudflare، ويستخدم **نفس قاعدة MongoDB Atlas القديمة**.
فالأعضاء والنقاط والدعوات والمهام تبقى مثل ما هي، بدون أي نقل. وما نحتاج Railway.

## التشغيل (مرة وحدة)

1. **MongoDB Atlas** → Network Access → تأكد إن `0.0.0.0/0` مضاف (Allow access from anywhere).
   وانسخ رابط الاتصال `mongodb+srv://...` (نفس `MONGODB_URI` القديم).
2. **Cloudflare** → Workers & Pages → Create → Import a repository → اختار هذا الريبو → Deploy.
3. افتح الـ Worker → Settings → Variables and Secrets وضيف:

| الاسم | النوع | القيمة |
|---|---|---|
| `BOT_TOKEN` | Secret | توكن البوت (نفس القديم) |
| `MONGODB_URI` | Secret | رابط MongoDB (نفس القديم) |
| `SETUP_KEY` | Secret | أي كلمة سر |
| `OWNER_ID` | Text | آيديك بتيليجرام |
| `BOT_USERNAME` | Text | يوزر البوت بدون @ |
| `APP_URL` | Text | رابط الـ Worker وبآخره `/` |
| `APP_SHORT_NAME` | Text | (اختياري) اسم الـ Mini App من BotFather إذا كان عندك |

4. افتح بالمتصفح: `https://<رابط-الworker>/setup?key=<SETUP_KEY>`
   لازم يطلع `"ok": true` وعدد المستخدمين من MongoDB.
5. إذا عندك Mini App بـ BotFather: `/myapps` → البوت → Edit Web App URL → حط `APP_URL`.

خلص، افتح البوت بتيليجرام.

## شنو بيه
- الرئيسية: الرصيد، الدخول اليومي، "تمويل القنوات — قريباً".
- المهام: اشتراك بقناة (يتحقق تلقائياً)، مجلد، زيارة رابط، إعلان Adsgram. المغادرة بعد الاستلام تخصم النقاط.
- الدعوات: نفس روابط `ref_` القديمة. الدعوة تنحسب بعد الكابتشا والاشتراك الإجباري، وتنلغي إذا المدعو حظر البوت.
- السجل، ولوحة الإدارة (إحصائيات، مهام، اشتراك إجباري، مستخدمين، إعدادات، إذاعة، مشرفين).

## ملاحظات
- البوت لازم يكون **أدمن** بكل قناة مهمة أو قناة إجبارية.
- الإذاعة: 40 رسالة بالدقيقة على الخطة المجانية.
- Adsgram Reward URL: `https://<worker>/api/adsgram/reward?userid=[userId]&key=<ADSGRAM_REWARD_KEY>` (وضيف `ADSGRAM_REWARD_KEY` كـ Secret).
- البيانات الجديدة تنحفظ بنفس القاعدة بجداول جديدة تبدي بـ `mf` و `pointlogs`. النقاط هي نفس حقل `spinPoints`.
- إذا Atlas مو بأوروبا، ضيف متغير `LOCATION_HINT` (`me` للشرق الأوسط، `enam` لأمريكا).
- النسخة القديمة (الروليت) محفوظة بفرع `roulette-old` إذا احتجتها.
