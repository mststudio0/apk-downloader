/* APKHA APK Downloader — front-end resolver client (v2)
 * Talks to the site's own Worker at /api/resolve (same origin).
 * Supports single-file results and split-file (XAPK) results.
 */
(function () {
  "use strict";

  var LANG = document.documentElement.lang === "fa" ? "fa" : document.documentElement.lang === "ar" ? "ar" : "en";
  var MSG = {
    en: {
      resolving: "Looking up the app across sources…",
      notFound: "Could not find this package. Check the package name or Play Store link and try again.",
      badInput: "Please paste a Google Play link or a package name like com.example.app",
      network: "The resolver is temporarily unavailable. Please try again in a moment.",
      from: "Source", version: "Version", size: "Size", files: "Files",
      direct: "Download",
      splitsNote: "This app ships as a split package (that is how Google delivers it since 2021). Download all files below, then install them together with SAI (Split APKs Installer): open SAI → Install → select ALL the downloaded files.",
      externalNote: "No direct file was available — continuing on the source page.",
      errPrefix: "Error: ",
      pending: (n) => "✓ " + n + " exists on Google Play and our fetch engine is retrieving it right now — the download link usually appears within a few hours. Please try again soon.",
      fail: "The file could not be fetched right now — please try again in a moment.",
      failDetail: "Technical details: "
    },
    fa: {
      resolving: "در حال جست‌وجوی اپ در منابع…",
      notFound: "این پکیج پیدا نشد. نام پکیج یا لینک پلی‌استور را بررسی کنید و دوباره امتحان کنید.",
      badInput: "لطفاً لینک گوگل پلی یا نام پکیجی مثل com.example.app را پیست کنید",
      network: "سرویس موقتاً در دسترس نیست. چند لحظه بعد دوباره امتحان کنید.",
      from: "منبع", version: "نسخه", size: "حجم", files: "فایل‌ها",
      direct: "دانلود",
      splitsNote: "این اپ به‌صورت بسته چندتکه است (گوگل از ۲۰۲۱ همین‌طور تحویل می‌دهد). همه فایل‌های زیر را دانلود کنید و بعد با هم نصبشان کنید: اپ SAI را باز کنید → Install → همه فایل‌های دانلودشده را انتخاب کنید.",
      externalNote: "فایل مستقیم پیدا نشد — ادامه در صفحه منبع.",
      errPrefix: "خطا: ",
      pending: (n) => "✓ " + n + " در گوگل پلی موجود است و موتور ما در حال دریافت آن است — لینک دانلود معمولاً طی چند ساعت آماده می‌شود. کمی بعد دوباره امتحان کنید.",
      fail: "در حال حاضر امکان دریافت فایل نیست — چند لحظه بعد دوباره امتحان کنید.",
      failDetail: "جزئیات فنی: "
    },
    ar: {
      resolving: "جارٍ البحث عن التطبيق في المصادر…",
      notFound: "لم يتم العثور على هذه الحزمة. تحقق من اسم الحزمة أو رابط بلاي وحاول مجدداً.",
      badInput: "الرجاء لصق رابط جوجل بلاي أو اسم حزمة مثل com.example.app",
      network: "الخدمة غير متوفرة مؤقتاً. حاول بعد قليل.",
      from: "المصدر", version: "الإصدار", size: "الحجم", files: "الملفات",
      direct: "تحميل",
      splitsNote: "هذا التطبيق يأتي كحزمة مقسمة (هكذا يوزعها جوجل منذ 2021). حمّل جميع الملفات أدناه ثم ثبّتها معاً عبر تطبيق SAI: افتح SAI ← Install ← اختر جميع الملفات المحملة.",
      externalNote: "لم يتوفر ملف مباشر — المتابعة في صفحة المصدر.",
      errPrefix: "خطأ: ",
      pending: (n) => "✓ " + n + " متوفر على جوجل بلاي ومحركنا يقوم بجلبه الآن — سيظهر رابط التحميل خلال ساعات عادةً. حاول مجدداً بعد قليل.",
      fail: "تعذّر الحصول على الملف حالياً — حاول بعد قليل.",
      failDetail: "تفاصيل تقنية: "
    }
  };

  var form = document.getElementById("dl-form");
  var input = document.getElementById("pkg");
  var btn = document.getElementById("go");
  var out = document.getElementById("result");
  var yrEl = document.getElementById("yr");
  if (yrEl) yrEl.textContent = new Date().getFullYear();

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(function(){});
  }

  function parsePackage(raw) {
    var s = (raw || "").trim();
    var m = s.match(/[?&]id=([A-Za-z0-9._]+)/i);
    if (m) return m[1];
    m = s.match(/market:\/\/details\?id=([A-Za-z0-9._]+)/i);
    if (m) return m[1];
    if (/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(s)) return s;
    return null;
  }

  function esc(x) {
    var d = document.createElement("div");
    d.textContent = x == null ? "" : String(x);
    return d.innerHTML;
  }

  function fmtSize(b) {
    if (!b) return null;
    var u = ["B", "KB", "MB", "GB"], i = 0, n = b;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return n.toFixed(n >= 10 || i === 0 ? 0 : 1) + " " + u[i];
  }

  function show(html) { out.hidden = false; out.innerHTML = html; }
  function showLoading() { show('<p class="meta"><span class="spin"></span>' + esc(MSG[LANG].resolving) + "</p>"); }
  function showError(msg) { show('<p class="err">' + esc(MSG[LANG].errPrefix + msg) + "</p>"); }

  function downloadBtn(r) {
    return '<a class="dl-btn" href="' + esc(r.url) + '" rel="noopener">⬇ ' + esc(MSG[LANG].direct) + "</a>";
  }

  function showResult(r) {
    var size = fmtSize(r.size);
    var meta = [];
    if (r.version) meta.push(MSG[LANG].version + ": " + esc(r.version));
    if (size) meta.push(MSG[LANG].size + ": " + esc(size));
    // source intentionally hidden from users — never display third-party brand names
    var badge = r.type === "xapk" ? '<span class="tag">XAPK</span>' : '<span class="tag">APK</span>';

    var html =
      '<div class="app">' +
        (r.icon ? '<img src="' + esc(r.icon) + '" alt="" referrerpolicy="no-referrer" onerror="this.remove()">' : '<div class="ph"></div>') +
        '<div class="meta"><b>' + esc(r.name || r.pkg) + "</b>" +
        '<p>' + esc(r.pkg) + badge + "</p></div></div>" +
        (meta.length ? '<p class="meta">' + meta.join(" · ") + "</p>" : "");

    if (r.files && r.files.length > 1) {
      // split package: one button per file
      html += '<p style="margin:12px 0 4px;font-weight:600">' + esc(MSG[LANG].files) + "</p><ul class=\"filelist\">";
      r.files.forEach(function (f, idx) {
        var label = idx === 0 ? (LANG === "fa" ? "فایل اصلی (Base)" : "Base APK") : esc(f.name);
        var fs = fmtSize(f.size);
        html += '<li><a class="dl-link" href="' + esc(f.url) + '" rel="noopener">⬇ ' + label +
          (fs ? " <small>(" + fs + ")</small>" : "") + "</a></li>";
      });
      html += "</ul><p class=\"warn\">🧩 " + esc(MSG[LANG].splitsNote) + "</p>";
    } else if (r.url && !/^https?:\/\/(?!www\.)/.test(r.url) === false && r.source && /fallback/.test(r.source)) {
      // external fallback (e.g. apkcube)
      html += '<p style="margin:14px 0 0">' + downloadBtn(r) + "</p>" +
        '<p class="warn">↗ ' + esc(MSG[LANG].externalNote) + "</p>";
    } else if (r.url) {
      html += '<p style="margin:14px 0 0">' + downloadBtn(r) + "</p>";
    }
    show(html);
  }

  if (!form || !input || !btn || !out) return; // صفحات بدون فرم دانلود (مثل فهرست راهنماها): بدون ترکیدن خارج شو تا listenerهای بعدی ثبت شوند
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var pkg = parsePackage(input.value);
    if (!pkg) return showError(MSG[LANG].badInput);
    showLoading();
    btn.disabled = true;

    fetch("/api/resolve?pkg=" + encodeURIComponent(pkg), { headers: { Accept: "application/json" } })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (d) {
        if (d && d.ok && (d.url || (d.files && d.files.length))) showResult(d);
        else if (d && d.error === "pending_fetch") showError(MSG[LANG].pending((d.play && d.play.name) || ""));
        else if (d && d.error === "not_found") showError(MSG[LANG].notFound);
        else if (d && d.message) show('<p class="err">' + esc(MSG[LANG].errPrefix + MSG[LANG].fail) + '</p><p class="meta">' + esc(MSG[LANG].failDetail + d.message) + "</p>");
        else showError(MSG[LANG].notFound);
      })
      .catch(function () { showError(MSG[LANG].network); })
      .finally(function () { btn.disabled = false; });
  });

  var q = new URLSearchParams(location.search).get("pkg") ||
          new URLSearchParams(location.search).get("packagename");
  if (q) {
    input.value = q;
    form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event("submit"));
  }
})();


/* 141: بستن کشوی منو با ضربه بیرون */
document.addEventListener("click", function (e) {
  document.querySelectorAll("details.burger[open], details.langsw[open]").forEach(function (d) { if (!d.contains(e.target)) d.removeAttribute("open"); });
});
