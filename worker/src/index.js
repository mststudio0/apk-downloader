/**
 * YOURDOMAIN APK Downloader — resolver v4 (APKPure app-API provider)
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
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/resolve") return handleResolve(request, url, env, ctx);
    if (url.pathname === "/api/pdl") return handlePureDownload(request, url, env, ctx);
    if (url.pathname === "/api/adl") return handleAptoideDownload(request, url, env, ctx);
    if (url.pathname === "/api/download") return handlePlayDownload(request, url, env, ctx);
    if (url.pathname === "/api/health") {
      const pure = await sourceHealth(env, "apkpure");
      return json({ ok: true, service: "apk-resolver-v4.5", poolSize: getPool(env).length,
        sources: { "apkpure-app-api": { ok: pure.ok, restingUntil: pure.until || null, lastError: pure.error || null } },
        profiles: PURE_PROFILES.length, ts: Date.now() });
    }
    return json({ ok: false, error: "not_found" }, 404);
  },
};

/* ==================== resolve ==================== */

async function handleResolve(request, url, env, ctx) {
  const debug = url.searchParams.get("debug") === "1";
  const pkg = (url.searchParams.get("pkg") || "").trim();
  if (!PKG_RE.test(pkg)) return json({ ok: false, error: "Invalid package name. Example: com.whatsapp" }, 400);

  const cache = cache_();
  const cacheKey = new Request(`https://cache.local/resolve/v454/${pkg}`, { method: "GET" });
  const hit = await cache.match(cacheKey);
  if (hit && !debug) return json({ ...(await hit.json()), cached: true });

  const result = { ok: false, pkg, name: pkg, icon: null, version: null };
  const errors = [];

  /* --- 1) APKPure app API: metadata + signed file --- */
  const pureH = await sourceHealth(env, "apkpure");
  try {
    if (pureH.ok === false && Date.now() < pureH.until) throw new Error("source resting (" + (pureH.error || "") + ")");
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

  /* --- 2) Aptoide official open API (independent source, JSON, no challenge) --- */
  if (!result.ok) {
    try {
      const ap = await getAptoide(pkg);
      Object.assign(result, {
        ok: true, name: ap.name || pkg, icon: ap.icon, version: ap.version,
        size: ap.size, type: "apk", url: `/api/adl?p=${encodeURIComponent(pkg)}`,
        source: "aptoide-official-api",
      });
      ctx.waitUntil(markSource(env, ctx, "aptoide", null));
    } catch (e) {
      errors.push("aptoide: " + e.message);
      ctx.waitUntil(markSource(env, ctx, "aptoide", e));
    }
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
    return json({ ok: false, error: "not_found",
      message: "No APK found for this package name in any source. Check the spelling (e.g. com.whatsapp)." });
  }

  // never expose third-party source brands to end users; real names only in debug
  const NEUTRAL = { "apkpure-app-api": "direct", "aptoide-official-api": "direct",
                    "google-play": "direct", "apkcube-fallback": "direct" };
  const pub = { ...result, source: NEUTRAL[result.source] || "direct" };
  const payload = debug ? { ...result, errors } : pub;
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
  const out = await getPure(pkg);
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(out), {
    headers: { "content-type": "application/json", "cache-control": "max-age=1800" } })));
  return out;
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
    // silent source switch: if the APKPure path fails (403 etc.), serve the
    // same file from Aptoide through OUR domain — user never notices.
    try {
      const ap = await getAptoide(pkg);
      const up2 = await fetch(ap.url, { redirect: "follow" });
      if (!up2.ok) throw new Error("HTTP " + up2.status);
      const h2 = new Headers(up2.headers);
      h2.set("content-disposition", `attachment; filename="${pkg}${ap.version ? "-" + ap.version : ""}.apk"`);
      h2.set("cache-control", "public, max-age=3600");
      h2.delete("set-cookie");
      return new Response(up2.body, { status: 200, headers: h2 });
    } catch (e2) {
      return json({ ok: false, error: "download failed: " + e.message + " | mirror: " + e2.message }, 502);
    }
  }
}

/* ==================== Aptoide official open API (source #2) ==================== */

/**
 * Aptoide exposes a documented PUBLIC API (ws75.aptoide.com/api/7) — designed
 * for third-party clients, no fingerprinting, no challenge, plain JSON.
 * This is our independent fallback: a completely separate ecosystem from
 * APKPure (own stores, own CDN pool.apk.aptoide.com, own scanning).
 */
async function getAptoide(pkg) {
  const r = await fetch(`https://ws75.aptoide.com/api/7/app/get/package_name=${encodeURIComponent(pkg)}`, {
    headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0", "accept": "application/json" },
  });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const d = await r.json();
  // aptoide returns TWO different shapes: app in nodes.data, or in
  // nodes.meta.data with versions under nodes.versions — accept both.
  const nodes = d?.nodes || {};
  const candidates = [nodes.data, nodes.meta?.data].filter(x => x && typeof x === "object");
  const data = candidates.find(x => x?.file?.path) ||
               (nodes.versions?.list || []).find(v => v?.file?.path);
  if (!data?.file?.path) throw new Error(d?.errors?.[0] || "not found on aptoide");
  return {
    url: data.file.path,
    name: data.name || null,
    version: data.file.vername || null,
    size: data.file.filesize || null,
    icon: data.icon || null,
    type: "apk",
  };
}

/** Stream an Aptoide-hosted APK through our domain. */
async function handleAptoideDownload(request, url, env, ctx) {
  const pkg = (url.searchParams.get("p") || "").trim();
  if (!PKG_RE.test(pkg)) return json({ ok: false, error: "bad package" }, 400);
  try {
    const ap = await getAptoide(pkg);
    const upstream = await fetch(ap.url, { redirect: "follow" });
    if (!upstream.ok) return json({ ok: false, error: "upstream HTTP " + upstream.status }, 502);
    const fname = `${pkg}${ap.version ? "-" + ap.version : ""}.apk`;
    const h = new Headers(upstream.headers);
    h.set("content-disposition", `attachment; filename="${fname}"`);
    h.set("cache-control", "public, max-age=3600");
    h.delete("set-cookie");
    return new Response(upstream.body, { status: 200, headers: h });
  } catch (e) {
    // silent source switch: if the APKPure path fails (403 etc.), serve the
    // same file from Aptoide through OUR domain — user never notices.
    try {
      const ap = await getAptoide(pkg);
      const up2 = await fetch(ap.url, { redirect: "follow" });
      if (!up2.ok) throw new Error("HTTP " + up2.status);
      const h2 = new Headers(up2.headers);
      h2.set("content-disposition", `attachment; filename="${pkg}${ap.version ? "-" + ap.version : ""}.apk"`);
      h2.set("cache-control", "public, max-age=3600");
      h2.delete("set-cookie");
      return new Response(up2.body, { status: 200, headers: h2 });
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

/* ==================== misc ==================== */

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=300", "access-control-allow-origin": "*" },
  });
}
