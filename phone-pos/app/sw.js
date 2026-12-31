const CACHE_NAME = "happi-phone-pos-v1";
const PRECACHE_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./menu_seed.js",
  "./storage.js",
  "./billing.js",
  "./printer.js",
  "./app.js",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      if (cached) {
        // Stale-while-revalidate when online, instant offline otherwise
        fetch(req)
          .then((fresh) => {
            if (fresh && fresh.ok && fresh.type === "basic") {
              caches.open(CACHE_NAME).then((cache) => cache.put(req, fresh.clone()));
            }
          })
          .catch(() => {});
        return cached;
      }
      return fetch(req)
        .then((fresh) => {
          if (fresh && fresh.ok && fresh.type === "basic") {
            const copy = fresh.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return fresh;
        })
        .catch(() => caches.match("./index.html"));
    })
  );
});
