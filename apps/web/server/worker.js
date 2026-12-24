self.addEventListener("install", (event) =>
  event.waitUntil(caches.open(shell).then((cache) => cache.addAll(paths))),
);
self.addEventListener("message", (event) => {
  if (event.data === "skipWaiting") event.waitUntil(self.skipWaiting());
});
self.addEventListener("activate", (event) =>
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys())
        if (key.startsWith("cms-") && key !== shell) await caches.delete(key);
      await self.clients.claim();
    })(),
  ),
);
self.addEventListener("fetch", (event) => {
  const req = event.request;
  const { origin, pathname } = new URL(req.url);
  if (
    req.method !== "GET" ||
    origin !== location.origin ||
    pathname.startsWith("/api/") ||
    pathname === "/docs/skill.md" ||
    pathname === "/llms.txt"
  )
    return;
  const key = req.mode === "navigate" ? "/index.html" : pathname;
  if (paths.includes(key))
    event.respondWith(
      caches
        .open(shell)
        .then(async (cache) => (await cache.match(key)) || fetch(req)),
    );
});
