/// <reference lib="webworker" />
/**
 * AAP Attendance service worker.
 *  - App files are served from the phone → the app opens instantly, also offline.
 *  - Hashed file names (main-AB12CD.js) never change content → cache forever.
 *  - The page is refreshed in the background; its new files are downloaded BEFORE the new
 *    page is stored, so the app can never open half-updated (or broken offline).
 *  - New versions are installed silently by the app (version.json).
 *  - Reminders: the server sends an empty push; this worker asks the server for the text
 *    (pushMessage) and shows the notification. Tapping it opens the app.
 */
export {};
const sw = self as unknown as ServiceWorkerGlobalScope;
declare const __APP_VERSION__: string;
declare const __PRECACHE__: string[];

const CACHE = 'aap-attendance-' + __APP_VERSION__;
const PAGE = './';
const PUSH_CFG = 'aap-push-cfg'; // { api } written by the app (push.ts)
/** Only the attendance app's own files; other apps on this site (e.g. /aap-order/) are left alone. */
const OWN_PATH = /^\/(?:index\.html)?$|^\/(?:assets|models|wasm|icons)\/|^\/(?:config\.js|manifest\.webmanifest)$/;
const ASSET_RE = /(?:src|href)="((?:assets|models|wasm)\/[^"]+|config\.js\?v=[^"]+)"/g;

async function fromAnyCache(url: string): Promise<Response | undefined> {
  return caches.match(url); // hashed files: the old cache already has them → no re-download
}

async function put(cache: Cache, url: string, fresh = false): Promise<boolean> {
  try {
    const hit = !fresh && (await fromAnyCache(url));
    const res = hit || (await fetch(url, { cache: 'no-cache' }));
    if (!res.ok) return false;
    await cache.put(url, res.clone());
    return true;
  } catch { return false; }
}

sw.addEventListener('install', e => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await put(cache, PAGE, true);
    await Promise.all(__PRECACHE__.map(u => put(cache, u)));
    await sw.skipWaiting();
  })());
});

sw.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== CACHE && k !== PUSH_CFG).map(k => caches.delete(k)));
    await sw.clients.claim();
  })());
});

/** Fresh page from the network; stored only after all its files are stored. */
async function refreshPage(): Promise<Response> {
  const res = await fetch(PAGE, { cache: 'no-cache', credentials: 'same-origin' });
  if (!res.ok) return res;
  const html = await res.clone().text();
  const cache = await caches.open(CACHE);
  const urls = Array.from(html.matchAll(ASSET_RE), m => m[1]);
  const ok = await Promise.all(urls.map(u => put(cache, u)));
  if (ok.every(Boolean)) await cache.put(PAGE, res.clone());
  return res;
}

sw.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== sw.location.origin) return; // API calls go straight to Google
  const path = url.pathname;
  if (path.startsWith('/download/') || path.startsWith('/.well-known/') || path.endsWith('/version.json')) return;
  if (!OWN_PATH.test(path)) return; // other apps on this site (e.g. /aap-order/) handle their own pages

  if (req.mode === 'navigate') {
    // the page: cached copy at once (whatever ?e=…&t=… is in the address); fresh copy saved for next time
    e.respondWith((async () => {
      const hit = await caches.match(PAGE);
      const net = refreshPage();
      if (hit) { e.waitUntil(net.catch(() => null)); return hit; }
      return net;
    })());
    return;
  }
  // files: cache first, network as fallback (then kept)
  e.respondWith((async () => {
    const hit = await caches.match(req);
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok && (/\/(assets|models|wasm|icons)\//.test(path) || url.search.startsWith('?v='))) {
      const copy = res.clone();
      e.waitUntil(caches.open(CACHE).then(c => c.put(req, copy)));
    }
    return res;
  })());
});

/* ---------- reminders (push notifications) ---------- */
interface PushText { title: string; body: string; }
const istHour = () => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
const FALLBACK = {
  IN: { title: 'Check-in reminder', body: 'You have not checked in yet today. Tap to check in.' },
  OUT: { title: 'Check-out reminder', body: 'Don\'t forget to check out before you leave. Tap to check out.' }
};

/** Text of the reminder from the server; if it cannot be reached in 8 s, a text chosen by the time of day. */
async function pushText(): Promise<PushText> {
  const fallback = istHour() < 14 ? FALLBACK.IN : FALLBACK.OUT;
  try {
    const hit = await (await caches.open(PUSH_CFG)).match('push-cfg');
    const api = hit ? ((await hit.json()) as { api?: string }).api : '';
    const sub = await sw.registration.pushManager.getSubscription();
    if (!api || !sub) return fallback;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(api, {
        method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ fn: 'pushMessage', args: [sub.endpoint] }), redirect: 'follow', signal: ctrl.signal
      });
      const j = (await res.json()) as { ok: boolean; data?: PushText | null };
      if (j.ok && j.data && j.data.title) return { title: j.data.title, body: j.data.body || '' };
    } finally { clearTimeout(timer); }
  } catch { /* offline / server slow → fallback text */ }
  return fallback;
}

sw.addEventListener('push', e => {
  e.waitUntil((async () => {
    const m = await pushText();
    await sw.registration.showNotification(m.title, {
      body: m.body,
      icon: 'icons/icon-192.png',
      tag: 'aap-reminder',
      renotify: true,
      requireInteraction: false,
      data: { url: './' }
    } as NotificationOptions);
  })());
});

sw.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const wins = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) if ('focus' in w) return (w as WindowClient).focus();
    return sw.clients.openWindow('./');
  })());
});
