# 3apes.club working files

Not part of any app; kept here so they live in version control.

- `logo/final/` – the 3 Apes logo in every size used by the apps (icons, splash, header logo).
- `logo/logo-v1-three-apes.png`, `logo/logo-v2-subtle.png` – earlier drafts, not used.
- `audit/README.md` – spec for the shared add-only `audit` Firestore collection used by every app.
- `roster/seed-roster.js` – one-off console script that seeded `club/roster` with the 23 players.

App repos: dckumar/3apes-home (3apes.club + /admin), dckumar/shuttle-split (shuttle.3apes.club), dckumar/3apes-canteen (canteen.3apes.club).

Live courts (`live/`): phones stream a court straight to viewers over WebRTC (peer to peer, free public STUN, no TURN relay yet). Firestore `live/{c1..c4}` {sid, beat, started, by, byId, device, deviceId} is the streaming phone's check-in (every 10 s; 35 s silent = offline) and `live/{court}/peers/{id}` {sid, offer, answer, at, who} is one viewer's handshake. Nothing is recorded. Audit actions `live.start`, `live.stop`. Rules block lives in 3apes-canteen/firestore.rules.
