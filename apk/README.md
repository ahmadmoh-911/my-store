# تطبيق أندرويد (APK)

هاد المجلد فيه كل اللي بيلزم لبناء تطبيق أندرويد لمتجري. التطبيق **Trusted Web Activity**:
بيفتح الموقع `https://my-store.ahmadmoh911.workers.dev` جوا كروم بدون شريط العنوان، فبيشتغل
تسجيل الدخول بجوجل والنسخ الاحتياطي على درايف والعمل بدون إنترنت متل الموقع بالزبط.

> ليش مش WebView عادي؟ جوجل بترفض تسجيل الدخول جوا WebView (خطأ `disallowed_useragent`).

## مرة وحدة: التجهيز

على جهاز ويندوز فيه Node و JDK 17 أو أحدث:

```powershell
npm i -g @bubblewrap/cli
cd apk
bubblewrap init --manifest https://my-store.ahmadmoh911.workers.dev/manifest.json
```

لما يسألك، خلّي القيم متل اللي بـ `twa-manifest.json` (اسم الحزمة `com.jamra.storehub`).
بيعملك مفتاح توقيع `storehub-release.keystore`. **احتفظ فيه وبكلمة سره بمكان آمن**:
بدونه ما بتقدر تنزّل تحديث لنفس التطبيق. ممنوع يترفع على GitHub (`.gitignore` بيمنعه).

## كل نسخة جديدة

```powershell
cd apk
bubblewrap build
```

1. انسخ الناتج `app-release-signed.apk` إلى `download/storehub.apk`.
2. أول مرة بس: شغّل `bubblewrap fingerprint generateAssetLinks` وانسخ الملف الناتج إلى
   `download/assetlinks.json`. السيرفر بيقدمه على `/.well-known/assetlinks.json`، وهو اللي
   بيخفي شريط العنوان من التطبيق.
3. ارفع التغييرات على `main`. بعد ما يخلص النشر على Cloudflare بيصير التحميل متاح على
   `https://my-store.ahmadmoh911.workers.dev/download`.

لكل تحديث زيد `appVersionCode` بواحد بـ `twa-manifest.json`.
