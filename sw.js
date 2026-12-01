/**
 * sw.js — service worker American 8-Ball (PWA).
 *
 * Стратегии:
 *   - навигация (index.html): network-first, офлайн-фолбэк из кэша;
 *   - js/config.js: network-first — файл перегенерируется billiard-deploy.sh
 *     (заши́тый WSS_URL не должен протухать в кэше);
 *   - остальная статика (css, js, иконки, музыка, курсоры): stale-while-revalidate —
 *     мгновенный ответ из кэша + фоновое обновление;
 *   - музыка (.ogg, ~6.5 МБ) не прекешируется, попадает в кэш после первого
 *     воспроизведения; ядро (~50 КБ) прекешируется на install — офлайн
 *     работают Practice и Vs Computer.
 *
 * Обновление: bump VERSION вручную при изменении прекешируемого списка;
 * новые версии кэша чистят старые в activate. Клиент подхватывает новый SW
 * сам (обновляется в фоне, применяется после перезагрузки страницы).
 */

const VERSION = 'v1';
const PRECACHE = `abh-${VERSION}-precache`;
const RUNTIME = `abh-${VERSION}-runtime`;

const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/style.css',
  './js/config.js',
  './js/main.js',
  './js/aim.js',
  './js/audio.js',
  './js/input.js',
  './js/physics.js',
  './js/practice.js',
  './js/practice-rules.js',
  './js/renderer.js',
  './js/states.js',
  './js/storage.js',
  './js/ui.js',
  './js/bot/banks.js',
  './js/bot/bot.js',
  './js/eightball/game.js',
  './js/eightball/rules.js',
  './js/eightball/table.js',
  './js/net/client.js',
  './js/net/online.js',
  './js/net/protocol.js',
  './js/vs/computer.js',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/icon-192-maskable.png',
  './assets/icons/icon-512-maskable.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(PRECACHE)
      .then((cache) => cache.addAll(CORE_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== PRECACHE && k !== RUNTIME).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

/** network-first с фолбэком на кэш (навигация, config.js). */
async function networkFirst(request, fallbackUrl = null) {
  const cache = await caches.open(RUNTIME);
  try {
    const response = await fetch(request);
    if (response && response.ok) cache.put(request, response.clone());
    return response;
  } catch (err) {
    const cached = (await cache.match(request))
      || (fallbackUrl && (await caches.match(fallbackUrl)));
    if (cached) return cached;
    throw err;
  }
}

/** stale-while-revalidate: из кэша мгновенно, обновление — в фоне. */
async function staleWhileRevalidate(request) {
  const cache = await caches.open(RUNTIME);
  const cached = await cache.match(request);
  const network = fetch(request)
    .then((response) => {
      if (response && response.ok) cache.put(request, response.clone());
      return response;
    })
    .catch(() => null);
  return cached || (await network) || Response.error();
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // WS и чужие ресурсы не трогаем

  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request, './index.html'));
    return;
  }
  if (url.pathname.endsWith('/js/config.js')) {
    event.respondWith(networkFirst(request));
    return;
  }
  event.respondWith(staleWhileRevalidate(request));
});
