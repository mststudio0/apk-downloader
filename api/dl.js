// Vercel mirror — file streaming endpoint. The Worker calls this when
// download.pureapk.com challenges its own egress IPs. The file streams
// Vercel → Worker → user (still served under apkha.ir).
//
// Deploy: <repo>/api/dl.js — zero configuration.

const PROFILES = [
  { ua: "APKPure/3.17.25 (Aegon)", cv: "3172501", sv: "29" },
  { ua: "APKPure/3.18.10 (Aegon)", cv: "3181001", sv: "30" },
  { ua: "APKPure/3.17.14 (Aegon)", cv: "3171401", sv: "29" },
  { ua: "APKPure/3.16.40 (Aegon)", cv: "3164001", sv: "28" },
];
const BASE = { "x-abis": "arm64-v8a,armeabi-v7a,armeabi", "x-gp": "1" };

function headersFor(i) {
  const p = PROFILES[((i % PROFILES.length) + PROFILES.length) % PROFILES.length];
  return { ...BASE, "user-agent": p.ua, "x-cv": p.cv, "x-sv": p.sv };
}

module.exports = async (req, res) => {
  const u = String(req.query.u || "");
  const p = parseInt(String(req.query.p || "0"), 10) || 0;
  const json = (obj, code) => {
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.status(code).end(JSON.stringify(obj));
  };
  // only allow the signed download host — no open proxy
  if (!/^https:\/\/(download\.pureapk\.com|data\.winudf\.com)\//.test(u)) {
    return json({ ok: false, error: "bad url" }, 400);
  }
  try {
    const upstream = await fetch(u, { headers: headersFor(p), redirect: "follow" });
    if (!upstream.ok) return json({ ok: false, error: "upstream HTTP " + upstream.status }, 502);
    const h = upstream.headers;
    if (h.get("content-type")) res.setHeader("content-type", h.get("content-type"));
    if (h.get("content-length")) res.setHeader("content-length", h.get("content-length"));
    if (h.get("accept-ranges")) res.setHeader("accept-ranges", h.get("accept-ranges"));
    res.setHeader("cache-control", "public, max-age=3600");
    res.status(200);
    const { Readable } = require("stream");
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (e) {
    if (!res.headersSent) json({ ok: false, error: String(e.message || e) }, 502);
  }
};
