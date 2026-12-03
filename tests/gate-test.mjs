/**
 * tests/gate-test.mjs — тесты Android App Delivery gate.
 *
 * Гейт — inline-скрипт в <head> index.html: решает, показать браузерную игру
 * или отправить на install.html. Здесь скрипт ИЗВЛЕКАЕТСЯ из index.html и
 * ИСПОЛНЯЕТСЯ с подставленными navigator/location/window — так проверяется
 * ровно тот код, который отдаётся браузеру.
 *
 * Сценарии:
 *   G1  desktop UA            -> игра (без редиректа)
 *   G2  Android phone UA      -> install.html
 *   G3  Android tablet UA     -> игра
 *   G4  Capacitor native      -> игра (native проверяется раньше UA)
 *   G5  прямой /index.html на телефоне -> install.html (гейт не зависит от URL)
 *   G6  ?install-preview=1    -> install.html (форс только ВКЛЮЧАЕТ гейт)
 *   G7  ошибка детекции       -> install.html (безопасная сторона)
 *
 * Плюс статические проверки sw.js:
 *   S1  VERSION >= v2 (чистка кэшей старого SW)
 *   S2  install.html в прекеше
 *   S3  /download/ мимо SW
 *   S4  офлайн-фолбэк навигации по UA (Android phone -> install.html)
 *
 * ВАЖНО: это тесты логики/статики. Поведение реального Chrome на телефоне/
 * планшете, установленного приложения и живого обновления SW проверяется
 * только на реальных устройствах (см. отчёт этапа).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const indexHtml = readFileSync(join(root, 'index.html'), 'utf8');
const swJs = readFileSync(join(root, 'sw.js'), 'utf8');
const installHtml = readFileSync(join(root, 'install.html'), 'utf8');
const installPageJs = readFileSync(join(root, 'js/install-page.js'), 'utf8');

let failures = 0;
function check(name, cond) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}`);
  if (!cond) failures++;
}

/** Извлечь inline-гейт из index.html (первый <script> в <head>). */
const gateSrc = (() => {
  const m = indexHtml.match(/<script>\s*(\/\*[\s\S]*?Android App Delivery gate[\s\S]*?)<\/script>/);
  return m ? m[1] : null;
})();

if (!gateSrc) {
  console.error('FAIL: gate-скрипт не найден в index.html');
  process.exit(1);
}

/**
 * Исполнить гейт в песочнице.
 * @param {object} opts { ua, capacitor, url }
 * @returns {string} 'game' | 'install'
 */
function runGate({ ua = '', capacitor = false, url = 'https://example.test/index.html' }) {
  let result = 'game';
  const sandbox = {
    navigator: { userAgent: ua },
    location: {
      search: url.includes('?') ? url.slice(url.indexOf('?')) : '',
      // replace() = гейт сработал; фиксируем и НЕ выполняем переход
      replace: (to) => { result = to.includes('install.html') ? 'install' : 'game'; },
    },
    // native-bridge Capacitor инжектится только в WebView приложения
    Capacitor: capacitor
      ? { isNativePlatform: () => true }
      : undefined,
  };
  const fn = new Function('window', 'navigator', 'location', gateSrc);
  fn(sandbox, sandbox.navigator, sandbox.location);
  return result;
}

const UAS = {
  desktopChrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  androidPhone: 'Mozilla/5.0 (Linux; Android 14; RMX3782) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  androidTablet: 'Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  // WebView установленного приложения: Android + wv, без Mobile у части устройств
  capacitorWebview: 'Mozilla/5.0 (Linux; Android 14; RMX3782 Build/UP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36',
};

console.log('G. Gate в index.html');
check('G1 desktop Chrome -> игра',
  runGate({ ua: UAS.desktopChrome }) === 'game');
check('G2 Android phone -> install.html',
  runGate({ ua: UAS.androidPhone }) === 'install');
check('G3 Android tablet (без Mobile) -> игра',
  runGate({ ua: UAS.androidTablet }) === 'game');
check('G4 Capacitor native (UA телефона!) -> игра, native раньше UA',
  runGate({ ua: UAS.capacitorWebview, capacitor: true }) === 'game');
check('G5 прямой /index.html на телефоне -> install.html',
  runGate({ ua: UAS.androidPhone, url: 'https://example.test/index.html?x=1' }) === 'install');
check('G6 ?install-preview=1 форсирует install page (только ВКЛЮЧЕНИЕ)',
  runGate({ ua: UAS.desktopChrome, url: 'https://example.test/?install-preview=1' }) === 'install'
  && runGate({ ua: UAS.androidPhone, url: 'https://example.test/?install-preview=0' }) === 'install');
check('G7 ошибка детекции -> install.html (безопасная сторона)',
  (() => {
    // navigator.userAgent кидает исключение -> catch -> install
    const sandbox = {
      navigator: { get userAgent() { throw new Error('boom'); } },
      location: { search: '', replace: () => {} },
    };
    const fn = new Function('window', 'navigator', 'location', gateSrc);
    let result = 'game';
    sandbox.location.replace = (to) => { result = to.includes('install.html') ? 'install' : 'game'; };
    try { fn(sandbox, sandbox.navigator, sandbox.location); } catch { /* сам гейт не должен ронять страницу */ }
    return result === 'install';
  })());

console.log('S. Service worker (статика)');
const version = swJs.match(/const VERSION = 'v(\d+)'/);
check('S1 VERSION >= v2 (старые кэши чистятся в activate)',
  !!version && Number(version[1]) >= 2);
check('S2 install.html в прекеше CORE_ASSETS',
  /CORE_ASSETS\s*=\s*\[[\s\S]*?'\.\/install.html'/.test(swJs));
check('S3 /download/ полностью мимо SW (без кэша)',
  /url\.pathname\.startsWith\('\/download\/'\)\s*\)\s*return/.test(swJs));
check('S4 офлайн-фолбэк навигации по UA: Android phone -> install.html',
  /navigationFallbackUrl/.test(swJs)
  && /\/Mobile\/i\.test\(ua\)\s*\)\s*\?\s*'\.\/install\.html'\s*:\s*'\.\/index\.html'/.test(swJs));
check('S5 install.html не содержит гейта (нет редирект-петли)',
  !/Android App Delivery gate/.test(installHtml));
check('S6 install.html: версия/ссылка только из latest.json (нет захардкоженной версии)',
  /js\/install-page\.js/.test(installHtml)
  && /download\/latest\.json/.test(installPageJs)
  && !/American-Ball-8-v\d/.test(installHtml + installPageJs));
check('S7 install.html: native Capacitor -> возврат в игру',
  /isNativePlatform/.test(installHtml) && /replace\('index\.html'\)/.test(installHtml));

if (failures) {
  console.error(`\nТесты Android App Delivery gate провалены: ${failures}.`);
  process.exit(1);
}
console.log('\nВсе проверки Android App Delivery gate пройдены.');
