/**
 * YOURDOMAIN APK Downloader — resolver v2 (Google Play delivery + fallbacks)
 *
 * HOW IT WORKS
 *   1. /api/resolve  → metadata + tries Google Play delivery with the account
 *                      stored in Worker Secrets (GPLAY_EMAIL / GPLAY_PASSWORD /
 *                      GPLAY_DEVICE_ID). Real APKs straight from Google servers.
 *   2. /api/download → streams the actual file through OUR domain, so the user
 *                      never touches a foreign/filtered site. No VPN needed.
 *   3. If Play delivery fails, falls back to public APK sources (may be limited).
 *
 * SETUP (one time, in Cloudflare dashboard → Worker → Settings → Variables):
 *   GPLAY_EMAIL      a burner Google account (no personal info!)
 *   GPLAY_PASSWORD   its password (use an App Password if 2FA is on)
 *   GPLAY_DEVICE_ID  any 16 hex chars, e.g. 3c9f7a2b1e8d4f60
 */

const PKG_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]*)+$/;
const UA_FINSKY = "Android-Finsky/2024.10.24.24 (api=3,versionCode=82424830)";
const CLIENT_SIG = "38918a453d07199354f8b19af05ec6562ced5788"; // com.android.vending sig
const AUTH_URL = "https://android.clients.google.com/auth";
const FDFE = "https://android.clients.google.com/fdfe";
const CACHE_TTL = 60 * 60 * 6;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/resolve") return handleResolve(request, url, env, ctx);
    if (url.pathname === "/api/download") return handleDownload(request, url, env, ctx);
    if (url.pathname === "/api/health") return json({ ok: true, service: "apk-resolver-v2", hasAccount: !!env.GPLAY_EMAIL, ts: Date.now() });
    return json({ ok: false, error: "not_found" }, 404);
  },
};

/* ----------------------------- resolve ----------------------------- */

async function handleResolve(request, url, env, ctx) {
  const debug = url.searchParams.get("debug") === "1";
  const pkg = (url.searchParams.get("pkg") || "").trim();
  if (!PKG_RE.test(pkg)) return json({ ok: false, error: "Invalid package name. Example: com.whatsapp" }, 400);

  const cache = caches.default;
  const cacheKey = new Request(`https://cache.local/resolve/${pkg}`, { method: "GET" });
  const hit = await cache.match(cacheKey);
  if (hit && !debug) return json({ ...(await hit.json()), cached: true });

  const meta = await getPlayMeta(pkg);
  const result = { ok: false, pkg, name: meta.name || pkg, icon: meta.icon || null, version: meta.version || null };
  const errors = [];

  /* --- Source 1: Google Play delivery (the real thing) --- */
  if (env.GPLAY_EMAIL && env.GPLAY_PASSWORD && env.GPLAY_DEVICE_ID) {
    try {
      const auth = await getAuth(env, ctx);
      await acceptTosOnce(auth, env); // safe to call every time
      const d = await getDelivery(auth, env, pkg, null);
      const st = d?.deliveryResponse?.status;
      const dd = d?.deliveryResponse?.appDeliveryData;
      if (st === 1 && dd?.downloadUrl) {
        Object.assign(result, {
          ok: true, type: "apk",
          size: dd.downloadSize || null,
          url: `/api/download?p=${encodeURIComponent(pkg)}`,
          source: "google-play",
        });
      } else if (st === 7 && Array.isArray(dd?.splitIds) && dd.splitIds.length) {
        // Split app: deliver base + each split separately (SAI installs them)
        const files = [{
          name: "Base APK", type: "apk", size: dd.downloadSize || null,
          url: `/api/download?p=${encodeURIComponent(pkg)}`,
        }];
        for (const s of dd.splitIds.slice(0, 12)) {
          try {
            const sd = await getDelivery(auth, env, pkg, s);
            const sdd = sd?.deliveryResponse?.appDeliveryData;
            if (sdd?.downloadUrl) {
              files.push({
                name: s, type: "split", size: sdd.downloadSize || null,
                url: `/api/download?p=${encodeURIComponent(pkg)}&s=${encodeURIComponent(s)}`,
              });
            }
          } catch (e) { errors.push("split " + s + ": " + e.message); }
        }
        Object.assign(result, { ok: true, type: "xapk", files, source: "google-play" });
      } else if (st !== undefined) {
        errors.push("play delivery status=" + st);
      } else {
        errors.push("play delivery: no deliveryResponse");
      }
    } catch (e) {
      errors.push("play auth/delivery: " + e.message);
    }
  } else {
    errors.push("GPLAY_* secrets not set");
  }

  /* --- Source 2+: public fallbacks (best effort) --- */
  if (!result.ok) {
    for (const provider of PROVIDERS) {
      try {
        const r = await provider.resolve(pkg);
        if (r && r.url) { Object.assign(result, { ok: true, ...r }); break; }
      } catch (e) { errors.push(provider.name + ": " + e.message); }
    }
  }

  if (!result.ok) {
    return json({ ...result, error: "Package not available in any source.", ...(debug ? { errors, meta } : {}) }, 404);
  }
  const payload = debug ? { ...result, errors } : result;
  ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(payload), {
    headers: { "content-type": "application/json", "cache-control": `max-age=${CACHE_TTL}` },
  })));
  return json(payload);
}

/* ----------------------------- download ----------------------------- */

async function handleDownload(request, url, env, ctx) {
  const pkg = (url.searchParams.get("p") || "").trim();
  const split = url.searchParams.get("s") || null;
  if (!PKG_RE.test(pkg)) return json({ ok: false, error: "bad package" }, 400);
  if (!env.GPLAY_EMAIL || !env.GPLAY_PASSWORD || !env.GPLAY_DEVICE_ID)
    return json({ ok: false, error: "Play account not configured" }, 500);

  try {
    const auth = await getAuth(env, ctx);
    await acceptTosOnce(auth, env);
    const d = await getDelivery(auth, env, pkg, split);
    const dd = d?.deliveryResponse?.appDeliveryData;
    if (!dd?.downloadUrl) return json({ ok: false, error: "no download url (status=" + d?.deliveryResponse?.status + ")" }, 404);

    const headers = {
      "user-agent": UA_FINSKY,
      "accept-language": "en-US",
      cookie: `${dd.downloadAuthCookieName}=${dd.downloadAuthCookieValue}`,
    };
    const upstream = await fetch(dd.downloadUrl, { headers, redirect: "follow" });
    if (!upstream.ok) return json({ ok: false, error: "upstream fetch failed: HTTP " + upstream.status }, 502);

    const fname = `${pkg}${split ? "-" + split : ""}.apk`;
    const h = new Headers(upstream.headers);
    h.set("content-disposition", `attachment; filename="${fname}"`);
    h.set("cache-control", "public, max-age=86400");
    h.delete("set-cookie");
    return new Response(upstream.body, { status: 200, headers: h });
  } catch (e) {
    return json({ ok: false, error: "download failed: " + e.message }, 502);
  }
}

/* ----------------------------- Google Play helpers ----------------------------- */

async function getAuth(env, ctx) {
  const cache = caches.default;
  const key = new Request(`https://cache.local/auth/${env.GPLAY_DEVICE_ID}`);
  const hit = await cache.match(key);
  if (hit) return (await hit.json()).auth;

  const body = new URLSearchParams({
    Email: env.GPLAY_EMAIL,
    Passwd: env.GPLAY_PASSWORD,
    service: "androidmarket",
    accountType: "HOSTED_OR_GOOGLE",
    has_permission: "1",
    add_account: "1",
    androidId: env.GPLAY_DEVICE_ID,
    device_country: "us",
    lang: "en_US",
    client_sig: CLIENT_SIG,
  }).toString();

  const r = await fetch(AUTH_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": UA_FINSKY },
    body,
  });
  const text = await r.text();
  if (/Error=NeedsBrowser|Error=Captcha|Error=BadAuthentication/.test(text)) {
    const kind = (text.match(/Error=(\w+)/) || [])[1] || "auth error";
    throw new Error(kind + (kind === "BadAuthentication" ? " (wrong email/password — use an App Password if 2FA is on)" : " (account needs verification; use an App Password or a different account)"));
  }
  const auth = (text.match(/^Auth=(.+)$/m) || [])[1];
  if (!auth) throw new Error("no Auth token in response");
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify({ auth }), {
    headers: { "content-type": "application/json", "cache-control": "max-age=43200" },
  })));
  return auth;
}

function baseHeaders(auth, env) {
  return {
    "user-agent": UA_FINSKY,
    "accept-language": "en-US",
    authorization: "Login=" + auth,
    "x-dfe-device-id": env.GPLAY_DEVICE_ID,
    "x-dfe-client-id": "Android-Market",
  };
}

async function acceptTosOnce(auth, env) {
  const cache = caches.default;
  const key = new Request(`https://cache.local/tos/${env.GPLAY_DEVICE_ID}`);
  if (await cache.match(key)) return;
  try { await fetch(`${FDFE}/acceptTos?hto=EMPTY`, { headers: baseHeaders(auth, env) }); } catch {}
  await cache.put(key, new Response("ok", { headers: { "cache-control": "max-age=2592000" } }));
}

async function getDelivery(auth, env, pkg, split) {
  const q = new URLSearchParams({ doc: pkg, dt: "1" });
  if (split) { q.set("ot", "1"); q.set("split", split); }
  const r = await fetch(`${FDFE}/delivery?${q}`, { headers: baseHeaders(auth, env) });
  if (!r.ok) throw new Error("fdfe HTTP " + r.status);
  const j = await r.json();
  return j?.preFetch || j; // preFetch[0] wrapper sometimes present
}

/* ----------------------------- metadata + fallbacks ----------------------------- */

async function getPlayMeta(pkg) {
  const out = {};
  try {
    const r = await fetch(`https://play.google.com/store/apps/details?id=${encodeURIComponent(pkg)}&hl=en&gl=US`,
      { headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36" } });
    if (!r.ok) return out;
    const html = await r.text();
    const t = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (t) out.name = t[1].replace(/\s*-\s*(Apps|Applications) on Google Play\s*$/i, "").trim();
    const i = html.match(/<meta property="og:image" content="([^"]+)"/i);
    if (i) out.icon = i[1];
    const v = html.match(/\[\[\["(\d+(?:\.\d+){1,3})"\]\]/);
    if (v) out.version = v[1];
  } catch {}
  return out;
}

const PROVIDERS = [
  {
    name: "apkpure-direct-apk",
    async resolve(pkg) {
      const u = `https://d.apkpure.com/b/APK/${encodeURIComponent(pkg)}?version=latest`;
      const r = await fetch(u, { method: "HEAD", redirect: "follow" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const ct = (r.headers.get("content-type") || "").toLowerCase();
      if (/text\/html/.test(ct)) throw new Error("challenge page");
      return { url: r.url || u, type: "apk", size: Number(r.headers.get("content-length") || 0) || null };
    },
  },
  {
    // last resort: hand user to a working external page
    name: "apkcube-fallback",
    async resolve(pkg) {
      return { url: `https://apkcube.com/apk-downloader/?url=${encodeURIComponent(pkg)}`, type: "apk", name: "Open source page" };
    },
  },
];

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=300",
      "access-control-allow-origin": "*",
    },
  });
}
