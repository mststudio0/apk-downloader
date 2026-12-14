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
const PURE_HEADERS = {
  "user-agent": PURE_UA,
  "x-cv": "3172501",
  "x-sv": "29",
  "x-abis": "arm64-v8a,armeabi-v7a,armeabi",
  "x-gp": "1",
  "accept-language": "en-US",
};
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
    if (url.pathname === "/api/download") return handlePlayDownload(request, url, env, ctx);
    if (url.pathname === "/api/health") return json({ ok: true, service: "apk-resolver-v4", poolSize: getPool(env).length, ts: Date.now() });
    return json({ ok: false, error: "not_found" }, 404);
  },
};

/* ==================== resolve ==================== */

async function handleResolve(request, url, env, ctx) {
  const debug = url.searchParams.get("debug") === "1";
  const pkg = (url.searchParams.get("pkg") || "").trim();
  if (!PKG_RE.test(pkg)) return json({ ok: false, error: "Invalid package name. Example: com.whatsapp" }, 400);

  const cache = cache_();
  const cacheKey = new Request(`https://cache.local/resolve/v4/${pkg}`, { method: "GET" });
  const hit = await cache.match(cacheKey);
  if (hit && !debug) return json({ ...(await hit.json()), cached: true });

  const result = { ok: false, pkg, name: pkg, icon: null, version: null };
  const errors = [];

  /* --- 1) APKPure app API: metadata + signed file --- */
  try {
    const pure = await getPure(pkg);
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
  }

  /* --- 2) Google Play delivery pool (backup) --- */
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

  /* --- 3) External fallback --- */
  if (!result.ok) {
    try {
      Object.assign(result, { ok: true, type: "apk", name: pkg,
        url: `https://apkcube.com/apk-downloader/?url=${encodeURIComponent(pkg)}`,
        source: "apkcube-fallback" });
    } catch (e) { errors.push("fallback: " + e.message); }
  }

  const payload = debug ? { ...result, errors } : result;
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
  const r = await fetch(`https://api.pureapk.com/m/v3/cms/app_version?hl=en-US&package_name=${encodeURIComponent(pkg)}`, {
    headers: PURE_HEADERS,
  });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const buf = await r.arrayBuffer();
  const text = toLatin1(buf);
  const urls = text.match(/https:\/\/download\.pureapk\.com\/[ -~]+/g) || [];
  if (!urls.length) {
    if (/INVALID_COMMAND|challenge|Just a moment/i.test(text)) throw new Error("api rejected request");
    throw new Error("no download url in response");
  }
  // classify candidates by their decoded filename (_fn is base64)
  let best = null;
  for (const raw of urls) {
    const u = raw.split('"')[0];
    const fn = decodeFnParam(u);
    const isXapk = /xapk/i.test(fn || u);
    const cand = { url: u, type: isXapk ? "xapk" : "apk", filename: fn || "" };
    if (!best || (best.type === "xapk" && cand.type === "apk")) best = cand; // prefer APK
  }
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
    const h = await fetch(info.url, { method: "GET", headers: { ...PURE_HEADERS, range: "bytes=0-0" }, redirect: "follow" });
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
  try {
    const pure = await getPure(pkg);
    const upstream = await fetch(pure.downloadUrl, { headers: PURE_HEADERS, redirect: "follow" });
    if (!upstream.ok) return json({ ok: false, error: "upstream HTTP " + upstream.status }, 502);
    const fname = `${pkg}${pure.version ? "-" + pure.version : ""}${pure.type === "xapk" ? ".xapk" : ".apk"}`;
    const h = new Headers(upstream.headers);
    h.set("content-disposition", `attachment; filename="${fname}"`);
    h.set("cache-control", "public, max-age=3600");
    h.delete("set-cookie");
    return new Response(upstream.body, { status: 200, headers: h });
  } catch (e) {
    return json({ ok: false, error: "download failed: " + e.message }, 502);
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
