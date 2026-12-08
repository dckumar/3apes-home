// 3apes.club sign-in gate, shared by every club app (3apes.club, shuttle., canteen.).
// Players sign in once per app with Google or an emailed link. Only emails the admin has
// added (Firestore access/{email} = { pid, admin?, off? }) get in; the Firestore rules and the
// gallery Worker check the same list, so this screen is the friendly face of a server-side lock.
// The lock is a switch in Admin (Firestore club/lock = { on }). While it is off, pages work as
// before: no sign-in screen, and the old "Who are you?" pick is used unless the phone is signed in.
//
// Load it as a classic script in <head>, after any older APES_ME helper:
//   <script src="https://3apes.club/gate.js"></script>
// It gives the page:
//   APES_GATE            a Promise of { uid, email, pid, name, admin } once the player is in
//                        (with the lock off: that, or null when the phone isn't signed in)
//   APES_AUTH.token()    a fresh Firebase ID token (Promise), APES_AUTH.user(), APES_AUTH.signOut()
//   APES_ME              get() = signed-in player id; ask() shows the account sheet
// Calls to the Firestore REST API and the gallery API through fetch() get the token added.
// window.APES_GATE_OPTS = { admin: true } before this script also offers the admin password.
(function () {
  if (window.APES_AUTH) return;
  var SDK = "https://www.gstatic.com/firebasejs/10.12.2/";
  var CFG = { apiKey: "AIzaSyD1q2guT5sfQ9Hq--8zsxAb9mmc8ADBCqE", authDomain: "apes-club.firebaseapp.com", projectId: "apes-club",
    storageBucket: "apes-club.firebasestorage.app", messagingSenderId: "892436103875", appId: "1:892436103875:web:51a50c4360a218655d9876" };
  var DOCS = "https://firestore.googleapis.com/v1/projects/apes-club/databases/(default)/documents/";
  var GALLERY = "https://apes-gallery.chethan-kumar.workers.dev/";
  var ADMIN_UIDS = ["tW5ulAmhJSXZt63CGYc5S1B2z8n2"]; // the original admin password login
  var LOGO = "https://3apes.club/icons/icon-192.png";
  var opts = window.APES_GATE_OPTS || {};
  // Roles (Admin > Roles & access): club/roles = { roles: { roleId: { name, can: { action: true } } } }, one role per email
  // (access/{email}.role). Every player on the list can look; each action below needs a role that allows it.
  // The Super Admin (Chethan's login) can always do everything; roles, the lockdown and the Live switch are his alone.
  // html.apes-no-<action> hides that action's controls on every page (until this phone's role is known, all are hidden).
  var ACTIONS = [
    ["shuttle.log", "Shuttle", "Log, edit or delete shuttles", ['section[aria-labelledby="h-game"]', 'a.primary[href="#log"]', "#games .end", "#toastUndo"]],
    ["shuttle.quarters", "Shuttle", "Add or remove \u00bc shuttle counts", ["#countWrap .qty button"]],
    ["shuttle.box", "Shuttle", "Pick the box buyer, start a new box, set its price", ["#newBoxSec", 'section[aria-labelledby="h-new"]', "#upiForm"]],
    ["shuttle.pay", "Shuttle", "Record and undo payments", []],
    ["canteen.order", "Canteen", "Place, change or cancel food orders", ["#action", "#view .step", "label.f:has(#note)", "#cancel", "[data-share]", "[data-unshare]"]],
    ["canteen.kot", "Canteen", "Send KOTs, close or reopen the day", ["#share", ".wsel", "[data-reopen]", "#toggleClose"]],
    ["canteen.paid", "Canteen", "Mark food orders paid", []],
    ["canteen.menu", "Canteen", "Edit the menu, dish photos and waiters", ['a[data-tab="setup"]', 'a[data-tab="menu"]']],
    ["here.checkin", "Who's playing", "Check players in and out", ["#tap"]],
    ["wins.edit", "Wins", "Add wins, open and close months and years", []],
    ["gallery.upload", "Gallery", "Upload photos and videos (and Live clips)", ["#add", "#camClip", ".clip"]],
    ["gallery.fav", "Gallery", "Favourite photos", [".decide", "#galFav", "#galSkip"]],
    ["gallery.delete", "Gallery", "Delete photos and videos", []],
    ["live.stream", "Live courts", "Stream a court from this phone", ["#goStream"]],
    ["live.record", "Live courts", "Press Record (save the replay of every camera to the gallery)", ['.app[data-k="record"]']],
    ["tv.manage", "Admin", "Set the TV password", []],
    ["players.manage", "Admin", "Open Admin, add players and emails, pause players", ["#addForm", "#meChip", "#meBtn"]]
  ];
  var VIEW_CSS = ACTIONS.filter(function (a) { return a[3].length; }).map(function (a) {
      var c = "html.apes-no-" + a[0].replace(".", "-") + " ";
      return a[3].map(function (q) { return c + q; }).join(",") + "{display:none!important}"; }).join("") +
    "html.apes-no-canteen-paid [data-paid],html.apes-no-shuttle-box #buyer,html.apes-no-here-checkin #grid .p{pointer-events:none}";
  try { var vs = document.createElement("style"); vs.textContent = VIEW_CSS; document.head.appendChild(vs); } catch (e) {}
  // Super Admin only, whatever the role's ticks: Shuttle backup save/load (the file holds everyone's payments).
  var SUPER_ONLY = ['section[aria-labelledby="h-backup"]'];
  try { var ss = document.createElement("style"); ss.textContent = SUPER_ONLY.map(function (q) { return "html.apes-not-super " + q; }).join(",") + "{display:none!important}"; document.head.appendChild(ss); } catch (e) {}
  var canDo = function (me, a) { return !!(me && (me.super || (me.can && me.can[a]))); };
  var setView = function (me) {
    var h = document.documentElement, any = false;
    ACTIONS.forEach(function (a) { var ok = canDo(me, a[0]); any = any || ok; h.classList.toggle("apes-no-" + a[0].replace(".", "-"), !ok); });
    h.classList.toggle("apes-view", !any);
    h.classList.toggle("apes-not-super", !(me && me.super));
  };
  setView(null);
  var OLD_ME = window.APES_ME || null; // the pre-sign-in name picker, used while the lock is off
  var ME = null, auth = null, A = null, resolve, linkMode = false, locked = true, settled = false;
  var ready = new Promise(function (r) { resolve = r; });
  var ls = { get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {} } };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };

  // ---------- View as (Super Admin testing a role) ----------
  // Admin > "View as" sets apes.viewas to a role id (or "paused"). Pages then render as that role, and NOTHING is saved:
  // every write to Firestore (REST or the SDK's Write channel) and the gallery Worker is dropped on this phone.
  // Only honoured for the Super Admin's own sign-in; anyone else has it cleared.
  var VIEWAS = (function () { try { return opts.admin ? "" : localStorage.getItem("apes.viewas") || ""; } catch (e) { return ""; } })();
  var isWrite = function (u, method) { method = String(method || "GET").toUpperCase();
    if (u.indexOf("firestore.googleapis.com") >= 0) {
      if (/google\.firestore\.v1\.Firestore\//.test(u)) return /Firestore\/Write\//.test(u); // SDK: Listen = reads (POST too), Write = saves
      if (/documents:(commit|batchWrite)/.test(u)) return true;
      if (/documents(\/[^?]*)?:(runQuery|batchGet|runAggregationQuery|listen)/.test(u)) return false; // REST reads that POST
    } else if (u.indexOf(GALLERY) !== 0) return false;
    return method !== "GET" && method !== "HEAD" && method !== "OPTIONS"; };
  var viewToast = function () { try { var t = document.getElementById("apesViewToast"); if (!t) return; t.hidden = false; clearTimeout(t._h); t._h = setTimeout(function () { t.hidden = true; }, 2200); } catch (e) {} };
  if (VIEWAS) {
    var xo = XMLHttpRequest.prototype.open, xs = XMLHttpRequest.prototype.send;
    // A blocked SDK write is pointed at an address that fails at once, so the SDK sees a network error (and retries later).
    XMLHttpRequest.prototype.open = function (m, u) { var a = Array.prototype.slice.call(arguments);
      if (isWrite(String(u || ""), m)) { this._apesBlock = true; a[1] = "data:text/plain,blocked"; a[0] = "POST"; } return xo.apply(this, a); };
    XMLHttpRequest.prototype.send = function () { if (this._apesBlock) viewToast(); return xs.apply(this, this._apesBlock ? [] : arguments); };
  }

  // ---------- token on every club API call ----------
  var rawFetch0 = window.fetch.bind(window);
  var rawFetch = function (input, init) { var u = typeof input === "string" ? input : (input && input.url) || String(input || "");
    if (VIEWAS && isWrite(u, (init && init.method) || (typeof input === "object" && input.method))) { viewToast();
      return Promise.resolve(new Response('{"error":{"message":"View as: nothing is saved"}}', { status: 403, headers: { "Content-Type": "application/json" } })); }
    return rawFetch0(input, init); };
  var token = function () { return auth && auth.currentUser ? auth.currentUser.getIdToken().catch(function () { return ""; }) : Promise.resolve(""); };
  var needsToken = function (u) { return u.indexOf(DOCS) === 0 || (u.indexOf(GALLERY) === 0 && u.indexOf(GALLERY + "f/") !== 0); };
  window.fetch = function (input, init) {
    var u = typeof input === "string" ? input : (input && input.url) || String(input || "");
    if (!needsToken(u)) return rawFetch(input, init);
    return ready.then(token).then(function (t) {
      init = Object.assign({}, init || {});
      var h = new Headers(init.headers || (typeof input === "object" && input.headers) || {});
      if (t && !h.has("Authorization")) h.set("Authorization", "Bearer " + t);
      init.headers = h;
      return rawFetch(input, init);
    });
  };

  // ---------- screens ----------
  var css = "#apesGate{position:fixed;inset:0;z-index:2147483000;background:#1F4D3A;display:flex;align-items:center;justify-content:center;padding:20px 16px calc(20px + env(safe-area-inset-bottom));overflow:auto;font-family:Inter,system-ui,-apple-system,sans-serif}" +
    "#apesGate .g-p{box-sizing:border-box;width:100%;max-width:400px;background:#F7F4EC;color:#1C2420;border-radius:22px;padding:24px 18px;display:flex;flex-direction:column;gap:12px;text-align:left}" +
    "#apesGate .g-logo{width:64px;height:64px;border-radius:16px;align-self:center}" +
    "#apesGate h2{margin:0;font:500 26px/1.2 Fraunces,Georgia,serif;text-align:center}" +
    "#apesGate p{margin:0;color:#4C5A52;font-size:15px;line-height:1.45}" +
    "#apesGate .g-c{text-align:center}" +
    "#apesGate input{box-sizing:border-box;width:100%;min-height:52px;border-radius:12px;border:1px solid #D9D2C1;background:#fff;font:400 17px Inter,system-ui,sans-serif;padding:0 14px;color:#1C2420}" +
    "#apesGate button{box-sizing:border-box;width:100%;min-height:52px;border-radius:14px;font:600 16px Inter,system-ui,sans-serif;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:10px}" +
    "#apesGate .g-go{border:0;background:#1F4D3A;color:#F7F4EC}" +
    "#apesGate .g-gg{border:1px solid #D9D2C1;background:#fff;color:#1C2420}" +
    "#apesGate .g-ln{border:0;background:none;color:#7A5A1E;min-height:40px;font-weight:600}" +
    "#apesGate button:disabled{opacity:.5;cursor:default}" +
    "#apesGate .g-or{display:flex;align-items:center;gap:10px;color:#8A9389;font-size:13px}#apesGate .g-or:before,#apesGate .g-or:after{content:'';flex:1;border-top:1px solid #E0D9C8}" +
    "#apesGate .g-err{color:#9B2C1F;font-size:14px;min-height:0}#apesGate .g-err:empty{display:none}" +
    "#apesGate small{color:#6B776F;font-size:13px;line-height:1.4}" +
    "#apesGate form{display:flex;flex-direction:column;gap:10px;margin:0}";
  var G_ICON = '<svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9 3.6l6.7-6.7C35.6 2.4 30.2 0 24 0 14.6 0 6.6 5.4 2.7 13.3l7.8 6C12.4 13.7 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.1 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.4c-.5 2.9-2.2 5.3-4.6 7l7.4 5.7c4.3-4 6.9-9.9 6.9-17.2z"/><path fill="#FBBC05" d="M10.5 28.7c-.5-1.4-.8-3-.8-4.7s.3-3.3.8-4.7l-7.8-6C1 16.6 0 20.2 0 24s1 7.4 2.7 10.7l7.8-6z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.4-5.7c-2.1 1.4-4.8 2.3-8.5 2.3-6.3 0-11.6-4.2-13.5-9.9l-7.8 6C6.6 42.6 14.6 48 24 48z"/></svg>';
  var styled = false;
  function screen(html) {
    if (!styled) { var st = document.createElement("style"); st.textContent = css; document.head.appendChild(st); styled = true; }
    var w = document.getElementById("apesGate");
    if (!w) { w = document.createElement("div"); w.id = "apesGate"; (document.body || document.documentElement).appendChild(w); }
    w.innerHTML = '<div class="g-p" role="dialog" aria-modal="true" aria-labelledby="gT"><img class="g-logo" src="' + LOGO + '" alt="">' + html + "</div>";
    return w;
  }
  function closeScreen() { var w = document.getElementById("apesGate"); if (w) w.remove(); }
  function whenBody(fn) { if (document.body) fn(); else document.addEventListener("DOMContentLoaded", fn); }
  var $g = function (s) { return document.querySelector("#apesGate " + s); };

  function signInScreen(err) {
    whenBody(function () {
      screen('<h2 id="gT">3 Apes Club</h2><p class="g-c">Club players only. Sign in once with the email the admin has on the club list.</p>' +
        '<button type="button" class="g-gg" id="gGoogle">' + G_ICON + "Continue with Google</button>" +
        '<div class="g-or">or</div>' +
        '<form id="gMail"><input id="gEmail" type="email" inputmode="email" autocomplete="email" autocapitalize="off" placeholder="Your email" aria-label="Your email" value="' + esc(ls.get("apes.linkEmail") || "") + '">' +
        '<button type="submit" class="g-go" id="gSend">Email me a sign-in link</button></form>' +
        '<p class="g-err" id="gErr" role="alert">' + esc(err || "") + "</p>" +
        (opts.admin ? '<button type="button" class="g-ln" id="gPw">Use the admin password instead</button>' : "") +
        "<small>Using the app from your iPhone home screen? Pick Google: email links open in Safari, not in the app.</small>");
      $g("#gGoogle").onclick = google;
      $g("#gMail").onsubmit = function (e) { e.preventDefault(); sendLink(); };
      if (opts.admin) $g("#gPw").onclick = passwordScreen;
    });
  }
  function passwordScreen() {
    screen('<h2 id="gT">Admin sign in</h2><form id="gPwF"><input id="gU" type="text" autocomplete="username" autocapitalize="off" placeholder="Admin email" aria-label="Admin email" inputmode="email">' +
      '<input id="gP" type="password" autocomplete="current-password" placeholder="Password" aria-label="Password"><button type="submit" class="g-go" id="gPwGo">Sign in</button></form>' +
      '<p class="g-err" id="gErr" role="alert"></p><button type="button" class="g-ln" id="gBack">Back</button>');
    $g("#gBack").onclick = function () { signInScreen(); };
    $g("#gPwF").onsubmit = function (e) {
      e.preventDefault();
      var u = $g("#gU").value.trim(), p = $g("#gP").value;
      if (!u || !p) { $g("#gErr").textContent = "Type the email and password."; return; }
      $g("#gPwGo").disabled = true;
      A.signInWithEmailAndPassword(auth, u.indexOf("@") >= 0 ? u : u.toLowerCase() + "@3apes.club", p).catch(function (err) {
        $g("#gPwGo").disabled = false;
        $g("#gErr").textContent = /invalid|wrong|not-found|credential/.test(err.code || "") ? "Wrong email or password." : err.code === "auth/too-many-requests" ? "Too many tries. Wait a minute and try again." : "Couldn't sign in. Check your connection.";
      });
    };
  }
  function authError(err) {
    var c = (err && err.code) || "";
    if (c === "auth/popup-closed-by-user" || c === "auth/cancelled-popup-request") return "";
    if (c === "auth/admin-restricted-operation" || c === "auth/operation-not-allowed") return "This sign-in method isn't switched on yet. Tell the admin.";
    if (c === "auth/unauthorized-domain" || c === "auth/unauthorized-continue-uri") return "This web address isn't allowed to sign in yet. Tell the admin.";
    if (c === "auth/invalid-email") return "That email doesn't look right.";
    if (c === "auth/invalid-action-code" || c === "auth/expired-action-code") return "That sign-in link has expired or was already used. Send a new one.";
    if (c === "auth/network-request-failed") return "No connection. Try again when you have signal.";
    if (c === "auth/quota-exceeded") return "Too many sign-in emails today. Use Google, or try tomorrow.";
    return "Couldn't sign in (" + (c || "error") + "). Try again.";
  }
  function google() {
    var p = new A.GoogleAuthProvider(); p.setCustomParameters({ prompt: "select_account" });
    $g("#gErr").textContent = "";
    A.signInWithPopup(auth, p).catch(function (err) {
      if (err && (err.code === "auth/popup-blocked" || err.code === "auth/operation-not-supported-in-this-environment")) return A.signInWithRedirect(auth, p);
      var m = authError(err); if (m && $g("#gErr")) $g("#gErr").textContent = m;
    });
  }
  function sendLink() {
    var email = $g("#gEmail").value.trim().toLowerCase(), b = $g("#gSend");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { $g("#gErr").textContent = "Type your email."; return; }
    b.disabled = true; $g("#gErr").textContent = "";
    A.sendSignInLinkToEmail(auth, email, { url: location.origin + location.pathname, handleCodeInApp: true }).then(function () {
      ls.set("apes.linkEmail", email);
      screen('<h2 id="gT">Check your email</h2><p class="g-c">We sent a sign-in link to <b>' + esc(email) + "</b>. Open it on this phone and you're in. It can take a minute, and may land in spam.</p>" +
        '<button type="button" class="g-ln" id="gBack">Use a different way</button>');
      $g("#gBack").onclick = function () { signInScreen(); };
    }).catch(function (err) { b.disabled = false; $g("#gErr").textContent = authError(err); });
  }
  function finishLink() {
    linkMode = true;
    var clean = function () { history.replaceState(null, "", location.pathname + location.hash); linkMode = false; };
    var go = function (email) {
      return A.signInWithEmailLink(auth, email, location.href).then(function () { ls.set("apes.linkEmail", email); clean(); })
        .catch(function (err) { clean(); signInScreen(authError(err)); });
    };
    var saved = ls.get("apes.linkEmail");
    if (saved) return go(saved);
    whenBody(function () {
      screen('<h2 id="gT">Finish signing in</h2><p class="g-c">Type the email you asked the link for.</p><form id="gFin"><input id="gEmail" type="email" inputmode="email" autocomplete="email" autocapitalize="off" placeholder="Your email" aria-label="Your email">' +
        '<button type="submit" class="g-go">Sign in</button></form><p class="g-err" id="gErr" role="alert"></p>');
      $g("#gFin").onsubmit = function (e) { e.preventDefault(); var v = $g("#gEmail").value.trim().toLowerCase(); if (v) go(v); };
    });
  }
  function blockedScreen(email, why) {
    if (ls.get("apes.solo") === "1") why = "closed";
    whenBody(function () {
      if (why === "closed") { screen('<h2 id="gT">Closed for now</h2><p class="g-c">The club apps are closed to everyone for now. Check back later.</p>' +
        '<button type="button" class="g-go" id="gAgain">Check again</button><button type="button" class="g-gg" id="gOther">Use a different account</button>');
        $g("#gAgain").onclick = function () { location.reload(); }; $g("#gOther").onclick = function () { signOut(); }; return; }
      screen('<h2 id="gT">' + (why === "off" ? "Paused" : "Not on the club list") + '</h2><p class="g-c"><b>' + esc(email || "This account") + "</b> " +
        (why === "off" ? "is paused. Please contact the Super Admin." : "isn't on the club list yet. Ask the admin to add it under Admin, Players.") + "</p>" +
        '<button type="button" class="g-go" id="gAgain">Check again</button><button type="button" class="g-gg" id="gOther">Use a different account</button>');
      $g("#gAgain").onclick = function () { location.reload(); };
      $g("#gOther").onclick = function () { signOut(); };
      if (VIEWAS) { var o = $g("#gOther"); o.textContent = "Exit View as"; o.onclick = exitViewAs; }
    });
  }
  function offlineScreen(retry) {
    whenBody(function () {
      screen('<h2 id="gT">No connection</h2><p class="g-c">Couldn\'t check the club list. Try again when you have signal.</p><button type="button" class="g-go" id="gAgain">Try again</button>');
      $g("#gAgain").onclick = retry;
    });
  }
  function accountSheet() {
    if (!ME) return;
    screen('<h2 id="gT">' + esc(ME.name || "Signed in") + '</h2><p class="g-c">Signed in as <b>' + esc(ME.email) + "</b>. Every 3apes.club app on this phone uses this name.</p>" +
      '<button type="button" class="g-go" id="gOk">Done</button><button type="button" class="g-gg" id="gOut">Sign out</button>');
    $g("#gOk").onclick = closeScreen;
    $g("#gOut").onclick = signOut;
  }

  // ---------- who is this ----------
  // The "Viewing as" bar: which role, that nothing is saved, and Exit (back to Admin).
  function exitViewAs() { ls.set("apes.viewas", null); ls.set("apes.gate", null); location.href = "/admin/#roles"; }
  function viewBanner(me) {
    if (!VIEWAS) return;
    whenBody(function () {
      var b = document.getElementById("apesViewBar"); if (!b) { b = document.createElement("div"); b.id = "apesViewBar"; document.body.appendChild(b);
        var st = document.createElement("style"); st.textContent = "#apesViewBar{position:fixed;right:8px;top:calc(6px + env(safe-area-inset-top));z-index:2147482000;display:flex;align-items:center;gap:8px;padding:4px 4px 4px 12px;border-radius:999px;background:#7A2E1F;color:#fff;font:500 13px/1.2 Inter,system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.25);max-width:calc(100% - 16px)}#apesViewBar b{font-weight:700}#apesViewBar button{min-height:32px;padding:0 12px;border:0;border-radius:999px;background:#fff;color:#7A2E1F;font:700 13px Inter,system-ui,sans-serif;cursor:pointer}#apesViewToast{position:fixed;left:50%;transform:translateX(-50%);top:calc(50px + env(safe-area-inset-top));z-index:2147482001;background:#1C2420;color:#fff;padding:10px 16px;border-radius:12px;font:500 14px Inter,system-ui,sans-serif}";
        document.head.appendChild(st);
        var t = document.createElement("div"); t.id = "apesViewToast"; t.hidden = true; t.textContent = "View as: nothing is saved"; document.body.appendChild(t); }
      b.innerHTML = "<span>Viewing as <b>" + esc(me && me.roleName || "Paused") + "</b> \u00b7 not saved</span><button type=\"button\">Exit</button>";
      b.querySelector("button").onclick = exitViewAs;
    });
  }
  function done(me) {
    ME = me; settled = true; setView(me); viewBanner(me);
    ls.set("apes.gate", JSON.stringify(me));
    closeScreen();
    resolve(me);
    try { window.dispatchEvent(new CustomEvent("apes-signed-in", { detail: me })); } catch (e) {}
  }
  function signOut() {
    ls.set("apes.gate", null);
    (auth ? A.signOut(auth) : Promise.resolve()).then(function () { location.reload(); });
  }
  // Once a day per page, note that a signed-in player opened it (audit app "signin"), so the admin
  // dashboard can show who has signed in and which app they used last. Only after the server confirmed them.
  var PAGES = { "": "Home", here: "Who's playing", shuttle: "Shuttle", canteen: "Canteen", gallery: "Gallery", live: "Live courts", wins: "Wins" };
  function visit(me, t) {
    var seg = location.pathname.split("/")[1] || "", page = PAGES[seg] == null ? "" : seg;
    if (!me.pid || (page === "" && seg !== "") || opts.admin) return;
    var day = new Date(Date.now() + 330 * 6e4).toISOString().slice(0, 10), key = "apes.visit." + (page || "home");
    if (ls.get(key) === day + me.pid) return;
    var str = function (v) { return { stringValue: String(v) }; };
    // Fixed id: one line per player, page and (UTC) day; the rules refuse any other id from a view-only player.
    var u = new Date(), id = "si_" + me.pid + "_" + (page || "home") + "_" + u.getUTCFullYear() + "-" + (u.getUTCMonth() + 1) + "-" + u.getUTCDate();
    rawFetch(DOCS + "audit?documentId=" + encodeURIComponent(id), { method: "POST", headers: { Authorization: "Bearer " + t, "Content-Type": "application/json" },
      body: JSON.stringify({ fields: { app: str("signin"), action: str("visit"), page: str(page || "home"), text: str((me.name || "A player") + " opened " + PAGES[page]),
        at: { integerValue: String(Date.now()) }, by: str(me.name || ""), byId: str(me.pid) } }) })
      .then(function (r) { if (r.ok || r.status === 409) ls.set(key, day + me.pid); }).catch(function () {});
  }
  // Online now + sign-in log: while a signed-in page is open and visible, write ONE small doc sessions/{uid}_{startMs} =
  // {pid, name, page, start, last} every 60 s (the same doc is rewritten, so it never floods the Approvals queue). A visit
  // that carries on within 2.5 min (page changes, other tabs) keeps the same doc. Only the Super Admin can read it:
  // "signed in" = start, "left" = last + 2 min with no heartbeat.
  var beatTimer = 0;
  function heartbeat(me) {
    if (beatTimer || me.viewAs || !me.uid) return;
    var str = function (v) { return { stringValue: String(v || "") }; };
    var seg = location.pathname.split("/")[1] || "", label = seg === "" ? "Home" : (PAGES[seg] || (seg === "admin" ? "Admin" : seg === "tv" ? "TV" : seg)).slice(0, 20);
    var beat = function () {
      if (document.visibilityState === "hidden" || !auth || !auth.currentUser) return;
      var now = Date.now(), cur = null; try { cur = JSON.parse(ls.get("apes.sess") || "null"); } catch (e) {}
      if (!cur || cur.uid !== me.uid || now - cur.last > 150000) cur = { uid: me.uid, start: now, last: now };
      var start = cur.start; cur.last = now; ls.set("apes.sess", JSON.stringify(cur));
      auth.currentUser.getIdToken().then(function (t) {
        return rawFetch(DOCS + "sessions/" + encodeURIComponent(me.uid + "_" + start), { method: "PATCH", headers: { Authorization: "Bearer " + t, "Content-Type": "application/json" },
          body: JSON.stringify({ fields: { pid: str(me.pid), name: str(me.name || (me.super ? "Super Admin" : "")), page: str(label), start: { integerValue: String(start) }, last: { integerValue: String(now) } } }) });
      }).catch(function () {});
    };
    beat(); beatTimer = setInterval(beat, 60000);
    document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") beat(); });
  }
  // Watch list: every page a watched user opens goes to trail/ (only the Super Admin reads it).
  function trail(me, t) {
    var str = function (v) { return { stringValue: String(v || "") }; };
    rawFetch(DOCS + "trail", { method: "POST", headers: { Authorization: "Bearer " + t, "Content-Type": "application/json" },
      body: JSON.stringify({ fields: { uid: str(me.uid), pid: str(me.pid), name: str(me.name), page: str((location.pathname + location.hash).slice(0, 40)),
        at: { integerValue: String(Date.now()) }, ua: str(navigator.userAgent.slice(0, 200)) } }) }).catch(function () {});
  }
  // A short message at the top of the page (used by fs.js: "Sent to the Super Admin for approval").
  function notice(text) {
    whenBody(function () {
      var n = document.getElementById("apesNotice");
      if (!n) { n = document.createElement("div"); n.id = "apesNotice"; n.setAttribute("role", "status");
        n.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);top:calc(12px + env(safe-area-inset-top));z-index:2147482001;max-width:calc(100% - 32px);background:#1C2420;color:#fff;padding:12px 16px;border-radius:14px;font:500 15px/1.35 Inter,system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.25);text-align:center";
        document.body.appendChild(n); }
      n.textContent = text; n.hidden = false; clearTimeout(n._h); n._h = setTimeout(function () { n.hidden = true; }, 3500);
    });
  }
  // Lock off and this phone isn't signed in (or isn't on the list): carry on as before, quietly.
  function openDoor() { if (settled) return; settled = true; closeScreen(); resolve(null); }
  function check(user) {
    var email = String(user.email || "").toLowerCase(), adminUid = ADMIN_UIDS.indexOf(user.uid) >= 0;
    var cached = null; try { cached = JSON.parse(ls.get("apes.gate") || "null"); } catch (e) {}
    if (cached && cached.uid === user.uid && !ME) done(cached); // open at once, confirm below
    var get = function (path, t) { return rawFetch(DOCS + path, { cache: "no-store", headers: { Authorization: "Bearer " + t } }); };
    return user.getIdToken().then(function (t) {
      return get("access/" + encodeURIComponent(email), t).then(function (r) {
        if (r.status === 200) return r.json();
        if (r.status === 403 || r.status === 404) return null;
        throw new Error("status " + r.status);
      }).then(function (d) {
        var f = (d && d.fields) || {}, off = !!(f.off && f.off.booleanValue);
        if ((!d || off) && !(opts.admin && adminUid)) { ME = null; ls.set("apes.gate", null); if (!locked && !opts.admin) return openDoor(); blockedScreen(email, off ? "off" : "none"); return; }
        var pid = (f.pid && f.pid.stringValue) || "";
        var json = function (r) { return r.ok ? r.json() : {}; }, none = function () { return {}; };
        return Promise.all([get("club/roster", t).then(json).catch(none), get("club/roles", t).then(json).catch(none)]).then(function (both) {
          var rd = both[0], rl = both[1];
          var pl = (((((rd.fields || {}).players || {}).mapValue || {}).fields || {})[pid] || {}).mapValue || {};
          var name = (((pl.fields || {}).name || {}).stringValue) || (pid ? "" : "Admin");
          var role = ((f.role || {}).stringValue) || (f.admin && f.admin.booleanValue ? "admin" : "player");
          var can = {}, rf = ((((((rl.fields || {}).roles || {}).mapValue || {}).fields || {})[role] || {}).mapValue || {}).fields || {};
          var cf = ((rf.can || {}).mapValue || {}).fields || {};
          Object.keys(cf).forEach(function (k) { if (cf[k].booleanValue) can[k] = true; });
          var me = { uid: user.uid, email: email, pid: pid, name: name, role: adminUid ? "super" : role, roleName: adminUid ? "Super Admin" : ((rf.name || {}).stringValue || role),
            super: adminUid, can: can, admin: adminUid || !!can["players.manage"],
            // Watch list: on for everyone but the Super Admin unless he set watch:false (fs.js then queues every change).
            watch: !adminUid && !(f.watch && f.watch.booleanValue === false) };
          if (VIEWAS && !adminUid) { ls.set("apes.viewas", null); location.reload(); return; }
          if (VIEWAS && adminUid) {
            if (VIEWAS === "paused") { ME = null; ls.set("apes.gate", null); blockedScreen(email, "off"); return; }
            var vf = ((((((rl.fields || {}).roles || {}).mapValue || {}).fields || {})[VIEWAS] || {}).mapValue || {}).fields || {}, vc = {};
            var vcf = ((vf.can || {}).mapValue || {}).fields || {}; Object.keys(vcf).forEach(function (k) { if (vcf[k].booleanValue) vc[k] = true; });
            me = { uid: user.uid, email: email, pid: pid, name: name, role: VIEWAS, roleName: (vf.name || {}).stringValue || VIEWAS, super: false, can: vc, admin: !!vc["players.manage"], viewAs: true };
          }
          if (ME) { ME = me; setView(me); viewBanner(me); ls.set("apes.gate", JSON.stringify(me)); } else done(me);
          if (!me.viewAs) visit(me, t);
          heartbeat(me);
          if (me.watch) trail(me, t);
        });
      });
    }).catch(function (e) {
      console.error(e);
      if (!ME && !locked && !opts.admin) return openDoor();
      if (!ME) offlineScreen(function () { check(user); });
    });
  }

  window.APES_GATE = ready;
  window.APES_AUTH = { ready: ready, token: token, user: function () { return auth && auth.currentUser; }, me: function () { return ME; }, signOut: signOut, account: accountSheet,
    can: function (a) { return canDo(ME, a); }, notice: notice };
  window.APES_ACTIONS = ACTIONS.map(function (a) { return { id: a[0], app: a[1], label: a[2] }; });
  window.APES_ME = {
    get: function () { return ME ? ME.pid : (!locked && OLD_ME && OLD_ME.get) ? OLD_ME.get() : ""; },
    set: function (id) { if (!ME && !locked && OLD_ME && OLD_ME.set) OLD_ME.set(id); },
    // Older pages call ask() to pick a name. Signed in, the name is known: "Not you?" shows the account.
    ask: function (people, onPick, o) { o = o || {};
      if (!ME) { if (!locked && OLD_ME && OLD_ME.ask) OLD_ME.ask(people, onPick, o); return; }
      if (o.current || o.canClose) return accountSheet(); if (onPick) onPick(ME.pid); },
  };

  // Is the club lock on? Anyone may read club/lock. Offline, the last answer this phone saw is used.
  var lockCheck = rawFetch(DOCS + "club/lock", { cache: "no-store" }).then(function (r) {
    if (r.status === 404) { ls.set("apes.solo", "0"); return false; }
    if (!r.ok) throw new Error("status " + r.status);
    return r.json().then(function (d) { var f = d.fields || {}, on = !!((f.on || {}).booleanValue);
      ls.set("apes.solo", on && (f.only || {}).stringValue === "super" ? "1" : "0"); return on; });
  }).then(function (on) { ls.set("apes.lock", on ? "1" : "0"); return on; })
    .catch(function () { return ls.get("apes.lock") === "1"; });

  Promise.all([import(SDK + "firebase-app.js"), import(SDK + "firebase-auth.js"), lockCheck]).then(function (m) {
    A = m[1]; locked = true; // sign-in is always required (2026-12-06)
    auth = A.getAuth(m[0].initializeApp(CFG));
    if (A.isSignInWithEmailLink(auth, location.href)) finishLink();
    A.getRedirectResult(auth).catch(function (err) { var msg = authError(err); if (msg) signInScreen(msg); });
    A.onAuthStateChanged(auth, function (user) {
      if (user) { check(user); return; }
      ME = null; ls.set("apes.gate", null);
      if (!locked) return openDoor();
      if (!linkMode) signInScreen();
    });
  }).catch(function (e) {
    // The sign-in library didn't load (no signal and not saved yet). Use the last known player if there is one.
    console.error(e);
    var cached = null; try { cached = JSON.parse(ls.get("apes.gate") || "null"); } catch (x) {}
    locked = true;
    if (cached) done(cached); else if (!locked) openDoor(); else offlineScreen(function () { location.reload(); });
  });
})();
