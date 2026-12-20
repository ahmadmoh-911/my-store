# متجري على Cloudflare Workers

هاد المجلد بيشغّل نفس المشروع على Cloudflare بدل Render، **مجاناً**:

- **الملفات الثابتة** (المحل، `/admin`، `/download`، `/privacy`، `/terms`) بتنخدم من شبكة Cloudflare مباشرة.
- **السيرفر** (`/api/*`) هو نفس كود `server/src` بدون تغيير، شغال جوا **Durable Object** واحد فيه قاعدة SQLite خاصة فيه.
  فما في Supabase ولا Postgres، وما في سيرفر بينام وبيصحى.

| الملف | شو بيعمل |
|---|---|
| `worker.js` | نقطة الدخول + الـ Durable Object اللي فيه السيرفر والبيانات |
| `build-assets.mjs` | بينسخ الملفات المسموحة لـ `public/` ومعها `_headers` و `_redirects` |
| `wrangler.jsonc` | إعدادات Cloudflare |

## النشر (مرة وحدة)

1. بلوحة Cloudflare: **Workers & Pages → Create → Import a repository** واختار `my-store`.
   - **Root directory:** `/cloudflare`
   - **Build command:** `npm ci && npm run build`
   - **Deploy command:** `npx wrangler deploy`
2. بعد أول نشر، من **Settings → Variables and Secrets** ضيف (كـ Secret):
   - `STOREHUB_PEPPER`: **نفس القيمة اللي على Render بالزبط**. إذا تغيّرت، كل أكواد التفعيل والنسخ على درايف بتبطل تشتغل.
   - `GOOGLE_CLIENT_ID` و `GOOGLE_CLIENT_SECRET`: نفس قيم Render.
   - `STOREHUB_ADMIN_SUB`: نفس قيمة Render.
3. بـ Google Cloud Console → Credentials → نفس OAuth client، ضيف هدول تحت **Authorized redirect URIs**:
   - `https://my-store.ahmadmoh911.workers.dev/api/auth/google/callback`
   - `https://my-store.ahmadmoh911.workers.dev/api/admin/auth/callback`
   - `https://my-store.ahmadmoh911.workers.dev/api/drive/connect/callback`

بعدها أي دفعة على `main` بتنزل تلقائياً.

## نقل البيانات من Render (مرة وحدة)

1. سجّل دخول على لوحة الأدمن بالعنوانين (القديم والجديد).
2. من لوحة الأدمن القديمة: `GET /api/admin/data/export` بيرجّع كل الجداول (بدون الجلسات).
3. من لوحة الأدمن الجديدة: `POST /api/admin/data/import` بنفس الملف.
   الاستيراد بيرفض يشتغل إذا كان في تراخيص أصلاً، فما بيقدر يكتب فوق بيانات شغالة.

## تجربة محلية

```sh
cd cloudflare
npm ci
# .dev.vars: NODE_ENV=development و STOREHUB_PEPPER=<أي قيمة عشوائية>
npm run dev
```
