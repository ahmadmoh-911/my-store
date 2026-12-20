# متجري — Store Hub

نظام إدارة متجر ملابس: مخزون، نقطة بيع، فواتير، موردين، تقارير، ونسخ احتياطي على Google Drive.
تطبيق ويب يشتغل بدون إنترنت (PWA)، ومعه سيرفر للتفعيل وتسجيل الدخول بجوجل ولوحة أدمن.

## الروابط

| الرابط | شو فيه | الملفات |
|---|---|---|
| `/` | تطبيق المحل | `index.html`، `js/`، `css/` |
| `/admin` | لوحة الأدمن: أكواد التفعيل والمحلات | `admin/` |
| `/download` | صفحة تحميل تطبيق أندرويد | `download/` |
| `/privacy` | سياسة الخصوصية | `privacy/` |
| `/terms` | شروط الاستخدام | `terms/` |
| `/api/...` | السيرفر: التفعيل وتسجيل الدخول ودرايف | `server/` |

الرابط الحالي: `https://my-store.ahmadmoh911.workers.dev` (لو صار في دومين خاص بتضل نفس المسارات).
الروابط القديمة `/privacy.html` و `/terms.html` لسا شغالة، لأن صفحة موافقة جوجل مربوطة فيها.

## المجلدات

| المجلد | شو فيه |
|---|---|
| `js/`، `css/`، `fonts/`، `icons/`، `vendor/` | تطبيق المحل |
| `admin/` | لوحة الأدمن |
| `download/`، `privacy/`، `terms/` | صفحات عامة، كل وحدة بمجلدها |
| `apk/` | مصدر تطبيق أندرويد وطريقة بنائه، شوف [apk/README.md](apk/README.md) |
| `server/` | السيرفر (Node) وقاعدة البيانات (`server/supabase/`) |
| `tests/`، `server/test/` | الاختبارات |
| `tools/` | سكربتات مساعدة (توليد الأيقونات) |
| `docs/` | التوثيق التقني |

## التوثيق

- [docs/RUNNING.md](docs/RUNNING.md): تشغيل المشروع محلياً.
- [docs/ENV_VARIABLES.md](docs/ENV_VARIABLES.md): متغيرات البيئة على Render.
- [docs/GOOGLE_AUTH.md](docs/GOOGLE_AUTH.md): تسجيل الدخول بجوجل.
- [docs/ADMIN_PORTAL.md](docs/ADMIN_PORTAL.md): لوحة الأدمن.
- [docs/DRIVE_BACKUP.md](docs/DRIVE_BACKUP.md): النسخ الاحتياطي على درايف.
- [docs/FOUNDATION.md](docs/FOUNDATION.md): بنية التطبيق.

## النشر

كل دفعة على `main` بتنزل تلقائياً على Cloudflare Workers (مجلد `cloudflare/`، شوف [cloudflare/README.md](cloudflare/README.md)).
الرابط القديم على Render وروابط GitHub Pages بتحوّل لحالها على الرابط الجديد (`js/legacy-host.js`).
