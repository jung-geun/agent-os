// Agent OS service worker: caches only the static, content-hashed web assets and the static app
// shell so the installed app opens quickly. It never touches API, terminal, computer, MCP, auth,
// sign-in or consent traffic, so nothing authenticated is stored and every data request reaches
// the server. It only manages its own `agentos-shell-*` caches.
const PREFIX = 'agentos-shell-';
const CACHE = PREFIX + 'v3';
const SHELL = '/index.html';
const BYPASS = ['/api/', '/terminals', '/computer/', '/mcp', '/main', '/.well-known/', '/sign-in', '/member', '/consent', '/shared'];
const bypassed = pathname => BYPASS.some(prefix => pathname === prefix.replace(/\/$/, '') || pathname.startsWith(prefix.endsWith('/') ? prefix : prefix + '/') || pathname === prefix);

const isHtml = response => (response.headers.get('content-type') ?? '').includes('text/html');

async function refreshShell() {
  const response = await fetch(SHELL, {cache: 'reload'});
  if (response.ok && response.headers.get('content-type')?.includes('text/html')) await (await caches.open(CACHE)).put(SHELL, response);
}

self.addEventListener('install', event => {
  event.waitUntil(refreshShell().catch(() => undefined).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || bypassed(url.pathname)) return;
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) event.waitUntil(refreshShell().catch(() => undefined));
        return response;
      } catch {
        return (await (await caches.open(CACHE)).match(SHELL)) ?? Response.error();
      }
    })());
    return;
  }
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE), hit = await cache.match(request);
      if (hit && !isHtml(hit)) return hit;
      if (hit) await cache.delete(request);
      const response = await fetch(request);
      // The server answers unknown asset names with the HTML shell; that must never be stored as a script or stylesheet.
      if (response.ok && !isHtml(response)) cache.put(request, response.clone());
      return response;
    })());
  }
});

// Browser notifications of the agent chat (shown by the page while its tab is hidden): a click focuses the tab and asks it to open the conversation.
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const sessionId = event.notification.data?.sessionId ?? null;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
    const target = windows.find(client => 'focus' in client) ?? null;
    if (target) {
      await target.focus();
      target.postMessage({type: 'agentos:open-session', sessionId});
    } else if (self.clients.openWindow) await self.clients.openWindow('/task-console');
  })());
});
