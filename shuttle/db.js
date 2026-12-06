// Connects the page to Firebase Firestore and gives it a small, stable database interface.
import { firebaseConfig } from "./config.js";

const SDK = "https://www.gstatic.com/firebasejs/10.12.2/";
const setStatus = t => { const s = document.getElementById("sync"); if (s) s.textContent = t; };

async function connect() {
  await window.APES_GATE; // signed in as an approved club player (see 3apes.club/gate.js)
  if (!firebaseConfig || !firebaseConfig.apiKey || !firebaseConfig.projectId) return null;
  const { initializeApp } = await import(SDK + "firebase-app.js");
  const F = await import("../fs.js"); // Firestore with the Watch list (approval queue)
  const app = initializeApp(firebaseConfig);
  let fs;
  try { fs = F.initializeFirestore(app, { localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }) }); }
  catch (e) { fs = F.getFirestore(app); }

  // Writes are applied to the phone's copy at once and sent to the server in the background,
  // so the app keeps working offline at the court and syncs when it's back online.
  const fire = p => { p.catch(err => { console.error(err); setStatus(err && err.code === "permission-denied" ? "The database refused the change. Check the Firestore rules." : "Could not save. Check your connection."); }); return Promise.resolve(); };
  const wrapSnap = s => ({ id: s.id, exists: s.exists(), data: () => s.data(), metadata: s.metadata });
  const wrapDoc = r => ({
    id: r.id, path: r.path,
    get: async () => wrapSnap(await F.getDoc(r)),
    set: d => fire(F.setDoc(r, d)),
    update: d => fire(F.setDoc(r, d, { merge: true })),   // deep-merges nested maps
    delete: () => fire(F.deleteDoc(r)),
    onSnapshot: (next, err) => F.onSnapshot(r, { includeMetadataChanges: true }, s => next(wrapSnap(s)), err),
  });
  return {
    doc: path => wrapDoc(F.doc(fs, path)),
    collection: path => ({
      path,
      doc: id => wrapDoc(F.doc(fs, path, id)),
      onSnapshot: (next, err) => F.onSnapshot(F.collection(fs, path), { includeMetadataChanges: true },
        s => next({ docs: s.docs.map(wrapSnap), metadata: s.metadata }), err),
      // newest n docs by a field, for long append-only lists like the audit log
      recent: (field, n, next, err) => F.onSnapshot(F.query(F.collection(fs, path), F.orderBy(field, "desc"), F.limit(n)),
        s => next({ docs: s.docs.map(wrapSnap), metadata: s.metadata }), err),
    }),
  };
}

connect().then(db => window.__resolveDb(db)).catch(e => { console.error(e); window.__resolveDb(null); });

const net = () => { if (!navigator.onLine) setStatus("Offline. Changes will sync when you're back online."); };
addEventListener("offline", net);
addEventListener("online", () => setStatus("Back online"));
net();
