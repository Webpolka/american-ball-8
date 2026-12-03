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
 *
 * v2: install page для Android-телефонов (Android App Delivery):
 *   - install.html прекешируется;
 *   - офлайн-фолбэк навигации для Android phone UA — install.html (гейт
 *     в index.html работает всегда, но и офлайн телефон не должен получать
 *     старую браузерную игру);
 *   - /download/* (APK, latest.json) полностью мимо SW — без кэширования;
 *   - bump VERSION с v1 на v2: у пользователей со старым SW старые кэши
 *     (включая прежний index.html и ассеты) удаляются в activate, а новый
 *     SW активируется сразу (skipWaiting + clients.claim) — после обновления
 *     сайта телефон не продолжает получать игру из старого кэша.
 *
 * ── Канонический предикат Android-смартфона (контракт трёх слоёв) ──────
 *   ANDROID_PHONE(ua) = /Android/i.test(ua) && /Mobile/i.test(ua)
 * Слои, использующие его: 1) nginx-map в billiard-deploy.sh (302 на
 * install.html); 2) ранний гейт в index.html; 3) фолбэк navigationFallbackUrl
 * ниже. Консистентность трёх реализаций на матрице UA проверяет
 * tests/gate-test.mjs (блок C). WebView ("; wv)") НЕ исключается:
 * in-app-браузеры соцприложений — тоже телефоны, им install page.
 * Установленный Capacitor APK защищён раньше предиката — проверками
 * window.Capacitor и hostname localhost в index.html (js/pwa.js).
 * ──────────────────────────────────────────────────────────────────────
 */

const VERSION = 'v8';
const PRECACHE = `abh-${VERSION}-precache`;
const RUNTIME = `abh-${VERSION}-runtime`;

const CORE_ASSETS = [
  './',
  './index.html',
  './install.html',
  './manifest.webmanifest',
  './assets/images/alyona-logo.png',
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
  './js/i18n.js',
  './js/pwa.js',
  './js/fancy-select.js',
  './js/install-page.js',
  './locales/ru.json',
  './locales/en.json',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/icon-192-maskable.png',
  './assets/icons/icon-512-maskable.png',
  './assets/icons/apple-touch-icon.png',
  './favicon.ico',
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

/** Офлайн-фолбэк для навигации: канонический предикат Android-смартфона
 *  (Android + Mobile; WebView не исключается — см. контракт выше) —
 *  install page, остальные — игра. */
function navigationFallbackUrl(request) {
  const ua = request.headers.get('user-agent') || '';
  return (/Android/i.test(ua) && /Mobile/i.test(ua))
    ? './install.html'
    : './index.html';
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // WS и чужие ресурсы не трогаем

  // Публикуемые APK и latest.json — всегда из сети, без кэша и без SW.
  // (Механизм доставки: billiard-deploy.sh apk -> WEB_DIR/download/.)
  if (url.pathname.startsWith('/download/')) return;

  if (request.mode === 'navigate') {
    // network-first: свежий index/install при онлайн; офлайн — фолбэк по UA.
    const fallback = navigationFallbackUrl(request);
    event.respondWith(networkFirst(request, fallback));
    return;
  }
  if (url.pathname.endsWith('/js/config.js')) {
    event.respondWith(networkFirst(request));
    return;
  }
  event.respondWith(staleWhileRevalidate(request));
});
