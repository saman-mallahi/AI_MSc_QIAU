// Service Worker: نصب‌پذیری PWA + نمایش پوستهٔ برنامه در حالت آفلاین.
// دادهٔ کاربر (API) و صفحهٔ ورود هرگز کش نمی‌شوند.
const V = 'aimsc-v12', SHELL = 'shell', STATIC = ['manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(STATIC).catch(() => { })).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin || /^\/(api|login|logout)(\/|$)/.test(u.pathname)) return;
  if (r.mode === 'navigate') {
    e.respondWith(fetch(r).then(res => { if (res.ok && !res.redirected && res.type === 'basic') { const c = res.clone(); caches.open(V).then(ch => ch.put(SHELL, c)); } return res; }).catch(() => caches.open(V).then(ch => ch.match(SHELL)).then(x => x || new Response('آفلاین هستید و هنوز نسخه‌ای ذخیره نشده است.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }))));
    return;
  }
  e.respondWith(caches.match(r).then(hit => hit || fetch(r).then(res => { if (res.ok) { const c = res.clone(); caches.open(V).then(ch => ch.put(r, c)); } return res; })));
});
