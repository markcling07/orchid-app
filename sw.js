/* Orchid's service worker: what lets the installed app open with no connection.

   The pages are fetched fresh whenever the network answers, so an edit shows on the next load. The
   last copy of each is kept, and used when the network is gone or slower than SLOW_MS. Google Fonts
   are kept too, so the type looks the same offline. Every other site (a lesson link, a board shared
   by URL) is left to the network.

   Bump VERSION when SHELL changes, so installed copies drop the old cache. */
const VERSION = "orchid-v3";
const SHELL = [
  "Orchid-landing.html", "Orchid-join.html", "Orchid-admin.html", "Orchid-teacher.html", "Orchid-student.html",
  "orchid.js?v=3", "orchid-cloud.js?v=2", "vendor/supabase.js", "manifest.json",
  "icons/icon.svg", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png",
];
const FONT_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com"];
const SLOW_MS = 4000;

self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERSION)
    .then(c => c.addAll(SHELL.map(u => new Request(u, { cache: "reload" }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith("orchid-") && k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET" || req.headers.has("range")) return;
  if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;
  const url = new URL(req.url);
  if (url.origin === location.origin) e.respondWith(fresh(e));
  else if (FONT_HOSTS.includes(url.hostname)) e.respondWith(kept(e));
});

// the network first, the kept copy when it fails or stalls; whatever the network brings back is kept
function fresh(e) {
  const req = e.request;
  let storing = Promise.resolve();
  const net = fetch(req).then(res => {
    if (res.ok && res.type === "basic") {
      const copy = res.clone();
      storing = caches.open(VERSION).then(c => c.put(req, copy));
    }
    return res;
  });
  e.waitUntil(net.then(() => storing, () => {}));

  // a page opened with ?school=…&level=… still falls back to the page it is
  const lastCopy = () => caches.match(req)
    .then(hit => hit || (req.mode === "navigate" ? caches.match(req, { ignoreSearch: true }) : undefined));

  return new Promise(resolve => {
    let done = false;
    const finish = r => { if (!done && r) { done = true; resolve(r); } };
    net.then(finish, () => lastCopy().then(hit => finish(hit || Response.error())));
    setTimeout(() => lastCopy().then(finish), SLOW_MS);
  });
}

// font files never change under the same URL, so a kept copy is served without asking
function kept(e) {
  const req = e.request;
  return caches.match(req).then(hit => hit || fetch(req).then(res => {
    if (res.ok || res.type === "opaque") {
      const copy = res.clone();
      e.waitUntil(caches.open(VERSION).then(c => c.put(req, copy)));
    }
    return res;
  }));
}
