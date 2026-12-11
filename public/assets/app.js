/* YOURDOMAIN APK Downloader — front-end resolver client
 * Talks to the site's own Worker at /api/resolve (same origin, no CORS issues).
 * Language of UI messages is derived from <html lang>.
 */
(function () {
  "use strict";

  var LANG = document.documentElement.lang === "fa" ? "fa" : "en";
  var MSG = {
    en: {
      resolving: "Looking up the app across sources…",
      notFound: "Could not find this package. Check the package name or Play Store link and try again.",
      badInput: "Please paste a Google Play link or a package name like com.example.app",
      network: "The resolver is temporarily unavailable. Please try again in a moment.",
      from: "Source",
      version: "Version",
      size: "Size",
      xapkNote: "This app ships as an XAPK (split package). Install it with SAI (Split APKs Installer): open SAI → Install → pick this file.",
      direct: "Direct download"
    },
    fa: {
      resolving: "در حال جست‌وجوی اپ در منابع…",
      notFound: "این پکیج پیدا نشد. نام پکیج یا لینک پلی‌استور را بررسی کنید و دوباره امتحان کنید.",
      badInput: "لطفاً لینک گوگل پلی یا نام پکیجی مثل com.example.app را پیست کنید",
      network: "سرویس موقتاً در دسترس نیست. چند لحظه بعد دوباره امتحان کنید.",
      from: "منبع",
      version: "نسخه",
      size: "حجم",
      xapkNote: "این اپ به‌صورت XAPK (بسته چندتکه) است. با اپ SAI نصبش کنید: SAI را باز کنید → Install → همین فایل را انتخاب کنید.",
      direct: "دانلود مستقیم"
    }
  };

  var form = document.getElementById("dl-form");
  var input = document.getElementById("pkg");
  var btn = document.getElementById("go");
  var out = document.getElementById("result");
  document.getElementById("yr").textContent = new Date().getFullYear();

  function parsePackage(raw) {
    var s = (raw || "").trim();
    var m = s.match(/[?&]id=([A-Za-z0-9._]+)/i);          // play.google.com/...?id=x
    if (m) return m[1];
    m = s.match(/market:\/\/details\?id=([A-Za-z0-9._]+)/i); // market://
    if (m) return m[1];
    if (/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(s)) return s; // com.example.app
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

  function showLoading() {
    show('<p class="meta"><span class="spin"></span>' + esc(MSG[LANG].resolving) + "</p>");
  }

  function showResult(r) {
    var size = fmtSize(r.size);
    var meta = [];
    if (r.version) meta.push(MSG[LANG].version + ": " + esc(r.version));
    if (size) meta.push(MSG[LANG].size + ": " + esc(size));
    if (r.source) meta.push(MSG[LANG].from + ": " + esc(r.source));
    show(
      '<div class="app">' +
        (r.icon ? '<img src="' + esc(r.icon) + '" alt="" referrerpolicy="no-referrer" onerror="this.remove()">' : '<div class="ph"></div>') +
        '<div class="meta"><b>' + esc(r.name || r.pkg) + "</b>" +
        '<p>' + esc(r.pkg) + (r.type === "xapk" ? '<span class="tag">XAPK</span>' : '<span class="tag">APK</span>') + "</p></div></div>" +
        (meta.length ? '<p class="meta">' + meta.join(" · ") + "</p>" : "") +
        '<p style="margin:14px 0 0"><a class="dl-btn" href="' + esc(r.url) + '" rel="noopener nofollow" referrerpolicy="no-referrer">⬇ ' + esc(MSG[LANG].direct) + "</a></p>" +
        (r.type === "xapk" ? '<p class="warn">🧩 ' + esc(MSG[LANG].xapkNote) + "</p>" : "")
    );
  }

  function showError(msg) {
    show('<p class="err">' + esc(msg) + "</p>");
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var pkg = parsePackage(input.value);
    if (!pkg) return showError(MSG[LANG].badInput);
    showLoading();
    btn.disabled = true;

    fetch("/api/resolve?pkg=" + encodeURIComponent(pkg), { headers: { Accept: "application/json" } })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (d) {
        if (d && d.ok && d.url) showResult(d);
        else showError((d && d.error) || MSG[LANG].notFound);
      })
      .catch(function () { showError(MSG[LANG].network); })
      .finally(function () { btn.disabled = false; });
  });

  // Pre-fill from ?pkg= (SearchAction landing)
  var q = new URLSearchParams(location.search).get("pkg") ||
          new URLSearchParams(location.search).get("packagename");
  if (q) {
    input.value = q;
    form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event("submit"));
  }
})();
