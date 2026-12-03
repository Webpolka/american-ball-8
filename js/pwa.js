/**
 * pwa.js — PWA-обвязка American 8-Ball (не игровая логика).
 *
 * 1. Регистрация service worker (sw.js) — офлайн-кэш и устанавливаемость.
 * 2. Кнопка «Установить» в меню (#btn-install): показывается только на
 *    сенсорных устройствах после события beforeinstallprompt; на desktop
 *    интерфейс остаётся прежним.
 * 3. Screen Wake Lock: экран не гаснет во время игры, когда приложение
 *    развёрнуто (fullscreen / установленное PWA).
 *
 * Все возможности защищены проверками поддержки: на старых браузерах файл
 * безусловно ничего не делает (app-smoke-тесты в Node проходят без DOM).
 */

(function () {
  'use strict';

  // ---------- 0. Нативное окружение (Capacitor APK) ----------
  // В WebView приложения PWA-обвязка не нужна и вредна: SW кэшировал бы
  // www-ассеты поверх обновлений APK, wake lock дублирует нативный
  // immersive, а кнопка установки не имеет смысла. Приоритет признаков —
  // как в гейте index.html: сначала Capacitor, затем localhost-страховка.
  try {
    var isNativeShell = !!(window.Capacitor
      && typeof window.Capacitor.isNativePlatform === 'function'
      && window.Capacitor.isNativePlatform());
    var host = (location && location.hostname) || '';
    if (isNativeShell || host === 'localhost' || host === '127.0.0.1') return;
  } catch (e) { /* не native — продолжаем как в браузере */ }

  // ---------- 1. Service Worker ----------
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => {
        // офлайн-режим и установка необязательны — молча игнорируем
      });
    });
  }

  // ---------- 2. Кнопка установки ----------
  const isTouch = window.matchMedia
    && window.matchMedia('(pointer: coarse)').matches;

  if (isTouch) {
    let deferredPrompt = null;
    const btn = document.getElementById('btn-install');

    const hideBtn = () => { if (btn) btn.classList.add('hidden'); };

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPrompt = e;
      if (btn) btn.classList.remove('hidden');
    });

    if (btn) {
      btn.addEventListener('click', async () => {
        if (!deferredPrompt) return;
        deferredPrompt.prompt();
        try { await deferredPrompt.userChoice; } catch { /* выбор не важен */ }
        deferredPrompt = null;
        hideBtn();
      });
    }

    window.addEventListener('appinstalled', hideBtn);

    // Установленное приложение: Chrome и сам не показывает промпт,
    // кнопку прячем, чтобы не путала.
    if (navigator.getInstalledRelatedApps) {
      navigator.getInstalledRelatedApps().then((apps) => {
        if (apps && apps.length) hideBtn();
      }).catch(() => {});
    }
  }

  // ---------- 3. Screen Wake Lock ----------
  let wakeLockSentinel = null;

  async function acquireWakeLock() {
    if (!('wakeLock' in navigator) || wakeLockSentinel) return;
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      wakeLockSentinel.addEventListener('release', () => { wakeLockSentinel = null; });
    } catch { /* отклонено системой — не критично */ }
  }

  // Держим экран включённым только в «приложенном» режиме: установленное
  // PWA или полноэкран — в обычной вкладке поведение браузера не меняем.
  function maybeAcquire() {
    const standalone = window.matchMedia
      && window.matchMedia('(display-mode: standalone)').matches;
    const fullscreen = !!document.fullscreenElement;
    if (standalone || fullscreen) acquireWakeLock();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') maybeAcquire();
  });
  document.addEventListener('fullscreenchange', maybeAcquire);
  window.addEventListener('load', maybeAcquire);
})();
