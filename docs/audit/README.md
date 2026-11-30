# 3apes.club audit log (shared by every app)

Firestore collection `audit`, one doc per change, add-only.

Doc fields:
- `app`: "shuttle" | "canteen" | "live" | <new app key> (string, required)
- `at`: Date.now() ms (number, required)
- `text`: one human sentence, e.g. "Edited shuttle in box 1: A, B, C, D → A, B, C, E" (string, required)
- `action`: dotted key, e.g. "shuttle.edit", "payment.add", "player.upi", "order.add"
- `by` / `byId`: name and roster id picked in "Who is using this phone?" (empty if not set)
- `device`: "iPhone" | "Android" | "iPad" | "Mac" | "Windows" | "Browser"; `deviceId`: random id kept in localStorage `deviceId`
- `data`: optional JSON with ids and before/after values

Write with a new random doc id: `db.collection("audit").doc(uid()).set(entry)`. Never update or delete.
Read newest first: orderBy("at","desc"), limit(200). Shuttle's db.js has `collection("audit").recent("at", 200, next, err)`.
localStorage keys `deviceId` and `auditWho` are per app origin, so each app asks "Who is using this phone?" itself.

Rules block (in the combined rules file):
    match /audit/{id} { allow read: if true; allow update, delete: if false;
      allow create: if request.resource.data.app is string && request.resource.data.at is number && request.resource.data.text is string; }

Reference implementation: dckumar/shuttle-split index.html (search "audit(").
