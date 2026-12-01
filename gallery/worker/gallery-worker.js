// 3apes.club gallery service: a Cloudflare Worker in front of the club's R2 bucket.
//   GET    /list                 every photo and video, newest first, plus total bytes
//   PUT    /up/:id/thumb         small JPEG preview (any roster player)
//   PUT    /up/:id/media         the photo or video itself (any roster player)
//   GET    /f/media/:file        serve a file (supports Range for video; ?dl=1 downloads)
//   GET    /f/thumbs/:id.jpg     serve a preview
//   DELETE /item/:id             admin only (Firebase ID token of the club admin login)
//   PUT    /fav/:id              {on:true|false} favourite a photo for the player in X-By-Id
// Favourites live in favs/{playerId}.json (a list of item ids), one file per player.
// Binding: BUCKET (R2). No secrets: the admin check verifies Google-signed Firebase tokens.

const PROJECT = "apes-club";
const ADMIN_UIDS = ["tW5ulAmhJSXZt63CGYc5S1B2z8n2"];
const ADMIN_EMAILS = ["admin@3apes.club"];
const ORIGINS = ["https://3apes.club", "https://www.3apes.club"];
const ROSTER = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/club/roster`;
const JWKS = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

const MAX_PHOTO = 8 * 1024 * 1024;
const MAX_THUMB = 400 * 1024;
const MAX_VIDEO = 95 * 1024 * 1024; // Workers free plan takes request bodies up to 100 MB
const MAX_SECONDS = 61;
const TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm" };
const ID_RE = /^[a-z0-9]{6,20}-[a-z0-9]{4,10}$/;

let rosterCache = { at: 0, ids: null };
let jwksCache = { at: 0, keys: null };

export default {
  async fetch(req, env) {
    const url = new URL(req.url), path = url.pathname, origin = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ORIGINS.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ? origin : ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Range, X-By, X-By-Id, X-Kind, X-Dur, X-W, X-H, X-Taken",
      "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
      "Access-Control-Max-Age": "86400", "Vary": "Origin",
    };
    const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
    const fail = (msg, s = 400) => json({ error: msg }, s);
    try {
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

      if (req.method === "GET" && path === "/list") {
        const items = []; let bytes = 0, cursor;
        do {
          const r = await env.BUCKET.list({ prefix: "media/", cursor, limit: 1000, include: ["customMetadata"] });
          for (const o of r.objects) {
            bytes += o.size;
            const m = o.customMetadata || {}, file = o.key.slice(6), id = file.replace(/\.[a-z0-9]+$/, "");
            items.push({ id, file, kind: m.kind || "photo", size: o.size, at: +m.at || o.uploaded.getTime(), taken: +m.taken || 0,
              by: m.by || "", byId: m.byId || "", dur: +m.dur || 0, w: +m.w || 0, h: +m.h || 0 });
          }
          cursor = r.truncated ? r.cursor : undefined;
        } while (cursor);
        let tb = 0; cursor = undefined;
        do { const t = await env.BUCKET.list({ prefix: "thumbs/", cursor, limit: 1000 }); for (const o of t.objects) tb += o.size; cursor = t.truncated ? t.cursor : undefined; } while (cursor);
        const favs = {}; cursor = undefined;
        do {
          const f = await env.BUCKET.list({ prefix: "favs/", cursor, limit: 1000 });
          await Promise.all(f.objects.map(async o => {
            const pid = o.key.slice(5, -5), obj = await env.BUCKET.get(o.key);
            const ids = obj ? await obj.json().catch(() => []) : [];
            for (const id of ids) (favs[id] = favs[id] || []).push(pid);
          }));
          cursor = f.truncated ? f.cursor : undefined;
        } while (cursor);
        for (const it of items) it.favs = favs[it.id] || [];
        items.sort((a, b) => b.at - a.at);
        return json({ items, bytes: bytes + tb });
      }

      let m;
      if (req.method === "PUT" && (m = path.match(/^\/up\/([a-z0-9-]+)\/(thumb|media)$/))) {
        const [, id, part] = m;
        if (!ID_RE.test(id)) return fail("Bad id");
        if (!ORIGINS.includes(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(origin)) return fail("Uploads only from 3apes.club", 403);
        const byId = req.headers.get("X-By-Id") || "";
        if (!(await rosterIds()).has(byId)) return fail("Pick your name on 3apes.club first", 403);
        const type = (req.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
        const len = +req.headers.get("Content-Length") || 0;
        if (!len) return fail("Empty file");
        if (part === "thumb") {
          if (type !== "image/jpeg" || len > MAX_THUMB) return fail("Preview too big");
          await env.BUCKET.put(`thumbs/${id}.jpg`, req.body, { httpMetadata: { contentType: "image/jpeg" } });
          return json({ ok: true });
        }
        const ext = TYPES[type]; if (!ext) return fail("Only photos and videos");
        const kind = type.startsWith("video/") ? "video" : "photo";
        if (len > (kind === "video" ? MAX_VIDEO : MAX_PHOTO)) return fail(kind === "video" ? "Video too big. Keep it under a minute." : "Photo too big");
        const dur = +req.headers.get("X-Dur") || 0;
        if (kind === "video" && dur > MAX_SECONDS) return fail("Videos can be up to 60 seconds");
        if (!(await env.BUCKET.head(`thumbs/${id}.jpg`))) return fail("Send the preview first");
        const clean = s => String(s || "").slice(0, 60).replace(/[^\p{L}\p{N} .'-]/gu, "");
        await env.BUCKET.put(`media/${id}.${ext}`, req.body, {
          httpMetadata: { contentType: type, cacheControl: "public, max-age=31536000, immutable" },
          customMetadata: { kind, by: clean(decodeURIComponent(req.headers.get("X-By") || "")), byId: clean(byId), at: String(Date.now()),
            taken: String(+req.headers.get("X-Taken") || 0), dur: String(Math.round(dur)), w: String(+req.headers.get("X-W") || 0), h: String(+req.headers.get("X-H") || 0) },
        });
        return json({ ok: true, file: `${id}.${ext}` });
      }

      if ((req.method === "GET" || req.method === "HEAD") && (m = path.match(/^\/f\/(media|thumbs)\/([a-z0-9-]+\.[a-z0-9]+)$/))) {
        const key = `${m[1]}/${m[2]}`;
        const obj = await env.BUCKET.get(key, { range: req.headers, onlyIf: req.headers });
        if (!obj) return new Response("Not found", { status: 404, headers: cors });
        const h = new Headers(cors);
        obj.writeHttpMetadata(h);
        h.set("ETag", obj.httpEtag); h.set("Accept-Ranges", "bytes");
        h.set("Cache-Control", "public, max-age=31536000, immutable");
        if (url.searchParams.has("dl")) h.set("Content-Disposition", `attachment; filename="3apes-${m[2]}"`);
        if (!("body" in obj)) return new Response(null, { status: 304, headers: h });
        let status = 200;
        if (obj.range && req.headers.has("Range")) {
          const off = obj.range.offset ?? (obj.size - obj.range.suffix), len = obj.range.length ?? (obj.size - off);
          h.set("Content-Range", `bytes ${off}-${off + len - 1}/${obj.size}`); h.set("Content-Length", String(len)); status = 206;
        } else h.set("Content-Length", String(obj.size));
        return new Response(req.method === "HEAD" ? null : obj.body, { status, headers: h });
      }

      if (req.method === "PUT" && (m = path.match(/^\/fav\/([a-z0-9-]+)$/))) {
        const id = m[1]; if (!ID_RE.test(id)) return fail("Bad id");
        if (!ORIGINS.includes(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(origin)) return fail("Only from 3apes.club", 403);
        const byId = req.headers.get("X-By-Id") || "";
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(byId) || !(await rosterIds()).has(byId)) return fail("Pick your name on 3apes.club first", 403);
        const on = !!((await req.json().catch(() => ({}))).on);
        const key = `favs/${byId}.json`, cur = await env.BUCKET.get(key);
        let ids = cur ? await cur.json().catch(() => []) : [];
        ids = ids.filter(x => x !== id); if (on) ids.unshift(id);
        await env.BUCKET.put(key, JSON.stringify(ids.slice(0, 5000)), { httpMetadata: { contentType: "application/json" } });
        return json({ ok: true, on });
      }

      if (req.method === "DELETE" && (m = path.match(/^\/item\/([a-z0-9-]+)$/))) {
        const user = await verifyAdmin(req.headers.get("Authorization") || "");
        if (!user) return fail("Only the admin can delete", 403);
        const id = m[1]; if (!ID_RE.test(id)) return fail("Bad id");
        const found = await env.BUCKET.list({ prefix: `media/${id}.` });
        await env.BUCKET.delete([...found.objects.map(o => o.key), `thumbs/${id}.jpg`]);
        return json({ ok: true, deleted: found.objects.length });
      }

      return fail("Not found", 404);
    } catch (e) {
      return fail("Server error: " + (e && e.message || e), 500);
    }
  },
};

async function rosterIds() {
  if (rosterCache.ids && Date.now() - rosterCache.at < 5 * 60 * 1000) return rosterCache.ids;
  const d = await (await fetch(ROSTER)).json();
  const f = (((d.fields || {}).players || {}).mapValue || {}).fields || {};
  const ids = new Set(Object.keys(f).filter(id => { const v = (f[id].mapValue || {}).fields || {}; return (v.name || {}).stringValue && !(v.removed || {}).booleanValue; }));
  rosterCache = { at: Date.now(), ids };
  return ids;
}

// Verifies a Firebase Auth ID token (RS256, signed by Google) and checks it is the club admin.
async function verifyAdmin(auth) {
  const tok = auth.replace(/^Bearer\s+/i, "");
  const parts = tok.split("."); if (parts.length !== 3) return null;
  const dec = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
  let head, body;
  try { head = JSON.parse(new TextDecoder().decode(dec(parts[0]))); body = JSON.parse(new TextDecoder().decode(dec(parts[1]))); } catch { return null; }
  if (head.alg !== "RS256") return null;
  const now = Math.floor(Date.now() / 1000);
  if (body.aud !== PROJECT || body.iss !== `https://securetoken.google.com/${PROJECT}` || !(body.exp > now) || !(body.iat <= now + 300) || !body.sub) return null;
  if (!ADMIN_UIDS.includes(body.sub) && !(body.email_verified !== false && ADMIN_EMAILS.includes(body.email))) return null;
  if (!jwksCache.keys || Date.now() - jwksCache.at > 3600 * 1000) { jwksCache = { at: Date.now(), keys: (await (await fetch(JWKS)).json()).keys || [] }; }
  const jwk = jwksCache.keys.find(k => k.kid === head.kid); if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, dec(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  return ok ? body : null;
}
