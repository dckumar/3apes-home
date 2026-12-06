# Roles and zero trust (since 6 Dec 2026)

Nobody is trusted except the Super Admin, which is Chethan's login (Firebase uid in `firestore.rules`, `gate.js` and the gallery Worker).

## Roles
- **`club/roles`** holds `{ roles: { id: { name, can: { action: true } } } }` and is edited only in Admin > Roles & access, by the Super Admin.
- **`access/{email}`** holds `{ pid, name, role, off }`. `off` means Paused. A legacy `admin: true` counts as role `admin`.
- **Actions** (listed in `gate.js` ACTIONS):
  - Shuttle: `shuttle.log`, `shuttle.quarters`, `shuttle.box`, `shuttle.pay`
  - Canteen: `canteen.order`, `canteen.kot`, `canteen.paid`, `canteen.menu`
  - `here.checkin`, `wins.edit`
  - Gallery: `gallery.upload`, `gallery.fav`, `gallery.delete`
  - `live.stream`, `tv.manage`, `players.manage`
- **Checks:** the rules (`can(a)`) and the Worker check every action and deny by default. The apps also hide controls a role can't use.
- **History is Super Admin only:** only the Super Admin reads the history log (`audit`), Admin Dashboard stats, last seen, sign-ins and the gallery storage meter. There is no "staff": a tick never unlocks anything beyond its own action.
- **Diagram:** Admin > Roles & access shows a "Who can do what" diagram that redraws from the saved roles, with Copy image and Share buttons.

## Zero-trust limits
- **History log:** a view-only player can add only `audit/si_<pid>_<page>_<Y-M-D UTC>` (one "opened <app>" line per app per day). Any other line needs the one tick its action maps to (`tickFor()` in the rules) and must carry the writer's own player id; unknown actions are Super Admin only.
- **No emails on public docs:** no emails go into history data or into the public `club/lock` and `club/live` docs.
- **`players.manage`:** can add brand-new players (roster entry and email in one save) and pause or allow plain players. It can't rename players, change UPI IDs, remove players or reuse a player id.
- **Verified email:** reading a club-list entry needs a verified email.
- **TV:** each anonymous sign-in gets one password guess, and `tvsessions` can't be updated or deleted by the TV. TV passwords need 10+ characters.
- **Gallery files:** `/f/` needs `?t=<expiry>.<HMAC>` from `/list`. Links expire within 1–2 days.
- **Worker secret:** the Worker secret is `SIGN_KEY`. It is set in the Cloudflare dashboard and never in this repo.

## Deploy order for rule/Worker changes
1. Set any new Worker secret.
2. Deploy the Worker (dashboard API keeps the R2 binding).
3. Merge.
4. Publish `firestore.rules` in the Firebase console.

When a change adds a new doc that the rules guard, publish the rules before seeding that doc.

Tests (emulator and Worker) live outside the repo, in the project's security-audit folder.

## Watch list (2026-12-06)
- Every user on the club list except the Super Admin is **watched** unless the Super Admin sets `access/{email}.watch = false` (Admin > Players: Watched / Trusted). Only the Super Admin can change it.
- Rules: every write that needs a role tick uses `canW(a) = can(a) && !watched()`, so a watched user can't change anything directly, whatever their ticks.
- Pages import Firestore from `/fs.js`. For a watched user it packs each burst of writes into one `pending/{id}` entry (uid, pid, status "pending", up to 30 ops), and shows "Sent to the Super Admin for approval". Writers can't approve, edit or delete entries, and can read only their own.
- Admin > Approvals (Super only) shows each entry's before and after values, read live. Approve applies the writes with the Super Admin's rights, and Reject marks it rejected. Both are written to History.
- Gallery Worker: a watched user's uploads go to `held/`, and favourites to `held/favs`. They are approved or rejected at `/held` (Super only).
- `trail/{id}`: every page a watched user opens. Add-only, and only the Super Admin can read it.
- Still direct for watched users: the once-a-day sign-in line, and a Live viewer's own handshake (watching only). Streaming a court is refused.

## Admin tools (2026-12-06)
- **View as** (Admin > Roles & access, Super only): opens the club apps as any role, or as Paused, on this phone (`localStorage apes.viewas`, honoured only for the Super Admin's sign-in). A "Viewing as" pill with Exit is shown. gate.js drops every save while viewing: Firestore REST writes, the SDK Write channel and gallery Worker writes. Reads, including the SDK Listen channel, still go through.
- **Super-only controls:** `html.apes-not-super` hides the `SUPER_ONLY` selectors in gate.js (Shuttle Backup) from everyone else, and the handlers refuse them too.
- **Admin > Players keys:** one tape-style key per player. ▶ Allowed (green, pressed in) and ⏸ Paused (red bars) are toggled with one tap. ⏏ Eject removes a player after a confirm. A big ⏸ key pauses everyone else. Super only: the 👁 Watched / Trusted key.
- **Roles audit:** the Audit button, and Save roles, flag risky ticks (High, Medium or Low) with advice, plus Fix for me / Go back / Save anyway.
- **Live state is what main holds:** firestore.rules (published 2026-12-06 from a819425) and gallery/worker/gallery-worker.js (deployed from the same source, with the R2 BUCKET and SIGN_KEY bindings kept).
