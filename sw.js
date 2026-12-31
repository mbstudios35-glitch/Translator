// Opens instantly from cache, then refreshes the cache for next time.
const CACHE = 'habla-5';
const FILES = ['./', 'style.css', 'app.js', 'detector.js', 'gemini.js', 'voice.js', 'voice-worker.js', 'mic-worklet.js', 'manifest.webmanifest',
  'icon-180.png', 'icon-192.png', 'icon-512.png', 'voice/ort.wasm.min.mjs', 'voice/ort-wasm-simd-threaded.mjs', 'voice/ort-wasm-simd-threaded.wasm'];
const IPHONE = /iPhone|iPad|Macintosh.*Safari/.test(navigator.userAgent) && !/Chrome/.test(navigator.userAgent);

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))));
});
self.addEventListener('activate', e => e.waitUntil((async () => {
  const old = (await caches.keys()).filter(n => n !== CACHE && n !== 'habla-voice-2');
  for (const name of old) await caches.delete(name);
  await self.clients.claim();
  // Anyone with the previous version open moves to this one by itself.
  if (old.length) for (const c of await self.clients.matchAll({ type: 'window' })) c.navigate(c.url).catch(() => {});
})()));

// These headers let the voice use several processor cores, which matters on Android.
function isolate(res) {
  if (IPHONE || !res.ok) return res;
  const headers = new Headers(res.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  return new Response(res.body, { status: res.status, headers });
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (/\.(onnx|bin)$/.test(url.pathname)) return; // voice-worker.js stores these itself
  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(e.request, { ignoreSearch: true });
    const fresh = fetch(e.request.url, { cache: 'no-cache' }).then(r => { if (r.ok) c.put(e.request.url, r.clone()); return r; });
    if (!hit) return isolate(await fresh);
    e.waitUntil(fresh.catch(() => {}));
    return isolate(hit);
  }));
});
