// 3apes.club gallery service: a Cloudflare Worker in front of the club's R2 bucket.
//   GET    /list                 every photo and video, newest first, plus total bytes   (signed-in club player)
//   PUT    /up/:id/thumb         small JPEG preview                                      (role action gallery.upload)
//   PUT    /up/:id/media         the photo or video itself, credited to the uploader (gallery.upload)
//   GET    /f/media/:file        serve a file (supports Range for video; ?dl=1 downloads)
//   GET    /f/thumbs/:id.jpg     serve a preview
//   DELETE /item/:id             gallery.delete
//   PUT    /fav/:id              {on:true|false} favourite a photo (gallery.fav)
//   GET    /held                 uploads and favourites waiting for approval            (Super Admin)
//   POST   /held/:key/approve    put a held upload in the gallery / apply a held favourite (Super Admin)
//   POST   /held/:key/reject     throw a held upload or favourite away                  (Super Admin)
//   PUT    /up/:id/...  + X-Clip a Replay Record clip from a streaming camera phone (live.stream); see REPLAY RECORD below
//   GET    /rec/:rid             which cameras' clips of one Record press have arrived  (signed-in club player)
//   GET    /trigger              the Super Admin's private Record link: on?, presses left, recent log (Super Admin)
//   PUT    /trigger              set a new link (Admin makes it in the browser; the old one stops working) (Super Admin)
//   DELETE /trigger              turn the link off                                       (Super Admin)
//   POST   /go/:token            the private Record link itself (Apple Watch / Siri Shortcut): fires a Record press
// Watch list: a WATCHED player (access/{email}.watch not false; everyone but the Super Admin by default) never changes
// the gallery directly. Their uploads go to held/media + held/thumbs and their favourites to held/favs, and nothing
// shows in the gallery until the Super Admin approves it in Admin > Approvals.
// Roles (Admin > Roles & access): every player on the list can list and look. Each change needs the caller's role in
// Firestore club/roles = { roles: { roleId: { can: { "gallery.upload": true, ... } } } } to allow it (default deny);
// the Super Admin (Chethan's login, checked against Google's signature) can always do everything.
// While the club lock is on (Firestore club/lock = { on: true }, a switch in Admin), every call
// except /f/ needs "Authorization: Bearer <Firebase ID token>" of a player on the club
// list (Firestore access/{email}). With the lock off, a roster player id in X-By-Id is enough, as before. The Worker asks Firestore for that player's own access entry with
// their token, so Firestore checks the token and the Firestore rules decide; no secrets are needed.
// Files under /f/ need ?t=<expiry>.<signature>: /list hands every item a token signed with the SIGN_KEY secret that
// stops working within 1-2 days, so a copied link dies and a removed player can't keep using old ones. No secret = no files.
// Favourites live in favs/{playerId}.json (a list of item ids), one file per player.
// Bindings: BUCKET (R2), SIGN_KEY (secret text).

const PROJECT = "apes-club";
const ADMIN_UIDS = ["tW5ulAmhJSXZt63CGYc5S1B2z8n2"];
const ORIGINS = ["https://3apes.club", "https://www.3apes.club"];
const DOCS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/`;
const JWKS = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

const MAX_PHOTO = 8 * 1024 * 1024;
const MAX_THUMB = 400 * 1024;
const MAX_VIDEO = 95 * 1024 * 1024; // Workers free plan takes request bodies up to 100 MB
const MAX_SECONDS = 61;
const TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm" };
const ID_RE = /^[a-z0-9]{6,20}-[a-z0-9]{4,10}$/;

let rosterCache = { at: 0, names: null };
let lockCache = { at: 0, on: false };
const memberCache = new Map(); // token -> { until, who }
let rolesCache = { at: 0, roles: null }; // club/roles, re-read every minute
let jwksCache = { at: 0, keys: null };

export default {
  // Every 5 minutes (wrangler.toml [triggers]): start "The Day That Was" GitHub job when Admin's time (club/live.dtwAt,
  // India time, default 10:30) has passed today and it hasn't run yet, or when Admin pressed "Make it now"
  // (club/live.dtwNow newer than the last one handled). Needs the GH_DISPATCH secret: a fine-grained GitHub token for
  // dckumar/3apes-home with only Actions: read and write. State is kept in R2 dtw/state.json. No secret = nothing happens.
  async scheduled(event, env, ctx) { if (env.GH_DISPATCH) ctx.waitUntil(dtwTick(env)); },
  async fetch(req, env) {
    const url = new URL(req.url), path = url.pathname, origin = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ORIGINS.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ? origin : ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Range, X-By, X-By-Id, X-Kind, X-Dur, X-W, X-H, X-Taken, X-Shot, X-Cam, X-Clip, X-Angle",
      "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
      "Access-Control-Max-Age": "86400", "Vary": "Origin",
    };
    const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
    const fail = (msg, s = 400) => json({ error: msg }, s);
    try {
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

      let m;
      if ((req.method === "GET" || req.method === "HEAD") && (m = path.match(/^\/f\/((?:held\/)?(?:media|thumbs))\/([a-z0-9-]+\.[a-z0-9]+)$/))) {
        const key = `${m[1]}/${m[2]}`;
        if (!(await tokenOk(env, m[2].replace(/\.[a-z0-9]+$/, ""), url.searchParams.get("t") || ""))) return new Response("This link has expired. Open it from the gallery again.", { status: 403, headers: cors });
        const obj = await env.BUCKET.get(key, { range: req.headers, onlyIf: req.headers });
        if (!obj) return new Response("Not found", { status: 404, headers: cors });
        const h = new Headers(cors);
        obj.writeHttpMetadata(h);
        h.set("ETag", obj.httpEtag); h.set("Accept-Ranges", "bytes");
        h.set("Cache-Control", "private, max-age=86400");
        if (url.searchParams.has("dl")) h.set("Content-Disposition", `attachment; filename="3apes-${m[2]}"`);
        if (!("body" in obj)) return new Response(null, { status: 304, headers: h });
        let status = 200;
        if (obj.range && req.headers.has("Range")) {
          const off = obj.range.offset ?? (obj.size - obj.range.suffix), len = obj.range.length ?? (obj.size - off);
          h.set("Content-Range", `bytes ${off}-${off + len - 1}/${obj.size}`); h.set("Content-Length", String(len)); status = 206;
        } else h.set("Content-Length", String(obj.size));
        return new Response(req.method === "HEAD" ? null : obj.body, { status, headers: h });
      }

      // The private Record link needs no sign-in: the token in the path is the secret (only its hash is stored).
      if (req.method === "POST" && (m = path.match(/^\/go\/([A-Za-z0-9_-]{20,80})$/))) return json(...(await goPress(env, m[1], req)));

      const who = await member(req.headers.get("Authorization") || "");
      if (!who) return fail("Sign in on 3apes.club with an email on the club list", 401);
      const can = async a => who.super || !!(await rolesFor(who.token))[who.role]?.[a];

      if (req.method === "GET" && path === "/list") {
        const items = []; let bytes = 0, cursor;
        do {
          const r = await env.BUCKET.list({ prefix: "media/", cursor, limit: 1000, include: ["customMetadata"] });
          for (const o of r.objects) {
            bytes += o.size;
            const m = o.customMetadata || {}, file = o.key.slice(6), id = file.replace(/\.[a-z0-9]+$/, "");
            items.push({ id, file, kind: m.kind || "photo", size: o.size, at: +m.at || o.uploaded.getTime(), taken: +m.taken || 0, shot: +m.shot || 0, cam: m.cam || "",
              by: m.by || "", byId: m.byId || "", dur: +m.dur || 0, w: +m.w || 0, h: +m.h || 0, grp: m.grp || "", angle: m.angle || "" });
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
        const exp = (Math.floor(Date.now() / DAY) + 2) * DAY; // the same token all day, so phones can cache
        for (const it of items) { it.favs = favs[it.id] || []; it.t = await token(env, it.id, exp); }
        items.sort((a, b) => b.at - a.at);
        return json({ items, bytes: bytes + tb });
      }

      if (req.method === "PUT" && (m = path.match(/^\/up\/([a-z0-9-]+)\/(thumb|media)$/))) {
        const [, id, part] = m;
        const clipHdr = req.headers.get("X-Clip") || "";
        if (clipHdr) return json(...(await clipUp(env, req, who, can, id, part, clipHdr, origin)));
        if (!(await can("gallery.upload"))) return fail("Your role can't add photos. Ask the admin.", 403);
        if (!ID_RE.test(id)) return fail("Bad id");
        if (!ORIGINS.includes(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(origin)) return fail("Uploads only from 3apes.club", 403);
        const byId = who.pid || "admin", byName = (await rosterNames(who.token)).get(who.pid) || who.name || "Admin";
        const H = who.watch && !who.super ? "held/" : ""; // watched: everything goes to held/ until approved
        if (part === "media" && ((await env.BUCKET.list({ prefix: `media/${id}.` })).objects.length || (await env.BUCKET.list({ prefix: `held/media/${id}.` })).objects.length)) return fail("That photo already exists", 409);
        const type = (req.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
        const len = +req.headers.get("Content-Length") || 0;
        if (!len) return fail("Empty file");
        if (part === "thumb") {
          if (type !== "image/jpeg" || len > MAX_THUMB) return fail("Preview too big");
          await env.BUCKET.put(`${H}thumbs/${id}.jpg`, req.body, { httpMetadata: { contentType: "image/jpeg" } });
          return json({ ok: true, held: !!H });
        }
        const ext = TYPES[type]; if (!ext) return fail("Only photos and videos");
        const kind = type.startsWith("video/") ? "video" : "photo";
        if (len > (kind === "video" ? MAX_VIDEO : MAX_PHOTO)) return fail(kind === "video" ? "Video too big. Keep it under a minute." : "Photo too big");
        const dur = +req.headers.get("X-Dur") || 0;
        if (kind === "video" && dur > MAX_SECONDS) return fail("Videos can be up to 60 seconds");
        if (!(await env.BUCKET.head(`${H}thumbs/${id}.jpg`))) return fail("Send the preview first");
        const camOf = r => { try { return decodeURIComponent(r.headers.get("X-Cam") || ""); } catch (e) { return ""; } }; // phone model from the photo
        const clean = s => String(s || "").slice(0, 60).replace(/[^\p{L}\p{N} .'-]/gu, "");
        await env.BUCKET.put(`${H}media/${id}.${ext}`, req.body, {
          httpMetadata: { contentType: type, cacheControl: "public, max-age=31536000, immutable" },
          customMetadata: { kind, by: clean(byName), byId: clean(byId), at: String(Date.now()),
            taken: String(+req.headers.get("X-Taken") || 0), shot: String(+req.headers.get("X-Shot") || 0), cam: clean(camOf(req)).slice(0, 40), dur: String(Math.round(dur)), w: String(+req.headers.get("X-W") || 0), h: String(+req.headers.get("X-H") || 0) },
        });
        return json({ ok: true, file: `${id}.${ext}`, held: !!H, message: H ? "Sent to the Super Admin for approval" : "" });
      }

      if (req.method === "PUT" && (m = path.match(/^\/fav\/([a-z0-9-]+)$/))) {
        if (!(await can("gallery.fav"))) return fail("Your role can't favourite photos. Ask the admin.", 403);
        const id = m[1]; if (!ID_RE.test(id)) return fail("Bad id");
        if (!ORIGINS.includes(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(origin)) return fail("Only from 3apes.club", 403);
        const byId = who.pid || "admin";
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(byId)) return fail("Bad player", 403);
        const on = !!((await req.json().catch(() => ({}))).on);
        if (who.watch && !who.super) {
          await env.BUCKET.put(`held/favs/${byId}__${id}.json`, JSON.stringify({ pid: byId, id, on, at: Date.now(), by: (await rosterNames(who.token)).get(byId) || who.name || "" }), { httpMetadata: { contentType: "application/json" } });
          return json({ ok: true, on, held: true, message: "Sent to the Super Admin for approval" });
        }
        const key = `favs/${byId}.json`, cur = await env.BUCKET.get(key);
        let ids = cur ? await cur.json().catch(() => []) : [];
        ids = ids.filter(x => x !== id); if (on) ids.unshift(id);
        await env.BUCKET.put(key, JSON.stringify(ids.slice(0, 5000)), { httpMetadata: { contentType: "application/json" } });
        return json({ ok: true, on });
      }

      if (req.method === "GET" && path === "/held") {
        if (!who || !who.super) return fail("Super Admin only", 403);
        const out = [], exp = (Math.floor(Date.now() / DAY) + 2) * DAY;
        for (const o of (await env.BUCKET.list({ prefix: "held/media/", include: ["customMetadata"] })).objects) {
          const file = o.key.slice(11), id = file.replace(/\.[a-z0-9]+$/, ""), md = o.customMetadata || {};
          out.push({ kind: "upload", key: "u_" + file, id, file, size: o.size, type: md.kind, by: md.by, byId: md.byId, at: +md.at || 0, angle: md.angle || "", grp: md.grp || "", dur: +md.dur || 0, t: await token(env, id, exp) });
        }
        for (const o of (await env.BUCKET.list({ prefix: "held/favs/" })).objects) {
          const d = await (await env.BUCKET.get(o.key)).json().catch(() => null); if (!d) continue;
          out.push({ kind: "fav", key: "f_" + o.key.slice(10, -5), id: d.id, on: d.on, byId: d.pid, by: d.by, at: d.at, t: await token(env, d.id, exp) });
        }
        out.sort((a, b) => b.at - a.at);
        return json({ items: out });
      }
      if (req.method === "POST" && (m = path.match(/^\/held\/([a-zA-Z0-9_.-]+)\/(approve|reject)$/))) {
        if (!who || !who.super) return fail("Super Admin only", 403);
        const [, key, act] = m;
        if (key.startsWith("u_")) {
          const file = key.slice(2); if (!/^[a-z0-9-]+\.[a-z0-9]+$/.test(file)) return fail("Bad key");
          const id = file.replace(/\.[a-z0-9]+$/, ""), media = await env.BUCKET.get(`held/media/${file}`), thumb = await env.BUCKET.get(`held/thumbs/${id}.jpg`);
          if (!media) return fail("Already handled", 404);
          if (act === "approve") {
            if (thumb) await env.BUCKET.put(`thumbs/${id}.jpg`, thumb.body, { httpMetadata: { contentType: "image/jpeg" } });
            await env.BUCKET.put(`media/${file}`, media.body, { httpMetadata: media.httpMetadata, customMetadata: { ...(media.customMetadata || {}), at: String(Date.now()) } });
          }
          await env.BUCKET.delete([`held/media/${file}`, `held/thumbs/${id}.jpg`]);
          return json({ ok: true, [act + "d"]: id });
        }
        if (key.startsWith("f_")) {
          const k = `held/favs/${key.slice(2)}.json`, o = await env.BUCKET.get(k); if (!o) return fail("Already handled", 404);
          const d = await o.json();
          if (act === "approve" && /^[A-Za-z0-9_-]{1,40}$/.test(d.pid) && ID_RE.test(d.id)) {
            const fk = `favs/${d.pid}.json`, cur = await env.BUCKET.get(fk); let ids = cur ? await cur.json().catch(() => []) : [];
            ids = ids.filter(x => x !== d.id); if (d.on) ids.unshift(d.id);
            await env.BUCKET.put(fk, JSON.stringify(ids.slice(0, 5000)), { httpMetadata: { contentType: "application/json" } });
          }
          await env.BUCKET.delete(k);
          return json({ ok: true });
        }
        return fail("Bad key");
      }

      if (req.method === "GET" && (m = path.match(/^\/rec\/([a-z0-9]{8,16})$/))) {
        const items = [];
        for (const pre of ["media/", "held/media/"]) for (const o of (await env.BUCKET.list({ prefix: pre + m[1] + "-", include: ["customMetadata"] })).objects)
          items.push({ id: o.key.slice(pre.length).replace(/\.[a-z0-9]+$/, ""), held: pre !== "media/", angle: (o.customMetadata || {}).angle || "", dur: +(o.customMetadata || {}).dur || 0 });
        return json({ items });
      }
      if (path === "/trigger" && (req.method === "GET" || req.method === "PUT" || req.method === "DELETE")) {
        if (!who.super) return fail("Super Admin only", 403);
        if (req.method === "DELETE") { await env.BUCKET.delete(TRIG); await trigLog(env, { at: Date.now(), ok: true, msg: "Link turned off in Admin" }); return json({ ok: true }); }
        if (req.method === "PUT") {
          const b = await req.json().catch(() => ({}));
          if (!/^[0-9a-f]{64}$/.test(b.th || "") || !Array.isArray(b.keys) || b.keys.length < 10 || b.keys.length > 5000 || !b.keys.every(k => /^[0-9a-f]{64}$/.test(k)))
            return fail("Bad link");
          await env.BUCKET.put(TRIG, JSON.stringify({ th: b.th, keys: b.keys, i: 0, last: 0, rids: [], recent: [], at: Date.now(), by: String(b.by || "").slice(0, 40) }), { httpMetadata: { contentType: "application/json" } });
          await trigLog(env, { at: Date.now(), ok: true, msg: "New link made in Admin" });
          return json({ ok: true, left: b.keys.length });
        }
        const c = await trigConf(env), lo = await env.BUCKET.get(TRIG_LOG);
        return json({ on: !!c, left: c ? c.keys.length - c.i : 0, made: c ? c.at : 0, last: c ? c.last : 0, log: lo ? await lo.json().catch(() => []) : [] });
      }

      if (req.method === "DELETE" && (m = path.match(/^\/item\/([a-z0-9-]+)$/))) {
        if (!(await can("gallery.delete"))) return fail("Your role can't delete photos. Ask the admin.", 403);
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

// Is the caller signed in with an email on the club list? Firestore answers: it checks the token and
// the rules let a player read only their own access/{email} entry. Remembered per token for 5 minutes.
async function member(auth) {
  const tok = auth.replace(/^Bearer\s+/i, "").trim();
  if (!tok || tok.split(".").length !== 3) return null;
  const hit = memberCache.get(tok); if (hit && hit.until > Date.now()) return hit.who;
  let body; try { body = JSON.parse(atob(tok.split(".")[1].replace(/-/g, "+").replace(/_/g, "/") + "===".slice((tok.split(".")[1].length + 3) % 4))); } catch { return null; }
  const email = String(body.email || "").toLowerCase();
  let who = null;
  if (email) {
    const r = await fetch(DOCS + "access/" + encodeURIComponent(email), { headers: { Authorization: "Bearer " + tok } });
    if (!r.ok && r.status !== 403 && r.status !== 404 && r.status !== 401) throw new Error("Couldn't check the club list (" + r.status + ")");
    if (r.ok) {
      const f = (await r.json()).fields || {};
      if (!(f.off && f.off.booleanValue) && body.email_verified) who = { pid: (f.pid || {}).stringValue || "", name: (f.name || {}).stringValue || "",
        role: (f.role || {}).stringValue || (f.admin && f.admin.booleanValue ? "admin" : "player"), super: false, token: tok,
        watch: !(f.watch && f.watch.booleanValue === false) };
    }
  }
  // The Super Admin (may have no list entry): everything, after checking Google's signature.
  if (who && ADMIN_UIDS.includes(body.user_id || body.sub) && (await verifyAdmin(auth))) who.super = true;
  if (!who && (await verifyAdmin(auth))) who = { pid: "", name: "Admin", role: "super", super: true, token: tok };
  if (memberCache.size > 500) memberCache.clear();
  memberCache.set(tok, { until: Date.now() + 60 * 1000, who }); // a pause or removal bites within a minute
  return who;
}

// club/roles as { roleId: { action: true } }. Read with the caller's token (players may read it). Missing = nobody but Super.
async function rolesFor(tok) {
  if (rolesCache.roles && Date.now() - rolesCache.at < 60 * 1000) return rolesCache.roles;
  const r = await fetch(DOCS + "club/roles", { headers: { Authorization: "Bearer " + tok } });
  if (!r.ok) { if (r.status === 404 || r.status === 403) return {}; throw new Error("Couldn't check roles (" + r.status + ")"); }
  const f = ((((await r.json()).fields || {}).roles || {}).mapValue || {}).fields || {}, roles = {};
  for (const id of Object.keys(f)) {
    const c = ((((f[id].mapValue || {}).fields || {}).can || {}).mapValue || {}).fields || {};
    roles[id] = Object.fromEntries(Object.keys(c).filter(a => c[a].booleanValue === true).map(a => [a, true]));
  }
  rolesCache = { at: Date.now(), roles };
  return roles;
}

// Signed file links: t = "<expiry ms>.<HMAC-SHA256(id.expiry) with SIGN_KEY, base64url, 32 chars>".
const DAY = 864e5;
let hmacKey = null;
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function hmac(env, text) {
  if (!env.SIGN_KEY) return "";
  if (!hmacKey) hmacKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.SIGN_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(text))).slice(0, 32);
}
async function token(env, id, exp) { const s = await hmac(env, id + "." + exp); return s ? exp + "." + s : ""; }
async function tokenOk(env, id, t) {
  const [exp, sig] = String(t).split("."); if (!env.SIGN_KEY || !exp || !sig || !(+exp > Date.now()) || +exp > Date.now() + 3 * DAY) return false;
  const want = await hmac(env, id + "." + exp); if (want.length !== sig.length) return false;
  let d = 0; for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ sig.charCodeAt(i); return d === 0;
}

async function lockOn() {
  if (Date.now() - lockCache.at < 60 * 1000) return lockCache.on;
  const r = await fetch(DOCS + "club/lock");
  if (!r.ok && r.status !== 404) throw new Error("Couldn't check the club lock (" + r.status + ")");
  const on = r.ok ? !!((((await r.json()).fields || {}).on || {}).booleanValue) : false;
  lockCache = { at: Date.now(), on };
  return on;
}

async function rosterNames(tok) {
  if (rosterCache.names && Date.now() - rosterCache.at < 5 * 60 * 1000) return rosterCache.names;
  const d = await (await fetch(DOCS + "club/roster", tok ? { headers: { Authorization: "Bearer " + tok } } : {})).json();
  const f = (((d.fields || {}).players || {}).mapValue || {}).fields || {};
  const names = new Map(Object.keys(f).map(id => [id, (((f[id].mapValue || {}).fields || {}).name || {}).stringValue || ""]));
  if (names.size) rosterCache = { at: Date.now(), names };
  return names;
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
  if (!ADMIN_UIDS.includes(body.sub)) return null;
  if (!jwksCache.keys || Date.now() - jwksCache.at > 3600 * 1000) { jwksCache = { at: Date.now(), keys: (await (await fetch(JWKS)).json()).keys || [] }; }
  const jwk = jwksCache.keys.find(k => k.kid === head.kid); if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, dec(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  return ok ? body : null;
}

// ================= REPLAY RECORD =================
// A Record press (home card, or the Super Admin's private link) writes Firestore rec/{uid} = { rid, at, by, super, ... }.
// Every camera phone that is streaming then cuts (replay delay + 5 s before the press) .. (5 s after) out of its own rolling
// recording and uploads it here as media/{rid}-cam{N}.webm with X-Clip: "{recDocId}.{rid}". This checks that the press is
// real and recent (reading the rec doc with the camera's own sign-in, so the Firestore rules still decide), credits the clip
// to whoever pressed, and groups the angles by rid. A press by anyone but the Super Admin (super:false) is held for approval.
const MAX_CLIP_SECONDS = 260;
async function clipUp(env, req, who, can, id, part, hdr, origin) {
  const no = (error, s = 400) => [{ error }, s];
  if (!(await can("live.stream"))) return no("Only a streaming camera can send a replay clip", 403);
  if (!ORIGINS.includes(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(origin)) return no("Only from 3apes.club", 403);
  const hm = hdr.match(/^([A-Za-z0-9_]{1,60})\.([a-z0-9]{8,16})$/), im = id.match(/^([a-z0-9]{8,16})-(cam[1-4])$/);
  if (!hm || !im || hm[2] !== im[1]) return no("Bad clip");
  const r = await fetch(DOCS + "rec/" + hm[1], { headers: { Authorization: "Bearer " + who.token } });
  if (!r.ok) return no("That Record press wasn't found", 403);
  const f = (await r.json()).fields || {}, at = Date.parse((f.at || {}).timestampValue || "") || 0;
  if (![f.rid, f.prev, f.prev2].some(x => x && x.stringValue === hm[2])) return no("That Record press has been replaced", 409); // watch link: last 3 presses
  if (!(Date.now() - at < 15 * 60000)) return no("That Record press is too old", 403);
  const H = (f.super || {}).booleanValue === true ? "" : "held/";
  const type = (req.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase(), len = +req.headers.get("Content-Length") || 0;
  if (!len) return no("Empty file");
  if (part === "thumb") {
    if (type !== "image/jpeg" || len > MAX_THUMB) return no("Preview too big");
    await env.BUCKET.put(`${H}thumbs/${id}.jpg`, req.body, { httpMetadata: { contentType: "image/jpeg" } });
    return [{ ok: true, held: !!H }];
  }
  if (type !== "video/webm") return no("Replay clips are WebM");
  if (len > MAX_VIDEO) return no("Clip too big");
  const dur = +req.headers.get("X-Dur") || 0; if (dur > MAX_CLIP_SECONDS) return no("Clip too long");
  if ((await env.BUCKET.list({ prefix: `media/${id}.` })).objects.length || (await env.BUCKET.list({ prefix: `held/media/${id}.` })).objects.length) return no("Already saved", 409);
  if (!(await env.BUCKET.head(`${H}thumbs/${id}.jpg`))) return no("Send the preview first");
  const clean = s => String(s || "").slice(0, 60).replace(/[^\p{L}\p{N} .'()-]/gu, "");
  let angle = ""; try { angle = decodeURIComponent(req.headers.get("X-Angle") || ""); } catch (e) {}
  await env.BUCKET.put(`${H}media/${id}.webm`, req.body, {
    httpMetadata: { contentType: "video/webm", cacheControl: "public, max-age=31536000, immutable" },
    customMetadata: { kind: "video", by: clean((f.by || {}).stringValue || "Admin"), byId: clean((f.byId || {}).stringValue || ""), at: String(Date.now()),
      taken: String(+req.headers.get("X-Shot") || 0), shot: String(+req.headers.get("X-Shot") || 0), cam: "Replay " + clean(angle).slice(0, 30),
      dur: String(Math.round(dur)), w: String(+req.headers.get("X-W") || 0), h: String(+req.headers.get("X-H") || 0), grp: im[1], angle: clean(angle).slice(0, 30) },
  });
  return [{ ok: true, file: `${id}.webm`, held: !!H, message: H ? "Sent to the Super Admin for approval" : "" }];
}

// The Super Admin's private Record link (for an Apple Watch or a Siri Shortcut): POST /go/<token>.
// Admin > Dashboard makes it in the browser: a random token (only its SHA-256 comes here) and a hash chain of 1000 keys
// (the last link goes in Firestore rec/watch.key, the rest come here). Each press spends the next key, so the Firestore
// rules accept the press without this Worker holding any login. Like the red button, up to 3 recordings can run at once
// (3 presses in any 6 s, at least 2 s apart); every try is logged (Admin shows it).
const TRIG = "trig/conf.json", TRIG_LOG = "trig/log.json";
async function trigConf(env) { const o = await env.BUCKET.get(TRIG); return o ? await o.json().catch(() => null) : null; }
async function trigLog(env, e) {
  const o = await env.BUCKET.get(TRIG_LOG); let l = o ? await o.json().catch(() => []) : [];
  l.unshift(e); await env.BUCKET.put(TRIG_LOG, JSON.stringify(l.slice(0, 60)), { httpMetadata: { contentType: "application/json" } });
}
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
async function goPress(env, tok, req) {
  const now = Date.now(), from = (req.cf && req.cf.country ? req.cf.country + " · " : "") + String(req.headers.get("User-Agent") || "").slice(0, 40);
  const c = await trigConf(env), th = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(tok)));
  let same = !!c && c.th.length === th.length; if (c) for (let i = 0; i < th.length; i++) same = same && c.th[i] === th[i];
  if (!c || !same) { await trigLog(env, { at: now, ok: false, msg: "Wrong or old link", from }); return [{ ok: false, message: "This Record link doesn't work any more." }, 403]; }
  const recent = (c.recent || []).filter(t => now - t < 6500);
  if (now - (c.last || 0) < 2200 || recent.length >= 3) { const s = Math.max(1, Math.ceil(((recent.length >= 3 ? recent[0] + 6500 : c.last + 2200) - now) / 1000));
    return [{ ok: false, message: recent.length >= 3 ? `3 recordings are running. Try again in ${s} s.` : `Recorded a moment ago. Try again in ${s} s.` }, 429]; }
  if (c.i >= c.keys.length) { await trigLog(env, { at: now, ok: false, msg: "Link used up", from }); return [{ ok: false, message: "This Record link is used up. Make a new one in Admin." }, 410]; }
  const key = c.keys[c.i], rid = now.toString(36) + Math.random().toString(36).slice(2, 6);
  c.i++; c.last = now; c.recent = [...recent, now]; await env.BUCKET.put(TRIG, JSON.stringify(c), { httpMetadata: { contentType: "application/json" } });
  const body = { writes: [{ update: { name: `projects/${PROJECT}/databases/(default)/documents/rec/watch`, fields: { key: { stringValue: key }, rid: { stringValue: rid },
      prev: { stringValue: (c.rids || [])[0] || "" }, prev2: { stringValue: (c.rids || [])[1] || "" } } },
    updateMask: { fieldPaths: ["key", "rid", "prev", "prev2"] }, updateTransforms: [{ fieldPath: "at", setToServerValue: "REQUEST_TIME" }], currentDocument: { exists: true } }] };
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents:commit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) {
    c.i--; c.recent = recent; await env.BUCKET.put(TRIG, JSON.stringify(c), { httpMetadata: { contentType: "application/json" } }); // key not spent: keep the chain in step
    const why = r.status === 403 ? "Live courts refused it (switched off, or pressed too soon)" : "Database error " + r.status;
    await trigLog(env, { at: now, ok: false, msg: why, from }); return [{ ok: false, message: why + "." }, 502];
  }
  c.rids = [rid, ...(c.rids || [])].slice(0, 3); await env.BUCKET.put(TRIG, JSON.stringify(c), { httpMetadata: { contentType: "application/json" } });
  await trigLog(env, { at: now, ok: true, msg: "Record pressed", rid, from });
  return [{ ok: true, rid, left: c.keys.length - c.i, message: `Recording${recent.length ? " clip " + (recent.length + 1) + " of 3" : ""}. The clips land in the gallery in about 10 seconds.` }];
}


// ---------- The Day That Was starter (cron) ----------
const DTW_STATE = "dtw/state.json";
async function dtwTick(env) {
  const r = await fetch(DOCS + "club/live").then(x => x.ok ? x.json() : null).catch(() => null);
  const f = (r && r.fields) || {}, at = ((f.dtwAt || {}).stringValue || "10:30").match(/^(\d\d):(\d\d)$/) || [0, "10", "30"];
  const nowReq = +((f.dtwNow || {}).integerValue || (f.dtwNow || {}).doubleValue || 0);
  const o = await env.BUCKET.get(DTW_STATE), st = o ? await o.json() : { day: "", now: 0 };
  const ist = new Date(Date.now() + 330 * 60000), today = ist.toISOString().slice(0, 10);
  const due = ist.getUTCHours() * 60 + ist.getUTCMinutes() >= +at[1] * 60 + +at[2];
  let inputs = null, why = "";
  const pick = ((f.dtwDay || {}).stringValue || "").match(/^\d{4}-\d\d-\d\d$/);
  if (nowReq > (st.now || 0) && Date.now() - nowReq < 6 * 3600e3) { inputs = pick ? { force: "true", day: pick[0] } : { force: "true" }; why = pick ? "day " + pick[0] : "now"; st.now = nowReq; }
  else if (due && st.day !== today) { inputs = {}; why = "daily"; }
  if (!inputs) { if (nowReq > (st.now || 0)) { st.now = nowReq; await env.BUCKET.put(DTW_STATE, JSON.stringify(st)); } return; }
  const res = await fetch("https://api.github.com/repos/dckumar/3apes-home/actions/workflows/day-that-was.yml/dispatches", {
    method: "POST", body: JSON.stringify({ ref: "main", inputs }),
    headers: { Authorization: "Bearer " + env.GH_DISPATCH, Accept: "application/vnd.github+json", "User-Agent": "3apes-gallery", "Content-Type": "application/json" },
  });
  st.last = { at: Date.now(), why, status: res.status };
  if (res.status === 204) { if (why === "daily" || (why === "now" && due)) st.day = today; }
  else console.log("dispatch failed", res.status, (await res.text()).slice(0, 200));
  await env.BUCKET.put(DTW_STATE, JSON.stringify(st));
}
