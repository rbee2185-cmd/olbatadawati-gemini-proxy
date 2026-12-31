# وسيط جيمناي — مساعد الطلاب (علبة أدواتي)

خادم Node صغير بدون أي مكتبات خارجية. موقع علبة أدواتي يكلمه، وهو يكلم
Gemini بمفتاح محفوظ في متغيرات بيئة الخادم فقط — المفتاح لا يصل إلى
متصفح الزائر ولا يُسرق من كود الموقع.

## التشغيل محلياً

```bash
GEMINI_API_KEY=... npm start
# فحص الصحة
curl http://localhost:3000/health
# سؤال تجريبي
curl -X POST http://localhost:3000/chat \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://localhost:8000' \
  -d '{"messages":[{"role":"user","content":"اشرح لي الكسور بمثال"}]}'
```

## النشر على Render (خدمة منفصلة عن شات قعدتنا)

1. ارفع هذا المجلد إلى مستودع GitHub خاص أو عام (لا يحتوي أي مفتاح).
2. في Render: **New → Web Service** واختر المستودع.
   - Build Command: `npm install` (لا توجد مكتبات، ينجح فوراً)
   - Start Command: `npm start`
   - الخطة: Free
3. في **Environment** أضف بنفسك (لا ترسل المفتاح في المحادثة):
   - `GEMINI_API_KEY` = مفتاحك من Google AI Studio
   - `GEMINI_MODEL` = `gemini-2.0-flash` (اختياري، هذه القيمة الافتراضية)
4. بعد النشر افتح `https://<اسم-الخدمة>.onrender.com/health`
   وتأكد أن `keyConfigured` قيمتها `true`.
5. ضع رابط الخدمة في `PROXY_URL` داخل
   `tools-site/tools/student-ai.html` ثم انشر الموقع.

ملاحظة: خدمة Render المجانية تنام بعد الخمول، فأول سؤال بعد النوم قد
يأخذ حوالي دقيقة حتى تستيقظ.

## الحماية المدمجة

- CORS مسموح فقط من `olbatadawati.duckdns.org` و`localhost`.
- حدّ معدل لكل IP: 20 طلباً كل 10 دقائق (قابل للتعديل بـ
  `RATE_LIMIT_MAX` و`RATE_LIMIT_WINDOW_MS`).
- حدّ طول: جسم الطلب 32KB، الرسالة 4000 حرف، المحادثة 12000 حرف.
- تعليمات النظام (مساعد طلاب بالعربي) ثابتة على الخادم؛ أي `system`
  يرسله الزائر يُتجاهل.
- أخطاء جوجل لا تُمرَّر للزائر، والمفتاح يُرسل في ترويسة لا في الرابط.
