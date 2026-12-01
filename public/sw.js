/*
 * The smallest service worker that makes the app installable and survives a
 * dead kitchen wifi. Deliberately network-first: this dashboard is a live view
 * of a shared database, and a cache that wins over the network would show
 * yesterday's calendar. The cache exists only so that a reload with no
 * connection still paints the shell instead of the browser's error page.
 *
 * Supabase traffic is never touched — stale messages are worse than none.
 */
const CACHE = "family-dashboard-v2";
const SHELL = "/";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.add(SHELL))
      .catch(() => undefined)
      // A new worker should take over on the next load, not linger a version
      // behind until every tab is closed.
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // Supabase, fonts, storage

  event.respondWith(
    fetch(request)
      .then((response) => {
        // Only same-origin successes are worth keeping, and only as a fallback.
        if (response.ok && response.type === "basic") {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => undefined);
        }
        return response;
      })
      .catch(async () => {
        const hit = await caches.match(request);
        if (hit) return hit;
        // A navigation with nothing cached for that exact URL still gets the
        // shell: the app is a single page, so the shell is the whole app.
        if (request.mode === "navigate") {
          const shell = await caches.match(SHELL);
          if (shell) return shell;
        }
        return Response.error();
      }),
  );
});

/* ------------------------------------------------------------------- push */

/*
 * Chat notifications. The server (supabase/functions/family-push) pushes a
 * small JSON payload — { title, body, tag, peer } — and this turns it into the
 * banner. It runs with the app closed: that is the whole reason it lives here
 * rather than in the page.
 */

/**
 * Windows that have told us the chat is on screen. In memory only: the browser
 * may stop this worker whenever it likes, and when it does the set comes back
 * empty — so the failure mode is one banner too many, never one too few.
 */
const chatOpen = new Set();

self.addEventListener("message", (event) => {
  const data = event.data;
  const id = event.source && event.source.id;
  if (!data || !id || data.type !== "chat-open") return;
  if (data.open) chatOpen.add(id);
  else chatOpen.delete(id);
});

/*
 * Safari revokes push permission from a site whose pushes do not show a
 * notification, so on Apple's engine a banner is shown even for a message you
 * are watching arrive. Every other engine allows staying quiet while one of
 * the site's windows is focused.
 */
const APPLE_WEBKIT =
  /iPhone|iPad|Macintosh/.test(self.navigator.userAgent) &&
  !/Chrome|Chromium|CriOS|Edg|Firefox|FxiOS|Android/.test(self.navigator.userAgent);

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const watching = windows.some((c) => c.focused && chatOpen.has(c.id));
      if (watching && !APPLE_WEBKIT) return;

      await self.registration.showNotification(data.title || "New message", {
        body: data.body || "",
        tag: data.tag || "family-chat",
        // A newer message in the same thread replaces the banner; without this
        // the replacement would be silent.
        renotify: true,
        icon: "/icons/icon-192.png",
        data: { peer: data.peer ?? null },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const peer = (event.notification.data && event.notification.data.peer) || null;

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const existing = windows.find((c) => new URL(c.url).origin === self.location.origin);
      if (existing) {
        // Focus first: the permission to raise a window expires quickly.
        await existing.focus().catch(() => undefined);
        existing.postMessage({ type: "open-chat", peer });
        return;
      }
      await self.clients.openWindow(`/?chat=${encodeURIComponent(peer || "family")}`);
    })(),
  );
});
