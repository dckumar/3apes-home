// Firestore for every 3apes.club page, with the Watch list built in.
// Pages import Firestore from here instead of gstatic. For a WATCHED user (gate.js: APES_AUTH.me().watch, every
// player unless the Super Admin turns it off) no write goes to the database: the writes made within a moment of each
// other are packed into ONE pending/{id} entry, and nothing changes until the Super Admin approves it in Admin.
// The Firestore rules refuse a watched user's direct writes anyway; this just turns them into requests.
import * as F from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
export * from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const me = () => (window.APES_AUTH && window.APES_AUTH.me && window.APES_AUTH.me()) || null;
export const watched = () => { const m = me(); return !!(m && m.watch); };

// Writes that stay direct even when watched: a Live viewer's own handshake (watching a court, not changing anything).
const direct = path => /^live\/c[1-4]\/peers\//.test(path);
// Writes a watched user can't even request: running a court camera is live, so a later approval would mean nothing.
const refused = path => /^live\//.test(path) && !direct(path);

// FieldValues (increment, deleteField, ...) can't be stored as they are, so they're written down and rebuilt on approval.
export const pack = v => {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(pack);
  if (v._methodName) { const n = String(v._methodName).replace(/^FieldValue\./, "");
    return { __fv: n, v: v._operand !== undefined ? v._operand : v._elements !== undefined ? pack(v._elements) : null }; }
  if (typeof v.toMillis === "function") return { __fv: "timestamp", v: v.toMillis() };
  const o = {}; for (const k of Object.keys(v)) o[k] = pack(v[k]); return o;
};
export const unpack = v => {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(unpack);
  if (typeof v.__fv === "string") { const x = v.v;
    switch (v.__fv) { case "increment": return F.increment(x); case "deleteField": return F.deleteField(); case "serverTimestamp": return F.serverTimestamp();
      case "arrayUnion": return F.arrayUnion(...(x || []).map(unpack)); case "arrayRemove": return F.arrayRemove(...(x || []).map(unpack));
      case "timestamp": return F.Timestamp.fromMillis(x); default: return null; } }
  const o = {}; for (const k of Object.keys(v)) o[k] = unpack(v[k]); return o;
};

let queue = [], timer = null, fsRef = null;
const page = () => (location.pathname.split("/").filter(Boolean)[0] || "home");
function note(t) { try { if (window.APES_AUTH && APES_AUTH.notice) APES_AUTH.notice(t); } catch (e) {} }
function flush() {
  const ops = queue.splice(0, 30); timer = null; if (!ops.length) return;
  const m = me() || {}, auditOp = ops.find(o => o.path.startsWith("audit/") && o.data && o.data.text);
  const summary = (auditOp ? auditOp.data.text : ops.map(o => o.op + " " + o.path).join(", ")).slice(0, 300);
  const ref = F.doc(F.collection(fsRef, "pending"));
  F.setDoc(ref, { uid: m.uid || "", pid: m.pid || "", name: m.name || "", app: page(), page: location.pathname.slice(0, 40), summary, ops, at: Date.now(), status: "pending" })
    .then(() => note("Sent to the Super Admin for approval"))
    .catch(e => { console.error(e); note("Couldn't send this for approval"); });
  if (queue.length) timer = setTimeout(flush, 400);
}
function hold(ref, op, data, extra) {
  if (refused(ref.path)) { note("Not allowed while you're on the watch list"); return Promise.reject(Object.assign(new Error("watched"), { code: "permission-denied" })); }
  fsRef = ref.firestore; queue.push(Object.assign({ op, path: ref.path, data: data === undefined ? null : pack(data) }, extra || {}));
  clearTimeout(timer); timer = setTimeout(flush, 400); return Promise.resolve();
}
const held = ref => watched() && !direct(ref.path);

export function setDoc(ref, data, opts) { return held(ref) ? hold(ref, "set", data, { merge: !!(opts && (opts.merge || opts.mergeFields)) }) : F.setDoc(ref, data, opts); }
export function updateDoc(ref, ...a) {
  if (!held(ref)) return F.updateDoc(ref, ...a);
  let data = a[0]; if (typeof data === "string") { data = {}; for (let i = 0; i < a.length; i += 2) data[a[i]] = a[i + 1]; }
  return hold(ref, "update", data);
}
export function deleteDoc(ref) { return held(ref) ? hold(ref, "delete") : F.deleteDoc(ref); }
export function addDoc(col, data) { if (!watched()) return F.addDoc(col, data); const ref = F.doc(col); return hold(ref, "set", data, { merge: false }).then(() => ref); }
export function writeBatch(db) {
  if (!watched()) return F.writeBatch(db);
  const b = { set: (r, d, o) => (held(r) ? hold(r, "set", d, { merge: !!(o && o.merge) }) : F.setDoc(r, d, o), b),
    update: (r, d) => (held(r) ? hold(r, "update", d) : F.updateDoc(r, d), b), delete: r => (held(r) ? hold(r, "delete") : F.deleteDoc(r), b), commit: () => Promise.resolve() };
  return b;
}
// A watched user's transaction reads the live data, and its writes become one request.
export function runTransaction(db, fn, o) {
  if (!watched()) return F.runTransaction(db, fn, o);
  const t = { get: r => F.getDoc(r), set: (r, d, x) => (hold(r, "set", d, { merge: !!(x && x.merge) }), t), update: (r, d) => (hold(r, "update", d), t), delete: r => (hold(r, "delete"), t) };
  return Promise.resolve(fn(t));
}

// Apply an approved request with the Super Admin's own rights (Admin > Approvals).
export async function applyOps(db, ops) {
  const b = F.writeBatch(db);
  for (const o of ops) { const r = F.doc(db, o.path), d = unpack(o.data);
    if (o.op === "delete") b.delete(r); else if (o.op === "update") b.update(r, d); else b.set(r, d, o.merge ? { merge: true } : {}); }
  await b.commit();
}
