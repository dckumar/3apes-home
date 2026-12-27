// The Day That Was + angle sweep + clip purge for the 3apes.club gallery (R2 bucket apes-gallery).
// Runs every day at 10:30 IST from .github/workflows/day-that-was.yml (GitHub Actions, ffmpeg on the runner).
//
// 1. Angle sweep: for every Replay Record press of the day that has 2+ camera angles, makes {rid}-sweep.mp4 = Camera 1's clip,
//    then the final moment frozen on every live camera in turn (about 2 s each, slight zoom, crossfades), synced by each
//    clip's start time. It joins the press in the gallery as the "Angle sweep" chip.
// 2. The Day That Was: one video of up to 60 s per day: a title card, then in time order a few seconds from each Record
//    press (just before the tap), each photo added to the gallery (about 2 s, slow zoom) and a 4 s snippet of each uploaded
//    video, crossfaded. If it all doesn't fit, photos, then videos, then clips are thinned evenly across the day. Saved as day{YYYYMMDD}-recap.mp4 and never purged.
// 3. Purge: Replay Record clips (and their sweeps), gallery or held for approval, older than club/live.purgeDays (Admin
//    wheel, default 30) are deleted. A press any player has favourited (any angle, or still waiting for approval) is kept
//    365 days instead, with all its angles. If favourites can't be read, nothing is deleted. Ordinary uploads and The Day That Was are never touched.
//
// Storage: R2 through its S3 API, with S3 keys made from the same GitHub secrets the Worker deploy uses
// (CLOUDFLARE_API_TOKEN with Workers R2 Storage Edit, CLOUDFLARE_ACCOUNT_ID); R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY also work. No Firestore login: club/live is public. LOCAL_DIR=<folder> uses a folder
// instead (tests): files plus <file>.meta.json.
// Options (env): DAY=YYYY-MM-DD (default: today in India), FORCE=1 (rebuild what exists), DRY=1 (no uploads/deletes).
import { execFileSync } from "node:child_process";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";

const BUCKET = process.env.R2_BUCKET || "apes-gallery";
const W = 1280, H = 720, FPS = 30, XF = 0.4, SWEEP_EACH = 2, MAX = 60, TITLE = 2.5;
const FONT = process.env.FONT || "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
const DRY = !!process.env.DRY, FORCE = !!process.env.FORCE;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dtw-"));
const log = (...a) => console.log(...a);
const ff = args => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: ["ignore", "inherit", "inherit"] });
const probe = f => { try { return +execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f]).toString().trim() || 0; } catch (e) { return 0; } };
const hasAudio = f => { try { return execFileSync("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", f]).toString().trim() !== ""; } catch (e) { return false; } };
const istDay = ms => new Date(ms + 330 * 60000).toISOString().slice(0, 10);

// ---------- storage ----------
async function s3Store() {
  const { S3Client, ListObjectsV2Command, HeadObjectCommand, GetObjectCommand, PutObjectCommand, DeleteObjectsCommand } = await import("@aws-sdk/client-s3");
  const E = process.env, acct = E.R2_ACCOUNT_ID || E.CLOUDFLARE_ACCOUNT_ID;
  let id = E.R2_ACCESS_KEY_ID, secret = E.R2_SECRET_ACCESS_KEY;
  if (!id && E.CLOUDFLARE_API_TOKEN) {
    // Same Cloudflare API token as the Worker deploy: R2's S3 key id = the token's id, secret = sha256(token value).
    const tok = E.CLOUDFLARE_API_TOKEN, hdr = { Authorization: "Bearer " + tok };
    let v = await fetch("https://api.cloudflare.com/client/v4/user/tokens/verify", { headers: hdr }).then(r => r.json());
    if (!v.success) v = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/tokens/verify`, { headers: hdr }).then(r => r.json());
    if (!v.success) throw new Error("Cloudflare token was refused");
    id = v.result.id; secret = (await import("node:crypto")).createHash("sha256").update(tok).digest("hex");
  }
  if (!acct || !id || !secret) throw new Error("Set CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID (or R2_* keys)");
  const c = new S3Client({ region: "auto", endpoint: `https://${acct}.r2.cloudflarestorage.com`, credentials: { accessKeyId: id, secretAccessKey: secret } });
  return {
    async list(prefix) { const out = []; let token;
      do { const r = await c.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix, ContinuationToken: token }));
        for (const o of r.Contents || []) out.push({ key: o.Key, size: o.Size, at: o.LastModified ? o.LastModified.getTime() : 0 });
        token = r.IsTruncated ? r.NextContinuationToken : undefined; } while (token);
      return out; },
    async meta(key) { const r = await c.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })); return r.Metadata || {}; },
    async get(key, file) { const r = await c.send(new GetObjectCommand({ Bucket: BUCKET, Key: key })); fs.writeFileSync(file, Buffer.from(await r.Body.transformToByteArray())); },
    async put(key, file, type, meta) { await c.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: fs.readFileSync(file), ContentType: type,
      CacheControl: type.startsWith("video/") ? "public, max-age=31536000, immutable" : undefined, Metadata: meta })); },
    async del(keys) { for (let i = 0; i < keys.length; i += 900) await c.send(new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: keys.slice(i, i + 900).map(Key => ({ Key })) } })); },
  };
}
function dirStore(root) {
  const walk = d => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]) : [];
  return {
    async list(prefix) { return walk(root).map(f => path.relative(root, f)).filter(k => k.startsWith(prefix) && !k.endsWith(".meta.json")).sort()
      .map(k => ({ key: k, size: fs.statSync(path.join(root, k)).size, at: fs.statSync(path.join(root, k)).mtimeMs })); },
    async meta(key) { try { return JSON.parse(fs.readFileSync(path.join(root, key + ".meta.json"))); } catch (e) { return {}; } },
    async get(key, file) { fs.copyFileSync(path.join(root, key), file); },
    async put(key, file, type, meta) { fs.mkdirSync(path.dirname(path.join(root, key)), { recursive: true }); fs.copyFileSync(file, path.join(root, key)); fs.writeFileSync(path.join(root, key + ".meta.json"), JSON.stringify(meta || {})); },
    async del(keys) { for (const k of keys) { fs.rmSync(path.join(root, k), { force: true }); fs.rmSync(path.join(root, k + ".meta.json"), { force: true }); } },
  };
}

// ---------- video pieces ----------
// Fit any shape into the 16:9 frame; portrait phone shots get a blurred copy of themselves behind them instead of black bars.
const fill = (w, h) => `split[a][b];[a]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=24:2,eq=brightness=-0.1[bg];` +
  `[b]scale=${w}:${h}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`;
const FIT = `${fill(W, H)},setsar=1,fps=${FPS},format=yuv420p`;
const ENC = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart"];
// A part of a clip, normalised to 1280x720 30 fps H.264 + AAC (silence if the clip has no sound).
function part(src, from, len, out) {
  const a = hasAudio(src);
  ff(["-ss", from.toFixed(2), "-t", len.toFixed(2), "-i", src, ...(a ? [] : ["-f", "lavfi", "-t", len.toFixed(2), "-i", "anullsrc=r=48000:cl=stereo"]),
    "-vf", FIT, "-map", "0:v:0", "-map", a ? "0:a:0" : "1:a:0", "-af", "aresample=48000", "-t", len.toFixed(2), ...ENC, out]);
  return out;
}
// A still frame shown for `len` s with a slow zoom in, plus silence.
function still(png, len, out) {
  const n = Math.round(len * FPS);
  ff(["-loop", "1", "-t", len.toFixed(2), "-i", png, "-f", "lavfi", "-t", len.toFixed(2), "-i", "anullsrc=r=48000:cl=stereo",
    "-vf", `${fill(W * 2, H * 2)},zoompan=z='1+0.08*on/${n}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${n}:s=${W}x${H}:fps=${FPS},setsar=1,format=yuv420p`,
    "-map", "0:v", "-map", "1:a", "-t", len.toFixed(2), ...ENC, out]);
  return out;
}
const esc = t => t.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\u2019");
function title(text, sub, len, out) {
  ff(["-f", "lavfi", "-t", len.toFixed(2), "-i", `color=c=0x16271F:s=${W}x${H}:r=${FPS}`, "-f", "lavfi", "-t", len.toFixed(2), "-i", "anullsrc=r=48000:cl=stereo",
    "-vf", `drawtext=fontfile=${FONT}:text='${esc(text)}':fontcolor=0xF7F4EC:fontsize=72:x=(w-tw)/2:y=(h/2)-90,drawtext=fontfile=${FONT}:text='${esc(sub)}':fontcolor=0xE3B04B:fontsize=40:x=(w-tw)/2:y=(h/2)+20,` +
      `drawtext=fontfile=${FONT}:text='3apes.club':fontcolor=0xB9C8BF:fontsize=28:x=(w-tw)/2:y=h-90,fade=t=in:st=0:d=0.4,format=yuv420p`,
    "-map", "0:v", "-map", "1:a", ...ENC, out]);
  return out;
}
// Join normalised pieces with XF-second crossfades (video xfade + audio acrossfade). Returns the length.
function join(files, out) {
  if (files.length === 1) { fs.copyFileSync(files[0], out); return probe(out); }
  const lens = files.map(probe); let v = "[0:v]", a = "[0:a]", off = 0, fc = [];
  for (let i = 1; i < files.length; i++) {
    off += lens[i - 1] - XF;
    fc.push(`${v}[${i}:v]xfade=transition=fade:duration=${XF}:offset=${off.toFixed(3)}[v${i}]`, `${a}[${i}:a]acrossfade=d=${XF}[a${i}]`);
    v = `[v${i}]`; a = `[a${i}]`;
  }
  ff([...files.flatMap(f => ["-i", f]), "-filter_complex", fc.join(";"), "-map", v, "-map", a, ...ENC, out]);
  return probe(out);
}
function thumb(video, at, out) { ff(["-ss", Math.max(0, at).toFixed(2), "-i", video, "-frames:v", "1", "-vf", "scale=480:270:force_original_aspect_ratio=decrease,pad=480:270:(ow-iw)/2:(oh-ih)/2", "-q:v", "5", out]); return out; }

// ---------- main ----------
const store = process.env.LOCAL_DIR ? dirStore(process.env.LOCAL_DIR) : await s3Store();
const live = await fetch("https://firestore.googleapis.com/v1/projects/apes-club/databases/(default)/documents/club/live").then(r => r.ok ? r.json() : {}).catch(() => ({}));
const pd = +(((live.fields || {}).purgeDays || {}).integerValue || 0);
const purgeDays = process.env.PURGE_DAYS ? +process.env.PURGE_DAYS : [7, 14, 30, 60, 90, 180, 365].includes(pd) ? pd : 30;
const DAY = process.env.DAY || istDay(Date.now());
// Scheduled run (no DAY given): every press in the 24 hours before now, so evening play is in the next morning's video.
// DAY=YYYY-MM-DD (manual run): that calendar day in India.
const d1 = process.env.DAY ? Date.parse(DAY + "T00:00:00+05:30") + 864e5 : Date.now(), d0 = d1 - 864e5;
log(`Day ${DAY} · keep clips ${purgeDays} days${DRY ? " · DRY RUN" : ""}`);

// Every Replay Record clip (gallery and held), grouped by press.
const all = [...await store.list("media/"), ...await store.list("held/media/")];
const groups = new Map();
for (const o of all) {
  const m = o.key.match(/^((?:held\/)?)media\/(([a-z0-9]{8,16})-(cam[1-4]|sweep))\.(webm|mp4)$/); if (!m) continue;
  const md = await store.meta(o.key);
  const g = groups.get(m[3]) || { rid: m[3], held: !!m[1], cams: [], sweep: null }; groups.set(m[3], g);
  const it = { key: o.key, id: m[2], kind: m[4], md, shot: +md.shot || +md.at || o.at, dur: +md.dur || 0 };
  if (m[4] === "sweep") g.sweep = it; else g.cams.push(it);
}
for (const g of groups.values()) { g.cams.sort((a, b) => a.id < b.id ? -1 : 1); g.shot = Math.min(...g.cams.map(c => c.shot).concat(g.sweep ? [g.sweep.shot] : [])); }
const today = [...groups.values()].filter(g => !g.held && g.cams.length && g.shot >= d0 && g.shot < d1).sort((a, b) => a.shot - b.shot);
log(`${groups.size} presses stored, ${today.length} on ${DAY}`);

const fetchClip = async c => { const f = path.join(tmp, c.id + path.extname(c.key)); if (!fs.existsSync(f)) await store.get(c.key, f); c.file = f; c.real = probe(f) || c.dur; return f; };
const upload = async (id, file, thumbFile, meta) => {
  if (DRY) { log("  (dry) would upload", id); return; }
  await store.put(`thumbs/${id}.jpg`, thumbFile, "image/jpeg", {});
  await store.put(`media/${id}.mp4`, file, "video/mp4", meta);
};

// 1. Angle sweeps
for (const g of today) {
  if (g.cams.length < 2 || (g.sweep && !FORCE)) continue;
  try {
    for (const c of g.cams) await fetchClip(c);
    const end = Math.min(...g.cams.map(c => c.shot + c.real * 1000)) - 300;   // the last moment every camera has
    const base = g.cams[0], mainLen = Math.max(1, base.real);
    const pieces = [part(base.file, 0, mainLen, path.join(tmp, g.rid + "-main.mp4"))];
    g.cams.forEach((c, i) => {
      const t = Math.min(Math.max(0, (end - c.shot) / 1000), Math.max(0, c.real - 0.1));
      const png = path.join(tmp, `${g.rid}-f${i}.png`);
      ff(["-ss", t.toFixed(2), "-i", c.file, "-frames:v", "1", png]);
      pieces.push(still(png, SWEEP_EACH + XF, path.join(tmp, `${g.rid}-s${i}.mp4`)));
    });
    const out = path.join(tmp, g.rid + "-sweep.mp4"), len = join(pieces, out);
    const th = thumb(out, mainLen + 0.5, path.join(tmp, g.rid + "-sweep.jpg"));
    await upload(g.rid + "-sweep", out, th, { ...base.md, cam: "Replay angle sweep", angle: "Angle sweep", dur: String(Math.round(len)), w: String(W), h: String(H), at: String(Date.now()) });
    log(`  sweep ${g.rid}: ${g.cams.length} angles, ${len.toFixed(1)} s`);
  } catch (e) { console.error("  sweep failed", g.rid, e.message); }
}

// 2. The Day That Was: Record clips, plus the photos and videos players added to the gallery, in time order.
const ups = [];
for (const o of await store.list("media/")) {
  const m = o.key.match(/^media\/([A-Za-z0-9_-]{1,80})\.(jpe?g|png|webp|mp4|webm|mov)$/i); if (!m) continue;
  if (/^[a-z0-9]{8,16}-(cam[1-4]|sweep)$/.test(m[1]) || /^day\d{8}-recap$/.test(m[1])) continue;   // Record clips / our own videos
  const md = await store.meta(o.key), at = +md.at || o.at;
  if (!(at >= d0 && at < d1)) continue;
  const photo = (md.kind || "") === "photo" || /^(jpe?g|png|webp)$/i.test(m[2]);
  ups.push({ type: photo ? "photo" : "video", key: o.key, id: m[1], shot: +md.shot || +md.taken || at, at, dur: +md.dur || 0, md });
}
const items = [...today.map(g => ({ type: "clip", g, shot: g.shot })), ...ups].sort((a, b) => a.shot - b.shot);
const dayId = "day" + DAY.replace(/-/g, "") + "-recap";
const exists = (await store.list(`media/${dayId}.`)).length > 0;
log(`${ups.filter(u => u.type === "photo").length} photos and ${ups.filter(u => u.type === "video").length} videos added on ${DAY}`);
if (items.length && (!exists || FORCE)) {
  const room = MAX - TITLE - 0.5, LEN = { clip: 6, video: 4, photo: 2.2 };
  let pick = items.slice(), clipLen = LEN.clip;
  const total = () => pick.reduce((t, it) => t + (it.type === "clip" ? clipLen : LEN[it.type]) - XF, 0);
  if (total() > room) clipLen = 4;
  // Still too long: thin out photos, then videos, then clips, evenly across the day.
  for (const kind of ["photo", "video", "clip"]) {
    if (total() <= room) break;
    const of = pick.filter(it => it.type === kind), each = (kind === "clip" ? clipLen : LEN[kind]) - XF;
    const keepN = Math.max(0, of.length - Math.ceil((total() - room) / each));
    const keep = new Set(Array.from({ length: keepN }, (_, i) => of[Math.floor((i + 0.5) * of.length / keepN)]));
    pick = pick.filter(it => it.type !== kind || keep.has(it));
  }
  const pieces = [title("The Day That Was", new Date(Date.parse(DAY + "T12:00:00+05:30")).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" }), TITLE, path.join(tmp, "title.mp4"))];
  for (const it of pick) {
    try {
      if (it.type === "clip") {
        const g = it.g, c = g.cams[0]; await fetchClip(c);
        const tap = Math.max(0, c.real - 5);                    // the Record tap is 5 s before the clip's end
        const from = Math.max(0, tap - clipLen), len = Math.min(clipLen, c.real - from);
        if (len >= 1) pieces.push(part(c.file, from, len, path.join(tmp, `${g.rid}-hl.mp4`)));
      } else {
        const f = path.join(tmp, "up-" + it.id + path.extname(it.key)); await store.get(it.key, f);
        if (it.type === "photo") pieces.push(still(f, LEN.photo, path.join(tmp, `${it.id}-ph.mp4`)));
        else { const d = probe(f) || it.dur, len = Math.min(LEN.video, d); if (len >= 1) pieces.push(part(f, Math.max(0, d / 2 - len / 2), len, path.join(tmp, `${it.id}-up.mp4`))); }
      }
    } catch (e) { console.error("  skipped", it.id || it.g.rid, e.message); }
  }
  if (pieces.length > 1) {
    const out = path.join(tmp, dayId + ".mp4"), len = join(pieces, out);
    const th = thumb(out, TITLE + 1, path.join(tmp, dayId + ".jpg"));
    await upload(dayId, out, th, { kind: "video", by: "3apes.club", byId: "", at: String(Date.now()), taken: String(items[0].shot), shot: String(items[0].shot),
      cam: "The Day That Was", dur: String(Math.round(len)), w: String(W), h: String(H), keep: "1", day: DAY });
    const n = k => pick.filter(it => it.type === k).length + " of " + items.filter(it => it.type === k).length;
    log(`The Day That Was ${DAY}: ${len.toFixed(1)} s · clips ${n("clip")} · photos ${n("photo")} · videos ${n("video")}`);
  } else log(`Nothing usable on ${DAY}`);
} else log(items.length ? `The Day That Was ${DAY} already made` : `Nothing added on ${DAY}, no The Day That Was`);

// 3. Purge old Replay Record clips; favourited presses stay FAV_DAYS.
const FAV_DAYS = 365;
// Ids any player has favourited: favs/{playerId}.json = [ids], held/favs/*.json = {id, on} waiting for approval.
async function favIds() {
  const ids = new Set(), read = async key => { const f = path.join(tmp, "fav.json"); await store.get(key, f); return JSON.parse(fs.readFileSync(f, "utf8")); };
  for (const o of await store.list("favs/")) for (const id of await read(o.key)) ids.add(id);
  for (const o of await store.list("held/favs/")) { const d = await read(o.key); if (d.on) ids.add(d.id); }
  return ids;
}
const favs = await favIds().catch(e => { console.error("Couldn't read favourites, so no clips are deleted today:", e.message); return null; });
const now = Date.now(), gone = []; let kept = 0;
for (const g of favs ? groups.values() : []) {
  if (!(g.shot < now - purgeDays * 864e5)) continue;
  const fav = [...g.cams, ...(g.sweep ? [g.sweep] : [])].some(c => favs.has(c.id));
  if (fav && g.shot >= now - Math.max(FAV_DAYS, purgeDays) * 864e5) { kept++; continue; }
  for (const c of [...g.cams, ...(g.sweep ? [g.sweep] : [])]) { const pre = c.key.startsWith("held/") ? "held/" : ""; gone.push(c.key, `${pre}thumbs/${c.id}.jpg`); }
}
if (kept) log(`Kept ${kept} older favourited presses (favourites stay ${FAV_DAYS} days)`);
if (gone.length) { if (!DRY) await store.del(gone); log(`Purged ${gone.length / 2} clip files (kept ${purgeDays} days, favourites ${FAV_DAYS})${DRY ? " (dry)" : ""}`); } else log("Nothing to purge");
fs.rmSync(tmp, { recursive: true, force: true });
