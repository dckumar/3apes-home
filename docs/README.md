# 3apes.club working files

Not part of any app; kept here so they live in version control.

- `logo/final/` – the 3 Apes logo in every size used by the apps (icons, splash, header logo).
- `logo/logo-v1-three-apes.png`, `logo/logo-v2-subtle.png` – earlier drafts, not used.
- `audit/README.md` – spec for the shared add-only `audit` Firestore collection used by every app.
- `roster/seed-roster.js` – one-off console script that seeded `club/roster` with the 23 players.

App repos: dckumar/3apes-home (3apes.club + /admin), dckumar/shuttle-split (shuttle.3apes.club), dckumar/3apes-canteen (canteen.3apes.club).

Live courts (`live/`): phones stream a court straight to viewers over WebRTC (peer to peer, free public STUN, no TURN relay yet). Firestore `live/{c1..c4}` {sid, beat, started, by, byId, device, deviceId} is the streaming phone's check-in (every 10 s; 35 s silent = offline) and `live/{court}/peers/{id}` {sid, offer, answer, at, who} is one viewer's handshake. Nothing is recorded. Audit actions `live.start`, `live.stop`. Rules block lives in 3apes-canteen/firestore.rules.

Gallery (`gallery/` page + the swipe deck in the home Gallery card): photos and short videos live in a Cloudflare R2 bucket `apes-gallery` behind the Worker `apes-gallery` (https://apes-gallery.chethan-kumar.workers.dev, R2 binding `BUCKET`). Worker source: `gallery/worker/gallery-worker.js` (redeploy by pasting it into the Cloudflare dashboard editor, or `wrangler deploy` from `gallery/worker`). R2 layout: `media/{id}.{ext}` with uploader metadata, `thumbs/{id}.jpg` previews, `favs/{playerId}.json` each player's favourites. Any roster player can upload and favourite (honour system, like the rest of the club apps); only the Firebase admin login can delete. Photos are resized to 2048 px on the phone; videos are capped at 60 s / 95 MB. Skips on the home deck are kept per phone (localStorage `gallery.seen`). Audit actions `gallery.add`, `gallery.delete`. No secrets or player photos are stored in this repo.

Sign-in (`gate.js`, loaded by every page here and by Shuttle and Canteen from https://3apes.club/gate.js): players sign in once per app with Google or an emailed link (Firebase Auth). Only emails on the admin's list get in: Firestore `access/{email}` = {pid, name, admin?, off?}, edited in Admin > Players (email per player, Pause / Allow, Remove also drops the email). Emails are kept only in Firestore, never in these public repos. The Firestore rules (3apes-canteen/firestore.rules) and the gallery Worker check the same list, so the lock is server-side; the signed-in player replaces the old "Who are you?" name pick (`APES_ME.get()` now returns the signed-in player id). Gallery files under `/f/` are served by their random ids so `<img>` tags keep working; listing, uploads, favourites and deletes need a signed-in player. Firebase console needs: Google and Email link sign-in on, user sign-up allowed, and 3apes.club, www.3apes.club, shuttle.3apes.club, canteen.3apes.club as authorized domains.
