// Vercel mirror function — same APKPure mobile-API protocol as our Worker,
// executed from DIFFERENT egress IPs. The Worker calls this when its own
// edge gets challenged (403). Only the cheap metadata/protobuf call runs
// here; the big file download still streams from Cloudflare through our
// own domain. No user traffic ever reaches Vercel.
//
// Deploy: this lives in <repo>/api/pure.js — Vercel auto-detects it with
// zero configuration ("Other" framework).

const PROFILES = [
  { ua: "APKPure/3.17.25 (Aegon)", cv: "3172501", sv: "29" },
  { ua: "APKPure/3.18.10 (Aegon)", cv: "3181001", sv: "30" },
  { ua: "APKPure/3.17.14 (Aegon)", cv: "3171401", sv: "29" },
  { ua: "APKPure/3.16.40 (Aegon)", cv: "3164001", sv: "28" },
];
const BASE = { "x-abis": "arm64-v8a,armeabi-v7a,armeabi", "x-gp": "1", "accept-language": "en-US" };
const PKG_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]*)+$/;

function headersFor(i) {
  const p = PROFILES[i % PROFILES.length];
  return { ...BASE, "user-agent": p.ua, "x-cv": p.cv, "x-sv": p.sv };
}

function headersProfile(i) {
  const p = PROFILES[((i % PROFILES.length) + PROFILES.length) % PROFILES.length];
  return { ...BASE, "user-agent": p.ua, "x-cv": p.cv, "x-sv": p.sv };
}

function decodeFn(u) {
  try {
    const m = u.match(/[?&]_fn=([^&]+)/);
    if (!m) return null;
    return Buffer.from(m[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  } catch { return null; }
}

async function attempt(pkg, i) {
  const r = await fetch(`https://api.pureapk.com/m/v3/cms/app_version?hl=en-US&package_name=${encodeURIComponent(pkg)}`, { headers: headersFor(i) });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  const text = buf.toString("latin1");
  const urls = text.match(/https:\/\/download\.pureapk\.com\/[ -~]+/g) || [];
  let best = null;
  for (const raw of urls) {
    const u = raw.split('"')[0].trim();
    if (/\.torrent([?&]|$)/i.test(u)) continue;
    const fn = decodeFn(u);
    if (fn && !/\.(apk|xapk)$/i.test(fn.trim())) continue;
    if (!fn && !/\.(apk|xapk)([?&]|$)/i.test(u)) continue;
    const isXapk = /xapk/i.test(fn || u);
    const cand = { url: u, type: isXapk ? "xapk" : "apk", filename: (fn || "").trim() };
    if (!best || (best.type === "xapk" && cand.type === "apk")) best = cand;
  }
  if (!best) throw new Error("no real apk/xapk url");
  const vm = (best.filename || "").match(/v([0-9][0-9.]*)/i);
  const version = vm ? vm[1].replace(/\.$/, "") : null;
  const nm = (best.filename || "").match(/^[^_]+/);
  const name = nm && !/^\d/.test(nm[0]) ? nm[0].replace(/[_-]+$/, "") : null;
  const imgs = (text.match(/https:\/\/image\.winudf\.com\/[ -~]+/g) || [])
    .map(u => u.split("&fakeurl=1")[0] + "&fakeurl=1")
    .filter(u => /icon[^/]*\.png/.test(u));
  let size = null;
  try {
    const h = await fetch(best.url, { method: "GET", headers: { ...headersProfile(i), range: "bytes=0-0" }, redirect: "follow" });
    const cr = h.headers.get("content-range");
    if (cr && cr.split("/")[1]) size = Number(cr.split("/")[1]);
  } catch {}
  return {
    ok: true, downloadUrl: best.url, type: best.type, version, name,
    icon: imgs.length ? imgs[imgs.length - 1] : null, size,
    profile: i % PROFILES.length,
  };
}

module.exports = async (req, res) => {
  const pkg = String(req.query.pkg || "").trim();
  const json = (obj, code = 200) => {
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "public, max-age=300");
    res.status(code).end(JSON.stringify(obj));
  };
  if (!PKG_RE.test(pkg)) return json({ ok: false, error: "bad package" }, 400);
  let lastErr = null;
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < PROFILES.length; i++) {
      try { return json(await attempt(pkg, i + round)); }
      catch (e) { lastErr = e; }
    }
  }
  json({ ok: false, error: String(lastErr && lastErr.message || "pure failed") }, 502);
};
