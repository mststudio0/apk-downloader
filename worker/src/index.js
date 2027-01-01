/**
 * APKHA APK Downloader — resolver v4 (APKPure app-API provider)
 *
 * BREAKTHROUGH: apkpure's mobile API (api.pureapk.com) accepts server requests
 * (no Cloudflare challenge) and returns signed download URLs on
 * download.pureapk.com — real files, APK or XAPK, no Google account needed.
 *
 * /api/resolve?pkg=...      → metadata + resolution
 * /api/pdl?p=<pkg>          → streams the real file through OUR domain
 * /api/health               → diagnostics
 *
 * Priority chain:
 *   1. apkpure-app-api (signed files, in-site streaming)   ← the main engine
 *   2. google-play delivery pool (kept as backup if configured)
 *   3. apkcube external fallback
 *
 * Secrets (optional now): GPLAY_ACCOUNTS / GPLAY_EMAIL+PASSWORD+DEVICE_ID
 *   Only used as backup; the site works without them.
 */

const PKG_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]*)+$/;
const PURE_UA = "APKPure/3.17.25 (Aegon)";
/* several realistic client fingerprints; we rotate them so no single
   signature is tied to our traffic. apkpure accepts a range of app versions. */
const PURE_PROFILES = [
  { ua: "APKPure/3.17.25 (Aegon)", cv: "3172501", sv: "29" },
  { ua: "APKPure/3.18.10 (Aegon)", cv: "3181001", sv: "30" },
  { ua: "APKPure/3.17.14 (Aegon)", cv: "3171401", sv: "29" },
  { ua: "APKPure/3.16.40 (Aegon)", cv: "3164001", sv: "28" },
];
const PURE_HEADERS_BASE = { "x-abis": "arm64-v8a,armeabi-v7a,armeabi", "x-gp": "1", "accept-language": "en-US" };
function pureHeaders(i = 0) {
  const p = PURE_PROFILES[i % PURE_PROFILES.length];
  return { ...PURE_HEADERS_BASE, "user-agent": p.ua, "x-cv": p.cv, "x-sv": p.sv };
}
/* provider health: a failed source rests for a while instead of being
   hammered; /api/health reports it. */
async function markSource(env, ctx, name, error) {
  const key = new Request(`https://cache.local/health/${name}`);
  if (!error) return cache_().put(key, new Response(JSON.stringify({ ok: true, ts: Date.now() }), { headers: { "cache-control": "max-age=3600" } }));
  await cache_().put(key, new Response(JSON.stringify({ ok: false, error: String(error.message || error).slice(0, 120), until: Date.now() + 15 * 60 * 1000 }), { headers: { "cache-control": "max-age=900" } }));
}
async function sourceHealth(env, name) {
  const hit = await cache_().match(new Request(`https://cache.local/health/${name}`));
  return hit ? await hit.json() : { ok: true, ts: 0 };
}
const CACHE_TTL = 60 * 60 * 6;
const UA_FINSKY = "Android-Finsky/2024.10.24.24 (api=3,versionCode=82424830)";
const CLIENT_SIG = "38918a453d07199354f8b19af05ec6562ced5788";
const AUTH_URL = "https://android.clients.google.com/auth";
const FDFE = "https://android.clients.google.com/fdfe";
const COOLDOWN_MS = 60 * 60 * 1000;

export default {
  async scheduled(controller, env, ctx) {
    // ⚠️ درس ۱۹۳: دو اشکال — (۱) Cloudflare در ساعت‌های تداخل، کرون‌ها را با کاما ادغام می‌کند؛
    // (۲) خودِ پترن «30 9,21» کامای داخلی دارد پس split(",") هرگز کار نمی‌کند.
    // راه‌حل: کرون‌ها به دقیقهٔ ۳۰ منتقل شدند (هیچ تداخلی با hourly نیست) + تطبیق دقیق/پسوندی:
    const cc = String(controller.cron || "").trim();
    if (cc === "30 9,21 * * *" || cc.startsWith("30 9,21 * * *,") || cc.endsWith(",30 9,21 * * *")) { await nightlyDoctor(env, ctx); await dailyArticle(env, ctx); return; }
    if (cc === "30 5,11,17,23 * * *" || cc.startsWith("30 5,11,17,23 * * *,") || cc.endsWith(",30 5,11,17,23 * * *")) { await nightlyDoctor(env, ctx); await backfillVersions(env, ctx, 8); return; }
    if (cc === "40 5,11,17,23 * * *" || cc.startsWith("40 5,11,17,23 * * *,") || cc.endsWith(",40 5,11,17,23 * * *")) { await nightlyDoctor(env, ctx); await backfillNativeNames(env, ctx); return; } // درس ۲۰۵: natives بودجهٔ مستقل گرفت — با versions در 50 نمی‌گنجید
    if (cc === "20 5,11,17,23 * * *" || cc.startsWith("20 5,11,17,23 * * *,") || cc.endsWith(",20 5,11,17,23 * * *")) { await nightlyDoctor(env, ctx); await backfillShots(env, ctx, 8); return; }
    // hourly doctor + alternating heavy jobs (pure hourly hours only — 1,3,7,13,15,19 and even hours)
    await nightlyDoctor(env, ctx);
    const even = new Date().getUTCHours() % 2 === 0;
    if (even) {
      await aiContent(env, ctx, 2); // 2 apps/hour × 24h = 48/day < 48% of free tier; even-hour worst case ≈ 42 subrequests < 50
      await backfillCategories(env, ctx, 2); // categories first — never starve behind the fetch queue
      await refreshCatalog(env, ctx);
    } else {
      await backfillCategories(env, ctx, 3);
      await retryFetchQueue(env, ctx);
    }
  },
  async fetch(request, env, ctx) {
    try {
      return await this.route(request, env, ctx);
    } catch (e) {
      // never crash with 1101 — always surface the real error text
      return new Response("WORKER-ERR: " + String((e && e.message) || e), {
        status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
  },

  async route(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/sitemap.xml") return handleSitemap(env);
    if (url.pathname === "/sitemap_images.xml") return handleImageSitemap(env);
    const artP = url.pathname.match(/^\/guides\/apps\/([A-Za-z0-9._]+)\/?$/);
    if (artP) return handleArticlePage(artP[1], url, env, ctx, "en");
    if (url.pathname === "/guides/apps") return handleArticleList(env, ctx, "en");
    const artPfa = url.pathname.match(/^\/fa\/guides\/apps\/([A-Za-z0-9._]+)\/?$/);
    if (artPfa) return handleArticlePage(artPfa[1], url, env, ctx, "fa");
    if (url.pathname === "/fa/guides/apps") return handleArticleList(env, ctx, "fa");
    const artPar = url.pathname.match(/^\/ar\/guides\/apps\/([A-Za-z0-9._]+)\/?$/);
    if (artPar) return handleArticlePage(artPar[1], url, env, ctx, "ar");
    if (url.pathname === "/ar/guides/apps") return handleArticleList(env, ctx, "ar");
    if (url.pathname === "/apps") return handleCategories(env, ctx);
    if (url.pathname.startsWith("/apps/")) return handleCategory(decodeURIComponent(url.pathname.slice("/apps/".length)), env, ctx);
    if (url.pathname === "/fa/apps") return handleCategories(env, ctx, "fa");
    if (url.pathname.startsWith("/fa/apps/")) return handleCategory(decodeURIComponent(url.pathname.slice("/fa/apps/".length)), env, ctx, "fa");
    if (url.pathname === "/ar/apps") return handleCategories(env, ctx, "ar");
    if (url.pathname.startsWith("/ar/apps/")) return handleCategory(decodeURIComponent(url.pathname.slice("/ar/apps/".length)), env, ctx, "ar");
    if (url.pathname.startsWith("/fa/apk/")) return handleFaAppPage(decodeURIComponent(url.pathname.slice("/fa/apk/".length)), env, ctx);
    if (url.pathname.startsWith("/ar/apk/")) return handleArAppPage(decodeURIComponent(url.pathname.slice("/ar/apk/".length)), env, ctx);
    if (url.pathname === "/ar/" || url.pathname === "/ar") return handleArHome(url, env, ctx);
    if (url.pathname === "/fa/" || url.pathname === "/fa") return handleFaHome(url, env, ctx);
    if (url.pathname === "/api/resolve") return handleResolve(request, url, env, ctx);
    const appPage = url.pathname.match(/^\/apk\/([A-Za-z0-9._]+)\/?$/);
    if (appPage && PKG_RE.test(appPage[1])) return handleAppPage(appPage[1], env, ctx);
    if (url.pathname === "/search") return handleSearchPage(url, env, ctx);
    if (url.pathname === "/") {
      try { return await handleHome(url, env, ctx); }
      catch (e) { return new Response("HOME-ERR: " + (e && e.message || e), { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } }); }
    }
    if (url.pathname === "/api/pdl") return handlePureDownload(request, url, env, ctx);
    if (url.pathname === "/api/download") return handlePlayDownload(request, url, env, ctx);
    if (url.pathname === "/api/articlenow") { const p = url.searchParams.get("pkg"); try { await dailyArticle(env, ctx, true, p ? decodeURIComponent(p) : null); } catch {} return json({ ok: true, msg: (p ? "rewrite attempt for " + p : "article attempt done") + " - check /api/health and /guides/apps" }); }
    if (url.pathname === "/api/health") {
      const pure = await sourceHealth(env, "apkpure");
      let log = null;
    let catCount = null;
    try {
      if (env.DB) {
        const lr = await env.DB.prepare("SELECT ts, name, status, detail FROM health_log ORDER BY ts DESC LIMIT 8").all();
        log = lr.results || [];
        const cr = await env.DB.prepare("SELECT COUNT(*) AS n FROM apps WHERE cat IS NOT NULL").first();
        catCount = cr ? cr.n : 0;
      }
    } catch {}
    return json({ ok: true, service: "apk-resolver-v4.5", poolSize: getPool(env).length, lastChecks: log, catCount,
        sources: { "apkpure-app-api": { ok: pure.ok, restingUntil: pure.until || null, lastError: pure.error || null } },
        mirror: env.PURE_MIRROR ? "configured" : "not configured", profiles: PURE_PROFILES.length, ts: Date.now() });
    }
    return json({ ok: false, error: "not_found" }, 404);
  },
};

/* ==================== resolve ==================== */

// ---- Play existence probe (free, no challenge) ----
async function probePlay(pkg) {
  try {
    const r = await fetch("https://play.google.com/store/apps/details?id=" + encodeURIComponent(pkg),
      { headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36" } });
    if (r.status !== 200) return null;
    const html = await r.text();
    const title = (html.match(/<title[^>]*>([^<]+?)\s*[-\u2013]\s*Apps on Google Play<\/title>/) || [])[1] || null;
    const icon = (html.match(/<meta property="og:image" content="([^"]+)"/) || [])[1] || null;
    const cat = (html.match(/"applicationCategory\\?":\\?"([A-Z_]+)\\?"/) || html.match(/"applicationCategory":"([A-Z_]+)"/) || [])[1] || null;
    const desc = (html.match(/<meta name="description"[^>]*content="([^"]{10,})"/) || [])[1] || null;
    let full = null;
    try {
      const fm = html.match(/<div[^>]*data-g-id="description"[^>]*>([\s\S]*?)<\/div>/);
      if (fm) {
        full = fm[1].replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ")
          .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
          .replace(/[ \t]+/g, " ").replace(/\n{2,}/g, "\n").trim();
        if (full.length > 1500) full = full.slice(0, 1500);
        if (full.length < 40) full = null;
      }
    } catch { full = null; }
    let shots = null;
    try {
      // real screenshots only: =w480-h960 / =w526-h296 — skip bases shown as icon/PEGI anywhere (=s*, =w96-h32)
      const iconBases = new Set();
      if (icon) { const ib = String(icon).match(/googleusercontent\.com\/([A-Za-z0-9_-]+)/); if (ib) iconBases.add(ib[1]); }
      for (const m of html.matchAll(/https:\/\/play-lh\.googleusercontent\.com\/([A-Za-z0-9_-]+)=(s[0-9]+|w(96|48)-h(32|16))/g)) iconBases.add(m[1]);
      const seen = new Set();
      const out = [];
      for (const m of html.matchAll(/https:\/\/play-lh\.googleusercontent\.com\/([A-Za-z0-9_-]+)=w(480-h960|1052-h592|526-h296|240-h480)/g)) {
        const base = m[1];
        if (iconBases.has(base) || seen.has(base)) continue;
        seen.add(base);
        const isLandscape = m[2] === "526-h296" || m[2] === "1052-h592";
        out.push("https://play-lh.googleusercontent.com/" + base + "=" + (isLandscape ? "w526-h296" : "w480-h960"));
        if (out.length >= 7) break;
      }
      shots = out.length > 1 ? JSON.stringify(out.slice(1, 7)) : (out.length ? JSON.stringify(out) : null); // drop shot #1 (branding/splash) per user decision
    } catch { shots = null; }
    let dev = null;
    try {
      const dm = html.match(/"author":\s*\[?\s*\{"@type":"[^"]+","name":"([^"]{2,80})"/) ||
                 html.match(/\\"author\\":\s*\[?\s*\{\\"@type\\":\\"[^"]+\\",\\"name\\":\\"([^"]{2,80})\"/);
      if (dm) dev = dm[1].trim();
    } catch { dev = null; }
    if (!title) return null;
    return { name: title, icon: icon, cat: cat, desc: desc, shots: shots, full: full, dev: dev };
  } catch (e) { return null; }
}

async function enqueueFetch(env, pkg) {
  try {
    await env.DB.prepare(
      "INSERT INTO fetch_queue (pkg, tries, last_try) VALUES (?1, 0, ?2) ON CONFLICT(pkg) DO NOTHING"
    ).bind(pkg, Date.now()).run();
  } catch (e) { /* non-fatal */ }
}
async function handleResolve(request, url, env, ctx) {
  const debug = url.searchParams.get("debug") === "1";
  const pkg = (url.searchParams.get("pkg") || "").trim();
  if (!PKG_RE.test(pkg)) return json({ ok: false, error: "Invalid package name. Example: com.whatsapp" }, 400);

  const cache = cache_();
  const cacheKey = new Request(`https://cache.local/resolve/v50000000000000000000000000000000000000000000000000000000000000000000/${pkg}`, { method: "GET" });
  const hit = await cache.match(cacheKey);
  if (hit && !debug) return json({ ...(await hit.json()), cached: true });

  const result = { ok: false, pkg, name: pkg, icon: null, version: null };
  const errors = [];

  /* --- 1) APKPure app API: metadata + signed file --- */
  const pureH = await sourceHealth(env, "apkpure");
  try {
    // soft rest: the resting marker no longer skips the engine —
    // getPureCached below tries direct (8 attempts) then mirror, so a rest
    // marker can never turn into a user-visible failure
    const pure = await getPureCached(env, ctx, pkg);
    ctx.waitUntil(markSource(env, ctx, "apkpure", null));
    pure.profile = pure.profile ?? 0;
    Object.assign(result, {
      ok: true,
      name: pure.name || pkg,
      icon: pure.icon,
      version: pure.version,
      size: pure.size,
      type: pure.type,
      url: `/api/pdl?p=${encodeURIComponent(pkg)}`,
      source: "apkpure-app-api",
    });
  } catch (e) {
    errors.push("apkpure-api: " + e.message);
    ctx.waitUntil(markSource(env, ctx, "apkpure", e));
  }

  /* --- 3) Google Play delivery pool (backup) --- */
  if (!result.ok && getPool(env).length) {
    try {
      const r = await withPlayAccount(env, ctx, async (auth, acct) => {
        await acceptTosOnce(auth, acct);
        const d = await getDelivery(auth, acct, pkg, null);
        const dd = d?.deliveryResponse?.appDeliveryData;
        if (!dd?.downloadUrl) throw new Error("status=" + d?.deliveryResponse?.status);
        return dd;
      });
      Object.assign(result, {
        ok: true, type: "apk", size: r.out.downloadSize || null,
        url: `/api/download?p=${encodeURIComponent(pkg)}`, source: "google-play",
      });
    } catch (e) { errors.push("play pool: " + e.message); }
  }

  /* --- 4) nothing found anywhere: tell the user, never bounce to a
         third-party site (no free ad views for anyone) --- */
  if (!result.ok) {
    // Play-coverage layer: does the app even exist on Google Play?
    const play = await probePlay(pkg);
    if (play) {
      ctx.waitUntil((async () => {
        try { await upsertApp(env, { pkg, name: play.name, icon: play.icon, cat: play.cat }); } catch {}
      })());
      ctx.waitUntil(enqueueFetch(env, pkg));
      return json({ ok: false, error: "pending_fetch", play: play, errors,
        message: "\u2713 " + play.name + " exists on Google Play. Our fetch engine is retrying it right now \u2014 the download link usually appears within a few hours. Please try again soon." });
    }
    return json({ ok: false, error: "not_found",
      message: "No APK found for this package name in any source. Check the spelling (e.g. com.whatsapp)." });
  }

  // never expose third-party source brands to end users; real names only in debug
  const NEUTRAL = { "apkpure-app-api": "direct", "google-play": "direct", "apkcube-fallback": "direct" };
  const pub = { ...result, source: NEUTRAL[result.source] || "direct" };
  const payload = debug ? { ...result, errors } : pub;
  ctx.waitUntil(rememberApp(env, ctx, result));
  ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(payload), {
    headers: { "content-type": "application/json", "cache-control": `max-age=${CACHE_TTL}` },
  })));
  return json(payload);
}

/* ==================== APKPure app-API ==================== */

/**
 * Calls the mobile API, parses the protobuf bytes by extracting printable
 * strings (no protobuf lib needed), returns {downloadUrl, type, version,
 * name, icon, size}.
 */
async function getPure(pkg) {
  let lastErr = null;
  // two rounds over all profiles: transient 403/rate-limit hiccups usually
  // clear on the next attempt from the same edge
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < PURE_PROFILES.length; i++) {
      try { return await pureAttempt(pkg, pureHeaders(i + round), i + round); }
      catch (e) { lastErr = e; }
    }
  }
  // SELF-HEAL: upstream changed its protocol? pull fresh client values
  // straight from the open-source apkeep repo and retry with them.
  for (const p of await healedProfiles()) {
    try { return await pureAttempt(pkg, headersFromProfile(p), "healed"); }
    catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("pure failed");
}

const APKEEP_RAW = "https://raw.githubusercontent.com/EFForg/apkeep/master/src/download_sources/apkpure.rs";
async function healedProfiles() {
  const cache = cache_();
  const key = new Request("https://cache.local/healed-pure-profiles");
  const hit = await cache.match(key);
  if (hit) return (await hit.json()).profiles || [];
  let profiles = [];
  try {
    const r = await fetch(APKEEP_RAW, { redirect: "follow" });
    if (r.ok) {
      const code = await r.text();
      // apkeep writes values as HeaderValue::from_static("N") — pull them all
      const sv = (code.match(/x-sv", HeaderValue::from_static\("(\d+)"\)/) || [])[1];
      const cv = (code.match(/x-cv", HeaderValue::from_static\("(\d+)"\)/) || [])[1];
      if (sv && cv) {
        for (const v of ["3.17.25", "3.18.10", "3.17.14"]) profiles.push({ ua: `APKPure/${v} (Aegon)`, sv, cv });
      }
    }
  } catch {}
  const ttl = profiles.length ? 86400 : 1800; // found: cache 24h; not found: retry later
  await cache.put(key, new Response(JSON.stringify({ profiles }), { headers: { "cache-control": `max-age=${ttl}` } }));
  return profiles;
}

function headersFromProfile(p) {
  return { ...PURE_HEADERS_BASE, "user-agent": p.ua, "x-sv": p.sv, "x-cv": p.cv };
}

async function getPureCached(env, ctx, pkg) {
  const cache = cache_();
  const key = new Request(`https://cache.local/pure/${pkg}`);
  const hit = await cache.match(key);
  if (hit) return await hit.json();
  let out = null;
  try {
    out = await getPure(pkg);
    ctx.waitUntil(markSource(env, ctx, "apkpure", null));
  } catch (e) {
    // our edge got challenged (403 etc.) → same protocol, different egress IP
    ctx.waitUntil(markSource(env, ctx, "apkpure", e));
    out = await pureViaMirror(env, pkg);
  }
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(out), {
    headers: { "content-type": "application/json", "cache-control": "max-age=1800" } })));
  return out;
}

/** Same APKPure protocol executed by our Vercel mirror (independent egress IPs). */
async function pureViaMirror(env, pkg) {
  if (!env.PURE_MIRROR) throw new Error("no mirror configured");
  const base = env.PURE_MIRROR.replace(/\/$/, "");
  let lastStatus = 0;
  const uas = ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
               "curl/8.1.0",
               "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36"];
  let r = null;
  for (const ua of uas) {
    r = await fetch(`${base}/api/pure?pkg=${encodeURIComponent(pkg)}`, {
      headers: { "accept": "application/json", "user-agent": ua, "referer": base + "/" } });
    lastStatus = r.status;
    if (r.ok) break;
  }
  if (!r || !r.ok) throw new Error("mirror HTTP " + lastStatus);
  const m = await r.json();
  if (!m.ok || !m.downloadUrl) throw new Error("mirror: " + (m.error || "no url"));
  return m;
}

async function pureAttempt(pkg, headers, profileIdx) {  // profileIdx: number or "healed"
  const r = await fetch(`https://api.pureapk.com/m/v3/cms/app_version?hl=en-US&package_name=${encodeURIComponent(pkg)}`, { headers });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const buf = await r.arrayBuffer();
  const text = toLatin1(buf);
  const urls = text.match(/https:\/\/download\.pureapk\.com\/[ -~]+/g) || [];
  if (!urls.length) {
    if (/INVALID_COMMAND|challenge|Just a moment/i.test(text)) throw new Error("api rejected request");
    throw new Error("no download url in response");
  }
  // classify candidates by their decoded filename (_fn is base64).
  // IMPORTANT: skip non-file URLs (.torrent etc.) — apkpure injects torrent
  // links into the protobuf; grabbing one serves a 7KB file, not the app.
  let best = null;
  for (const raw of urls) {
    const u = raw.split('"')[0].trim();
    if (/\.torrent([?&]|$)/i.test(u)) continue;
    const fn = decodeFnParam(u);
    if (fn && !/\.(apk|xapk)$/i.test(fn.trim())) continue;
    if (!fn && !/\.(apk|xapk)([?&]|$)/i.test(u)) continue;
    const isXapk = /xapk/i.test(fn || u);
    const cand = { url: u, type: isXapk ? "xapk" : "apk", filename: (fn || "").trim() };
    if (!best || (best.type === "xapk" && cand.type === "apk")) best = cand; // prefer APK
  }
  if (!best) throw new Error("no real apk/xapk url (only torrents/other)");
  const info = best;

  // version + display name from the decoded filename
  const vm = (info.filename || "").match(/v([0-9][0-9.]*)/i);
  if (vm) info.version = vm[1].replace(/\.$/, "");
  const nm = (info.filename || "").match(/^[^_]+/);
  if (nm && !/^\d/.test(nm[0])) info.name = nm[0].replace(/[_-]+$/, "");

  // icon from the protobuf
  const imgs = (text.match(/https:\/\/image\.winudf\.com\/[ -~]+/g) || []).map(u => u.split("&fakeurl=1")[0] + "&fakeurl=1");
  const icon = imgs.filter(u => /icon[^/]*\.png/.test(u));
  if (icon.length) info.icon = icon[icon.length - 1];

  // size via HEAD on the signed url (follows redirect to data.winudf.com)
  try {
    const h = await fetch(info.url, { method: "GET", headers: { ...headers, range: "bytes=0-0" }, redirect: "follow" });
    const cr = h.headers.get("content-range"); // "bytes 0-0/12345678"
    const total = cr && cr.split("/")[1];
    if (total) info.size = Number(total);
    info.finalUrl = h.url || info.url;
  } catch {}

  return { downloadUrl: info.url, type: info.type, version: info.version || null,
           name: info.name || null, icon: info.icon || null, size: info.size || null };
}

function decodeFnParam(u) {
  try {
    const m = u.match(/[?&]_fn=([^&]+)/);
    if (!m) return null;
    return atob(m[1].replace(/-/g, "+").replace(/_/g, "/"));
  } catch { return null; }
}

function toLatin1(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  return s;
}

/** Stream the real file through our domain. */
// ---- Vercel-bandwidth fuse (monthly counter in D1) ----
function mirrorMonthKey() { const d = new Date(); return d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0"); }

async function mirrorFuseBlown(env, budget) {
  if (!env.DB) return false;
  try {
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS usage_counters (k TEXT PRIMARY KEY, n INTEGER DEFAULT 0)"),
    ]);
    const r = await env.DB.prepare("SELECT n FROM usage_counters WHERE k = ?1")
      .bind("mirror_dl_" + mirrorMonthKey()).all();
    return (r.results?.[0]?.n || 0) >= budget;
  } catch { return false; }
}

async function mirrorFuseTick(env) {
  if (!env.DB) return;
  try {
    await env.DB.prepare(
      "INSERT INTO usage_counters (k, n) VALUES (?1, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1"
    ).bind("mirror_dl_" + mirrorMonthKey()).run();
  } catch {}
}
async function handlePureDownload(request, url, env, ctx) {
  const pkg = (url.searchParams.get("p") || "").trim();
  if (!PKG_RE.test(pkg)) return json({ ok: false, error: "bad package" }, 400);
  const pureH = await sourceHealth(env, "apkpure");
  try {
    if (pureH.ok === false && Date.now() < pureH.until) throw new Error("source resting (" + (pureH.error || "") + ")");
    const pure = await getPureCached(env, ctx, pkg);
    ctx.waitUntil(markSource(env, ctx, "apkpure", null));
    pure.profile = pure.profile ?? 0;
    const upstream = await fetch(pure.downloadUrl, { headers: pure.profile ? pureHeaders(pure.profile) : pureHeaders(0), redirect: "follow" });
    if (!upstream.ok) throw new Error("upstream HTTP " + upstream.status);
    const fname = `${pkg}${pure.version ? "-" + pure.version : ""}${pure.type === "xapk" ? ".xapk" : ".apk"}`;
    const h = new Headers(upstream.headers);
    h.set("content-disposition", `attachment; filename="${fname}"`);
    h.set("cache-control", "public, max-age=3600");
    h.delete("set-cookie");
    return new Response(upstream.body, { status: 200, headers: h });
  } catch (e) {
    // silent retry: stream the SAME file through the Vercel mirror
    // (different egress IPs) — user never notices
    // Vercel free tier = 100 GB/month of transfer; streamed files eat it fast.
    // Fuse: at most MIRROR_DL_BUDGET mirror-file streams per calendar month.
    const budget = Number(env.MIRROR_DL_BUDGET || 500);
    if (await mirrorFuseBlown(env, budget)) {
      return json({ ok: false, error: "download temporarily unavailable (mirror budget). Try again later — direct path usually recovers." }, 503);
    }
    try {
      const m = await pureViaMirror(env, pkg);
      ctx.waitUntil(mirrorFuseTick(env));
      const midUrl = `${env.PURE_MIRROR.replace(/\/$/, "")}/api/dl?u=${encodeURIComponent(m.downloadUrl)}&p=${encodeURIComponent(m.profile ?? 0)}`;
      let mid = await fetch(midUrl, { redirect: "follow",
        headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "referer": env.PURE_MIRROR + "/" } });
      if (!mid.ok) mid = await fetch(midUrl, { redirect: "follow", headers: { "user-agent": "curl/8.1.0" } });
      if (!mid.ok) throw new Error("HTTP " + mid.status);
      const h = new Headers(mid.headers);
      h.set("content-disposition", `attachment; filename="${pkg}${m.version ? "-" + m.version : ""}${m.type === "xapk" ? ".xapk" : ".apk"}"`);
      h.delete("set-cookie");
      return new Response(mid.body, { status: 200, headers: h });
    } catch (e2) {
      return json({ ok: false, error: "download failed: " + e.message + " | mirror: " + e2.message }, 502);
    }
  }
}

/* ==================== Google Play pool (backup) ==================== */

function getPool(env) {
  if (env.GPLAY_ACCOUNTS) {
    try {
      const list = JSON.parse(env.GPLAY_ACCOUNTS);
      if (Array.isArray(list))
        return list.filter(a => a && a.email && a.password && a.deviceId)
          .map((a, i) => ({ idx: i, email: a.email, password: a.password, deviceId: a.deviceId }));
    } catch {}
  }
  if (env.GPLAY_EMAIL && env.GPLAY_PASSWORD && env.GPLAY_DEVICE_ID)
    return [{ idx: 0, email: env.GPLAY_EMAIL, password: env.GPLAY_PASSWORD, deviceId: env.GPLAY_DEVICE_ID }];
  return [];
}

const cache_ = () => caches.default;

async function withPlayAccount(env, ctx, fn) {
  const pool = getPool(env);
  if (!pool.length) throw new Error("no accounts configured");
  for (const acct of pool) {
    try {
      const auth = await getAuth(env, ctx, acct);
      const out = await fn(auth, acct);
      return { auth, acct, out };
    } catch (e) {
      if (/Auth|BadAuthentication|NeedsBrowser|Captcha|no Auth token/.test(e.message))
        await startCooldown(env, acct);
    }
  }
  throw new Error("all accounts unavailable");
}

async function getAuth(env, ctx, acct) {
  const cache = cache_();
  const key = new Request(`https://cache.local/auth/${acct.deviceId}`);
  const hit = await cache.match(key);
  if (hit) return (await hit.json()).auth;
  const body = new URLSearchParams({
    Email: acct.email, Passwd: acct.password, service: "androidmarket",
    accountType: "HOSTED_OR_GOOGLE", has_permission: "1", add_account: "1",
    androidId: acct.deviceId, device_country: "us", lang: "en_US", client_sig: CLIENT_SIG,
  }).toString();
  const r = await fetch(AUTH_URL, { method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": UA_FINSKY }, body });
  const text = await r.text();
  if (/Error=\w+/.test(text) && !/^Auth=/m.test(text)) {
    const raw = text.replace(/([A-Za-z0-9_-]{20,})/g, "[redacted]").slice(0, 200);
    throw new Error((text.match(/Error=(\w+)/) || [])[1] + " | raw=" + raw);
  }
  const auth = (text.match(/^Auth=(.+)$/m) || [])[1];
  if (!auth) throw new Error("no Auth token");
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify({ auth }), {
    headers: { "content-type": "application/json", "cache-control": "max-age=43200" } })));
  return auth;
}

async function startCooldown(env, acct) {
  await cache_().put(new Request(`https://cache.local/cool/${acct.deviceId}`),
    new Response(JSON.stringify({ until: Date.now() + COOLDOWN_MS }),
      { headers: { "cache-control": "max-age=3600" } }));
}

function baseHeaders(auth, acct) {
  return { "user-agent": UA_FINSKY, "accept-language": "en-US",
    authorization: "Login=" + auth, "x-dfe-device-id": acct.deviceId, "x-dfe-client-id": "Android-Market" };
}

async function acceptTosOnce(auth, acct) {
  const cache = cache_();
  const key = new Request(`https://cache.local/tos/${acct.deviceId}`);
  if (await cache.match(key)) return;
  try { await fetch(`${FDFE}/acceptTos?hto=EMPTY`, { headers: baseHeaders(auth, acct) }); } catch {}
  await cache.put(key, new Response("ok", { headers: { "cache-control": "max-age=2592000" } }));
}

async function getDelivery(auth, acct, pkg, split) {
  const q = new URLSearchParams({ doc: pkg, dt: "1" });
  if (split) { q.set("ot", "1"); q.set("split", split); }
  const r = await fetch(`${FDFE}/delivery?${q}`, { headers: baseHeaders(auth, acct) });
  if (!r.ok) throw new Error("fdfe HTTP " + r.status);
  return (await r.json())?.preFetch || {};
}

async function handlePlayDownload(request, url, env, ctx) {
  const pkg = (url.searchParams.get("p") || "").trim();
  const split = url.searchParams.get("s") || null;
  if (!PKG_RE.test(pkg) || !getPool(env).length) return json({ ok: false, error: "not configured" }, 400);
  try {
    const r = await withPlayAccount(env, ctx, async (auth, acct) => {
      await acceptTosOnce(auth, acct);
      const d = await getDelivery(auth, acct, pkg, split);
      const dd = d?.deliveryResponse?.appDeliveryData;
      if (!dd?.downloadUrl) throw new Error("no url (status=" + d?.deliveryResponse?.status + ")");
      return dd;
    });
    const upstream = await fetch(r.out.downloadUrl, {
      headers: { "user-agent": UA_FINSKY, cookie: `${r.out.downloadAuthCookieName}=${r.out.downloadAuthCookieValue}` },
      redirect: "follow" });
    if (!upstream.ok) return json({ ok: false, error: "upstream HTTP " + upstream.status }, 502);
    const fname = `${pkg}${split ? "-" + split : ""}.apk`;
    const h = new Headers(upstream.headers);
    h.set("content-disposition", `attachment; filename="${fname}"`);
    h.delete("set-cookie");
    return new Response(upstream.body, { status: 200, headers: h });
  } catch (e) { return json({ ok: false, error: "download failed: " + e.message }, 502); }
}

/* ==================== catalog (D1) + SSR store pages ==================== */

const SEED_PKGS = [
  "com.whatsapp", "org.telegram.messenger", "com.instagram.android",
  "com.facebook.katana", "com.snapchat.android", "com.twitter.android",
  "com.spotify.music", "com.netflix.mediaclient", "com.google.android.youtube",
  "com.tencent.mm", "com.discord", "com.zhiliaoapp.musically",
  "com.ss.android.ugc.trill", "co.ltd.f4r", "com.UCMobile.intl",
  "com.android.chrome", "com.speedify.speedifyandroid", "org.videolan.vlc",
  "com.mxtech.videoplayer.ad", "com.mxtech.videoplayer.pro",
];

async function ensureSchema(env) {
  if (!env.DB) return;
  if (!ensureSchema._done) {
    ensureSchema._done = env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS apps (pkg TEXT PRIMARY KEY, name TEXT, version TEXT, icon TEXT, size INTEGER, type TEXT, updated_at INTEGER)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS apps_name_idx ON apps (name)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS fetch_queue (pkg TEXT PRIMARY KEY, tries INTEGER DEFAULT 0, last_try INTEGER)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS articles (pkg TEXT PRIMARY KEY, body TEXT, created_at INTEGER)"),
    ]);
  }
  await ensureSchema._done;
  if (!ensureSchema._cat) {
    ensureSchema._cat = (async () => {
      for (const col of ["cat", "desc", "shots", "full", "story", "dev", "name_fa", "name_ar"]) {
        try { await env.DB.prepare("ALTER TABLE apps ADD COLUMN " + col + " TEXT").run(); } catch {}
      }
    })();
  }
  await ensureSchema._cat;
}

/** save/refresh one app row in the catalog */
async function upsertApp(env, info) {
  if (!env.DB || !info.pkg) return;
  await env.DB.prepare(
    `INSERT INTO apps (pkg, name, version, icon, size, type, cat, desc, shots, full, dev, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?9, ?10, ?11, ?12, ?8)
     ON CONFLICT(pkg) DO UPDATE SET name=?2, version=?3, icon=?4, size=?5, type=?6, updated_at=?8,
       cat=COALESCE(?7, cat), desc=COALESCE(?9, desc), shots=COALESCE(?10, shots), full=COALESCE(?11, full), dev=COALESCE(?12, dev)`
  ).bind(info.pkg, info.name || null, info.version || null, info.icon || null,
         info.size || null, info.type || null, info.cat || null, Date.now(),
         info.desc || null, info.shots || null, info.full || null, info.dev || null).run();
}

/** cron: keep the catalog fresh, oldest entries first */
async function refreshCatalog(env, ctx) {
  await ensureSchema(env);
  const r = await env.DB.prepare("SELECT pkg FROM apps ORDER BY updated_at ASC LIMIT 40").all();
  const pkgs = (r.results || []).map(x => x.pkg);
  for (const p of SEED_PKGS) if (!pkgs.includes(p)) pkgs.push(p);
  let done = 0;
  for (const pkg of pkgs.slice(0, 10)) {
    try {
      const info = await getPureCached(env, ctx, pkg);
      await upsertApp(env, { ...info, pkg });
      done++;
    } catch {}
  }
}

/** cron: fill missing categories from Google Play (free, 3 per odd hour) */
async function backfillCategories(env, ctx, limit) {
  if (!env.DB) return;
  try {
    const r = await env.DB.prepare("SELECT pkg FROM apps WHERE cat IS NULL OR full IS NULL ORDER BY updated_at DESC LIMIT " + Number(limit || 3)).all();
    for (const row of r.results || []) {
      try {
        const play = await probePlay(row.pkg);
        if (play && play.cat) {
          await env.DB.prepare("UPDATE apps SET cat = ?1, desc = COALESCE(?2, desc), shots = COALESCE(?3, shots), full = COALESCE(?4, full), dev = COALESCE(?5, dev) WHERE pkg = ?6")
            .bind(play.cat, play.desc || null, play.shots || null, play.full || null, play.dev || null, row.pkg).run();
          done++;
        } else if (play && (play.desc || play.shots)) {
          await env.DB.prepare("UPDATE apps SET desc = COALESCE(?1, desc), shots = COALESCE(?2, shots), full = COALESCE(?3, full), dev = COALESCE(?4, dev) WHERE pkg = ?5")
            .bind(play.desc || null, play.shots || null, play.full || null, play.dev || null, row.pkg).run();
          done++;
        }
      } catch {}
    }
    try {
      await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'backfill', ?2, ?3)")
        .bind(Date.now(), done > 0 ? "ok" : "empty", done + "/" + (r.results || []).length).run();
    } catch {}
  } catch (e) {
    try {
      await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'backfill', 'fail', ?2)")
        .bind(Date.now(), String((e && e.message) || e).slice(0, 120)).run();
    } catch {}
  }
}

/** hourly self-test with auto-repair: probe every component, log failures,
    and take corrective action (rest broken source, verify DB schema) */
async function nightlyDoctor(env, ctx) {
  const checks = [];
  // 1) D1 alive?
  try {
    await env.DB.prepare("SELECT 1 AS ok").first();
    checks.push(["d1", "ok", ""]);
  } catch (e) { checks.push(["d1", "fail", String(e.message || e).slice(0, 120)]); }
  // 2) schema complete? (self-repair if missing)
  try { await ensureSchema(env); checks.push(["schema", "ok", ""]); }
  catch (e) { checks.push(["schema", "fail", String(e.message || e).slice(0, 120)]); }
  const heavyHour = new Date().getUTCHours() % 2 === 0; // heavy probes share the even hour with catalog refresh (cached ⇒ cheap)
  // 3) apkpure reference resolve (even hours only — keeps odd-hour worst case ≈ 38 subrequests)
  if (heavyHour) try {
    await getPureCached(env, ctx, "com.whatsapp");
    checks.push(["apkpure", "ok", ""]);
  } catch (e) {
    checks.push(["apkpure", "fail", String(e.message || e).slice(0, 120)]);
    // auto-repair: rest the source so user traffic switches to mirror
    ctx.waitUntil(markSource(env, ctx, "apkpure", e));
  }
  // 4) Vercel mirror alive? (even hours only)
  if (heavyHour) try {
    const r = await fetch(env.PURE_MIRROR + "/api/pure?pkg=com.whatsapp", {
      headers: { "user-agent": "curl/8.1.0" } });
    if (!r.ok) throw new Error("HTTP " + r.status);
    checks.push(["mirror", "ok", ""]);
  } catch (e) {
    checks.push(["mirror", "fail", String(e.message || e).slice(0, 120)]);
    // auto-repair: negative-cache the mirror for 15 min to skip dead calls
    const c = cache_();
    await c.put(new Request("https://cache.local/mirror-down"),
      new Response(String(Date.now() + 15 * 60 * 1000), { headers: { "cache-control": "max-age=900" } }));
  }
  // 5) log (keep last 48 entries)
  try {
    if (env.DB) {
      await env.DB.batch([
        env.DB.prepare("CREATE TABLE IF NOT EXISTS health_log (ts INTEGER, name TEXT, status TEXT, detail TEXT)"),
      ]);
      const now = Date.now();
      const stmts = checks.map(([n, s, d]) =>
        env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, ?2, ?3, ?4)")
          .bind(now, n, s, d));
      stmts.push(env.DB.prepare(
        "DELETE FROM health_log WHERE ts NOT IN (SELECT ts FROM health_log ORDER BY ts DESC LIMIT 48)"));
      await env.DB.batch(stmts);
    }
  } catch {}
}

/** hourly: give queued "pending fetch" packages another shot */
async function sendArticleTelegram(env, pkg, faTitle) {
  // اعلان مقالهٔ جدید در کانال خبر تلگرام — سکوت کامل اگر سکرت‌ها تنظیم نشده باشند
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  try {
    const url = "https://apkha.ir/fa/guides/apps/" + encodeURIComponent(pkg);
    const text = "📝 مقالهٔ جدید در APKHA\n\n" + (faTitle || "راهنمای اپ") + "\n\n" + url;
    const r = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: false })
    });
    try { await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'tg', ?2, ?3)").bind(Date.now(), r.ok ? "ok" : "fail", pkg + " HTTP " + r.status).run(); } catch {}
  } catch (e) {
    try { await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'tg', 'fail', ?2)").bind(Date.now(), String((e && e.message) || e).slice(0, 100)).run(); } catch {}
  }
}
async function backfillShots(env, ctx, limit) {
  // درس ۱۹۶: اسکرین‌شات فقط برای اپ‌های مقاله‌دار پر می‌شد — این بک‌فیل اختصاصی
  // در کرون مستقل (دقیقهٔ ۲۰، بودجهٔ جدا) همهٔ اپ‌ها را در چند چرخه پر می‌کند
  if (!env.DB) return;
  try {
    const r = await env.DB.prepare("SELECT pkg, icon FROM apps WHERE (shots IS NULL OR shots = '[]' OR shots = '') AND size IS NOT NULL AND name IS NOT NULL ORDER BY updated_at DESC LIMIT ?1").bind(limit).all();
    const rows = r.results || [];
    let got = 0;
    for (const row of rows) {
      try {
        const shots = await fetchShotsFromPlay(env, row.pkg, row.icon);
        if (shots && shots.length) got++;
      } catch {}
    }
    try { await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'shots-bf', 'ok', ?2)").bind(Date.now(), got + "/" + rows.length).run(); } catch {}
  } catch (e) {
    try { await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'shots-bf', 'fail', ?2)").bind(Date.now(), String((e && e.message) || e).slice(0, 120)).run(); } catch {}
  }
}
async function backfillNativeNames(env, ctx) {
  if (!env.DB || !env.GROQ_API_KEY) return;
  try {
    const r = await env.DB.prepare("SELECT pkg, name FROM apps WHERE name_fa IS NULL OR name_fa = name LIMIT 40").all();
    const rows = (r.results || []).filter(x => x.name && x.name.length < 40);
    if (!rows.length) return;
    const list = rows.map(x => x.pkg + " = " + x.name).join("; ");
    const prompt = "For each Android app below, give the name as it is ACTUALLY written in Persian (Farsi) and in Arabic.\n" +
      "STRICT SPELLING RULES:\n" +
      "1. For Farsi, the reference source is farsroid.com - copy the exact spelling used there (e.g. Kingshot = \u06a9\u06cc\u0646\u06af\u200c\u0634\u0627\u062a with half-space). For Arabic, use the spelling of major Arabic tech sites (like Tech-wd).\n" +
      "2. Known correct examples (copy these patterns exactly): WhatsApp = واتساپ (fa) / واتساب (ar); Instagram = اینستاگرام / إنستغرام; Telegram = تلگرام / تلغرام; YouTube = یوتیوب / يوتيوب; YouCut = یوکات (fa) — NEVER یوت‌کات; Spotify = اسپاتیفای / سبوتيفاي; Canva = کانوا / كانفار.\n" +
      "3. Do NOT guess or invent spellings. If you are not confident the native spelling is the well-known correct one, return the Latin name UNCHANGED for that field (Latin is always acceptable).\n" +
      "4. Never split, shorten or paraphrase the name.\n" +
      "Apps: " + list + "\n" +
      'Return ONLY JSON: {"apps":[{"pkg":"...","fa":"...","ar":"..."}]}';
    const rr = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "authorization": "Bearer " + env.GROQ_API_KEY, "content-type": "application/json" },
      body: JSON.stringify({ model: GROQ_MODEL, temperature: 0.2, max_tokens: 2048, response_format: { type: "json_object" }, messages: [{ role: "user", content: prompt }] })
    });
    if (!rr.ok) { const eb = await rr.text().catch(() => ""); throw new Error("groq HTTP " + rr.status + " " + String(eb).slice(0, 140)); }
    const jj = await rr.json();
    const txt = (jj.choices?.[0]?.message?.content || "").replace(/```json|```/g, "").trim();
    const o = JSON.parse(txt.match(/\{[\s\S]*\}/)[0]);
    let done = 0;
    for (const a of (o.apps || [])) {
      if (!a.pkg || typeof a.fa !== "string" || typeof a.ar !== "string") continue;
      await env.DB.prepare("UPDATE apps SET name_fa = ?1, name_ar = ?2 WHERE pkg = ?3")
        .bind(a.fa.slice(0, 60), a.ar.slice(0, 60), a.pkg).run();
      done++;
    }
    await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'natives', 'ok', ?2)").bind(Date.now(), done + "/" + rows.length).run();
  } catch (e) {
    try { await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'natives', 'fail', ?2)").bind(Date.now(), String((e && e.message) || e).slice(0, 120)).run(); } catch {}
  }
}
async function backfillVersions(env, ctx, limit) {
  if (!env.DB) return;
  try {
    const r = await env.DB.prepare("SELECT pkg FROM apps WHERE version IS NULL OR size IS NULL ORDER BY updated_at DESC LIMIT ?1").bind(limit || 8).all();
    for (const row of r.results || []) {
      try {
        const info = await getPureCached(env, ctx, row.pkg);
        await upsertApp(env, { ...info, pkg: row.pkg }); // COALESCE fills only the NULL fields
      } catch {}
    }
  } catch {}
}
async function retryFetchQueue(env, ctx) {
  if (!env.DB) return;
  try {
    const r = await env.DB.prepare("SELECT pkg, tries FROM fetch_queue ORDER BY last_try ASC LIMIT 3").all();
    for (const row of r.results || []) {
      try {
        const info = await getPureCached(env, ctx, row.pkg);
        await upsertApp(env, { ...info, pkg: row.pkg });
        await env.DB.prepare("DELETE FROM fetch_queue WHERE pkg = ?1").bind(row.pkg).run();
      } catch {
        const tries = (row.tries || 0) + 1;
        if (tries > 168) { // a week of hourly retries, then give up
          await env.DB.prepare("DELETE FROM fetch_queue WHERE pkg = ?1").bind(row.pkg).run();
        } else {
          await env.DB.prepare("UPDATE fetch_queue SET tries = ?1, last_try = ?2 WHERE pkg = ?3")
            .bind(tries, Date.now(), row.pkg).run();
        }
      }
    }
  } catch {}
}

/** hook into resolve: remember every successfully resolved app */
async function rememberApp(env, ctx, result) {
  try {
    if (result.ok && env.DB) {
      await upsertApp(env, { pkg: result.pkg, name: result.name, version: result.version,
        icon: result.icon, size: result.size, type: result.type });
    }
  } catch {}
}

function esc(s) { return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
function fmtBytes(n) {
  if (!n) return "";
  const u = ["B", "KB", "MB", "GB"]; let i = 0; let x = n;
  while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; }
  return x.toFixed(x >= 10 || i === 0 ? 0 : 1) + " " + u[i];
}

async function handleFaAppPage(pkg, env, ctx) {
  if (!env.DB) return new Response("Not found", { status: 404 });
  await ensureSchema(env);
  let info = null;
  const r = await env.DB.prepare("SELECT * FROM apps WHERE pkg = ?1").bind(pkg).first();
  if (r && r.name) {
    info = { pkg, name: r.name, name_fa: r.name_fa, name_ar: r.name_ar, version: r.version, icon: r.icon, size: r.size, type: r.type, cat: r.cat, desc: r.desc, shots: r.shots, full: r.full, story: r.story, dev: r.dev, updated_at: r.updated_at };
    ctx.waitUntil((async () => {
      try {
        if (!r.full || !r.dev) { const play = await probePlayCached(env, ctx, pkg); if (play && (play.full || play.cat)) await env.DB.prepare("UPDATE apps SET full = COALESCE(?1, full), cat = COALESCE(?2, cat), desc = COALESCE(?3, desc), shots = COALESCE(?4, shots), dev = COALESCE(?5, dev) WHERE pkg = ?6").bind(play.full || null, play.cat || null, play.desc || null, play.shots || null, play.dev || null, pkg).run(); }
        const live = await getPureCached(env, ctx, pkg); await upsertApp(env, { pkg, ...live });
      } catch {}
    })());
  } else {
    try {
      const live = await getPureCached(env, ctx, pkg);
      await upsertApp(env, { pkg, ...live });
      info = { pkg, ...live };
    } catch { return new Response("Not found", { status: 404 }); }
  }
  const hasFile = !!(info.size || info.type);
  const rel = await relatedHTML(env, info, "fa");
  const size = fmtBytes(info.size);
  const type = (info.type || "apk").toUpperCase();
  const name = esc(info.name || pkg); // بازگردانی: قالب از ${name} استفاده می‌کند
  const faFix = (x) => x ? String(x).replace(/\u0648\u0627\u062a\u0633\u0627\u0628/g, "\u0648\u0627\u062a\u0633\u0627\u067e") : x; // این تابع فقط در هندلر فارسی صدا می‌شود
  const natDup = (natRaw, appName) => { const n = (natRaw || "").trim(); const a = (appName || "").trim(); return n && a && n.toLowerCase() !== a.toLowerCase() ? n : null; };
  const nat = info.name_fa ? esc(faFix(natDup(info.name_fa, info.name || pkg))) : null;
  const dn = nat ? nat + " " + esc(info.name || pkg) : esc(info.name || pkg); // نام بومی + لاتین — کلیدواژه دوگانه
  const ver = esc(info.version || "");
  const html = `<!doctype html><html lang="fa" dir="rtl"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="google-site-verification" content="GMt5evlWC0AlxEvWu6giddltqH9qjeiEOxLu9ebq3XY">
<title>دانلود ${dn} ${ver} APK اندروید با لینک مستقیم — نصب جدیدترین آپدیت | apkha.ir</title>
<meta name="description" content="دانلود مستقیم ${name} ${ver} APK (${type}${size ? "، " + esc(size) : ""}) برای اندروید بدون فیلترشکن از apkha.ir — آخرین نسخه، همیشه به‌روز.">
<meta property="og:type" content="website">
<meta property="og:site_name" content="APKHA">
<meta property="og:title" content="دانلود ${name} ${ver} برای اندروید — apkha.ir">
<meta property="og:description" content="دانلود مستقیم ${name} بدون فیلترشکن از apkha.ir">
<meta property="og:image" content="${esc(info.icon || "https://apkha.ir/assets/og.png")}">
<meta name="twitter:card" content="summary">
<link rel="canonical" href="https://apkha.ir/fa/apk/${esc(pkg)}">
<link rel="alternate" hreflang="en" href="https://apkha.ir/apk/${esc(pkg)}">
<link rel="alternate" hreflang="fa" href="https://apkha.ir/fa/apk/${esc(pkg)}">
<link rel="alternate" hreflang="ar" href="https://apkha.ir/ar/apk/${esc(pkg)}">
<link rel="alternate" hreflang="x-default" href="https://apkha.ir/apk/${esc(pkg)}">
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0f172a">
<link rel="stylesheet" href="/assets/style.css">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"SoftwareApplication","name":"${name}","operatingSystem":"Android","applicationCategory":"MobileApplication","softwareVersion":"${ver}","fileSize":"${esc(size || "")}","offers":{"@type":"Offer","price":"0","priceCurrency":"USD"}}</script>
</head><body><main class="container" dir="rtl">
<div class="sticky-top" style="display:flex;justify-content:space-between;align-items:center"><a href="/fa/" style="text-decoration:none;color:inherit">← APKHA</a>${menuHTML("fa")}</div>
<div class="app" style="margin-top:16px">
  ${info.icon ? `<img src="${esc(info.icon)}" alt="${name}" referrerpolicy="no-referrer" style="width:84px;height:84px;border-radius:16px" onerror="this.remove()">` : '<div class="ph"></div>'}
${breadcrumbHTML(info, "fa")}
  <div><h1 style="font-size:20px;margin:0">دانلود ${dn} برای اندروید با لینک مستقیم</h1>
  <p class="meta" style="margin:6px 0 0">${esc(pkg)} · <span class="tag">${type}</span>${info.version ? " · نسخه " + ver : ""}${size ? " · " + esc(size) : ""}</p></div>
</div>
${hasFile ? `<p style="margin:16px 0"><a class="dl-btn" href="/api/pdl?p=${esc(pkg)}">⬇ دانلود مستقیم</a></p>` : `<p class="warn">⏳ این اپلیکیشن در حال آماده‌سازی است — موتور دانلود ما در حال دریافت فایل است. معمولاً طی چند ساعت آماده می‌شود؛ بعداً دوباره سر بزنید.</p>`}
${renderInfoBox(info, "fa")}${renderRich(info, "fa")}${guideHTML(info, "fa")}${rel}
${await footerHTML(env, "fa")}<p class="meta">رایگان · فایل رسمی · تحویل مستقیم از apkha.ir — بدون فیلترشکن</p>
<script src="/assets/app.js?v=120" defer></script></main></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8",
    "cache-control": "public, max-age=600" } });
}

const CAT_LABELS = { GAME: "Games", SOCIAL: "Social", COMMUNICATION: "Communication", FINANCE: "Finance", TOOLS: "Tools", VIDEO_PLAYERS: "Video Players", MUSIC_AND_AUDIO: "Music & Audio", PHOTOGRAPHY: "Photography", SHOPPING: "Shopping", EDUCATION: "Education", PRODUCTIVITY: "Productivity", LIFESTYLE: "Lifestyle", HEALTH_AND_FITNESS: "Health & Fitness", NEWS_AND_MAGAZINES: "News", ENTERTAINMENT: "Entertainment", TRAVEL_AND_LOCAL: "Travel", MAPS_AND_NAVIGATION: "Maps", FOOD_AND_DRINK: "Food", BUSINESS: "Business", DATING: "Dating", SPORTS: "Sports", WEATHER: "Weather", PERSONALIZATION: "Personalization", HOUSE_AND_HOME: "Home", LIBRARIES_AND_DEMO: "Libraries", AUTO_AND_VEHICLES: "Auto", BEAUTY: "Beauty", BOOKS_AND_REFERENCE: "Books", EVENTS: "Events", FAMILY: "Family", ART_AND_DESIGN: "Art & Design", ANDROID_WEAR: "Wear", MEDICAL: "Medical", PARENTING: "Parenting" };

function catTitle(cat) { return CAT_LABELS[cat] || cat.replace(/_/g, " ").toLowerCase().replace(/^./, c => c.toUpperCase()); }

function catLangTitle(cat, lang) {
  if (lang === "fa") return CAT_I18N[cat] ? CAT_I18N[cat][0] : catTitle(cat);
  if (lang === "ar") return CAT_I18N[cat] ? CAT_I18N[cat][1] : catTitle(cat);
  return catTitle(cat);
}

async function handleCategories(env, ctx, lang) {
  lang = lang || "en";
  const home = lang === "en" ? "/" : "/" + lang + "/";
  const pre = lang === "en" ? "/apps" : "/" + lang + "/apps";
  const L = {
    en: { title: "App Categories", back: "← APKHA", empty: "Categories are being built — come back soon.", apps: "apps", desc: "Browse APKHA apps by category: games, social, communication, finance, tools and more — direct downloads, no VPN.", dir: "ltr" },
    fa: { title: "دسته‌بندی برنامه‌ها", back: "← صفحه اصلی", empty: "دسته‌ها در حال ساخته‌شدن هستند — به‌زودی برگردید.", apps: "اپ", desc: "مرور اپلیکیشن‌های APKHA بر اساس دسته: بازی، شبکه‌های اجتماعی، ارتباطات، مالی، ابزار و بیشتر — دانلود مستقیم بدون فیلترشکن.", dir: "rtl" },
    ar: { title: "تصنيفات التطبيقات", back: "← الصفحة الرئيسية", empty: "التصنيفات قيد الإنشاء — عُد قريباً.", apps: "تطبيق", desc: "تصفح تطبيقات APKHA حسب التصنيف: ألعاب، تواصل، مالية، أدوات وأكثر — تحميل مباشر دون VPN.", dir: "rtl" },
  }[lang];
  let cats = [];
  if (env.DB) {
    try {
      await ensureSchema(env);
      const r = await env.DB.prepare("SELECT cat, COUNT(*) AS n FROM apps WHERE cat IS NOT NULL GROUP BY cat ORDER BY n DESC").all();
      cats = r.results || [];
    } catch {}
  }
  const items = cats.map(c => `<a class="card" href="${pre}/${esc(c.cat)}" style="display:block;padding:14px 16px;margin:8px 0">
    <b>${esc(catLangTitle(c.cat, lang))}</b> <span class="meta">· ${c.n} ${L.apps}</span></a>`).join("") || `<p class="meta">${L.empty}</p>`;
  const html = `<!doctype html><html lang="${lang}" dir="${L.dir}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${L.title} — APKHA</title>
<meta name="description" content="${L.desc}">
<link rel="canonical" href="https://apkha.ir${pre}">
${lang === "en" ? '<link rel="alternate" hreflang="en" href="https://apkha.ir/apps">\n<link rel="alternate" hreflang="fa" href="https://apkha.ir/fa/apps">\n<link rel="alternate" hreflang="ar" href="https://apkha.ir/ar/apps">\n<link rel="alternate" hreflang="x-default" href="https://apkha.ir/apps">' : ""}
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0f172a">
<link rel="stylesheet" href="/assets/style.css">
</head><body><main class="container">
<a href="${home}" style="text-decoration:none;color:inherit">${L.back}</a>
<h1>${L.title}</h1>
${items}
</main></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=600" } });
}

async function handleCategory(cat, env, ctx, lang) {
  lang = lang || "en";
  const home = lang === "en" ? "/" : "/" + lang + "/";
  const pre = lang === "en" ? "/apps" : "/" + lang + "/apps";
  const L = {
    en: { best: (t) => "Best " + t + " Apps", back: "← Categories", meta: "Free · Direct downloads · No VPN needed", dir: "ltr" },
    fa: { best: (t) => "بهترین اپ‌های " + t + " برای اندروید", back: "← دسته‌ها", meta: "رایگان · دانلود مستقیم · بدون فیلترشکن", dir: "rtl" },
    ar: { best: (t) => "أفضل تطبيقات " + t + " للأندرويد", back: "← التصنيفات", meta: "مجاني · تحميل مباشر · بدون VPN", dir: "rtl" },
  }[lang];
  if (!env.DB) return new Response("Not found", { status: 404 });
  await ensureSchema(env);
  // دستهٔ «GAME» = دستهٔ کل بازی‌ها (دسته‌های واقعی GAME_* هستند — درس ۲۰۷/۲۲۲)
  const isGameAll = cat === "GAME";
  const r = isGameAll
    ? await env.DB.prepare("SELECT pkg, name, version, icon, size, type FROM apps WHERE cat LIKE 'GAME%' ORDER BY updated_at DESC LIMIT 60").all()
    : await env.DB.prepare("SELECT pkg, name, version, icon, size, type FROM apps WHERE cat = ?1 ORDER BY updated_at DESC LIMIT 60").bind(cat).all();
  const rows = r.results || [];
  if (!rows.length) return new Response("Not found", { status: 404 });
  const title = catLangTitle(cat, lang);
  const apkB = lang === "en" ? "/apk/" : "/" + lang + "/apk/";
  const cards = rows.map(a => `<a class="card" href="${apkB}${esc(a.pkg)}" style="display:flex;align-items:center;gap:12px;padding:12px 14px;margin:8px 0">
    ${a.icon ? `<img src="${esc(a.icon)}" alt="${esc(a.name || a.pkg)}" referrerpolicy="no-referrer" style="width:48px;height:48px;border-radius:10px" onerror="this.remove()">` : '<div class="ph" style="width:48px;height:48px"></div>'}
    <div><b>${esc(a.name || a.pkg)}</b><div class="meta">${esc(a.pkg)}${a.version ? " · v" + esc(a.version) : ""}</div></div></a>`).join("");
  const can = "https://apkha.ir" + pre + "/" + esc(cat);
  const hreflang = lang === "en" ? '<link rel="alternate" hreflang="en" href="https://apkha.ir/apps/' + esc(cat) + '">\n<link rel="alternate" hreflang="fa" href="https://apkha.ir/fa/apps/' + esc(cat) + '">\n<link rel="alternate" hreflang="ar" href="https://apkha.ir/ar/apps/' + esc(cat) + '">\n<link rel="alternate" hreflang="x-default" href="https://apkha.ir/apps/' + esc(cat) + '">' : "";
  const html = `<!doctype html><html lang="${lang}" dir="${L.dir}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${L.best(title)} — Free APK Downloads | apkha.ir</title>
<meta name="description" content="${L.best(title)} — apkha.ir">
<link rel="canonical" href="${can}">
${hreflang}
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0f172a">
<link rel="stylesheet" href="/assets/style.css">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"ItemList","name":"${L.best(title)}","itemListElement":[${rows.map((a, i) => `{"@type":"ListItem","position":${i + 1},"name":"${esc(a.name || a.pkg)}","url":"https://apkha.ir${apkB}${esc(a.pkg)}"}`).join(",")}]}</script>
</head><body><main class="container">
<a href="${pre}" style="text-decoration:none;color:inherit">${L.back}</a>
<h1>${L.best(title)}</h1>
<p class="meta">${L.meta}</p>
${cards}
</main></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=600" } });
}

async function handleArAppPage(pkg, env, ctx) {
  if (!env.DB) return new Response("Not found", { status: 404 });
  await ensureSchema(env);
  let info = null;
  const r = await env.DB.prepare("SELECT * FROM apps WHERE pkg = ?1").bind(pkg).first();
  if (r && r.name) {
    info = { pkg, name: r.name, name_fa: r.name_fa, name_ar: r.name_ar, version: r.version, icon: r.icon, size: r.size, type: r.type, cat: r.cat, desc: r.desc, shots: r.shots, full: r.full, story: r.story, dev: r.dev, updated_at: r.updated_at };
    ctx.waitUntil((async () => {
      try {
        if (!r.full || !r.dev) { const play = await probePlayCached(env, ctx, pkg); if (play && (play.full || play.cat)) await env.DB.prepare("UPDATE apps SET full = COALESCE(?1, full), cat = COALESCE(?2, cat), desc = COALESCE(?3, desc), shots = COALESCE(?4, shots), dev = COALESCE(?5, dev) WHERE pkg = ?6").bind(play.full || null, play.cat || null, play.desc || null, play.shots || null, play.dev || null, pkg).run(); }
        const live = await getPureCached(env, ctx, pkg); await upsertApp(env, { pkg, ...live });
      } catch {}
    })());
  } else {
    try {
      const live = await getPureCached(env, ctx, pkg);
      await upsertApp(env, { pkg, ...live });
      info = { pkg, ...live };
    } catch { return new Response("Not found", { status: 404 }); }
  }
  const hasFile = !!(info.size || info.type);
  const rel = await relatedHTML(env, info, "ar");
  const size = fmtBytes(info.size);
  const type = (info.type || "apk").toUpperCase();
  const name = esc(info.name || pkg); // بازگردانی: قالب از ${name} استفاده می‌کند
  const nat = info.name_ar ? esc(natDup(info.name_ar, info.name || pkg)) : null;
  const dn = nat ? nat + " " + esc(info.name || pkg) : esc(info.name || pkg);
  const ver = esc(info.version || "");
  const html = `<!doctype html><html lang="ar" dir="rtl"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>تحميل ${dn} ${ver} APK للأندرويد برابط مباشر — أحدث تحديث | apkha.ir</title>
<meta property="og:title" content="تحميل ${dn} ${ver} APK للأندرويد — apkha.ir">
<meta property="og:image" content="${esc(info.icon || "https://apkha.ir/assets/og.png")}">
<meta name="twitter:card" content="summary">
<meta name="description" content="تحميل مباشر ${name} ${ver} APK (${type}${size ? " — " + esc(size) : ""}) للأندرويد من apkha.ir بدون VPN — أحدث إصدار، محدَّث دائماً.">
<link rel="canonical" href="https://apkha.ir/ar/apk/${esc(pkg)}">
<link rel="alternate" hreflang="en" href="https://apkha.ir/apk/${esc(pkg)}">
<link rel="alternate" hreflang="fa" href="https://apkha.ir/fa/apk/${esc(pkg)}">
<link rel="alternate" hreflang="ar" href="https://apkha.ir/ar/apk/${esc(pkg)}">
<link rel="alternate" hreflang="x-default" href="https://apkha.ir/apk/${esc(pkg)}">
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0f172a">
<link rel="stylesheet" href="/assets/style.css">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"SoftwareApplication","name":"${name}","operatingSystem":"Android","applicationCategory":"MobileApplication","softwareVersion":"${ver}","fileSize":"${esc(size || "")}","offers":{"@type":"Offer","price":"0","priceCurrency":"USD"}}</script>
</head><body><main class="container" dir="rtl">
<div class="sticky-top" style="display:flex;justify-content:space-between;align-items:center"><a href="/ar/" style="text-decoration:none;color:inherit">← APKHA</a>${menuHTML("ar")}</div>
<div class="app" style="margin-top:16px">
  ${info.icon ? `<img src="${esc(info.icon)}" alt="${name}" referrerpolicy="no-referrer" style="width:84px;height:84px;border-radius:16px" onerror="this.remove()">` : '<div class="ph"></div>'}
${breadcrumbHTML(info, "ar")}
  <div><h1 style="font-size:20px;margin:0">تحميل ${name} للأندرويد برابط مباشر</h1>
  <p class="meta" style="margin:6px 0 0">${esc(pkg)} · <span class="tag">${type}</span>${info.version ? " · إصدار " + ver : ""}${size ? " · " + esc(size) : ""}</p></div>
</div>
${hasFile ? `<p style="margin:16px 0"><a class="dl-btn" href="/api/pdl?p=${esc(pkg)}">⬇ تحميل مباشر</a></p>` : `<p class="warn">⏳ هذا التطبيق قيد التحضير — محرك التحميل يعمل على جلب الملف. يكون جاهزاً خلال ساعات عادةً؛ عُد لاحقاً.</p>`}
${renderInfoBox(info, "ar")}${renderRich(info, "ar")}${guideHTML(info, "ar")}${rel}
<p class="meta">مجاناً · ملف رسمي · التحميل مباشر من apkha.ir — دون VPN</p>
${await footerHTML(env, "ar")}<p class="meta" style="margin-top:20px"><a href="/ar/faq.html">الأسئلة الشائعة</a> · <a href="/ar/dmca.html">DMCA</a> · <a href="/ar/privacy.html">الخصوصية</a></p>
<script src="/assets/app.js?v=120" defer></script></main></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8",
    "cache-control": "public, max-age=600" } });
}


async function handleImageSitemap(env) {
  // sitemap تصویری: اسکرین‌شات‌های واقعی هر صفحهٔ اپ (پروتکل image در sitemap)
  // سهمیه: ۱ کوئری D1 + کش ۶ ساعت — گوگل هرگز به هر عکس نمی‌رسد، فقط از اینجا می‌شناسد
  const base = "https://apkha.ir";
  let rows = [];
  if (env.DB) {
    try { await ensureSchema(env);
      const r = await env.DB.prepare("SELECT pkg, shots FROM apps WHERE shots IS NOT NULL AND shots != '[]' AND size IS NOT NULL ORDER BY updated_at DESC LIMIT 500").all();
      rows = r.results || [];
    } catch {}
  }
  const items = [];
  for (const row of rows) {
    let shots = [];
    try { shots = JSON.parse(row.shots || "[]").filter(u => typeof u === "string" && u.indexOf("http") === 0).slice(0, 6); } catch {}
    if (!shots.length) continue;
    const imgs = shots.map(u => `<image:image><image:loc>${esc(u)}</image:loc></image:image>`).join("");
    items.push(`<url><loc>${base}/apk/${esc(row.pkg)}</loc>${imgs}</url>`);
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">${items.join("")}</urlset>`;
  return new Response(xml, { headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=21600" } });
}

async function handleSitemap(env) {
  const base = "https://apkha.ir";
  const statics = [
    ["/", "1.0", "daily"],
    ["/fa/", "0.9", "daily"],
    ["/ar/", "0.9", "daily"],
    // فقط آدرس‌های نهایی 200 (بدون ریدایرکت) — بدون تکرار — هر سه زبان
    ["/faq", "0.6", "monthly"],
    ["/faq-en", "0.6", "monthly"],
    ["/ar/faq.html", "0.6", "monthly"],
    ["/fa/privacy", "0.3", "monthly"],
    ["/fa/dmca", "0.3", "monthly"],
    ["/ar/privacy", "0.3", "monthly"],
    ["/ar/dmca", "0.3", "monthly"],
    ["/privacy", "0.3", "monthly"],
    ["/dmca", "0.3", "monthly"],
    ["/contact", "0.3", "monthly"],
    ["/fa/contact", "0.3", "monthly"],
    ["/ar/contact", "0.3", "monthly"],
    ["/about", "0.3", "monthly"],
    ["/fa/about", "0.3", "monthly"],
    ["/ar/about", "0.3", "monthly"],
    ["/guides/fa", "0.8", "weekly"],
    ["/guides/en", "0.8", "weekly"],
    ["/guides/ar", "0.8", "weekly"],
    ["/guides/download-apk-without-vpn", "0.7", "weekly"],
    ["/guides/download-apk-without-vpn-en", "0.7", "weekly"],
    ["/guides/download-apk-without-vpn-ar", "0.7", "weekly"],
    ["/guides/xapk-fa", "0.7", "weekly"],
    ["/guides/xapk-en", "0.7", "weekly"],
    ["/guides/xapk-ar", "0.7", "weekly"],
  ];
  let rows = [];
  if (env.DB) {
    try {
      await ensureSchema(env);
      const r = await env.DB.prepare("SELECT pkg, updated_at FROM apps WHERE size IS NOT NULL ORDER BY updated_at DESC LIMIT 500").all();
      rows = r.results || [];
    } catch {}
  }
  const url = (loc, changefreq, priority, altFa) => {
    const alt = altFa ? `<xhtml:link rel="alternate" hreflang="en" href="${base}${loc}"/><xhtml:link rel="alternate" hreflang="fa" href="${base}/fa${loc}"/><xhtml:link rel="alternate" hreflang="ar" href="${base}/ar${loc}"/><xhtml:link rel="alternate" hreflang="x-default" href="${base}${loc}"/>` : "";
    return `<url><loc>${base}${loc}</loc>${alt}<changefreq>${changefreq}</changefreq><priority>${priority}</priority></url>`;
  };
  let catRows = [];
  if (env.DB) {
    try {
      const cr = await env.DB.prepare("SELECT DISTINCT cat FROM apps WHERE cat IS NOT NULL").all();
      catRows = (cr.results || []).map(x => "/apps/" + x.cat);
    } catch {}
  }
  let artRows = [];
  if (env.DB) {
    try {
      const ar = await env.DB.prepare("SELECT pkg FROM articles ORDER BY created_at DESC LIMIT 200").all();
      artRows = (ar.results || []).map(x => "/guides/apps/" + x.pkg);
    } catch {}
  }
  const items = statics.map(([l, p, c]) => url(l, c, p, l === "/" || l === "/fa/")).concat(
    catRows.map(l => url(l, "weekly", "0.7", false))).concat(
    rows.map(row => url("/apk/" + row.pkg, "weekly", "0.8", true))
  ).concat(
    artRows.map(l => url(l, "weekly", "0.6", true))
  );
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${items.join("\n")}
</urlset>`;
  return new Response(xml, { headers: { "content-type": "application/xml; charset=utf-8",
    "cache-control": "public, max-age=3600" } });
}

/** rich app content (desc + screenshots) — hotlinked from Google CDN, zero bandwidth for us */
async function probePlayCached(env, ctx, pkg) {
  const cache = cache_();
  const key = new Request(`https://cache.local/probe/${pkg}`);
  const hit = await cache.match(key);
  if (hit) return await hit.json();
  const out = await probePlay(pkg);
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(out || {}), {
    headers: { "content-type": "application/json", "cache-control": "max-age=3600" } })));
  return out || {};
}

function appSeed(s) { let h = 0; for (let k = 0; k < s.length; k++) h = (h * 31 + s.charCodeAt(k)) >>> 0; return h; }

const ROLE_FA = { GAME: "بازی", COMMUNICATION: "پیام‌رسان", SOCIAL: "شبکه اجتماعی", FINANCE: "اپلیکیشن مالی", VIDEO_PLAYERS: "برنامه پخش ویدیو", MUSIC_AND_AUDIO: "برنامه موسیقی", PHOTOGRAPHY: "برنامه عکاسی و ویرایش تصویر", PRODUCTIVITY: "ابزار بهره‌وری", TOOLS: "ابزار کاربردی", EDUCATION: "اپلیکیشن آموزشی", SHOPPING: "اپلیکیشن خرید", NEWS_AND_MAGAZINES: "برنامه خبری", ENTERTAINMENT: "برنامه سرگرمی", HEALTH_AND_FITNESS: "اپلیکیشن سلامت", TRAVEL_AND_LOCAL: "برنامه سفر", MAPS_AND_NAVIGATION: "برنامه نقشه", LIFESTYLE: "اپلیکیشن سبک زندگی", BUSINESS: "اپلیکیشن کاری", SPORTS: "برنامه ورزشی", DATING: "اپلیکیشن آشنایی", WEATHER: "برنامه آب‌وهوا", PERSONALIZATION: "ابزار شخصی‌سازی", BOOKS_AND_REFERENCE: "اپلیکیشن کتاب", FOOD_AND_DRINK: "برنامه غذایی", ART_AND_DESIGN: "اپلیکیشن هنر و طراحی", AUTO_AND_VEHICLES: "برنامه خودرو", BEAUTY: "اپلیکیشن زیبایی", PARENTING: "اپلیکیشن والدگری", MEDICAL: "اپلیکیشن پزشکی", HOUSE_AND_HOME: "برنامه خانه", WEAR: "برنامه ساعت هوشمند" };
const ROLE_AR = { GAME: "لعبة", COMMUNICATION: "تطبيق مراسلة", SOCIAL: "شبكة اجتماعية", FINANCE: "تطبيق مالي", VIDEO_PLAYERS: "تطبيق مشاهدة الفيديو", MUSIC_AND_AUDIO: "تطبيق موسيقى", PHOTOGRAPHY: "تطبيق تصوير وتحرير الصور", PRODUCTIVITY: "أداة إنتاجية", TOOLS: "أداة عملية", EDUCATION: "تطبيق تعليمي", SHOPPING: "تطبيق تسوق", NEWS_AND_MAGAZINES: "تطبيق أخبار", ENTERTAINMENT: "تطبيق ترفيه", HEALTH_AND_FITNESS: "تطبيق صحة", TRAVEL_AND_LOCAL: "تطبيق سفر", MAPS_AND_NAVIGATION: "تطبيق خرائط", LIFESTYLE: "تطبيق نمط حياة", BUSINESS: "تطبيق عمل", SPORTS: "تطبيق رياضة", DATING: "تطبيق مواعدة", WEATHER: "تطبيق طقس", PERSONALIZATION: "أداة تخصيص", BOOKS_AND_REFERENCE: "تطبيق كتب", FOOD_AND_DRINK: "تطبيق طعام", ART_AND_DESIGN: "تطبيق فن وتصميم", AUTO_AND_VEHICLES: "تطبيق سيارات", BEAUTY: "تطبيق جمال", PARENTING: "تطبيق أبوة", MEDICAL: "تطبيق طبي", HOUSE_AND_HOME: "تطبيق منزل", WEAR: "تطبيق ساعة ذكية" };
const ROLE_EN = { GAME: "game", COMMUNICATION: "messaging app", SOCIAL: "social network app", FINANCE: "finance app", VIDEO_PLAYERS: "video player app", MUSIC_AND_AUDIO: "music app", PHOTOGRAPHY: "photo & camera app", PRODUCTIVITY: "productivity tool", TOOLS: "utility app", EDUCATION: "education app", SHOPPING: "shopping app", NEWS_AND_MAGAZINES: "news app", ENTERTAINMENT: "entertainment app", HEALTH_AND_FITNESS: "health app", TRAVEL_AND_LOCAL: "travel app", MAPS_AND_NAVIGATION: "maps app", LIFESTYLE: "lifestyle app", BUSINESS: "business app", SPORTS: "sports app", DATING: "dating app", WEATHER: "weather app", PERSONALIZATION: "customization tool", BOOKS_AND_REFERENCE: "books app", FOOD_AND_DRINK: "food app", ART_AND_DESIGN: "art & design app", AUTO_AND_VEHICLES: "automotive app", BEAUTY: "beauty app", PARENTING: "parenting app", MEDICAL: "medical app", HOUSE_AND_HOME: "home app", WEAR: "wearable app" };

function appStory(lang, info) {
  const name = info.name || info.pkg;
  const cat = info.cat || "";
  const role = (lang === "fa" ? ROLE_FA : lang === "ar" ? ROLE_AR : ROLE_EN)[cat];
  const seed = appSeed(info.pkg || name);
  const v = info.version ? ("v" + info.version) : (lang === "fa" ? "جدید" : lang === "ar" ? "الأحدث" : "latest");
  const mb = info.size ? Math.round(info.size / 1048576) : 0;
  const sizeTxt = mb ? (lang === "fa" ? mb + " مگابایت" : lang === "ar" ? mb + " ميجابايت" : mb + " MB") : "";
  const isGame = cat === "GAME";
  const fileTxt = info.type === "xapk" ? (lang === "fa" ? "بسته XAPK" : lang === "ar" ? "حزمة XAPK" : "XAPK package")
    : (lang === "fa" ? "فایل APK" : lang === "ar" ? "ملف APK" : "APK file");
  const P = [];

  if (lang === "fa") {
    const openers = [
      `%s یک ${role || "اپلیکیشن اندروید"} است که برای کاربرانی که به دنبال یک ${isGame ? "تجربه بازی" : "ابزار کاربردی و روان"} روی دستگاه اندروید هستند طراحی شده است.`,
      `${role || "اپلیکیشن اندروید"} %s در گوگل پلی بسیار محبوب است و کاربران زیادی در سراسر جهان دارد.`,
      `اگر به دنبال ${isGame ? "یک بازی جذاب" : "یک اپلیکیشن مطمئن"} برای اندروید هستید، %s یکی از گزینه‌هایی است که ارزش امتحان دارد.`
    ];
    const details = [
      `${v === "جدید" ? "جدیدترین نسخه" : "نسخه " + v}${sizeTxt ? " با حجم حدود " + sizeTxt : ""} در APKHA آماده دانلود است؛ ${fileTxt} رسمی و سالم که مستقیماً و بدون نیاز به حساب گوگل یا فیلترشکن روی گوشی شما نصب می‌شود.`,
      `در این صفحه می‌توانید ${fileTxt} ${v === "جدید" ? "جدیدترین نسخه" : "نسخه " + v}${sizeTxt ? " با حجم " + sizeTxt : ""} دریافت کنید — بدون ثبت‌نام، بدون محدودیت جغرافیایی و با لینک مستقیم.`,
      `APKHA ${v === "جدید" ? "جدیدترین نسخه" : "نسخه " + v} این ${role || "اپلیکیشن"} را ${sizeTxt ? "با حجم " + sizeTxt : ""} فراهم کرده تا کاربران ایرانی بدون سپری‌شدن از تحریم فروشگاه گوگل، آن را مستقیم نصب کنند.`
    ];
    const tips = [
      `برای نصب کافی است فایل را دانلود کنید و اجازه «نصب از منابع ناشناس» را بدهید؛ داده‌ها و تنظیمات شما دست‌نخورده می‌مانند.`,
      `پیش از نصب، نسخه قبلی را می‌توانید نگه دارید — نصب روی نسخه قدیمی‌تر بدون حذف اطلاعات انجام می‌شود.`,
      `پس از دانلود، نصب کمتر از یک دقیقه طول می‌کشد و به‌روزرسانی‌های بعدی را هم می‌توانید از همین صفحه دریافت کنید.`
    ];
    P.push(openers[seed % 3].replace(/%s/g, name));
    P.push(details[Math.abs(seed >>> 3) % 3].replace(/%s/g, name));
    P.push(tips[(seed >>> 5) % 3]);
  } else if (lang === "ar") {
    const openers = [
      `%s هو ${role || "تطبيق أندرويد"} صُمم للمستخدمين الباحثين عن ${isGame ? "تجربة لعب ممتعة" : "أداة عملية وسلسة"} على أجهزة أندرويد.`,
      `يُعد ${role || "هذا التطبيق"} %s من الخيارات الشائعة بين مستخدمي أندرويد حول العالم.`,
      `إن كنت تبحث عن ${isGame ? "لعبة مشوقة" : "تطبيق موثوق"} لهاتفك، فإن %s خيار يستحق التجربة.`
    ];
    const details = [
      `${v === "الأحدث" ? "أحدث إصدار" : "الإصدار " + v}${sizeTxt ? " بحجم حوالي " + sizeTxt : ""} متوفر الآن على APKHA — ${fileTxt} رسمي وسليم يُثبّت مباشرة دون حساب جوجل أو VPN.`,
      `من هذه الصفحة يمكنك تنزيل ${fileTxt} ${v === "الأحدث" ? "لأحدث إصدار" : "للإصدار " + v}${sizeTxt ? " بحجم " + sizeTxt : ""} — بدون تسجيل وبدون قيود جغرافية وبرابط مباشر.`,
      `يوفر APKHA ${v === "الأحدث" ? "أحدث إصدار" : "الإصدار " + v} من هذا التطبيق ${sizeTxt ? "بحجم " + sizeTxt : ""} ليتمكن المستخدمون من تثبيته مباشرة متجاوزين قيود متجر جوجل.`
    ];
    const tips = [
      `للتثبيت، نزّل الملف ثم فعّل خيار «التثبيت من مصادر غير معروفة»؛ بياناتك وإعداداتك تبقى كما هي.`,
      `يمكنك التثبيت فوق الإصدار القديم دون حذف بياناتك.`,
      `التثبيت يستغرق أقل من دقيقة بعد التنزيل، ويمكنك الحصول على التحديثات القادمة من الصفحة نفسها.`
    ];
    P.push(openers[seed % 3].replace(/%s/g, name));
    P.push(details[Math.abs(seed >>> 3) % 3].replace(/%s/g, name));
    P.push(tips[(seed >>> 5) % 3]);
  } else {
    const openers = [
      `%s is a ${role || "Android app"} designed for users looking for ${isGame ? "an engaging gaming experience" : "a smooth, reliable tool"} on their Android device.`,
      `${role ? "This " + role : "This Android app"}, %s, is among the popular Android apps worldwide.`,
      `If you are looking for ${isGame ? "a fun game" : "a dependable " + (role || "app")} for Android, %s is worth trying.`
    ];
    const details = [
      `${v === "latest" ? "The latest version" : "Version " + v}${sizeTxt ? " (" + sizeTxt + ")" : ""} is ready to download on APKHA — an official, intact ${fileTxt} that installs directly on your phone with no Google account and no VPN required.`,
      `On this page you can grab the ${fileTxt} ${v === "latest" ? "of the latest version" : "of version " + v}${sizeTxt ? " (" + sizeTxt + ")" : ""} — no sign-up, no regional restrictions, direct link.`,
      `APKHA provides ${v === "latest" ? "the latest version" : "version " + v} of this app${sizeTxt ? " (" + sizeTxt + ")" : ""} so users can install it directly, bypassing Google Play's regional restrictions.`
    ];
    const tips = [
      `To install, download the file and allow "install from unknown sources"; your data and settings stay untouched.`,
      `You can install it right over an older version without losing your data.`,
      `Installation takes less than a minute after download, and future updates are available on this same page.`
    ];
    P.push(openers[seed % 3].replace(/%s/g, name));
    P.push(details[Math.abs(seed >>> 3) % 3].replace(/%s/g, name));
    P.push(tips[(seed >>> 5) % 3]);
  }
  return P.filter(s => s && !/(undefined|null)/.test(s));
}

function summarize(text, lang) {
  if (!text) return null;
  let t = String(text).replace(/\s+/g, " ").trim();
  if (t.length <= 480) return t;
  const raw = String(text).split(/\n+|[.!?\u061F\u06D4](?=\s|$)/)
    .map(s => s.replace(/\s+/g, " ").trim()).filter(s => s.length > 25 && !/^https?:\/\//.test(s));
  const KW = ["feature","you can","your","supports","free","millions","more than","join","experience","play","download","world","game","design","build","discover","enjoy","create","easy","fast","unique","best","all-new","unlock","explore","challenge"];
  const scored = raw.map((s, i) => {
    const low = s.toLowerCase();
    let sc = 0;
    if (i < 2) sc += 12;
    if (s.length >= 40 && s.length <= 220) sc += 4;
    for (const k of KW) if (low.includes(k)) sc += 3;
    if (/\b(app|game|version)\b/.test(low)) sc += 2;
    return { s, sc, i };
  }).sort((a, b) => b.sc - a.sc || a.i - b.i);
  const picked = [];
  let len = 0;
  for (const it of scored) {
    if (picked.length >= 5 || len + it.s.length > 520) continue;
    picked.push(it.i); len += it.s.length;
  }
  picked.sort((a, b) => a - b);
  const out = picked.map(i => raw[i]).join(" ") || t.slice(0, 480);
  return out.trim() + "…";
}

/* ===== Groq AI trilingual stories (file 127) =====
   Free tier: 100 req/day → hard cap 48 (48%); 2 apps/hour in even cron hours.
   One request produces all three languages. Missing key/429/parse fail → silent
   fallback to the template engine (site never depends on AI). */
const GROQ_DAILY_CAP = 48;
const GROQ_MODEL = "openai/gpt-oss-120b";


// ===== 138: مقاله روزانه سه‌زبانه (۱ درخواست Groq در روز؛ ساعت ۵ UTC) =====

// ===== 140: منوی همبرگری (بدون JS — سئو تمیز) + فوتر لینک‌دار با آخرین مقاله‌ها =====
const MENU_ITEMS = {
  en: [["/", "Home"], ["/apps", "Categories"], ["/guides/apps", "App guides"], ["/guides/en.html", "Guides"], ["/faq-en.html", "FAQ"], ["/privacy.html", "Privacy"], ["/dmca.html", "DMCA"], ["/contact.html", "Contact us"], ["/about.html", "About us"]],
  fa: [["/fa/", "\u062e\u0627\u0646\u0647"], ["/fa/apps", "\u062f\u0633\u062a\u0647\u200c\u0647\u0627"], ["/fa/guides/apps", "\u0631\u0627\u0647\u0646\u0645\u0627\u06cc \u0627\u067e\u200c\u0647\u0627"], ["/guides/fa.html", "\u0631\u0627\u0647\u0646\u0645\u0627\u0647\u0627"], ["/faq", "\u0633\u0648\u0627\u0644\u0627\u062a \u0645\u062a\u062f\u0627\u0648\u0644"], ["/fa/privacy.html", "\u062d\u0631\u06cc\u0645 \u062e\u0635\u0648\u0635\u06cc"], ["/fa/dmca.html", "DMCA"], ["/fa/contact.html", "\u062a\u0645\u0627\u0633 \u0628\u0627 \u0645\u0627"], ["/fa/about.html", "\u062f\u0631\u0628\u0627\u0631\u0647\u0654 \u0645\u0627"]],
  ar: [["/ar/", "\u0627\u0644\u0631\u0626\u064a\u0633\u064a\u0629"], ["/ar/apps", "\u0627\u0644\u062a\u0635\u0646\u064a\u0641\u0627\u062a"], ["/ar/guides/apps", "\u0623\u062f\u0644\u0629 \u0627\u0644\u062a\u0637\u0628\u064a\u0642\u0627\u062a"], ["/guides/ar.html", "\u0627\u0644\u0623\u062f\u0644\u0629"], ["/ar/faq.html", "\u0627\u0644\u0623\u0633\u0626\u0644\u0629 \u0627\u0644\u0634\u0627\u0626\u0639\u0629"], ["/ar/privacy.html", "\u0627\u0644\u062e\u0635\u0648\u0635\u064a\u0629"], ["/ar/dmca.html", "DMCA"], ["/ar/contact.html", "\u0627\u062a\u0635\u0644 \u0628\u0646\u0627"], ["/ar/about.html", "\u0639\u0646 \u0627\u0644\u0645\u0648\u0642\u0639"]]
};
function menuHTML(lang) {
  const items = MENU_ITEMS[lang].map(([h, t]) => `<a href="${h}" style="padding:9px 14px;text-decoration:none;color:inherit;border-bottom:1px solid var(--line,#e3e8ee);display:block">${t}</a>`).join("");
  const label = { en: "Menu", fa: "\u0645\u0646\u0648", ar: "\u0627\u0644\u0642\u0627\u0626\u0645\u0629" }[lang];
  return `<details class="burger" style="position:relative"><summary aria-label="${label}" style="list-style:none;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;width:36px;height:34px;background:#fff;border:1px solid var(--line,#e3e8ee);border-radius:10px;box-shadow:0 2px 8px rgba(20,40,80,.06);font-size:1.05rem">\u2261</summary><nav style="position:absolute;inset-inline-end:0;top:100%;background:#fff;border:1px solid var(--line,#e3e8ee);border-radius:10px;min-width:200px;box-shadow:0 10px 26px rgba(20,40,80,.14);z-index:60;display:flex;flex-direction:column">${items}</nav></details>`;
}
let _foot = {};
async function latestArticles(env, lang, n) {
  const now = Date.now();
  if (_foot[lang] && _foot[lang].t && now - _foot[lang].t < 60000) return _foot[lang].data.slice(0, n); // cache is PER-LANGUAGE (titles are translated per lang)
  try {
    await ensureSchema(env);
    const r = await env.DB.prepare("SELECT a.pkg, a.body, ap.icon AS icon, ap.name AS aname FROM articles a LEFT JOIN apps ap ON ap.pkg = a.pkg ORDER BY a.created_at DESC LIMIT 12").all();
    const out = (r.results || []).map(x => { try { const b = JSON.parse(x.body); return { pkg: x.pkg, t: (b[lang] && b[lang].t) || null, icon: x.icon || null, aname: x.aname || null }; } catch { return null; } }).filter(Boolean);
    _foot[lang] = { t: now, data: out };
    return out.slice(0, n);
  } catch { return []; }
}
async function footerHTML(env, lang) {
  const M = MENU_ITEMS[lang];
  const arts = await latestArticles(env, lang, 3);
  const guides = M.filter(([h]) => h.includes("guides") || h.includes("faq") || h.includes("privacy") || h.includes("dmca")).map(([h, t]) => `<a href="${h}" style="display:block;padding:3px 0;color:var(--accent);text-decoration:none">${t}</a>`).join("");
  const artsHtml = arts.length ? arts.map(a => `<a href="${lang === "en" ? "/guides/apps/" : "/" + lang + "/guides/apps/"}${a.pkg}" style="display:block;padding:3px 0;color:var(--accent);text-decoration:none">${esc(a.t)}</a>`).join("")
    : "";
  const artTitle = { en: "Latest app guides", fa: "\u0622\u062e\u0631\u06cc\u0646 \u0631\u0627\u0647\u0646\u0645\u0627\u0647\u0627\u06cc \u0627\u067e\u200c\u0647\u0627", ar: "\u0623\u062d\u062f\u062b \u0623\u062f\u0644\u0629 \u0627\u0644\u062a\u0637\u0628\u064a\u0642\u0627\u062a" }[lang];
  const catTitle = { en: "Popular categories", fa: "\u062f\u0633\u062a\u0647\u200c\u0647\u0627\u06cc \u0645\u0637\u0631\u062d", ar: "\u0623\u0634\u0647\u0631 \u0627\u0644\u062a\u0635\u0646\u064a\u0641\u0627\u062a" }[lang];
  const guideTitle = { en: "Guides & info", fa: "\u0631\u0627\u0647\u0646\u0645\u0627\u0647\u0627 \u0648 \u0627\u0637\u0644\u0627\u0639\u0627\u062a", ar: "\u0627\u0644\u0623\u062f\u0644\u0629 \u0648\u0627\u0644\u0645\u0639\u0644\u0648\u0645\u0627\u062a" }[lang];
  const brand = { en: "APKHA \u2014 free APK downloads, no VPN, no Google account.", fa: "APKHA \u2014 \u062f\u0627\u0646\u0644\u0648\u062f \u0645\u0633\u062a\u0642\u06cc\u0645 \u0627\u067e\u200c\u0647\u0627\u06cc \u0627\u0646\u062f\u0631\u0648\u06cc\u062f \u0628\u062f\u0648\u0646 \u0641\u06cc\u0644\u062a\u0631\u0634\u06a9\u0646 \u0648 \u0628\u062f\u0648\u0646 \u062d\u0633\u0627\u0628 \u06af\u0648\u06af\u0644.", ar: "APKHA \u2014 \u062a\u062d\u0645\u064a\u0644 \u0645\u0628\u0627\u0634\u0631 \u0644\u062a\u0637\u0628\u064a\u0642\u0627\u062a \u0623\u0646\u062f\u0631\u0648\u064a\u062f \u062f\u0648\u0646 VPN \u0623\u0648 \u062d\u0633\u0627\u0628 \u062c\u0648\u062c\u0644." }[lang];
  const catLinks = [["SOCIAL", "Social"], ["COMMUNICATION", "Communication"], ["TOOLS", "Tools"], ["FINANCE", "Finance"], ["PRODUCTIVITY", "Productivity"], ["GAME", "Games"]]
    .map(([c]) => { const href = (lang === "en" ? "/apps/" : (lang === "fa" ? "/fa/apps/" : "/ar/apps/")) + c; return `<a href="${href}" style="display:block;padding:3px 0;color:var(--accent);text-decoration:none">${catLangTitle(c, lang)}</a>`; }).join("");
  return `<footer style="margin-top:36px;padding-top:18px;border-top:1px solid var(--line,#e3e8ee)">
<div style="display:flex;flex-wrap:wrap;gap:26px;justify-content:space-between">
<div style="min-width:150px"><b style="font-size:14px">${catTitle}</b><div class="meta" style="margin-top:6px">${catLinks}</div></div>
<div style="min-width:150px"><b style="font-size:14px">${guideTitle}</b><div class="meta" style="margin-top:6px">${guides}</div></div>
${artsHtml ? `<div style="min-width:150px"><b style="font-size:14px">${artTitle}</b><div class="meta" style="margin-top:6px">${artsHtml}</div></div>` : ""}
</div>
<p class="meta" style="margin-top:14px">${brand}</p></footer>`;
}

const A_LANGS = {
  en: { home: "/", pre: "/guides/apps", title: (n) => "How to use " + n + " — full guide", list: "App guides", crumb: "Guides", pick: (o) => o.en },
  fa: { home: "/fa/", pre: "/fa/guides/apps", title: (n) => "راهنمای استفاده از " + n, list: "راهنمای اپ‌ها", crumb: "راهنماها", pick: (o) => o.fa },
  ar: { home: "/ar/", pre: "/ar/guides/apps", title: (n) => "دليل استخدام " + n, list: "أدلة التطبيقات", crumb: "الأدلة", pick: (o) => o.ar }
};
async function groqArticle(env, app, shots) {
  const prompt =
    "You are the SEO content writer for APKHA (apkha.ir), a trilingual APK download store for users in Iran. " +
    "App: name=" + app.name + (app.version ? "; latest available version=" + app.version : "") + "; package=" + app.pkg + "; category=" + (app.cat || "unknown") + ". " +
    "Official Google Play description (reference only, DO NOT copy): " + String(app.full || app.desc || "").slice(0, 1000) + "\n" +
    "Available REAL app screenshots (marketing images from Google Play), numbered: " +
    "1=" + shots[0] + " 2=" + (shots[1]||"-") + " 3=" + (shots[2]||"-") + " 4=" + (shots[3]||"-") + " 5=" + (shots[4]||"-") + " 6=" + (shots[5]||"-") + "\n" +
    "Write ONE COMPLETE beginner tutorial per language (en/fa/ar) covering EVERY major part of this app: its main tabs, screens, settings and key features - ONE section per part. " +
    "For EACH part explain: what it is for + step-by-step how a total beginner uses it (practical, friendly tone, like a real user guide). " +
    "IMPORTANT: add \"img\": <1-6> to almost EVERY section - pick the closest numbered screenshot; omit img only for a truly unrelated section. Do NOT claim the screenshot shows the exact screen you describe - it is illustrative. " +
    "Rules: native rewriting per language (NOT a translation); 8 to 12 sections total per language; each section = a short heading (max 8 words) + 3-4 sentences; " +
    "naturally include a latest-version keyword per language (English \"latest version\"; Persian \u0622\u062e\u0631\u06cc\u0646 \u0646\u0633\u062e\u0647 or \u0648\u0631\u0698\u0646 \u062c\u062f\u06cc\u062f; Arabic \u0623\u062d\u062f\u062b \u0625\u0635\u062f\u0627\u0631); " +
    "in fa and ar also use the common native spelling of the app name (e.g. \u06a9\u0648\u06a9\u0648\u06cc\u0646 / \u0627\u06cc\u0646\u0633\u062a\u0627\u06af\u0631\u0627\u0645 / \u0625\u0646\u0633\u062a\u063a\u0631\u0627\u0645) plus the Latin name; spell names EXACTLY as users commonly write them (YouCut = \u06cc\u0648\u06a9\u0627\u062a, not \u06cc\u0648\u062a\u06a9\u0627\u062a); if unsure of the correct native spelling, do NOT guess - keep the Latin name instead; " +
    "VERSION RULE: the version given above is the LATEST available version - write every instruction based on this version's current UI/features; do NOT describe outdated or removed menus; if unsure whether a feature exists in this version, describe it generally instead of inventing specific buttons. " +
    "facts only from the data above; no invented features; plain text (no markdown, no links). " +
    'Return ONLY JSON: {"en":{"t":"title","p":[{"h":"heading","x":"paragraph","img":1}...]},"fa":{...},"ar":{...}}';
  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "authorization": "Bearer " + env.GROQ_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ model: GROQ_MODEL, temperature: 0.7, max_tokens: 8192, response_format: { type: "json_object" }, messages: [{ role: "user", content: prompt }] })
  });
  if (r.status === 429) throw new Error("groq 429");
  if (!r.ok) { const eb = await r.text().catch(() => ""); throw new Error("groq HTTP " + r.status + " " + String(eb).slice(0, 140)); }
  const j = await r.json();
  let txt = (j.choices?.[0]?.message?.content || "").replace(/```json|```/g, "").trim();
  let o = null;
  try { o = JSON.parse(txt); } catch {}
  if (!o) { const m = txt.match(/\{[\s\S]*\}/); if (m) { try { o = JSON.parse(m[0]); } catch {} } }
  if (!o) throw new Error("article parse");
  const good = {};
  for (const l of ["en", "fa", "ar"]) {
    const v = o[l];
    const len = v && typeof v.t === "string" && Array.isArray(v.p) ? v.p.map(x => (x.h || "") + (x.x || "")).join("").length : 0;
    if (v && typeof v.t === "string" && len > 300) good[l] = { t: v.t.trim(), p: v.p.filter(x => x && x.h && x.x).slice(0, 14).map((x, i) => { let im = (x.img >= 1 && x.img <= shots.length) ? Math.round(x.img) : 0; if (!im && shots.length) im = (i % shots.length) + 1; return { h: x.h, x: x.x, img: im }; }) };
  }
  if (Object.keys(good).length < 2) throw new Error("article incomplete");
  return good;
}
async function fetchShotsFromPlay(env, pkg, icon) {
  try {
    const r = await fetch("https://play.google.com/store/apps/details?id=" + encodeURIComponent(pkg) + "&hl=en", { headers: { "user-agent": "Mozilla/5.0", "accept-language": "en-US,en" } });
    if (r.status !== 200) { try { await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'shots', 'fail', ?2)").bind(Date.now(), "play HTTP " + r.status).run(); } catch {} return []; }
    const html = await r.text();
    // real screenshots carry size params: =w480-h960 (portrait) or =w526-h296 (landscape) — icons/PEGI are s*/w96-h32
    const seen = new Set();
    const out = [];
    const iconBases = new Set();
    if (icon) { const ib = String(icon).match(/googleusercontent\.com\/([A-Za-z0-9_-]+)/); if (ib) iconBases.add(ib[1]); }
    for (const m of html.matchAll(/https:\/\/play-lh\.googleusercontent\.com\/([A-Za-z0-9_-]+)=(s[0-9]+|w(96|48)-h(32|16))/g)) iconBases.add(m[1]); // bases displayed as icon/PEGI anywhere on the page are never screenshots
    for (const m of html.matchAll(/https:\/\/play-lh\.googleusercontent\.com\/([A-Za-z0-9_-]+)=w(480-h960|1052-h592|526-h296|240-h480)/g)) {
      const base = m[1];
      if (iconBases.has(base) || seen.has(base)) continue;
      seen.add(base);
      const isLandscape = m[2] === "526-h296" || m[2] === "1052-h592";
      out.push("https://play-lh.googleusercontent.com/" + base + "=" + (isLandscape ? "w526-h296" : "w480-h960"));
      if (out.length >= 7) break;
    }
    const good6 = out.length > 1 ? out.slice(1, 7) : out; // drop shot #1 (branding/splash) per user decision
    if (good6.length && env.DB) {
      await env.DB.prepare("UPDATE apps SET shots = ?1 WHERE pkg = ?2").bind(JSON.stringify(["V2"].concat(good6)), pkg).run();
      try { await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'shots', 'ok', ?2)").bind(Date.now(), pkg + " " + good6.length).run(); } catch {}
    }
    return good6;
  } catch { return []; }
}
async function dailyArticle(env, ctx, force, onlyPkg) {
  if (!env.DB || !env.GROQ_API_KEY) return;
  try {
    await ensureSchema(env);
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const done = await env.DB.prepare("SELECT COUNT(*) AS n FROM articles WHERE created_at >= ?1").bind(dayStart.getTime()).first();
    if (!force && (done.results?.[0]?.n || 0) >= 2) return; // روزی ۲ مقاله (دو invocation کرون جدا، هرکدام با بودجه مستقل ۵۰)
    const fr = await env.DB.prepare("SELECT n FROM usage_counters WHERE k = ?1").bind("art_fails_" + new Date().toISOString().slice(0, 10)).first();
    if (!force && (fr?.n || 0) >= 3) return; // max 3 FAILED attempts/day for the AUTO cron; manual /api/articlenow (force) bypasses — user-initiated
    let pick;
    if (onlyPkg) { // بازنویسی اجباری مقالهٔ یک اپ مشخص (قفل روزانه دور زده می‌شود؛ مقالهٔ موجود UPDATE می‌شود نه حذف)
      pick = await env.DB.prepare("SELECT pkg, name, cat, full, desc, shots FROM apps WHERE pkg = ?1").bind(onlyPkg).first();
      if (!pick) return;
    } else {
    const cnt = await env.DB.prepare("SELECT COUNT(*) AS n FROM articles").first();
    const off = cnt.results?.[0]?.n || 0;
    pick = await env.DB.prepare("SELECT pkg, name, cat, full, desc, shots FROM apps WHERE size IS NOT NULL AND name IS NOT NULL AND pkg NOT IN (SELECT pkg FROM articles WHERE created_at >= ?2) ORDER BY updated_at DESC LIMIT 1 OFFSET ?1").bind(off, Date.now() - 3 * 86400000).first();
    if (!pick) return;
    }
    let shots = [];
    try { shots = JSON.parse(pick.shots || "[]").slice(0, 6); } catch {}
    if (!shots.length) { shots = await fetchShotsFromPlay(env, pick.pkg, pick.icon); } // one-time fill — app page gets the screenshots too
    try {
      let good = null;
      for (let a = 0; a < 2 && !good; a++) { try { good = await groqArticle(env, pick, shots); } catch (e) { if (a === 1 || !String(e && e.message || e).includes("400")) throw e; } } // one auto-retry for transient groq 400
      await env.DB.prepare("INSERT INTO articles (pkg, body, created_at) VALUES (?1, ?2, ?3) ON CONFLICT(pkg) DO UPDATE SET body = excluded.body, created_at = excluded.created_at")
        .bind(pick.pkg, JSON.stringify(good), Date.now()).run();
      await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'article', 'ok', ?2)").bind(Date.now(), pick.pkg).run();
      try { const faT = (good && good.fa && good.fa.t) ? good.fa.t : null; await sendArticleTelegram(env, pick.pkg, faT); } catch {}
    } catch (e) {
      await env.DB.prepare("INSERT INTO usage_counters (k, n) VALUES (?1, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1").bind("art_fails_" + new Date().toISOString().slice(0, 10)).run();
      await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'article', 'fail', ?2)").bind(Date.now(), String(e && e.message || e).slice(0, 120)).run();
    }
  } catch (e) {
    try { await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'article', 'fail', ?2)").bind(Date.now(), String(e && e.message || e).slice(0, 120)).run(); } catch {}
  }
}
function articleHTML(pkg, art, icon, lang, url, shotsRaw, appName, nativeName) {
  const native = lang !== "en" && nativeName && appName && nativeName.toLowerCase() !== appName.toLowerCase() ? (lang === "fa" ? String(nativeName).replace(/\u0648\u0627\u062a\u0633\u0627\u0628/g, "\u0648\u0627\u062a\u0633\u0627\u067e") : nativeName) : null;
  const nn = (s) => native && s && String(s).indexOf(appName) !== -1 ? String(s).replace(appName, native + " (" + appName + ")") : s; // نام بومی اول، لاتین داخل پرانتز — مثل «یوکات (YouCut)»
  const L = A_LANGS[lang];
  const title = esc(nn(L.pick(art) ? L.pick(art).t : L.title(esc(pkg))));
  const dir = lang === "en" ? "ltr" : "rtl";
  const home = L.home;
  const canon = "https://apkha.ir" + (lang === "en" ? "" : "/" + lang) + "/guides/apps/" + pkg;
  const img = icon || "/assets/og.png";
  let shots = [];
  try { shots = JSON.parse(shotsRaw || "[]").slice(0, 6); } catch {}
  shots = shots.filter(u => typeof u === "string" && u.indexOf("http") === 0); // hard guard: only real URLs are images
  if (icon) { const ib = (String(icon).match(/googleusercontent\.com\/([A-Za-z0-9_-]+)/) || [])[1]; if (ib) shots = shots.filter(u => String(u).indexOf("/" + ib + "=") === -1); } // never show the app logo inside the gallery (small logo is already at the top of the page)
  const altLabel = { en: "Preview of " + (appName || pkg) + " app", fa: "\u0646\u0645\u0627\u06cc\u06cc \u0627\u0632 \u0628\u0631\u0646\u0627\u0645\u0647 " + (appName || pkg), ar: "\u0645\u0639\u0627\u064a\u0646\u0629 \u0645\u0646 \u062a\u0637\u0628\u064a\u0642 " + (appName || pkg) }[lang];
  const shot = (n, h) => shots && shots[n - 1] ? `<img src="${esc(shots[n - 1])}" alt="${esc(altLabel + " - " + h)}" referrerpolicy="no-referrer" loading="lazy" style="width:100%;max-width:340px;border-radius:12px;display:block;margin:10px auto 4px">` : "";
  const cap = { en: "App preview", fa: "\u0646\u0645\u0627\u06cc\u06cc \u0627\u0632 \u0628\u0631\u0646\u0627\u0645\u0647", ar: "\u0645\u0639\u0627\u064a\u0646\u0629 \u0645\u0646 \u0627\u0644\u062a\u0637\u0628\u064a\u0642" }[lang];
  const gal = shots.length ? `<div class="art-gal" dir="ltr">${shots.map((u, i) => `<img src="${esc(u)}" alt="${esc(altLabel + " (" + (i + 1) + ")")}" referrerpolicy="no-referrer" loading="lazy">`).join("")}</div><span class="meta" style="font-size:12px;display:block;text-align:center;margin-bottom:12px">${cap}</span>` : "";
  const pp = (L.pick(art).p || []);
  let galled = false;
  const secs = pp.map(s => {
    const h = `<h3>${esc(nn(s.h))}</h3><p>${esc(nn(s.x))}</p>`; // هر عنوان/پاراگرافی که اسم لاتین دارد، بار اول نام بومی می‌گیرد
    if (!galled && pp.length) { galled = true; return h + gal; }
    return h;
  }).join("");
  const crumbGuides = lang === "fa" ? "/guides/fa.html" : lang === "ar" ? "/guides/ar.html" : "/guides/en.html";
  const labelGuides = L.crumb;
  const listLabel = L.list;
  const download = { en: "Download " + pkgNameOr(pkg), fa: "\u062f\u0627\u0646\u0644\u0648\u062f", ar: "\u062a\u062d\u0645\u064a\u0644" };
  return `<!doctype html><html lang="${lang}" dir="${dir}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} — APKHA</title>
<meta name="description" content="${title}">
<meta name="robots" content="index,follow">
<link rel="canonical" href="${canon}">
<link rel="alternate" hreflang="en" href="https://apkha.ir/guides/apps/${pkg}"><link rel="alternate" hreflang="fa" href="https://apkha.ir/fa/guides/apps/${pkg}"><link rel="alternate" hreflang="ar" href="https://apkha.ir/ar/guides/apps/${pkg}"><link rel="alternate" hreflang="x-default" href="https://apkha.ir/guides/apps/${pkg}">
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<meta property="og:title" content="${title}"><meta property="og:image" content="${img}"><meta property="og:image:alt" content="${esc(altLabel)}"><meta property="og:type" content="article"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${title}"><meta name="twitter:image" content="${img}">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":1,"name":"${home === "/" ? "Home" : lang === "fa" ? "خانه" : "الرئيسية"}","item":"https://apkha.ir${home}"},{"@type":"ListItem","position":2,"name":"${esc(labelGuides)}","item":"https://apkha.ir${crumbGuides}"},{"@type":"ListItem","position":3,"name":"${esc(listLabel)}","item":"https://apkha.ir/${lang === "en" ? "" : lang + "/"}guides/apps"},{"@type":"ListItem","position":4,"name":"${title}","item":"${canon}"}]}</script>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"${title}","inLanguage":"${lang}","image":"${img}","publisher":{"@type":"Organization","name":"APKHA"}}</script>
<link rel="stylesheet" href="/assets/style.css"><style>.art-gal{display:flex;gap:10px;overflow-x:auto;scroll-snap-type:x mandatory;-webkit-overflow-scrolling:touch;padding:4px 2px 10px;margin:6px 0 2px}.art-gal img{flex:0 0 72%;max-width:300px;height:auto;border-radius:14px;scroll-snap-align:center;border:1px solid var(--border,#ddd)}.art-gal::-webkit-scrollbar{display:none}</style></head>
<body><main class="container">
<header class="sticky-top" style="display:flex;align-items:center;justify-content:space-between;padding-block:14px"><a href="${home}" style="display:inline-flex;align-items:center;text-decoration:none"><img src="/assets/logo.svg" alt="APKHA" style="height:36px"></a><nav class="meta" style="display:flex;gap:10px;align-items:center">${langSwitch(url, lang)}${menuHTML(lang)}</nav></header>
<nav class="meta" style="margin:14px 0 0"><a href="${home}">${{ en: "Home", fa: "\u0635\u0641\u062d\u0647 \u0627\u0635\u0644\u06cc", ar: "\u0627\u0644\u0631\u0626\u064a\u0633\u064a\u0629" }[lang]}</a> &rsaquo; <a href="${crumbGuides}">${labelGuides}</a> &rsaquo; <a href="${L.pre}">${listLabel}</a></nav>
<article class="guide" style="margin-top:14px">
<h1 style="font-size:20px;line-height:1.6;margin:0 0 12px">${title}</h1>
${icon ? `<img src="${icon}" alt="${esc(altLabel)}" referrerpolicy="no-referrer" style="width:72px;height:72px;border-radius:16px;display:block;margin:0 0 14px">` : ""}
${secs}
<p class="g-more"><a href="${{ en: "/apk/", fa: "/fa/apk/", ar: "/ar/apk/" }[lang]}${pkg}">${{ en: "Download " , fa: "\u0628\u0631\u0648 \u0628\u0647 \u062f\u0627\u0646\u0644\u0648\u062f ", ar: "\u0627\u0644\u062a\u0646\u0632\u064a\u0644 " }[lang]}${pkgNameOr(pkg)} \u2190</a></p>
</article>
<p class="meta">APKHA</p>
</main><script src="/assets/app.js?v=120" defer></script></body></html>`;
}
function pkgNameOr(pkg) { return esc(pkg); }
function langSwitch(url, lang) {
  const p = url ? url.pathname : "";
  const strip = p.replace(/^\/(fa|ar)/, "");
  const en = `<a href="${strip}">EN</a>`, fa = `<a href="/fa${strip}">FA</a>`, ar = `<a href="/ar${strip}">AR</a>`;
  return lang === "en" ? `${en} \u00b7 ${fa} \u00b7 ${ar}` : lang === "fa" ? `${fa} \u00b7 ${en} \u00b7 ${ar}` : `${ar} \u00b7 ${en} \u00b7 ${fa}`;
}
async function handleArticlePage(pkg, url, env, ctx, lang) {
  if (!env.DB) return new Response("Not found", { status: 404 });
  await ensureSchema(env);
  const row = await env.DB.prepare("SELECT body FROM articles WHERE pkg = ?1").bind(pkg).first();
  if (!row || !row.body) return new Response("Not found", { status: 404 });
  let art; try { art = JSON.parse(row.body); } catch { return new Response("Not found", { status: 404 }); }
  let ap = await env.DB.prepare("SELECT name, icon, shots FROM apps WHERE pkg = ?1").bind(pkg).first();
  let shotsRaw = ap ? ap.shots : null;
  let stored = []; try { stored = JSON.parse(shotsRaw || "[]"); } catch {}
  const GOOD_SHOT = /^https:\/\/play-lh\.googleusercontent\.com\/[A-Za-z0-9_-]+=w(480-h960|526-h296)$/;
  const marked = Array.isArray(stored) && stored[0] === "V2"; // V2 = extracted AFTER icon/PEGI/branding filters
  const good = (marked ? stored.slice(1) : stored).filter(u => GOOD_SHOT.test(u));
  if (!marked || good.length < 2) { // V1 lists ALWAYS refetch once (they may contain logo/branding even if format looks fine)
    const got = await fetchShotsFromPlay(env, pkg, ap ? ap.icon : null);
    try { await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'shots-dbg', ?2, ?3)").bind(Date.now(), got.length >= 2 ? "refetched" : "refetch-empty", pkg + " marked=" + marked + " good=" + good.length + " got=" + got.length).run(); } catch {}
    if (got.length >= 2) shotsRaw = JSON.stringify(got);
  } else {
    shotsRaw = JSON.stringify(stored.slice(1)); // strip the V2 marker before rendering — marker is metadata, never an image
  }
  return new Response(articleHTML(pkg, art, ap?.icon || null, lang, url, shotsRaw, ap?.name || null, lang === "fa" ? (ap?.name_fa || null) : lang === "ar" ? (ap?.name_ar || null) : null), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=600" } });
}
async function handleArticleList(env, ctx, lang) {
  if (!env.DB) return new Response("Not found", { status: 404 });
  await ensureSchema(env);
  const L = A_LANGS[lang];
  const dir = lang === "en" ? "ltr" : "rtl";
  let rows = [];
  try {
    const r = await env.DB.prepare("SELECT pkg, body FROM articles ORDER BY created_at DESC LIMIT 100").all();
    rows = (r.results || []).map(x => { try { const b = JSON.parse(x.body); const v = L.pick(b); return v && v.t ? { pkg: x.pkg, t: v.t } : null; } catch { return null; } }).filter(Boolean);
  } catch {}
  const items = rows.map(x => `<a class="g-item" href="${L.pre}/${x.pkg}"><b>${esc(x.t)}</b></a>`).join("\n");
  const ilist = JSON.stringify({ "@context": "https://schema.org", "@type": "ItemList", "itemListElement": rows.slice(0, 20).map((x, i) => ({ "@type": "ListItem", "position": i + 1, "name": String(x.t || "").slice(0, 120), "url": "https://apkha.ir" + L.pre + "/" + x.pkg })) });
  const empty = { en: "New app guides are added every day — check back soon.", fa: "\u0631\u0627\u0647\u0646\u0645\u0627\u06cc \u0627\u067e\u200c\u0647\u0627 \u0647\u0631 \u0631\u0648\u0632 \u0627\u0636\u0627\u0641\u0647 \u0645\u06cc\u200c\u0634\u0648\u062f \u2014 \u062f\u0648\u0628\u0627\u0631\u0647 \u0633\u0631 \u0628\u0632\u0646\u06cc\u062f.", ar: "\u062a\u064f\u0636\u0627\u0641 \u0623\u062f\u0644\u0629 \u0627\u0644\u062a\u0637\u0628\u064a\u0642\u0627\u062a \u0643\u0644 \u064a\u0648\u0645 \u2014 \u0639\u062f \u0644\u0644\u0632\u064a\u0627\u0631\u0629 \u0642\u0631\u064a\u0628\u064b\u0627." }[lang];
  const intro = { en: "Step-by-step app guides — how to use each app's sections and features, in your language.", fa: "\u0631\u0627\u0647\u0646\u0645\u0627\u06cc \u0642\u062f\u0645\u200c\u0628\u0647\u200c\u0642\u062f\u0645 \u0627\u067e\u200c\u0647\u0627 \u2014 \u06a9\u0627\u0631 \u0628\u0627 \u0628\u062e\u0634\u200c\u0647\u0627\u06cc \u0645\u062e\u062a\u0644\u0641 \u0647\u0631 \u0627\u067e\u060c \u0628\u0647 \u0632\u0628\u0627\u0646 \u0634\u0645\u0627.", ar: "\u0623\u062f\u0644\u0629 \u062e\u0637\u0648\u0629 \u0628\u062e\u0637\u0648\u0629 \u0644\u0644\u062a\u0637\u0628\u064a\u0642\u0627\u062a \u2014 \u0643\u064a\u0641\u064a\u0629 \u0627\u0633\u062a\u062e\u062f\u0627\u0645 \u0643\u0644 \u062c\u0632\u0621 \u0645\u0646 \u0627\u0644\u062a\u0637\u0628\u064a\u0642\u060c \u0628\u0644\u063a\u062a\u0643." }[lang];
  const canon = "https://apkha.ir" + (lang === "en" ? "" : "/" + lang) + "/guides/apps";
  const crumbGuides = lang === "fa" ? "/guides/fa.html" : lang === "ar" ? "/guides/ar.html" : "/guides/en.html";
  const home = L.home;
  return new Response(`<!doctype html><html lang="${lang}" dir="${dir}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${L.list} — APKHA</title>
<meta name="description" content="${intro}">
<meta name="robots" content="index,follow">
<link rel="canonical" href="${canon}">
<meta property="og:title" content="${L.list} — APKHA"><meta property="og:description" content="${intro}"><meta property="og:type" content="website"><meta property="og:url" content="${canon}"><meta property="og:image" content="https://apkha.ir/assets/og.png"><meta name="twitter:card" content="summary">
<script type="application/ld+json">${ilist}</script>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":1,"name":"${lang === "en" ? "Home" : lang === "fa" ? "خانه" : "الرئيسية"}","item":"https://apkha.ir${home}"},{"@type":"ListItem","position":2,"name":"${esc(L.crumb)}","item":"https://apkha.ir${crumbGuides}"},{"@type":"ListItem","position":3,"name":"${esc(L.list)}","item":"${canon}"}]}</script>
<link rel="alternate" hreflang="en" href="https://apkha.ir/guides/apps"><link rel="alternate" hreflang="fa" href="https://apkha.ir/fa/guides/apps"><link rel="alternate" hreflang="ar" href="https://apkha.ir/ar/guides/apps"><link rel="alternate" hreflang="x-default" href="https://apkha.ir/guides/apps">
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/style.css"></head>
<body><main class="container">
<header class="sticky-top" style="display:flex;align-items:center;justify-content:space-between;padding-block:14px"><a href="${home}" style="display:inline-flex;align-items:center;text-decoration:none"><img src="/assets/logo.svg" alt="APKHA" style="height:36px"></a><nav class="meta" style="display:flex;gap:10px;align-items:center">${menuHTML(lang)}</nav></header>
<p class="meta" style="margin-top:14px"><a href="${home}">${{ en: "Home", fa: "\u0635\u0641\u062d\u0647 \u0627\u0635\u0644\u06cc", ar: "\u0627\u0644\u0631\u0626\u064a\u0633\u064a\u0629" }[lang]}</a> &rsaquo; <a href="${crumbGuides}">${L.crumb}</a> &rsaquo; ${L.list}</p>
<h1 style="font-size:22px;margin:8px 0 4px">${L.list}</h1>
<p class="meta">${intro}</p>
${items || `<p class="meta">${empty}</p>`}
</main><script src="/assets/app.js?v=120" defer></script></body></html>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=600" } });
}

async function groqStory(env, info, onlyLang) {
  const prompt =
    "You are the SEO copywriter for APKHA (apkha.ir), a trilingual APK download store for users in Iran. " +
    "App data: name=" + info.name + (info.name_fa ? "; VERIFIED Persian name=" + info.name_fa : "") + (info.name_ar ? "; VERIFIED Arabic name=" + info.name_ar : "") + "; package=" + info.pkg + "; category=" + (info.cat || "unknown") +
    "; version=" + (info.version || "latest") + "; size=" + (info.size ? Math.round(info.size / 1048576) + " MB" : "unknown") +
    "; official Google Play description (reference only, DO NOT copy): " + String(info.full || info.desc || "").slice(0, 1200) + "\n" +
    (onlyLang ? "Write ONLY the " + onlyLang + " entry. " : "") +
    "Write a unique, natural About paragraph per language (5-6 sentences). Rules: " +
    "1) Native rewriting per language - NOT a translation of the description or of the other languages. " +
    "2) Naturally include high-intent search keywords: English: \"{Name} APK download\", \"download {Name} for Android\"; Persian: \"دانلود {Name}\", \"دانلود {Name} برای اندروید\", \"{Name} APK\"; Arabic: \"تحميل {Name}\", \"تحميل {Name} للاندرويد\". " +
    "2a) Naturally include a latest-version phrase in each language: English \"latest version\"; Persian \u0622\u062e\u0631\u06cc\u0646 \u0646\u0633\u062e\u0647 or \u0648\u0631\u0698\u0646 \u062c\u062f\u06cc\u062f (the file version above is always the newest available); Arabic \u0623\u062d\u062f\u062b \u0625\u0635\u062f\u0627\u0631 or \u0622\u062e\u0631 \u0646\u0633\u062e\u0629. " +
    "2a0) If VERIFIED Persian/Arabic names are provided above, you MUST use exactly those (e.g. title like «راهنمای مبتدی یوکات (YouCut)») — never invent spellings. " +
    "2b) In the Persian text also use the common Persian spelling of the app name (e.g. \u06a9\u0648\u06a9\u0648\u06cc\u0646 for KuCoin, \u0627\u06cc\u0646\u0633\u062a\u0627\u06af\u0631\u0627\u0645 for Instagram) at least once, plus the Latin name at least once. In the Arabic text use the common Arabic spelling (e.g. \u0643\u0648\u064a\u0643\u0648\u064a\u0646, \u0625\u0646\u0633\u062a\u063a\u0631\u0627\u0645) at least once, plus the Latin name. Spell names EXACTLY as users commonly write them (YouCut = \u06cc\u0648\u06a9\u0627\u062a, not \u06cc\u0648\u062a\u06a9\u0627\u062a); if unsure of the correct native spelling, do NOT guess - keep the Latin name instead. If no established native spelling exists, use a natural phrase like \u0627\u067e\u0644\u06cc\u06a9\u06cc\u0634\u0646 {Name} / \u062a\u0637\u0628\u064a\u0642 {Name}. " +
    "3) Mention it is free, official and installs without a VPN or Google account (Persian and Arabic only). " +
    "4) Facts only from the data above; no invented features. 5) Plain text, no headings, no markdown. " +
    'Return ONLY JSON: {"en":"...","fa":"...","ar":"..."}';
  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "authorization": "Bearer " + env.GROQ_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ model: GROQ_MODEL, temperature: 0.7, max_tokens: 2048, response_format: { type: "json_object" }, messages: [{ role: "user", content: prompt }] })
  });
  if (r.status === 429) throw new Error("groq 429");
  if (!r.ok) { const eb = await r.text().catch(() => ""); throw new Error("groq HTTP " + r.status + " " + String(eb).slice(0, 140)); }
  const j = await r.json();
  let txt = (j.choices?.[0]?.message?.content || "").replace(/```json|```/g, "").trim();
  let o = null;
  try { o = JSON.parse(txt); } catch {}
  if (!o || typeof o !== "object") {
    const m = txt.match(/\{[\s\S]*\}/);
    if (m) { try { o = JSON.parse(m[0]); } catch {} }
  }
  if (!o || typeof o !== "object") {
    // last resort: extract each field by regex (handles trailing prose / truncation)
    o = {};
    for (const l of ["en", "fa", "ar"]) {
      const f = txt.match(new RegExp('"' + l + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"'));
      if (f) o[l] = f[1].replace(/\\n/g, " ").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
  const want = onlyLang ? [onlyLang] : ["en", "fa", "ar"];
  const story = {};
  for (const l of want) if (typeof o[l] === "string" && o[l].length > 80) story[l] = o[l].trim();
  if (Object.keys(story).length < 2) throw new Error("groq incomplete: retry");
  // >=2 good languages: store them; a missing language falls back to the
  // template engine for that language only (never shown in the wrong language)
  return JSON.stringify(story);
}

async function aiContent(env, ctx, limit) {
  if (!env.DB || !env.GROQ_API_KEY) return;
  try {
    const day = new Date().toISOString().slice(0, 10);
    const k = "groq_" + day;
    const r0 = await env.DB.prepare("SELECT n FROM usage_counters WHERE k = ?1").bind(k).first();
    if ((r0?.n || 0) >= GROQ_DAILY_CAP) return;
    const r = await env.DB.prepare("SELECT pkg, name, cat, version, size, desc, full FROM apps WHERE story IS NULL ORDER BY updated_at DESC LIMIT " + Number(limit || 2)).all();
    let done = 0;
    let calls = 0; // per-hour request budget shared with top-up
    for (const row of r.results || []) {
      if (calls >= (limit || 2)) break;
      try {
        const story = await groqStory(env, row);
        await env.DB.prepare("UPDATE apps SET story = ?1 WHERE pkg = ?2").bind(story, row.pkg).run();
        done++; calls++;
      } catch (e) {
        await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'ai', 'fail', ?2)").bind(Date.now(), String(e.message).slice(0, 120)).run();
        break; // stop on first failure (429-safe): retry next hour
      }
    }
    // top-up: apps stored with a missing language get ONLY that language later
    if (calls < (limit || 2)) {
      try {
        const r2 = await env.DB.prepare("SELECT pkg, name, cat, version, size, desc, full, story FROM apps WHERE story IS NOT NULL ORDER BY updated_at DESC LIMIT 24").all();
        for (const row of r2.results || []) {
          if (calls >= (limit || 2)) break;
          let s = null;
          try { s = JSON.parse(row.story); } catch { continue; }
          if (!s || typeof s !== "object") continue;
          // 149: prompt version — texts written by an older prompt are stale (fixes e.g. misspelled app names)
          if (s.pv !== 2) { s.pv = 2; try { const one = await groqStory(env, row, ["en", "fa", "ar"]); const ns = JSON.parse(one); s.en = ns.en || s.en; s.fa = ns.fa || s.fa; s.ar = ns.ar || s.ar; s.pv = 2; await env.DB.prepare("UPDATE apps SET story = ?1 WHERE pkg = ?2").bind(JSON.stringify(s), row.pkg).run(); done++; calls++; } catch (e) { break; } continue; }
          // 143: زبانِ موجود ولی قدیمی (بدون کلیدواژه latest-version) = نیازمند بازسازی
          const STALE_RE = { en: /latest version/i, fa: /آخرین نسخه|ورژن/, ar: /أحدث إصدار|آخر نسخة/ };
          const missing = ["en", "fa", "ar"].find(l => !s[l] || !STALE_RE[l].test(s[l]));
          if (!missing) continue;
          try {
            const one = await groqStory(env, row, missing);
            s[missing] = JSON.parse(one)[missing];
            await env.DB.prepare("UPDATE apps SET story = ?1 WHERE pkg = ?2").bind(JSON.stringify(s), row.pkg).run();
            done++; calls++;
          } catch (e) { break; }
        }
      } catch {}
    }
    await env.DB.prepare("INSERT INTO usage_counters (k, n) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET n = n + ?2").bind(k, done).run();
    if (done > 0) await env.DB.prepare("INSERT INTO health_log (ts, name, status, detail) VALUES (?1, 'ai', 'ok', ?2)").bind(Date.now(), done + "/" + (r.results || []).length).run();
  } catch {}
}

const CAT_I18N = { GAME:["بازی","لعبة"], GAME_STRATEGY:["بازی استراتژی","لعبة استراتيجية"], GAME_ROLE_PLAYING:["بازی نقش‌آفرینی","لعبة تقمص أدوار"], GAME_PUZZLE:["بازی پازل","لعبة ألغاز"], GAME_ACTION:["بازی اکشن","لعبة أكشن"], GAME_ARCADE:["بازی آرکید","لعبة أركيد"], GAME_SIMULATION:["بازی شبیه‌سازی","لعبة محاكاة"], GAME_CASUAL:["بازی کژوال","لعبة عادية"], GAME_ADVENTURE:["بازی ماجراجویی","لعبة مغامرة"], GAME_SPORTS:["بازی ورزشی","لعبة رياضية"], GAME_RACING:["بازی مسابقه‌ای","لعبة سباق"], GAME_CARD:["بازی کارتی","لعبة ورق"], GAME_BOARD:["بازی تخته‌ای","لعبة لوحية"], GAME_TRIVIA:["بازی معما","لعبة أسئلة"], GAME_WORD:["بازی کلمات","لعبة كلمات"], GAME_EDUCATIONAL:["بازی آموزشی","لعبة تعليمية"], GAME_MUSIC:["بازی موسیقی","لعبة موسيقى"], GAME_TRAINING:["بازی تمرینی","لعبة تدريبية"], SOCIAL:["شبکه‌های اجتماعی","الاجتماعية"], COMMUNICATION:["ارتباطات","التواصل"], FINANCE:["مالی","المالية"], TOOLS:["ابزارها","الأدوات"], VIDEO_PLAYERS:["پخش ویدیو","مشاهدة الفيديو"], MUSIC_AND_AUDIO:["موسیقی و صدا","الموسيقى والصوت"], PHOTOGRAPHY:["عکاسی","التصوير"], SHOPPING:["خرید","التسوق"], EDUCATION:["آموزش","التعليم"], PRODUCTIVITY:["بهره‌وری","الإنتاجية"], LIFESTYLE:["سبک زندگی","نمط الحياة"], HEALTH_AND_FITNESS:["سلامت و تناسب","الصحة واللياقة"], NEWS_AND_MAGAZINES:["اخبار","الأخبار"], ENTERTAINMENT:["سرگرمی","الترفيه"], TRAVEL_AND_LOCAL:["سفر","السفر"], MAPS_AND_NAVIGATION:["نقشه و مسیریابی","الخرائط"], FOOD_AND_DRINK:["غذا و نوشیدنی","الطعام والشراب"], BUSINESS:["کسب‌وکار","الأعمال"], DATING:["آشنایی","المواعدة"], SPORTS:["ورزش","الرياضة"], WEATHER:["آب‌وهوا","الطقس"], PERSONALIZATION:["شخصی‌سازی","التخصيص"], HOUSE_AND_HOME:["خانه","المنزل"], LIBRARIES_AND_DEMO:["کتابخانه‌ها","المكتبات"], AUTO_AND_VEHICLES:["خودرو","السيارات"], BEAUTY:["زیبایی","الجمال"], BOOKS_AND_REFERENCE:["کتاب","الكتب"], EVENTS:["رویدادها","الأحداث"], FAMILY:["خانواده","العائلة"], ART_AND_DESIGN:["هنر و طراحی","الفن والتصميم"], ANDROID_WEAR:["ساعت هوشمند","الساعة الذكية"], MEDICAL:["پزشکی","الطبية"], PARENTING:["والدگری","الأبوة"] };

function breadcrumbHTML(info, lang) {
  const cat = info.cat || null;
  const home = lang === "en" ? "/" : "/" + lang + "/";
  const L = {
    en: { home: "Home", gp: "Google Play" },
    fa: { home: "صفحه اصلی", gp: "گوگل پلی" },
    ar: { home: "الرئيسية", gp: "جوجل بلاي" },
  }[lang];
  const name = info.name || info.pkg;
  const items = [{ n: L.home, u: home }];
  if (cat) {
    const native = CAT_I18N[cat] ? (lang === "fa" ? CAT_I18N[cat][0] : lang === "ar" ? CAT_I18N[cat][1] : catTitle(cat)) : catTitle(cat);
    // category pages exist only under /apps (EN) — never link to a dead page
    items.push({ n: native, u: (lang === "en" ? "/apps/" : home + "apps/") + cat });
  }
  items.push({ n: name, u: null });
  const crumbs = items.map((it, i) =>
    it.u ? `<a href="${it.u}" style="text-decoration:none;color:var(--muted,#5c6b7f)">${esc(it.n)}</a>`
         : `<span style="color:var(--fg)">${esc(it.n)}</span>`
  ).join(`<span style="margin:0 6px;color:var(--muted,#5c6b7f)">›</span>`);
  const ld = {"@context":"https://schema.org","@type":"BreadcrumbList","itemListElement":items.map((it,i)=>({"@type":"ListItem","position":i+1,"name":it.n,...(it.u?{"item":"https://apkha.ir"+it.u}:{})}))};
  return `<nav aria-label="breadcrumb" style="font-size:13px;margin:10px 0">${crumbs}</nav><script type="application/ld+json">${JSON.stringify(ld)}</script>`;
}


// ===== 136: راهنمای نصب سه‌زبانه (بومی، بر اساس نوع فایل؛ لینک راهنما همیشه زنده) =====
const GUIDE_LINKS136 = {
  apk: { fa: "/guides/download-apk-without-vpn.html", en: "/guides/download-apk-without-vpn-en.html", ar: "/guides/download-apk-without-vpn-ar.html" },
  xapk: { fa: "/guides/xapk-fa.html", en: "/guides/xapk-en.html", ar: "/guides/xapk-ar.html" }
};
function guideHTML(info, lang) {
  const name = esc(info.name || info.pkg);
  const isX = (info.type || "").toUpperCase().includes("X");
  const link = GUIDE_LINKS136[isX ? "xapk" : "apk"][lang];
  const T = {
    fa: {
      h: "راهنمای نصب " + name,
      apk: ["دکمه «دانلود مستقیم» را بزنید تا فایل APK روی گوشی ذخیره شود.",
            "فایل را از نوار اعلان یا پوشه Downloads باز کنید؛ اگر پرسید، به مرورگر اجازهٔ «نصب برنامه‌های ناشناس» بدهید.",
            "روی Install بزنید — نسخهٔ جدید روی نسخهٔ قدیمی نصب می‌شود و اطلاعاتتان از بین نمی‌رود."],
      xapk: ["دکمه «دانلود مستقیم» را بزنید تا فایل XAPK ذخیره شود.",
             "یک اپ نصب‌کنندهٔ XAPK معتبر از گوگل پلی نصب کنید (چند گزینهٔ رایگان موجود است).",
             "فایل دانلودشده را از داخل همان اپ باز کنید — بقیهٔ کار را خودش انجام می‌دهد."],
      more: "راهنمای کامل‌تر: " + (isX ? "نصب فایل XAPK" : "دانلود بدون فیلترشکن")
    },
    ar: {
      h: "طريقة تثبيت " + name,
      apk: ["اضغط زر «التنزيل المباشر» ليُحفَظ ملف APK على هاتفك.",
            "افتح الملف من شريط الإشعارات أو مجلد التنزيلات؛ وإن سُئلت، فعِّل خيار «تثبيت التطبيقات من مصادر مجهولة» للمتصفح.",
            "اضغط Install — يُثبَّت الإصدار الجديد فوق القديم دون فقدان بياناتك."],
      xapk: ["اضغط زر «التنزيل المباشر» ليُحفَظ ملف XAPK.",
             "ثبِّت تطبيق مثبِّت XAPK موثوقًا من متجر Google Play (تتوفر عدة خيارات مجانية).",
             "افتح الملف المُنزَّل من داخل ذلك التطبيق — وسيتولى بقية الخطوات."],
      more: "الدليل الكامل: " + (isX ? "تثبيت ملفات XAPK" : "التنزيل بدون VPN")
    },
    en: {
      h: "How to install " + name,
      apk: ["Tap \u201cDirect download\u201d \u2014 the APK file saves to your device.",
            "Open it from notifications or Downloads; if asked, allow \u201cInstall unknown apps\u201d for your browser.",
            "Tap Install \u2014 the new version installs over the old one and your data is kept."],
      xapk: ["Tap \u201cDirect download\u201d \u2014 the XAPK file saves to your device.",
             "Install a trusted XAPK installer from Google Play (several free options exist).",
             "Open the downloaded file inside that installer \u2014 it handles the rest."],
      more: "Full guide: " + (isX ? "How to install XAPK files" : "Download without a VPN")
    }
  }[lang];
  const nums = lang === "fa" ? ["\u06f1", "\u06f2", "\u06f3"] : lang === "ar" ? ["\u0661", "\u0662", "\u0663"] : ["1", "2", "3"];
  const lis = (isX ? T.xapk : T.apk).map((s, i) => `<li><span class="g-step-n">${nums[i]}</span>${s}</li>`).join("");
  return `<section class="guide"><h2>${T.h}</h2><ol class="g-steps">${lis}</ol>
  <p class="g-more"><a href="${link}">${T.more} \u2190</a></p></section>`;
}

async function relatedHTML(env, info, lang) {
  if (!env.DB || !info || !info.cat) return "";
  try {
    await ensureSchema(env);
    const r = await env.DB.prepare(
      "SELECT pkg, name, icon FROM apps WHERE cat = ?1 AND pkg <> ?2 AND size IS NOT NULL ORDER BY updated_at DESC LIMIT 6"
    ).bind(info.cat, info.pkg).all();
    const rows = r.results || [];
    if (rows.length < 2) return "";
    const L = {
      en: { t: "Similar apps", ph: "From the same category in our catalog" },
      fa: { t: "جایگزین‌های مشابه", ph: "از همان دسته در کاتالوگ ما" },
      ar: { t: "بدائل مشابهة", ph: "من نفس التصنيف في فهرسنا" },
    }[lang];
    const pre = lang === "en" ? "/apk/" : "/" + lang + "/apk/";
    const cards = rows.map(a => `<a class="card" href="${pre}${esc(a.pkg)}" style="display:flex;align-items:center;gap:12px;padding:10px 14px;margin:6px 0">
      ${a.icon ? `<img src="${esc(a.icon)}" alt="${esc(a.t || a.name || a.pkg)}" referrerpolicy="no-referrer" loading="lazy" style="width:44px;height:44px;border-radius:10px" onerror="this.remove()">` : '<div class="ph" style="width:44px;height:44px"></div>'}
      <b style="font-size:14px">${esc(a.name || a.pkg)}</b></a>`).join("");
    return `<h2 style="font-size:17px;margin:24px 0 4px">${L.t}</h2><p class="meta" style="margin:0 0 8px">${L.ph}</p>${cards}`;
  } catch { return ""; }
}

function renderInfoBox(info, lang) {
  if (!info) return "";
  const L = {
    en: { title: "App information", version: "Version", cat: "Category", size: "Size", type: "File type", updated: "Updated", dev: "Developer", gp: "Available on Google Play", cur: "en-US" },
    fa: { title: "اطلاعات تکمیلی برنامه", version: "نسخه", cat: "دسته‌بندی", size: "حجم", type: "نوع فایل", updated: "آخرین بروزرسانی", dev: "توسعه‌دهنده", gp: "موجود در گوگل پلی", cur: "fa-IR" },
    ar: { title: "معلومات إضافية", version: "الإصدار", cat: "التصنيف", size: "الحجم", type: "نوع الملف", updated: "آخر تحديث", dev: "المطوّر", gp: "متوفر على جوجل بلاي", cur: "ar-EG" },
  }[lang];
  const rows = [];
  rows.push([L.version, info.version ? "v" + esc(info.version) : "—"]); // always show; backfill cron fills missing versions
  if (info.cat) rows.push([L.cat, catLangTitle(info.cat, lang)]);
  if (info.size) rows.push([L.size, fmtBytes(info.size)]);
  if (info.dev) rows.push([L.dev, info.dev]);
  rows.push([L.type, (info.type || "apk").toUpperCase()]);
  if (info.updated_at) { try { rows.push([L.updated, new Date(info.updated_at).toLocaleDateString(L.cur)]); } catch {} }
  const tr = rows.map(r => `<tr><td style="padding:7px 12px;color:var(--muted,#5c6b7f);font-size:13.5px;white-space:nowrap">${r[0]}</td><td style="padding:7px 12px;font-size:13.5px;font-weight:600">${esc(String(r[1]))}</td></tr>`).join("");
  return `<div style="margin:20px 0;border:1px solid var(--border,#e5e9f0);border-radius:14px;background:var(--card,#fff);overflow:hidden">
  <div style="padding:10px 14px;font-weight:700;font-size:15px;border-bottom:1px solid var(--border,#e5e9f0)">ℹ️ ${L.title}</div>
  <table style="width:100%;border-collapse:collapse">${tr}</table>
  <a href="https://play.google.com/store/apps/details?id=${esc(info.pkg)}" target="_blank" rel="noopener nofollow" style="display:flex;align-items:center;gap:8px;padding:10px 14px;border-top:1px solid var(--border,#e5e9f0);text-decoration:none;font-size:13.5px;color:var(--muted,#5c6b7f)">
  <span style="display:inline-flex;width:20px;height:20px;align-items:center;justify-content:center"><svg width="18" height="18" viewBox="0 0 512 512" xmlns="http://www.w3.org/2000/svg"><path fill="#00d7fe" d="M325.3 234.3L104.6 13l280.8 161.2-60.1 60.1zM47 0C34 6.8 25.3 19.2 25.3 35.3v441.3c0 16.1 8.7 28.5 21.7 35.3l256.6-256L47 0zm425.2 225.6l-58.9-34.1-65.7 64.5 65.7 64.5 60.1-34.1c18-14.3 18-46.5-1.2-60.8zM104.6 499l280.8-161.2-60.1-60.1L104.6 499z"/></svg></span>
  ${L.gp} <span style="margin-inline-start:auto">↗</span></a></div>`;
}

function renderRich(info, lang) {
  const desc = (info && (info.full || info.desc)) || null, shots = info && info.shots;
  let out = "";
  let story = null;
  if (info && info.story) {
    try { story = JSON.parse(info.story)[lang] || null; } catch { story = null; }
  }
  if (!story) story = appStory(lang, info || {});
  else story = [story];
  // نام بومی کنار نام انگلیسی در خط اول توضیحات (سئوی دوزبانه): WhatsApp (واتساپ)
  if (lang !== "en" && info && info.name && story.length && typeof story[0] === "string" && story[0].indexOf(info.name) !== -1) {
    const nat = lang === "fa" ? info.name_fa : info.name_ar;
    const faFix2 = (x) => lang === "fa" && x ? String(x).replace(/\u0648\u0627\u062a\u0633\u0627\u0628/g, "\u0648\u0627\u062a\u0633\u0627\u067e") : x;
    if (nat && nat !== info.name) story[0] = story[0].replace(info.name, info.name + " (" + nat + ")");
    if (lang === "fa") story = story.map(p => String(p).replace(/\u0648\u0627\u062a\u0633\u0627\u0628/g, "\u0648\u0627\u062a\u0633\u0627\u067e"));
  }
  if (story.length) {
    const t = lang === "fa" ? "درباره این اپلیکیشن" : lang === "ar" ? "عن هذا التطبيق" : "About this app";
    const ps = story.map(p => `<p style="line-height:1.9;color:var(--muted,#5c6b7f);font-size:14.5px;margin:0 0 10px">${esc(p)}</p>`).join("\n");
    out += `<h2 style="font-size:17px;margin:24px 0 8px">${t}</h2>${ps}\n`;
  }
  if (desc && lang === "en") {
    // Play text is English; per language-of-page rule it is shown on the
    // English page only until AI translations (story) exist for fa/ar.
    const sm = summarize(desc, lang);
    out += `<h2 style="font-size:17px;margin:24px 0 8px">Description summary</h2><p style="line-height:1.9;color:var(--muted,#5c6b7f);font-size:14.5px;margin:0">${esc(sm)}</p>\n`;
  }
  if (shots) {
    try {
      const list = JSON.parse(shots).filter(u => typeof u === "string" && u.indexOf("http") === 0).slice(0, 6);
      if (list.length) {
        const t = lang === "fa" ? "اسکرین‌شات‌ها" : lang === "ar" ? "لقطات الشاشة" : "Screenshots";
        out += `<h2 style="font-size:17px;margin:24px 0 8px">${t}</h2><div style="display:flex;gap:10px;overflow-x:auto;padding-bottom:6px">\n`;
        for (const u of list) out += `<img src="${esc(u)}" alt="${esc((info.name || info.pkg || "app") + " screenshot")}" referrerpolicy="no-referrer" loading="lazy" style="height:300px;border-radius:10px;flex-shrink:0" onerror="this.remove()">\n`;
        out += `</div>\n`;
      }
    } catch {}
  }
  return out;
}

async function handleAppPage(pkg, env, ctx) {
  if (!env.DB) { // no DB bound yet: resolve live and still show something
    try {
      const live = await getPureCached(env, ctx, pkg);
      var info = { pkg, ...live };
    } catch { return new Response("Not found", { status: 404 }); }
  } else {
    await ensureSchema(env);
    const r = await env.DB.prepare("SELECT * FROM apps WHERE pkg = ?1").bind(pkg).first();
    if (!r || !r.name) {
      try {
        const live = await getPureCached(env, ctx, pkg);
        await upsertApp(env, { pkg, ...live });
        var info = { pkg, ...live };
      } catch { return new Response("Not found", { status: 404 }); }
    } else {
      var info = { pkg, name: r.name, name_fa: r.name_fa, name_ar: r.name_ar, version: r.version, icon: r.icon, size: r.size, type: r.type, cat: r.cat, desc: r.desc, shots: r.shots, full: r.full, story: r.story, dev: r.dev, updated_at: r.updated_at };
      ctx.waitUntil((async () => {
      try {
        if (!r.full || !r.dev) { const play = await probePlayCached(env, ctx, pkg); if (play && (play.full || play.cat)) await env.DB.prepare("UPDATE apps SET full = COALESCE(?1, full), cat = COALESCE(?2, cat), desc = COALESCE(?3, desc), shots = COALESCE(?4, shots), dev = COALESCE(?5, dev) WHERE pkg = ?6").bind(play.full || null, play.cat || null, play.desc || null, play.shots || null, play.dev || null, pkg).run(); }
        const live = await getPureCached(env, ctx, pkg); await upsertApp(env, { pkg, ...live });
      } catch {}
    })());
    }
  }
  const hasFile = !!(info.size || info.type);
  const rel = await relatedHTML(env, info, "en");
  const size = fmtBytes(info.size);
  const type = (info.type || "apk").toUpperCase();
  const html = `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="google-site-verification" content="GMt5evlWC0AlxEvWu6giddltqH9qjeiEOxLu9ebq3XY">
<title>Download ${esc(info.name || pkg)} APK ${esc(info.version || "")} for Android (Latest Version) | apkha.ir</title>
<meta name="description" content="Download ${esc(info.name || pkg)} ${esc(info.version || "")} APK (${type}${size ? ", " + esc(size) : ""}) for Android — direct download from apkha.ir, no VPN needed. Latest version, always updated.">
<meta property="og:type" content="website">
<meta property="og:site_name" content="APKHA">
<meta property="og:title" content="Download ${esc(info.name || pkg)} APK ${esc(info.version || "")} — apkha.ir">
<meta property="og:description" content="Direct download of ${esc(info.name || pkg)} ${esc(info.version || "")} (${type}${size ? ", " + esc(size) : ""}) — free, no VPN.">
<meta property="og:image" content="${esc(info.icon || "https://apkha.ir/assets/og.png")}">
<meta name="twitter:card" content="summary">
<link rel="canonical" href="https://apkha.ir/apk/${esc(pkg)}">
<link rel="alternate" hreflang="en" href="https://apkha.ir/apk/${esc(pkg)}">
<link rel="alternate" hreflang="fa" href="https://apkha.ir/fa/apk/${esc(pkg)}">
<link rel="alternate" hreflang="ar" href="https://apkha.ir/ar/apk/${esc(pkg)}">
<link rel="alternate" hreflang="x-default" href="https://apkha.ir/apk/${esc(pkg)}">
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0f172a">
<link rel="stylesheet" href="/assets/style.css">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"SoftwareApplication","name":"${esc(info.name || pkg)}","operatingSystem":"Android","applicationCategory":"MobileApplication","softwareVersion":"${esc(info.version || "")}","fileSize":"${esc(size || "")}","offers":{"@type":"Offer","price":"0","priceCurrency":"USD"}}</script>
${gaSnippet(env)}<script>if("serviceWorker" in navigator)navigator.serviceWorker.register("/sw.js").catch(function(){});</script></head><body><main class="container">
<div class="sticky-top" style="display:flex;justify-content:space-between;align-items:center"><a href="/" style="text-decoration:none;color:inherit">← apkha.ir</a>${menuHTML("en")}</div>
<div class="app" style="margin-top:16px">
  ${info.icon ? `<img src="${esc(info.icon)}" alt="${esc(info.name || pkg)} icon" referrerpolicy="no-referrer" style="width:84px;height:84px;border-radius:16px" onerror="this.remove()">` : '<div class="ph"></div>'}
${breadcrumbHTML(info, "en")}
  <div><h1 style="font-size:20px;margin:0">Download ${esc(info.name || pkg)} APK for Android (Latest Version)</h1>
  <p class="meta" style="margin:6px 0 0">${esc(pkg)} · <span class="tag">${type}</span>${info.version ? " · v" + esc(info.version) : ""}${size ? " · " + esc(size) : ""}</p></div>
</div>
${hasFile ? `<p style="margin:16px 0"><a class="dl-btn" href="/api/pdl?p=${esc(pkg)}">⬇ Download APK</a></p>` : `<p class="warn">⏳ This app is being prepared — our fetch engine is retrieving the file. It is usually ready within a few hours; please check back soon.</p>`}
${renderInfoBox(info, "en")}${renderRich(info, "en")}${guideHTML(info, "en")}${rel}
${await footerHTML(env, "en")}<p class="meta">Free · Official file · Direct download — served from apkha.ir</p>
<script src="/assets/app.js?v=120" defer></script></main></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8",
    "cache-control": "public, max-age=600" } });
}

/* ---------- unified trilingual home (one template, three languages) ---------- */
const HOME_LABELS = {
  en: { html:"en", dir:"ltr", tag:"Free APK Downloader — <span style=\"color:#2563eb\">No VPN Needed</span>",
        sub:"Paste a Google Play link or package name — the file downloads right here.",
        btn:"Get Download Link", newest:"🆕 Latest apps", games:"🎮 New games", discover:"🔥 Discover apps",
        guides:"📚 Guides", guidesSub:"Step-by-step tutorials — download & install without a VPN",
        empty:"Catalog is warming up… refresh in a minute.",
        faLink:"فارسی", arLink:"عربي", home:"/" },
  fa: { html:"fa", dir:"rtl", tag:"دانلودر APK (APK Downloader) — <span style=\"color:#2563eb\">بدون فیلترشکن</span>",
        sub:"لینک گوگل پلی یا نام پکیج را بچسبانید — فایل همین‌جا آماده می‌شود.",
        btn:"دریافت لینک دانلود", newest:"🆕 جدیدترین اپلیکیشن‌ها", games:"🎮 بازی‌های جدید", discover:"🔥 کشف کنید",
        guides:"📚 راهنماها", guidesSub:"آموزش قدم‌به‌قدم دانلود و نصب بدون فیلترشکن",
        empty:"کاتالوگ در حال گرم شدن است… یک دقیقه دیگر رفرش کنید.",
        faLink:"English", arLink:"عربي", home:"/fa/" },
  ar: { html:"ar", dir:"rtl", tag:"تحميل تطبيقات أندرويد (APK Downloader) — <span style=\"color:#2563eb\">دون VPN</span>",
        sub:"ضع رابط تطبيق من جوجل بلاي أو اسم الحزمة — والملف يتحمل هنا مباشرة.",
        btn:"احصل على رابط التحميل", newest:"🆕 أحدث التطبيقات", games:"🎮 ألعاب جديدة", discover:"🔥 اكتشف التطبيقات",
        guides:"📚 الأدلة", guidesSub:"دروس خطوة بخطوة للتحميل والتثبيت بدون VPN",
        empty:"الفهرس أثناء التسخين… حدّث الصفحة بعد قليل.",
        faLink:"English", arLink:"فارسی", home:"/ar/" },
};
const GUIDE_LINKS = {
  en: [["/guides/download-apk-without-vpn-en.html","Download APKs without a VPN"], ["/guides/xapk-en.html","What is an XAPK?"]],
  fa: [["/guides/download-apk-without-vpn.html","دانلود APK بدون فیلترشکن"], ["/guides/xapk-fa.html","فایل XAPK چیست؟"]],
  ar: [["/guides/download-apk-without-vpn-ar.html","تحميل APK بدون VPN"], ["/guides/xapk-ar.html","ما هو ملف XAPK؟"]],
};
const POPULAR = ["com.whatsapp", "com.instagram.android", "org.telegram.messenger", "com.openai.chatgpt", "com.google.android.youtube", "com.netflix.mediaclient", "com.snapchat.android", "com.duolingo"];


function gaSnippet(env) {
  if (!env || !env.GA_ID) return "";
  const id = String(env.GA_ID).trim();
  return `<script async src="https://www.googletagmanager.com/gtag/js?id=${id}"><\/script><script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','${id}');</script>`;
}

function popularChips(lang, rows) {
  const L = {
    en: { t: "Popular searches", ph: "Try one of these" },
    fa: { t: "جستجوهای پرطرفدار", ph: "یکی از این‌ها را امتحان کنید" },
    ar: { t: "الأكثر بحثاً", ph: "جرّب أحد هذه" },
  }[lang];
  if (!rows || !rows.length) return "";
  const chips = rows.map(a => `<a class="card" href="${lang === "en" ? "/apk/" : "/" + lang + "/apk/"}${esc(a.pkg)}" style="display:inline-block;padding:6px 12px;margin:4px 4px 0 0;border-radius:999px;font-size:13px">${esc(a.name || a.pkg)}</a>`).join("");
  return `<h2 style="font-size:16px;margin:20px 0 8px">${L.t}</h2><p class="meta" style="margin:0 0 6px">${L.ph}</p><div>${chips}</div>`;
}

async function renderHomeShared(lang, env, ctx) {
  const L = HOME_LABELS[lang], prefix = lang === "en" ? "" : "/" + lang;
  await ensureSchema(env);
  let apps = [], games = [];
  if (env.DB) {
    try {
      const r = await env.DB.prepare("SELECT pkg, name, version, icon, type, size, cat, updated_at FROM apps WHERE size IS NOT NULL AND (cat IS NULL OR cat NOT LIKE 'GAME%') ORDER BY updated_at DESC LIMIT 24").all();
      apps = r.results || [];
      const g = await env.DB.prepare("SELECT pkg, name, version, icon, type, size, cat FROM apps WHERE cat LIKE 'GAME%' AND size IS NOT NULL ORDER BY updated_at DESC LIMIT 12").all();
      games = g.results || [];
    } catch {}
  }
  const card = (x) => `<a class="store-card" href="${prefix}/apk/${esc(x.pkg)}" style="flex-shrink:0;width:104px;min-width:104px;display:flex;flex-direction:column;align-items:center;text-align:center;padding:10px 8px">
    ${x.icon ? `<img src="${esc(x.icon)}" alt="${esc(x.name || x.pkg)}" referrerpolicy="no-referrer" loading="lazy" onerror="this.remove()">` : '<div class="ph"></div>'}
    <b>${esc(x.name || x.pkg)}</b><small class="meta">${x.cat ? esc(catLangTitle(x.cat, lang)) : esc(x.pkg)}</small></a>`;
  const strip = (list) => list.map(card).join("");
  const artsAll = await latestArticles(env, lang, 12);
  const artsTitle = lang === "en" ? "📰 Latest guides" : lang === "fa" ? "📰 جدیدترین مقاله‌ها" : "📰 أحدث المقالات";
    const artsSpan = (await latestArticles(env, lang, 3)).map(a => `<a href="${lang==="en"?"/guides/apps/":"/"+lang+"/guides/apps/"}${a.pkg}" style="color:var(--accent);text-decoration:none">${esc(a.t)}</a>`).join(" · ") || `<span>${lang==="en"?"soon":lang==="fa"?"به‌زودی":"قريباً"}</span>`;
const html = `<!doctype html><html lang="${L.html}" dir="${L.dir}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="google-site-verification" content="GMt5evlWC0AlxEvWu6giddltqH9qjeiEOxLu9ebq3XY">
<title>apkha — ${lang==="en"?"Free APK Downloader for Android — No VPN Needed":lang==="fa"?"دانلودر APK — دانلود رایگان اپ اندروید بدون فیلترشکن":"APK Downloader — تحميل مجاني لملفات APK بدون VPN"}</title>
<meta name="description" content="${lang==="en"?"APKHA is a free APK Downloader — download any Google Play app as APK or XAPK, direct and fast from apkha.ir, no VPN or Google account needed.":lang==="fa"?"APKHA یک APK Downloader رایگان است — دانلود مستقیم و سریع فایل APK و XAPK هر اپلیکیشن اندرویدی از apkha.ir — بدون VPN و بدون اکانت گوگل.":"APKHA مُنزِّل APK مجاني — تحميل ملفات APK و XAPK لأي تطبيق مباشرةً وسريعاً من apkha.ir دون VPN أو حساب جوجل."}">
<link rel="canonical" href="https://apkha.ir/${lang==="en"?"":lang+"/"}">
<link rel="alternate" hreflang="en" href="https://apkha.ir/">
<link rel="alternate" hreflang="fa" href="https://apkha.ir/fa/">
<link rel="alternate" hreflang="ar" href="https://apkha.ir/ar/">
<link rel="alternate" hreflang="x-default" href="https://apkha.ir/">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"APKHA","alternateName":"apkha.ir","url":"https://apkha.ir/","inLanguage":["en","fa","ar"],"potentialAction":{"@type":"SearchAction","target":{"@type":"EntryPoint","urlTemplate":"https://apkha.ir/search?q={search_term_string}"},"query-input":"required name=search_term_string"}}</script>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0f172a">
<link rel="stylesheet" href="/assets/style.css">
<meta property="og:site_name" content="APKHA">
<meta property="og:type" content="website">
<meta property="og:url" content="https://apkha.ir/${lang==="en"?"":lang+"/"}">
<meta property="og:title" content="${lang==="en"?"APKHA — Free APK Downloader for Android — No VPN Needed":lang==="fa"?"APKHA — دانلودر APK رایگان اندروید بدون فیلترشکن":"APKHA — مُنزِّل APK مجاني لأندرويد بدون VPN"}">
<meta property="og:description" content="${lang==="en"?"Download any Google Play app as APK or XAPK, direct and free from apkha.ir — no VPN, no Google account needed.":lang==="fa"?"دانلود مستقیم و رایگان فایل APK و XAPK هر اپلیکیشن اندرویدی از apkha.ir — بدون VPN و بدون اکانت گوگل.":"تحميل أي تطبيق من جوجل بلاي بصيغة APK أو XAPK مباشرةً ومجاناً من apkha.ir — دون VPN أو حساب جوجل."}">
<meta property="og:image" content="https://apkha.ir/assets/og.png">
<link rel="apple-touch-icon" href="/assets/og.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${lang==="en"?"APKHA — Free APK Downloader":lang==="fa"?"APKHA — دانلودر APK رایگان":"APKHA — مُنزِّل APK مجاني"}">
<meta name="twitter:image" content="https://apkha.ir/assets/og.png">
${gaSnippet(env)}<script>if("serviceWorker" in navigator)navigator.serviceWorker.register("/sw.js").catch(function(){});</script></head><body><main class="container">
<header class="sticky-top" style="display:flex;align-items:center;justify-content:space-between;padding-block:14px">
  <a href="${L.home}" style="display:inline-flex;align-items:center;text-decoration:none"><img src="/assets/logo.svg" alt="APKHA" style="height:36px"></a>
  <nav class="meta" style="display:flex;gap:10px;align-items:center">
    <a href="${lang==="en"?"/search":"/search?lang="+lang}" style="text-decoration:none;font-size:1.2rem" title="Search" aria-label="Search">🔍</a>
    <details class="langsw" style="position:relative">
      <summary style="list-style:none;cursor:pointer;display:inline-flex;align-items:center;gap:6px;background:#fff;border:1px solid var(--line,#e3e8ee);border-radius:10px;padding:6px 10px;font-size:1.05rem;box-shadow:0 2px 8px rgba(20,40,80,.06)">🌐<b style="font-size:.85rem;color:var(--fg,#1c2733)">${lang.toUpperCase()}</b><span style="font-size:.7rem;color:var(--muted,#5c6b7f)">▾</span></summary>
      <div style="position:absolute;inset-inline-end:0;background:#fff;border:1px solid var(--line,#e3e8ee);border-radius:10px;padding:6px 0;min-width:110px;box-shadow:0 6px 18px rgba(20,40,80,.12);z-index:10;display:flex;flex-direction:column">
        <a href="/" style="padding:6px 14px;text-decoration:none;color:var(--fg,#1c2733)">English</a>
        <a href="/fa/" style="padding:6px 14px;text-decoration:none;color:var(--fg,#1c2733)">فارسی</a>
        <a href="/ar/" style="padding:6px 14px;text-decoration:none;color:var(--fg,#1c2733)">العربية</a>
      </div>
    </details>
    ${menuHTML(lang)}
  </nav>
</header>
<section class="hero">
  <h1>${L.tag}</h1>
  <p class="meta">${L.sub}</p>
  <form id="dl-form" class="box" autocomplete="off" style="margin:14px 0;display:flex;flex-direction:column;gap:10px;max-width:560px">
    <input id="pkg" name="pkg" type="text" inputmode="url" placeholder="https://play.google.com/store/apps/details?id=… or com.whatsapp"
      style="padding:12px;width:100%;box-sizing:border-box;border:1px solid var(--border,#ddd);border-radius:12px">
    <button id="go" class="dl-btn" style="padding:12px 18px;width:100%">${L.btn}</button>
  </form>
  <div id="result" class="result" hidden aria-live="polite"></div>
</section>
<section style="margin:18px 0;line-height:1.9;font-size:.95rem">
${lang==="en"?`<p>APKHA is a <strong>free APK downloader for Android</strong> that lets you install any Google Play application without a VPN or a Google account. Paste a Play Store link or a package name such as <em>com.whatsapp</em> above, and the site finds the newest APK or XAPK file for you — direct, fast and completely free. It works everywhere, including networks where Google Play is unavailable, so you never need a VPN to get your favorite apps — <strong>no VPN needed</strong>, ever.</p>
<p>Every listing shows the <strong>latest version and file size</strong>, and each guide walks beginners through the app step by step. Whether you want WhatsApp, Telegram, Spotify or games, apkha.ir delivers clean APK files straight to your phone — <a href="https://play.google.com/store/apps" rel="noopener" target="_blank" style="color:var(--accent)">apps from Google Play</a>, minus the restrictions.
<div style="max-height:320px;overflow-y:auto;overflow-x:hidden;padding:12px;border:1px solid var(--border,#e3e8ee);border-radius:14px;margin-top:10px">
<h2 style="font-size:16px;margin:14px 0 4px">How to download an APK in 3 steps</h2>
<p>Step 1: open the Google Play page of the app you want and copy its address, or simply type the package name. Step 2: paste it into the search box above and press the download button. Step 3: within seconds apkha.ir resolves the newest APK or XAPK and starts your direct download — install it like any normal Android file. No registration, no waiting rooms, no hidden fees.</p>
<h2 style="font-size:16px;margin:14px 0 4px">Why choose apkha.ir?</h2>
<p>apkha.ir is built to be the simplest <strong>APK downloader without VPN</strong> for everyone. The catalog covers thousands of applications and games across communication, social media, music, video, productivity and finance categories, refreshed automatically so version details stay current. Three-language guides in Persian, Arabic and English help beginners master popular apps, and the clean lightweight design loads fast even on slow connections. Bookmark apkha.ir once and you will never struggle to install an Android app again.</p>`:lang==="fa"?`<p>APKHA یک <strong>دانلودر APK رایگان برای اندروید</strong> است که به شما اجازه می‌دهد هر اپلیکیشن گوگل پلی را بدون فیلترشکن و بدون اکانت گوگل نصب کنید. کافی است لینک صفحهٔ اپ در پلی استور یا نام پکیج آن (مثل <em>com.whatsapp</em>) را در کادر بالا بگذارید تا سایت، جدیدترین فایل APK یا XAPK را مستقیم، سریع و کاملاً رایگان برایتان پیدا کند. این سرویس روی همهٔ شبکه‌ها کار می‌کند و به هیچ فیلترشکنی نیاز ندارید.</p>
<p>در هر صفحه، <strong>آخرین نسخه و حجم فایل</strong> مشخص است و هر راهنما، کار با اپ را قدم‌به‌قدم برای کاربر مبتدی توضیح می‌دهد. از واتساپ و تلگرام تا اسپاتیفای و بازی‌ها — apkha.ir فایل تمیز APK را مستقیم به گوشی شما می‌رساند؛ اپ‌های <a href="https://play.google.com/store/apps" rel="noopener" target="_blank" style="color:var(--accent)">گوگل پلی</a>، بدون محدودیت.
<div style="max-height:320px;overflow-y:auto;overflow-x:hidden;padding:12px;border:1px solid var(--border,#e3e8ee);border-radius:14px;margin-top:10px">
<h2 style="font-size:16px;margin:14px 0 4px">دانلود APK در ۳ قدم</h2>
<p>قدم ۱: صفحهٔ اپ موردنظر را در گوگل پلی باز کنید و آدرس آن را کپی کنید، یا به‌سادگی نام پکیج را بنویسید. قدم ۲: آن را در کادر جستجوی بالا بگذارید و دکمهٔ دانلود را بزنید. قدم ۳: در چند ثانیه apkha.ir جدیدترین فایل APK یا XAPK را پیدا می‌کند و دانلود مستقیم شروع می‌شود — آن را مثل هر فایل اندرویدی معمولی نصب کنید. بدون ثبت‌نام، بدون اتاق انتظار، بدون هزینهٔ پنهان.</p>
<h2 style="font-size:16px;margin:14px 0 4px">چرا apkha.ir؟</h2>
<p>apkha.ir ساده‌ترین <strong>دانلودر APK بدون فیلترشکن</strong> برای همه است. کاتالوگ ما هزاران اپلیکیشن و بازی را در دسته‌های ارتباطی، شبکه‌های اجتماعی، موسیقی، ویدیو، بهره‌وری و مالی پوشش می‌دهد و به‌صورت خودکار به‌روز می‌شود تا اطلاعات نسخه‌ها همیشه تازه بماند. راهنماهای سه‌زبانهٔ فارسی و عربی و انگلیسی به کاربران مبتدی کمک می‌کنند اپ‌های محبوب را خوب یاد بگیرند و طراحی سبک سایت حتی روی اینترنت کند هم سریع باز می‌شود. یک بار apkha.ir را بوکمارک کنید و دیگر برای نصب اپ اندرویدی هیچ‌وقت به مشکل نخورید.</p>`:`<p>APKHA هو <strong>مُنزِّل APK مجاني لأندرويد</strong> يتيح لك تثبيت أي تطبيق من جوجل بلاي دون VPN ودون حساب جوجل. الصق رابط صفحة التطبيق في المتجر أو اسم الحزمة (مثل <em>com.whatsapp</em>) في المربع أعلاه، وسيعثر الموقع على أحدث ملف APK أو XAPK لك — مباشرةً وسريعاً ومجاناً تماماً. تعمل الخدمة على جميع الشبكات، فلا تحتاج إلى VPN للحصول على تطبيقاتك المفضلة.</p>
<p>تعرض كل صفحة <strong>أحدث إصدار وحجم الملف</strong>، ويشرح كل دليل عمل التطبيق خطوة بخطوة للمبتدئين. من واتساب وتيليغرام إلى سبوتيفاي والألعاب — يوصل apkha.ir ملفات APK نظيفة إلى هاتفك مباشرةً؛ تطبيقات <a href="https://play.google.com/store/apps" rel="noopener" target="_blank" style="color:var(--accent)">جوجل بلاي</a> بدون قيود.
<div style="max-height:320px;overflow-y:auto;overflow-x:hidden;padding:12px;border:1px solid var(--border,#e3e8ee);border-radius:14px;margin-top:10px">
<h2 style="font-size:16px;margin:14px 0 4px">تحميل APK في ٣ خطوات</h2>
<p>الخطوة ١: افتح صفحة التطبيق في جوجل بلاي وانسخ عنوانها، أو اكتب اسم الحزمة فقط. الخطوة ٢: الصقها في مربع البحث أعلاه واضغط زر التحميل. الخطوة ٣: خلال ثوانٍ يجد apkha.ir أحدث ملف APK أو XAPK ويبدأ التحميل المباشر — ثبّته كأي ملف أندرويد عادي. بلا تسجيل، بلا غرف انتظار، بلا رسوم خفية.</p>
<h2 style="font-size:16px;margin:14px 0 4px">لماذا apkha.ir؟</h2>
<p>صُمم apkha.ir ليكون <strong>مُنزِّل APK بدون VPN</strong> الأبسط للجميع. يغطي الكتالوغ آلاف التطبيقات والألعاب في فئات التواصل والشبكات الاجتماعية والموسيقى والفيديو والإنتاجية والتمويل، ويتحدث تلقائياً لتبقى تفاصيل الإصدارات محدثة دائماً. تساعد الأدلة بثلاث لغات (العربية والفارسية والإنجليزية) المبتدئين على إتقان التطبيقات الشهيرة، ويفتح التصميم الخفيف بسرعة حتى على الاتصالات البطيئة. احفظ apkha.ir في المفضلة مرة واحدة وستنسى صعوبة تثبيت تطبيقات أندرويد للأبد.</p>`}
<h2 style="font-size:16px;margin:14px 0 4px">${lang==="en"?"APK or XAPK — what is the difference?":lang==="fa"?"APK یا XAPK — تفاوت چیست؟":"‏APK أو XAPK — ما الفرق؟"}</h2>
<p>${lang==="en"?"An APK file is the standard Android installer package, while an XAPK is a bundle that also carries extra data files (obb) used by large games. apkha.ir supports both: the resolver detects the correct format automatically and gives you the newest file with its exact size, so you never install an outdated or incomplete package. If a game asks for additional data after installation, simply download its XAPK from the same page and install it — no extra tools are needed.":lang==="fa"?"فایل APK بستهٔ نصب استاندارد اندروید است و XAPK بستنی است که علاوه بر فایل اصلی، داده‌های اضافی (obb) بازی‌های بزرگ را هم همراه خود دارد. apkha.ir هر دو را پشتیبانی می‌کند: سیستم ما فرمت درست را خودکار تشخیص می‌دهد و جدیدترین فایل را با حجم دقیق به شما می‌دهد تا هیچ‌وقت بستهٔ ناقص یا قدیمی نصب نکنید. اگر بازی‌ای بعد از نصب دادهٔ اضافی خواست، کافی است XAPK آن را از همان صفحه دانلود و نصب کنید — به ابزار دیگری نیاز ندارید.":"ملف APK هو حزمة التثبيت القياسية لأندرويد، بينما XAPK حزمة تحمل أيضاً ملفات البيانات الإضافية (obb) للألعاب الكبيرة. يدعم apkha.ir كليهما: يكتشف النظام التنسيق الصحيح تلقائياً ويعطيك أحدث ملف بحجمه الدقيق، فلن تثبت حزمة قديمة أو ناقصة. إذا طلب لعبةٌ بياناتٍ إضافية بعد التثبيت، فحمّل ملف XAPK من الصفحة نفسها وثبته — لا تحتاج إلى أدوات أخرى."}</p>
<h2 style="font-size:16px;margin:14px 0 4px">${lang==="en"?"Frequently asked questions about downloading APKs":lang==="fa"?"سوال‌های پرتکرار دربارهٔ دانلود APK":"أسئلة متكررة عن تحميل ملفات APK"}</h2>
<p>${lang==="en"?"Is it safe to download APK files from apkha.ir? Yes — every file is taken directly from the official Google Play catalog without any modification, re-signing or added files, and the exact version and size are shown on each page. Do I need a Google account? No, nothing is registered and nothing is stored about you. Does it work on slow networks? The site is deliberately lightweight, so even a slow mobile connection opens it quickly. Can I use it on any Android phone? Yes, any modern Android version works, and popular apps like WhatsApp, Telegram, Instagram and Spotify all have ready pages with step-by-step beginner guides.":lang==="fa"?"دانلود APK از apkha.ir امن است؟ بله — هر فایل مستقیماً از کاتالوگ رسمی گوگل پلی گرفته می‌شود بدون هیچ تغییری، بدون امضای مجدد و بدون فایل اضافه؛ نسخه و حجم دقیق هم در هر صفحه مشخص است. اکانت گوگل لازم است؟ نه، هیچ ثبت‌نامی لازم نیست و هیچ اطلاعاتی از شما ذخیره نمی‌شود. روی اینترنت کند کار می‌کند؟ سایت عمداً سبک ساخته شده تا حتی با اینترنت کند موبایل هم سریع باز شود. روی هر گوشی اندرویدی کار می‌کند؟ بله، هر اندروید به‌روزی کار می‌کند و اپ‌های محبوبی مثل واتساپ، تلگرام، اینستاگرام و اسپاتیفای همه صفحهٔ آماده با راهنمای قدم‌به‌قدم مبتدی دارند.":"هل تحميل APK من apkha.ir آمن؟ نعم — يأتي كل ملف مباشرةً من كتالوج جوجل بلاي الرسمي دون أي تعديل أو إعادة توقيع أو ملفات مضافة، ويُعرض الإصدار والحجم الدقيق في كل صفحة. هل أحتاج إلى حساب جوجل؟ لا، لا يوجد تسجيل ولا نحفظ أي بيانات عنك. هل يعمل على الشبكات البطيئة؟ الموقع خفيف عمداً حتى يفتح بسرعة على الاتصال البطيء. هل يعمل على أي هاتف؟ نعم، يعمل على أي إصدار أندرويد حديث، وكل التطبيقات الشهيرة مثل واتساب وتيليغرام وإنستغرام وسبوتيفاي لها صفحات جاهزة مع أدلة خطوة بخطوة للمبتدئين."}</p>
</div>
</section>
${popularChips(lang, apps)}
<h2>${L.newest}</h2>
<div dir="${L.dir}" style="display:flex;gap:8px;overflow-x:auto;padding:4px 0 8px;scrollbar-width:thin">${strip(apps) || `<p class="meta">${L.empty}</p>`}</div>
${games.length ? `<h2>${L.games}</h2>
<div dir="${L.dir}" style="display:flex;gap:8px;overflow-x:auto;padding:4px 0 8px;scrollbar-width:thin">${strip(games)}</div>` : ""}
${artsAll.length ? `<h2>${artsTitle}</h2>
<div dir="${L.dir}" style="display:flex;gap:8px;overflow-x:auto;padding:4px 0 8px;scrollbar-width:thin">${artsAll.map(a => `<a class="store-card" href="${lang==="en"?"/guides/apps/":"/"+lang+"/guides/apps/"}${esc(a.pkg)}" style="flex-shrink:0;width:104px;min-width:104px;display:flex;flex-direction:column;align-items:center;text-align:center;padding:10px 8px">${a.icon ? `<img src="${esc(a.icon)}" alt="${esc(a.t || a.aname || a.pkg)}" referrerpolicy="no-referrer" loading="lazy" style="width:56px;height:56px;border-radius:12px" onerror="this.remove()">` : '<div class="ph" style="width:56px;height:56px"></div>'}<span style="font-weight:600;font-size:12.5px;line-height:1.5">${esc(a.t || a.aname || a.pkg)}</span></a>`).join("")}</div>` : ""}
<h2>${L.guides}</h2>
<p class="meta" style="margin-top:4px">${L.guidesSub}</p>
<div class="grid3" dir="${L.dir}">
${GUIDE_LINKS[lang].map(([u, t]) => `<a class="store-card" href="${u}" style="justify-content:flex-start"><span style="font-weight:600">${t}</span></a>`).join("\n")}
</div>
<footer class="meta" style="margin:30px 0 20px;display:flex;flex-wrap:wrap;gap:10px;justify-content:center">
  <span>apkha.ir · ${lang==="en"?"free & fast Android downloads":lang==="fa"?"دانلود مستقیم و رایگان":"تحميل مباشر ومجاني"}</span>
  <a href="${lang==="en"?"/faq-en":lang==="fa"?"/faq":"/ar/faq.html"}">${lang==="en"?"FAQ":lang==="fa"?"سوالات متداول":"الأسئلة الشائعة"}</a>
  <a href="${lang==="en"?"/guides/en.html":lang==="fa"?"/guides/fa.html":"/guides/ar.html"}">${lang==="en"?"Guides":lang==="fa"?"راهنماها":"الأدلة"}</a>
  <a href="${lang==="en"?"/dmca.html":"/"+lang+"/dmca.html"}">DMCA</a>
  <a href="${lang==="en"?"/privacy.html":"/"+lang+"/privacy.html"}">${lang==="en"?"privacy":lang==="ar"?"سياسة الخصوصية":"حریم خصوصی"}</a>
  <a href="${lang==="en"?"/contact.html":"/"+lang+"/contact.html"}">${lang==="en"?"Contact us":lang==="ar"?"اتصل بنا":"تماس با ما"}</a>
  <a href="${lang==="en"?"/about.html":"/"+lang+"/about.html"}">${lang==="en"?"About us":lang==="ar"?"عن الموقع":"دربارهٔ ما"}</a>
</footer>
<footer class="meta" style="margin:0 0 20px;display:flex;flex-wrap:wrap;gap:10px;justify-content:center" id="latarts"><span>${lang==="en"?"Latest app guides:":lang==="fa"?"آخرین راهنماهای اپ‌ها:":"أحدث الأدلة:"}</span>${artsSpan}</footer><footer style="display:none"><span id="yr"></span>
</footer>
<script src="/assets/app.js?v=120" defer></script>
</main></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8",
    "cache-control": "public, max-age=300" } });
}
async function handleHome(url, env, ctx) { return renderHomeShared("en", env, ctx); }
async function handleFaHome(url, env, ctx) { return renderHomeShared("fa", env, ctx); }
async function handleArHome(url, env, ctx) { return renderHomeShared("ar", env, ctx); }

async function handleSearchPage(url, env, ctx) {
  const q = (url.searchParams.get("q") || "").trim();
  const lang = url.searchParams.get("lang") === "fa" || url.searchParams.get("lang") === "ar" ? url.searchParams.get("lang") : "en";
  const prefix = lang === "en" ? "" : "/" + lang;
  const T = {
    en: { dir:"ltr", title:'Search', ph:"app name or package", btn:"Search",
          empty:'No apps in catalog match. Try resolving a Google Play link on the home page — it gets added automatically.', home:"/", back:"← Home" },
    fa: { dir:"rtl", title:'جستجو', ph:"نام اپلیکیشن یا نام پکیج", btn:"جستجو",
          empty:'اپی در کاتالوگ پیدا نشد. لینک گوگل پلی را در صفحه اصلی وارد کنید — خودکار اضافه می‌شود.', home:"/fa/", back:"← صفحه اصلی" },
    ar: { dir:"rtl", title:'بحث', ph:"اسم التطبيق أو اسم الحزمة", btn:"بحث",
          empty:'لا يوجد تطبيق مطابق في الفهرس. جرّب رابط جوجل بلاي في الصفحة الرئيسية — يُضاف تلقائياً.', home:"/ar/", back:"← الصفحة الرئيسية" },
  }[lang];
  let rows = [];
  if (env.DB && q) {
    await ensureSchema(env);
    const needle = q.toLowerCase();
    // جستجوی دومرحله‌ای سه‌زبانه — جلوگیری از تطابق کاذب (مثل «واتساب» که فقط داخل توضیح اپ دیگری آمده)
    // مرحله ۱: تطابق در خودِ نام‌ها (انگلیسی/فارسی/عربی) — اگر نتیجه داشت، فقط همان‌ها
    const nq = await env.DB.prepare(
      `SELECT pkg, name, version, icon, size, type FROM apps
       WHERE instr(lower(name), ?1) > 0 OR instr(lower(pkg), ?1) > 0
          OR (name_fa IS NOT NULL AND instr(lower(name_fa), ?1) > 0)
          OR (name_ar IS NOT NULL AND instr(lower(name_ar), ?1) > 0)
       ORDER BY updated_at DESC LIMIT 40`
    ).bind(needle).all();
    rows = nq.results || [];
    // مرحله ۲ (فقط اگر مرحله ۱ خالی بود): متن بومی اپ‌ها + متن مقاله‌ها؛ زودتر دیدنِ عبارت = مرتبط‌تر
    if (!rows.length) {
      const sq = await env.DB.prepare(
        `SELECT pkg, name, version, icon, size, type,
                min(coalesce(nullif(instr(lower(coalesce(story, '')), ?1), 0), 99999),
                    coalesce(nullif((SELECT min(instr(lower(body), ?1)) FROM articles WHERE articles.pkg = apps.pkg AND instr(lower(body), ?1) > 0), 0), 99999)) AS pos
         FROM apps
         WHERE instr(lower(coalesce(story, '')), ?1) > 0
            OR pkg IN (SELECT pkg FROM articles WHERE instr(lower(body), ?1) > 0)
         ORDER BY pos ASC LIMIT 40`
      ).bind(needle).all();
      rows = sq.results || [];
    }
  }
  const items = rows.map(x => `<li style="margin:10px 0">
    <a href="${prefix}/apk/${esc(x.pkg)}" style="display:flex;gap:10px;align-items:center;color:inherit;text-decoration:none">
      ${x.icon ? `<img src="${esc(x.icon)}" width="44" height="44" referrerpolicy="no-referrer" style="border-radius:10px" onerror="this.remove()">` : '<div class="ph" style="width:44px;height:44px"></div>'}
      <span><b>${esc(x.name || x.pkg)}</b><br><small class="meta">${esc(x.pkg)}${x.version ? " · v" + esc(x.version) : ""}</small></span>
    </a></li>`).join("");
  const html = `<!doctype html><html lang="${lang}" dir="${T.dir}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<meta name="google-site-verification" content="GMt5evlWC0AlxEvWu6giddltqH9qjeiEOxLu9ebq3XY">
<title>${T.title} "${esc(q)}" — apkha.ir</title><link rel="stylesheet" href="/assets/style.css">
${gaSnippet(env)}<script>if("serviceWorker" in navigator)navigator.serviceWorker.register("/sw.js").catch(function(){});</script></head><body><main class="container">
<p style="margin:10px 0"><a href="${T.home}" style="text-decoration:none">${T.back}</a></p>
<form action="/search" style="margin:14px 0">${lang!=="en"?'<input type="hidden" name="lang" value="'+lang+'">':""}<input name="q" value="${esc(q)}" placeholder="${T.ph}" style="padding:10px;width:60%;border:1px solid #ddd;border-radius:10px"> <button class="dl-btn" style="padding:10px 16px">${T.btn}</button></form>
<ul style="list-style:none;padding:0">${items || `<p class="meta">${T.empty}</p>`}</ul>
</main></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8",
    "cache-control": "public, max-age=120" } });
}

/* ==================== misc ==================== */

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=300", "access-control-allow-origin": "*" },
  });
}
