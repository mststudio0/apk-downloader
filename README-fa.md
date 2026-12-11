# YOURDOMAIN — APK Downloader (سایت دوزبانه + ورکر رزولور)

سایت دانلود APK/XAPK بدون فیلترشکن، مشابه evozi ولی با تحویل لینک داخل سایت خودت.
معماری: **Cloudflare Pages (فرانت استاتیک) + Cloudflare Worker (رزولور با fallback)** — همه چیز در پلن رایگان.

```
apk-site/
├── public/               ← فرانت (Pages) — انگلیسی پیش‌فرض + /fa فارسی
│   ├── index.html
│   ├── fa/index.html
│   ├── assets/  (style.css, app.js, favicon.svg)
│   ├── robots.txt  sitemap.xml  manifest.webmanifest
│   ├── privacy.html  dmca.html  404.html
├── worker/               ← بک‌اند (Workers)
│   ├── wrangler.toml
│   └── src/index.js      ← زنجیره providers با fallback + کش لبه
├── .github/workflows/deploy.yml   ← دیپلوی خودکار با هر push به main
└── README-fa.md
```

## گام ۰ — یک‌بار جایگزینی دامنه
قبل از هر چیز، `YOURDOMAIN.ir` را با دامنه واقعی‌ات عوض کن (فایل‌ها با Ctrl+Shift+R سرچ‌کن). ساختار canonical، hreflang، sitemap و robots همگی روی همین الگو ست شده‌اند.

## گام ۱ — ساخت ریپو و push به GitHub
```bash
cd apk-site
git init && git add -A && git commit -m "APK downloader site + resolver worker"
git branch -M main
git remote add origin https://github.com/<username>/apk-downloader.git
git push -u origin main
```

## گام ۲ — اتصال Cloudflare به گیت‌هاب (یک‌بار، بعدش خودکار)

**راه پیشنهادی A — Workers Builds (بدون توکن در گیت‌هاب، امن‌ترین):**
1. پنل Cloudflare → **Workers & Pages → Create → Pages → Connect to Git** → ریپو را انتخاب کن
2. Project name: `apk-site` · Production branch: `main`
3. Build command: خالی بگذار · Build output directory: `public`
4. Deploy. از این به بعد هر push = دیپلوی خودکار.

**راه B — GitHub Actions (فایل `.github/workflows/deploy.yml` آماده است):**
1. Cloudflare → My Profile → API Tokens → Create Token با قالب **"Edit Cloudflare Workers"** (فقط همین پرمیشن)
2. در ریپو گیت‌هاب: Settings → Secrets and variables → Actions → دو سکرت بساز:
   - `CLOUDFLARE_API_TOKEN` = توکن ساخته‌شده
   - `CLOUDFLARE_ACCOUNT_ID` = از صفحه‌ی Overview حساب کلادفلر
3. push کن؛ Actions خودش Worker و Pages را دیپلوی می‌کند.

⚠️ **امنیت:** هیچ کلیدی داخل ریپو commit نمی‌شود (`.gitignore` آماده است). توکن فقط اجازه Workers Edit دارد و اگر لازم شد با یک کلیک revoke می‌شود.

## گام ۳ — Worker جداگانه (رزولور)
- پنل → Workers & Pages → Create → **Worker** → اسم `apk-resolver`
- اتصال همان ریپو با Root directory = `worker` (Build command خالی، Deploy command: `npx wrangler deploy`)
- تست: `https://apk-resolver.<subdomain>.workers.dev/api/health`
- تست رزولور واقعی: `/api/resolve?pkg=com.whatsapp` و با `&debug=1` ببین کدام منبع‌ها چه جواب دادند.

**اتصال فرانت به Worker:** در پنل Pages → پروژه apk-site → **Functions/Workers Routes** → روت `/api/*` را به ورکر `apk-resolver` وصل کن (یا در ورکر از same-zone route استفاده کن). بعد از خرید دامنه، روت `www.YOURDOMAIN.ir/api/*` را هم اضافه کن.

> اگر روت‌کردن زود موقتاً سخت بود: در `app.js` مقدار `/api/resolve` را به آدرس کامل workers.dev تغییر بده و بعداً برگردان.

## گام ۴ — دامنه .ir
1. دامنه را بخر → در NIC.ir نیم‌سرورها را روی کلادفلر ست کن (دو NS که پنل Cloudflare بعد از Add Site می‌دهد)
2. Cloudflare → Add a domain → DNS را از پنل کلادفلر مدیریت کن
3. Pages → Custom domains → `www.YOURDOMAIN.ir` و `YOURDOMAIN.ir`
4. Worker → Triggers → Routes → `www.YOURDOMAIN.ir/api/*`

## گام ۵ — سئو (بعد از آنلاین شدن)
1. Google Search Console + Bing Webmaster → ثبت هر دو دامنه → ارسال `sitemap.xml`
2. URL Inspection برای `/` و `/fa/` → Request indexing
3. PageSpeed: همه فایل‌ها استاتیک و سبک‌اند؛ TTFB انتظار < 100ms
4. بعد از ۱–۲هزار بازدید روزانه: Adsterra (+ A-ADS از روز اول اگر خواستی) — بدون نیاز به هویت شرکتی

## نگهداری منابع (providers)
در `worker/src/index.js` آرایه `PROVIDERS` همه منابع است. اضافه‌کردن منبع = یک آبجکت جدید با `name` و `resolve(pkg)`.
تغییرات فقط با push به main اعمال می‌شوند — هیچ‌وقت نیازی به دیپلوی دستی wrangler نیست.

## نکته درباره XAPK
خیلی از اپ‌های جدید فقط split/XAPK دارند. UI برای هر دو حالت آماده است: نتیجه با تگ APK/XAPK نمایش داده می‌شود و برای XAPK راهنمای نصب با SAI نشان داده می‌شود.
