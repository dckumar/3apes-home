// Connects Tiffin to Firebase Firestore. With no settings in config.js it runs a demo
// that keeps sample data in memory, so the app can be tried before the database exists.
import { firebaseConfig } from "./config.js";

const SDK = "https://www.gstatic.com/firebasejs/10.12.2/";
export const setStatus = t => { const s = document.getElementById("sync"); if (s) s.textContent = t; };

async function firestore() {
  const { initializeApp } = await import(SDK + "firebase-app.js");
  const F = await import("../fs.js"); // Firestore with the Watch list (approval queue)
  const app = initializeApp(firebaseConfig);
  let fs;
  try { fs = F.initializeFirestore(app, { localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }) }); }
  catch (e) { fs = F.getFirestore(app); }
  // Writes land on the phone at once and sync in the background.
  const fire = p => { p.catch(err => { console.error(err); setStatus(err && err.code === "permission-denied" ? "The database refused the change. Check the Firestore rules." : "Could not save. Check your connection."); }); return Promise.resolve(); };
  const snap = s => ({ id: s.id, exists: s.exists(), data: () => s.data() });
  const doc = r => ({
    set: d => fire(F.setDoc(r, d)),
    update: d => fire(F.setDoc(r, d, { merge: true })),
    delete: () => fire(F.deleteDoc(r)),
    onSnapshot: (next, err) => F.onSnapshot(r, s => next(snap(s)), err),
  });
  // All-or-nothing read-then-write. Needs a connection, so it fails fast when offline.
  const tx = fn => F.runTransaction(fs, async t => fn({
    get: async p => { const x = await t.get(F.doc(fs, p)); return x.exists() ? x.data() : null; },
    set: (p, d) => t.set(F.doc(fs, p), d),
    update: (p, d) => t.set(F.doc(fs, p), d, { merge: true }),
  }));
  return {
    demo: false,
    tx,
    doc: path => doc(F.doc(fs, path)),
    collection: path => ({
      doc: id => doc(F.doc(fs, path, id)),
      onSnapshot: (next, err) => F.onSnapshot(F.collection(fs, path), s => next({ docs: s.docs.map(snap) }), err),
      // newest n docs by a field, for long add-only lists like the audit log
      recent: (field, n, next, err) => F.onSnapshot(F.query(F.collection(fs, path), F.orderBy(field, "desc"), F.limit(n)), s => next({ docs: s.docs.map(snap) }), err),
    }),
  };
}

function memory(seed) {
  const store = new Map(Object.entries(seed));          // path -> data
  const subs = new Set();                                // {match, fire}
  const clone = v => JSON.parse(JSON.stringify(v));
  const merge = (a, b) => { const o = { ...(a || {}) }; for (const k in b) o[k] = (b[k] && typeof b[k] === "object" && !Array.isArray(b[k])) ? merge(o[k], b[k]) : b[k]; return o; };
  const notify = path => subs.forEach(s => s.match(path) && s.fire());
  const snap = (path, id) => ({ id, exists: store.has(path), data: () => clone(store.get(path)) });
  const doc = path => ({
    set: async d => { store.set(path, clone(d)); notify(path); },
    update: async d => { store.set(path, merge(store.get(path), clone(d))); notify(path); },
    delete: async () => { store.delete(path); notify(path); },
    onSnapshot: next => { const s = { match: p => p === path, fire: () => next(snap(path, path.split("/").pop())) }; subs.add(s); setTimeout(s.fire); return () => subs.delete(s); },
  });
  const tx = async fn => fn({
    get: async p => store.has(p) ? clone(store.get(p)) : null,
    set: (p, d) => { store.set(p, clone(d)); notify(p); },
    update: (p, d) => { store.set(p, merge(store.get(p), clone(d))); notify(p); },
  });
  return {
    demo: true,
    tx,
    doc,
    collection: path => ({
      doc: id => doc(path + "/" + id),
      onSnapshot: next => {
        const kids = () => [...store.keys()].filter(k => k.startsWith(path + "/") && !k.slice(path.length + 1).includes("/"));
        const s = { match: p => p.startsWith(path + "/"), fire: () => next({ docs: kids().map(k => snap(k, k.split("/").pop())) }) };
        subs.add(s); setTimeout(s.fire); return () => subs.delete(s);
      },
      recent: (field, n, next) => {
        const kids = () => [...store.keys()].filter(k => k.startsWith(path + "/") && !k.slice(path.length + 1).includes("/"))
          .sort((a, b) => (store.get(b)[field] || 0) - (store.get(a)[field] || 0)).slice(0, n);
        const s = { match: p => p.startsWith(path + "/"), fire: () => next({ docs: kids().map(k => snap(k, k.split("/").pop())) }) };
        subs.add(s); setTimeout(s.fire); return () => subs.delete(s);
      },
    }),
  };
}

export async function openDb(seed) {
  if (firebaseConfig && firebaseConfig.apiKey && firebaseConfig.projectId) {
    try { return await firestore(); }
    catch (e) { console.error(e); setStatus("Could not reach the database. Showing demo data."); }
  }
  return memory(seed);
}

addEventListener("offline", () => setStatus("Offline. Changes will sync when you're back online."));
addEventListener("online", () => setStatus(""));
