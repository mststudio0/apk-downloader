/**
 * YOURDOMAIN APK Downloader — resolver Worker (Cloudflare Workers, ES module)
 *
 * Route: GET /api/resolve?pkg=<packageName>[&debug=1]
 * Returns JSON:
 *   { ok:true, pkg, name, icon, version, size, type:"apk"|"xapk", url, source }
 *   { ok:false, error:"...", tried:[...] }
 *
 * Design: a chain of independent "providers". Each provider tries to turn a
 * package name into a direct download URL. The first success wins; failures are
 * logged into `tried` so ?debug=1 shows exactly what happened.
 *
 * Adding a source = add one object to PROVIDERS. Nothing else changes.
 */

const PKG_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const CACHE_TTL = 60 * 60 * 6; // 6h — download links stay valid for hours/days

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/resolve") {
      return handleResolve(request, url, env, ctx);
    }
    if (url.pathname === "/api/health") {
      return json({ ok: true, service: "apk-resolver", ts: Date.now() });
    }
    return json({ ok: false, error: "not_found" }, 404);
  },
};

async function handleResolve(request, url, env, ctx) {
  const debug = url.searchParams.get("debug") === "1";
  const pkg = (url.searchParams.get("pkg") || "").trim();

  if (!PKG_RE.test(pkg)) {
    return json({ ok: false, error: "Invalid package name. Example: com.whatsapp" }, 400);
  }

  // Edge cache: identical lookups inside the TTL never hit the upstream sources.
  const cache = caches.default;
  const cacheKey = new Request(`https://cache.local/resolve/${pkg}`, { method: "GET" });
  const hit = await cache.match(cacheKey);
  if (hit && !debug) {
    const body = await hit.json();
    return json({ ...body, cached: true });
  }

  const tried = [];
  const meta = await getPlayMeta(pkg, tried);

  for (const provider of PROVIDERS) {
    try {
      const r = await provider.resolve(pkg, { env, tried });
      if (r && r.url) {
        const payload = {
          ok: true,
          pkg,
          name: r.name || meta.name || pkg,
          icon: r.icon || meta.icon || null,
          version: r.version || meta.version || null,
          size: r.size || meta.size || null,
          type: r.type || "apk",
          url: r.url,
          source: provider.name,
        };
        const res = json(payload);
        ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(payload), {
          headers: { "content-type": "application/json", "cache-control": `max-age=${CACHE_TTL}` },
        })));
        return res;
      }
    } catch (e) {
      tried.push({ source: provider.name, error: String(e && e.message ? e.message : e) });
    }
  }

  return json({
    ok: false,
    pkg,
    error: "Package not found in any source. Check the package name.",
    ...(debug ? { tried, meta } : {}),
  }, 404);
}

/* ------------------------------------------------------------------ */
/* Providers — order matters: cheapest/most reliable first.            */
/* ------------------------------------------------------------------ */

const PROVIDERS = [
  {
    name: "apkpure-direct-apk",
    async resolve(pkg) {
      const u = `https://d.apkpure.com/b/APK/${encodeURIComponent(pkg)}?version=latest`;
      return fromDirectLink(u, "apk");
    },
  },
  {
    name: "apkpure-direct-xapk",
    async resolve(pkg) {
      const u = `https://d.apkpure.com/b/XAPK/${encodeURIComponent(pkg)}?version=latest`;
      return fromDirectLink(u, "xapk");
    },
  },
  {
    name: "apkcombo-page",
    async resolve(pkg) {
      // apkcombo exposes a downloader page; extract the first direct file URL.
      const r = await fetch(`https://apkcombo.com/downloader/?package=${encodeURIComponent(pkg)}`, {
        headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" },
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const html = await r.text();
      const m = html.match(/https:\/\/download\.apkcombo\.com\/[^"'\s\\]+\.(?:apk|xapk)[^"'\s\\]*/i);
      if (!m) return null;
      const isXapk = /\.xapk|\/xapk\//i.test(m[0]);
      return { url: m[0], type: isXapk ? "xapk" : "apk" };
    },
  },
  {
    // Last resort: hand the user a working source page instead of a dead end.
    name: "apkcube-fallback",
    async resolve(pkg) {
      return {
        url: `https://apkcube.com/apk-downloader/?url=${encodeURIComponent(pkg)}`,
        type: "apk",
        name: "Open source page",
      };
    },
  },
];

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** Verify a direct link really serves a file before we show it to the user. */
async function fromDirectLink(u, type) {
  const r = await fetch(u, { method: "HEAD", headers: { "user-agent": UA }, redirect: "follow" });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const ct = (r.headers.get("content-type") || "").toLowerCase();
  if (/text\/html/.test(ct)) throw new Error("HTML instead of a file");
  const len = Number(r.headers.get("content-length") || 0);
  return { url: r.url || u, type, size: len > 0 ? len : null };
}

/** Best-effort title / icon / version from the public Play Store page. */
async function getPlayMeta(pkg, tried) {
  const out = {};
  try {
    const r = await fetch(`https://play.google.com/store/apps/details?id=${encodeURIComponent(pkg)}&hl=en&gl=US`, {
      headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" },
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const html = await r.text();
    const title = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (title) out.name = title[1].replace(/\s*-\s*Apps on Google Play\s*$/i, "").trim();
    const icon = html.match(/<meta property="og:image" content="([^"]+)"/i);
    if (icon) out.icon = icon[1];
    const ver = html.match(/\[\[\["(\d+(?:\.\d+){1,3})"\]\]/);
    if (ver) out.version = ver[1];
  } catch (e) {
    tried.push({ source: "play-meta", error: String(e && e.message ? e.message : e) });
  }
  return out;
}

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
