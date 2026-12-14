/**
 * YOURDOMAIN APK Downloader — resolver v3 (Google Play account pool)
 *
 * FEATURES
 *   • Account POOL with round-robin rotation, per-account daily cap and
 *     automatic cooldown on auth failure → site never shows "banned" errors.
 *   • /api/resolve  → metadata + Play delivery (real APKs from Google).
 *   • /api/download → streams the file through OUR domain (no VPN for users).
 *   • Public-source fallbacks when the pool is exhausted.
 *
 * SETUP (Cloudflare dashboard → Worker → Settings → Variables and Secrets):
 *
 *   GPLAY_ACCOUNTS  (Secret)  JSON array, e.g.:
 *     [{"email":"a@gmail.com","password":"xxxx","deviceId":"3c9f7a2b1e8d4f60"},
 *      {"email":"b@gmail.com","password":"yyyy","deviceId":"5f1d8e2c4a6b9071"}]
 *   POOL_DAILY_CAP  (optional, Text)  per-account deliveries per day, default 400
 *
 *   Legacy single-account secrets (GPLAY_EMAIL / GPLAY_PASSWORD / GPLAY_DEVICE_ID)
 *   still work if you don't set the pool.
 */

const PKG_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]*)+$/;
const UA_FINSKY = "Android-Finsky/2024.10.24.24 (api=3,versionCode=82424830)";
const CLIENT_SIG = "38918a453d07199354f8b19af05ec6562ced5788";
const AUTH_URL = "https://android.clients.google.com/auth";
const FDFE = "https://android.clients.google.com/fdfe";
const CACHE_TTL = 60 * 60 * 6;
const COOLDOWN_MS = 60 * 60 * 1000; // 1h per account after auth failure
const DEFAULT_DAILY_CAP = 400;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/resolve") return handleResolve(request, url, env, ctx);
    if (url.pathname === "/api/download") return handleDownload(request, url, env, ctx);
    if (url.pathname === "/api/health") return json({
      ok: true, service: "apk-resolver-v3",
      poolSize: getPool(env).length, ts: Date.now(),
    });
    return json({ ok: false, error: "not_found" }, 404);
  },
};

/* ============================== pool ============================== */

function getPool(env) {
  // Pool secret wins; legacy single vars kept for compatibility.
  if (env.GPLAY_ACCOUNTS) {
    try {
      const list = JSON.parse(env.GPLAY_ACCOUNTS);
      if (Array.isArray(list)) {
        return list.filter(a => a && a.email && a.password && a.deviceId)
          .map((a, i) => ({ idx: i, email: a.email, password: a.password, deviceId: a.deviceId }));
      }
    } catch {}
  }
  if (env.GPLAY_EMAIL && env.GPLAY_PASSWORD && env.GPLAY_DEVICE_ID)
    return [{ idx: 0, email: env.GPLAY_EMAIL, password: env.GPLAY_PASSWORD, deviceId: env.GPLAY_DEVICE_ID }];
  return [];
}

function dailyCap(env) {
  const n = parseInt(env.POOL_DAILY_CAP || "", 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_DAILY_CAP;
}

const cache_ = () => caches.default;

/** Daily counter per account (per edge colo — good-enough quota guard). */
async function counterOK(env, acct) {
  const day = new Date().toISOString().slice(0, 10);
  const key = new Request(`https://cache.local/cnt/${acct.deviceId}/${day}`);
  const hit = await cache_().match(key);
  const n = hit ? ((await hit.json()).n || 0) : 0;
  if (n >= dailyCap(env)) return null;
  return { key, n };
}

async function counterBump(entry) {
  if (!entry) return;
  await cache_().put(entry.key, new Response(JSON.stringify({ n: entry.n + 1 }), {
    headers: { "cache-control": "max-age=172800" },
  }));
}

/** Cooldown after auth failure. */
async function isCooling(env, acct) {
  const key = new Request(`https://cache.local/cool/${acct.deviceId}`);
  const hit = await cache_().match(key);
  if (!hit) return false;
  const until = (await hit.json()).until || 0;
  return Date.now() < until;
}

async function startCooldown(env, acct, ms = COOLDOWN_MS) {
  const key = new Request(`https://cache.local/cool/${acct.deviceId}`);
  await cache_().put(key, new Response(JSON.stringify({ until: Date.now() + ms }), {
    headers: { "cache-control": `max-age=${Math.ceil(ms / 1000)}` },
  }));
}

/** Round-robin starting offset. */
async function nextStartIdx(env, size) {
  if (size <= 1) return 0;
  const key = new Request("https://cache.local/rr-offset");
  const hit = await cache_().match(key);
  const i = hit ? ((await hit.json()).i || 0) : 0;
  await cache_().put(key, new Response(JSON.stringify({ i: (i + 1) % size }), {
    headers: { "cache-control": "max-age=3600" },
  }));
  return i % size;
}

/**
 * Run fn(auth, env, acct) against the first healthy account.
 * Returns {auth, acct} or throws with a combined message.
 */
async function withPlayAccount(env, ctx, fn) {
  const pool = getPool(env);
  if (!pool.length) throw new Error("no accounts configured");
  const start = await nextStartIdx(env, pool.length);
  const errors = [];
  for (let k = 0; k < pool.length; k++) {
    const acct = pool[(start + k) % pool.length];
    try {
      if (await isCooling(env, acct)) { errors.push(`${acct.idx}: cooling`); continue; }
      const cnt = await counterOK(env, acct);
      if (!cnt) { errors.push(`${acct.idx}: daily cap reached`); continue; }
      const auth = await getAuth(env, ctx, acct);
      const out = await fn(auth, acct);
      await counterBump(cnt);
      return { auth, acct, out };
    } catch (e) {
      errors.push(`${acct.idx}: ${e.message}`);
      // auth-level failures → cool this account down and try the next one
      if (/Auth|BadAuthentication|NeedsBrowser|Captcha|no Auth token/.test(e.message))
        await startCooldown(env, acct);
    }
  }
  throw new Error("all accounts unavailable [" + errors.join(" | ") + "]");
}

/* ============================== resolve ============================== */

async function handleResolve(request, url, env, ctx) {
  const debug = url.searchParams.get("debug") === "1";
  const pkg = (url.searchParams.get("pkg") || "").trim();
  if (!PKG_RE.test(pkg)) return json({ ok: false, error: "Invalid package name. Example: com.whatsapp" }, 400);

  const cache = cache_();
  const cacheKey = new Request(`https://cache.local/resolve/${pkg}`, { method: "GET" });
  const hit = await cache.match(cacheKey);
  if (hit && !debug) return json({ ...(await hit.json()), cached: true });

  const meta = await getPlayMeta(pkg);
  const result = { ok: false, pkg, name: meta.name || pkg, icon: meta.icon || null, version: meta.version || null };
  const errors = [];

  if (getPool(env).length) {
    try {
      const r = await withPlayAccount(env, ctx, async (auth, acct) => {
        await acceptTosOnce(auth, acct);
        const d = await getDelivery(auth, acct, pkg, null);
        return d;
      });
      const st = r.out?.deliveryResponse?.status;
      const dd = r.out?.deliveryResponse?.appDeliveryData;
      if (st === 1 && dd?.downloadUrl) {
        Object.assign(result, {
          ok: true, type: "apk", size: dd.downloadSize || null,
          url: `/api/download?p=${encodeURIComponent(pkg)}`, source: "google-play",
        });
      } else if (st === 7 && Array.isArray(dd?.splitIds) && dd.splitIds.length) {
        const files = [{ name: "Base APK", type: "apk", size: dd.downloadSize || null,
          url: `/api/download?p=${encodeURIComponent(pkg)}` }];
        // fetch each split (also through the pool)
        const splits = dd.splitIds.slice(0, 12);
        for (const s of splits) {
          try {
            const sr = await withPlayAccount(env, ctx, async (auth, acct) => {
              await acceptTosOnce(auth, acct);
              return getDelivery(auth, acct, pkg, s);
            });
            const sdd = sr.out?.deliveryResponse?.appDeliveryData;
            if (sdd?.downloadUrl) files.push({
              name: s, type: "split", size: sdd.downloadSize || null,
              url: `/api/download?p=${encodeURIComponent(pkg)}&s=${encodeURIComponent(s)}`,
            });
          } catch (e) { errors.push("split " + s + ": " + e.message); }
        }
        Object.assign(result, { ok: true, type: "xapk", files, source: "google-play" });
      } else if (st !== undefined) {
        errors.push("play delivery status=" + st);
      } else {
        errors.push("play delivery: no deliveryResponse");
      }
    } catch (e) {
      errors.push("play pool: " + e.message);
    }
  } else {
    errors.push("no accounts configured");
  }

  if (!result.ok) {
    for (const provider of PROVIDERS) {
      try {
        const r = await provider.resolve(pkg);
        if (r && r.url) { Object.assign(result, { ok: true, ...r }); break; }
      } catch (e) { errors.push(provider.name + ": " + e.message); }
    }
  }

  if (!result.ok)
    return json({ ...result, error: "Package not available in any source.", ...(debug ? { errors, meta } : {}) }, 404);

  const payload = debug ? { ...result, errors } : result;
  ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(payload), {
    headers: { "content-type": "application/json", "cache-control": `max-age=${CACHE_TTL}` },
  })));
  return json(payload);
}

/* ============================== download ============================== */

async function handleDownload(request, url, env, ctx) {
  const pkg = (url.searchParams.get("p") || "").trim();
  const split = url.searchParams.get("s") || null;
  if (!PKG_RE.test(pkg)) return json({ ok: false, error: "bad package" }, 400);
  if (!getPool(env).length) return json({ ok: false, error: "Play pool not configured" }, 500);

  try {
    const r = await withPlayAccount(env, ctx, async (auth, acct) => {
      await acceptTosOnce(auth, acct);
      const d = await getDelivery(auth, acct, pkg, split);
      const dd = d?.deliveryResponse?.appDeliveryData;
      if (!dd?.downloadUrl) throw new Error("no download url (status=" + d?.deliveryResponse?.status + ")");
      return dd;
    });
    const dd = r.out;
    const upstream = await fetch(dd.downloadUrl, {
      headers: {
        "user-agent": UA_FINSKY,
        "accept-language": "en-US",
        cookie: `${dd.downloadAuthCookieName}=${dd.downloadAuthCookieValue}`,
      },
      redirect: "follow",
    });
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

/* ============================== Play helpers ============================== */

async function getAuth(env, ctx, acct) {
  const cache = cache_();
  const key = new Request(`https://cache.local/auth/${acct.deviceId}`);
  const hit = await cache.match(key);
  if (hit) return (await hit.json()).auth;

  // Try the standard credential layouts one by one — Google accepts only one
  // of these depending on how the account was created / secured.
  const user = acct.email.includes("@") ? acct.email.slice(0, acct.email.indexOf("@")) : acct.email;
  const pwSpaced = acct.password.replace(/(.{4})(?=.)/g, "$1 ");
  const variants = [
    { accountType: "HOSTED_OR_GOOGLE", email: acct.email,  passwd: acct.password },
    { accountType: "GOOGLE",           email: acct.email,  passwd: acct.password },
    { accountType: "HOSTED_OR_GOOGLE", email: user,        passwd: acct.password },
    { accountType: "HOSTED_OR_GOOGLE", email: acct.email,  passwd: pwSpaced },
  ];
  const fails = [];
  for (const v of variants) {
    const body = new URLSearchParams({
      Email: v.email,
      Passwd: v.passwd,
      service: "androidmarket",
      accountType: v.accountType,
      has_permission: "1",
      add_account: "1",
      androidId: acct.deviceId,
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
    const auth = (text.match(/^Auth=(.+)$/m) || [])[1];
    if (auth) {
      ctx.waitUntil(cache.put(key, new Response(JSON.stringify({ auth }), {
        headers: { "content-type": "application/json", "cache-control": "max-age=43200" },
      })));
      return auth;
    }
    const raw = (text.match(/Error=\w+[^\n]*/) || ["no Error line"])[0]
      .replace(/([A-Za-z0-9_-]{20,})/g, "[redacted]").slice(0, 200);
    fails.push(`${v.accountType}/${v.email.slice(0, 3)}…/${v.passwd === acct.password ? "pw" : "pw-spaced"}: ${raw}`);
  }
  throw new Error("BadAuthentication | tried 4 layouts | " + fails.join(" || "));
}

function baseHeaders(auth, acct) {
  return {
    "user-agent": UA_FINSKY,
    "accept-language": "en-US",
    authorization: "Login=" + auth,
    "x-dfe-device-id": acct.deviceId,
    "x-dfe-client-id": "Android-Market",
  };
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
  const j = await r.json();
  return j?.preFetch || j;
}

/* ============================== metadata + fallbacks ============================== */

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
