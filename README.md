# Wark Collections

## تشغيل محلي

```bash
npm install
npm start
```

افتح `http://localhost:3000` وسجل الدخول بالحساب الافتراضي فقط في البيئة المحلية:

- اسم المستخدم: `ff`
- كلمة المرور: `1234`

غيّر كلمة مرور المدير قبل النشر.

## النشر على Render

1. ارفع المشروع إلى GitHub.
2. من Render اختر Blueprint واربط المستودع.
3. يستخدم المشروع ملف `render.yaml` لإنشاء خدمة ويب وقاعدة PostgreSQL.
4. سيولد Render متغير `JWT_SECRET` تلقائيًا.
5. تأكد أن رابط الموقع يعمل على `/health` ويعود `database: postgresql`.

## متغيرات البيئة

انسخ `.env.example` إلى `.env` عند التشغيل المحلي أو أضف المتغيرات في لوحة الاستضافة.

- `DATABASE_URL`: رابط PostgreSQL.
- `JWT_SECRET`: سر جلسات تسجيل الدخول.
- [إعداد إشعارات التحصيل عبر واتساب وقالب الرسالة](WHATSAPP.md).
