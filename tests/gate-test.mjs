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
 *   G7  UA недоступен         -> install.html (fail-closed для телефона)
 *   G8  localhost (APK без bridge) -> игра (страховка тайминга bridge)
 *   G9  WebView UA ("; wv)") без Capacitor -> install.html (WebView — тоже
 *       телефон; установленный APK защищён G4/G8 ДО предиката)
 *   G10 узкое desktop-окно (<900, не-coarse указатель) -> игра, флаг narrowActive
 *   G11 узкое окно с coarse pointer (планшет в портрете) -> игра, без заглушки
 *   G12 телефон в узком окне  -> install.html (UA сильнее ширины)
 *   G13 ошибка детекции с desktop UA -> игра (fail-closed только для Android)
 *
 * Плюс статические проверки sw.js / install.html:
 *   S1  VERSION >= v2 (чистка кэшей старого SW)
 *   S2  install.html в прекеше
 *   S3  /download/ мимо SW
 *   S4  офлайн-фолбэк навигации по каноническому предикату (Android + Mobile
 *       -> install.html; WebView не исключается)
 *   S5  install.html не содержит гейта (нет редирект-петли)
 *   S6  install.html: версия/ссылка только из latest.json
 *   S7  install.html: native Capacitor -> возврат в игру
 *   S8  js/pwa.js в прекеше (PWA-обвязка нужна браузеру, офлайн тоже)
 *   S9  гейт: страховка localhost (APK без bridge)
 *
 * Блок C — согласованность канонического предиката ANDROID_PHONE(ua) =
 * Android И Mobile И НЕ "; wv)" в трёх слоях: гейт index.html, фолбэк sw.js,
 * nginx-шаблон billiard-deploy.sh. Одна и та же матрица UA обязана давать
 * одинаковый вердикт во всех трёх.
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
const deploySh = readFileSync(join(root, 'billiard-deploy.sh'), 'utf8');

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` (${extra})` : ''}`);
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
 * @param {object} opts { ua, capacitor, url, hostname, innerWidth, fine, hover }
 * @returns {{ verdict: 'game'|'install', narrow: boolean }}
 */
function runGate(opts = {}) {
  const {
    ua = '',
    capacitor = false,
    url = 'https://example.test/index.html',
    hostname = 'example.test',
    innerWidth = 1400,
    coarse = false,
  } = opts;
  const result = { verdict: 'game', narrow: false };
  const windowObj = {
    innerWidth,
    // гейту важен только (pointer: coarse); прочие pointer/hover-медиа
    // могут быть false (headless, WebDriver) — гейт их не требует
    matchMedia: (q) => ({
      matches: q === '(pointer: coarse)' ? coarse : false,
    }),
    // document нет — как в окружении без DOM; классы вешаются через optional chaining
  };
  if (capacitor) windowObj.Capacitor = { isNativePlatform: () => true };
  const sandbox = {
    navigator: { userAgent: ua },
    location: {
      hostname,
      search: url.includes('?') ? url.slice(url.indexOf('?')) : '',
      // replace() = гейт сработал; фиксируем и НЕ выполняем переход
      replace: (to) => { result.verdict = to.includes('install.html') ? 'install' : 'game'; },
    },
    // native-bridge Capacitor инжектится только в WebView приложения
    Capacitor: capacitor
      ? { isNativePlatform: () => true }
      : undefined,
  };
  const fn = new Function('window', 'navigator', 'location', gateSrc);
  fn(windowObj, sandbox.navigator, sandbox.location);
  result.narrow = windowObj.__american8NarrowActive === true;
  return result;
}

const UAS = {
  desktopChrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  androidPhone: 'Mozilla/5.0 (Linux; Android 14; RMX3782) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  androidTablet: 'Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  // WebView установленного приложения: Android + Mobile + "; wv)"
  capacitorWebview: 'Mozilla/5.0 (Linux; Android 14; RMX3782 Build/UP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36',
  // in-app WebView (соцсети и т.п.): тот же признак "; wv)"
  inAppWebview: 'Mozilla/5.0 (Linux; Android 13; SM-A536B Build/TP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.0.0 Mobile Safari/537.36',
  samsungPhone: 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/24.0 Chrome/117.0.0.0 Mobile Safari/537.36',
  firefoxPhone: 'Mozilla/5.0 (Android 14; Mobile; rv:123.0) Gecko/123.0 Firefox/123.0',
  iosSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Mobile/15E148 Safari/604.1',
  desktopFirefox: 'Mozilla/5.0 (X11; Linux x86_64; rv:123.0) Gecko/20100101 Firefox/123.0',
};

console.log('G. Gate в index.html');
check('G1 desktop Chrome -> игра',
  runGate({ ua: UAS.desktopChrome }).verdict === 'game');
check('G2 Android phone -> install.html',
  runGate({ ua: UAS.androidPhone }).verdict === 'install');
check('G3 Android tablet (без Mobile) -> игра',
  runGate({ ua: UAS.androidTablet }).verdict === 'game');
check('G4 Capacitor native (UA телефона!) -> игра, native раньше UA',
  runGate({ ua: UAS.capacitorWebview, capacitor: true }).verdict === 'game');
check('G5 прямой /index.html на телефоне -> install.html',
  runGate({ ua: UAS.androidPhone, url: 'https://example.test/index.html?x=1' }).verdict === 'install');
check('G6 ?install-preview=1 форсирует install page (только ВКЛЮЧЕНИЕ)',
  runGate({ ua: UAS.desktopChrome, url: 'https://example.test/?install-preview=1' }).verdict === 'install'
  && runGate({ ua: UAS.androidPhone, url: 'https://example.test/?install-preview=0' }).verdict === 'install');
check('G7 UA недоступен -> install.html (fail-closed для телефона)',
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
check('G8 localhost + UA телефона, без Capacitor -> игра (страховка bridge)',
  runGate({ ua: UAS.capacitorWebview, hostname: 'localhost' }).verdict === 'game'
  && runGate({ ua: UAS.androidPhone, hostname: '127.0.0.1' }).verdict === 'game');
check('G9 WebView UA ("; wv)") без Capacitor -> install.html (WebView — тоже телефон)',
  runGate({ ua: UAS.inAppWebview }).verdict === 'install'
  && runGate({ ua: UAS.capacitorWebview }).verdict === 'install');
check('G10 узкое desktop-окно (<900, не-coarse) -> игра, но narrowActive',
  (() => {
    const r = runGate({ ua: UAS.desktopChrome, innerWidth: 800, coarse: false });
    return r.verdict === 'game' && r.narrow;
  })());
check('G10b узкое окно, pointer/hover неизвестны (headless-подобное) -> narrowActive',
  (() => {
    // Firefox headless: innerWidth=300, все pointer/hover-медиа false
    const r = runGate({ ua: UAS.desktopChrome, innerWidth: 300, coarse: false });
    return r.verdict === 'game' && r.narrow;
  })());
check('G11 узкое окно с coarse pointer (планшет/портрет) -> игра без заглушки',
  (() => {
    const r = runGate({ ua: UAS.androidTablet, innerWidth: 800, coarse: true });
    return r.verdict === 'game' && !r.narrow;
  })());
check('G12 телефон в узком окне -> install.html (UA сильнее ширины)',
  runGate({ ua: UAS.androidPhone, innerWidth: 800 }).verdict === 'install');
check('G13 ошибка детекции с desktop UA -> игра (fail-closed только для Android)',
  (() => {
    // location.search кидает исключение, но UA читается: desktop играет
    const fn = new Function('window', 'navigator', 'location', gateSrc);
    let result = 'game';
    const location = {
      get search() { throw new Error('boom'); },
      replace: (to) => { result = to.includes('install.html') ? 'install' : 'game'; },
    };
    try { fn({}, { userAgent: UAS.desktopChrome }, location); } catch { /* не ронять */ }
    return result === 'game';
  })());

console.log('S. Service worker / install.html (статика)');
const version = swJs.match(/const VERSION = 'v(\d+)'/);
check('S1 VERSION >= v2 (старые кэши чистятся в activate)',
  !!version && Number(version[1]) >= 2);
check('S2 install.html в прекеше CORE_ASSETS',
  /CORE_ASSETS\s*=\s*\[[\s\S]*?'\.\/install.html'/.test(swJs));
check('S3 /download/ полностью мимо SW (без кэша)',
  /url\.pathname\.startsWith\('\/download\/'\)\s*\)\s*return/.test(swJs));
check('S4 фолбэк навигации по каноническому предикату (Android + Mobile)',
  /navigationFallbackUrl/.test(swJs)
  && swJs.includes('/Android/i.test(ua) && /Mobile/i.test(ua)')
  && swJs.includes("'./install.html'")
  && swJs.includes("'./index.html'"));
check('S5 install.html не содержит гейта (нет редирект-петли)',
  !/Android App Delivery gate/.test(installHtml));
check('S6 install.html: версия/ссылка только из latest.json (нет захардкоженной версии)',
  /js\/install-page\.js/.test(installHtml)
  && /download\/latest\.json/.test(installPageJs)
  && !/American-Ball-8-v\d/.test(installHtml + installPageJs));
check('S7 install.html: native Capacitor -> возврат в игру',
  /isNativePlatform/.test(installHtml) && /replace\('index\.html'\)/.test(installHtml));
check('S8 js/pwa.js в прекеше CORE_ASSETS',
  /CORE_ASSETS\s*=\s*\[[\s\S]*?'\.\/js\/pwa\.js'/.test(swJs));
check('S9 гейт: страховка localhost для APK (Capacitor-приоритет сохранён)',
  /hostname/.test(gateSrc)
  && /'localhost'/.test(gateSrc) && /'127\.0\.0\.1'/.test(gateSrc)
  && gateSrc.indexOf('isNativePlatform') < gateSrc.indexOf("'localhost'"));

console.log('C. Консистентность канонического предиката (гейт / sw.js / nginx)');

/** Канонический предикат — эталон, с которым сверяем все три слоя. */
const canonicalPhone = (ua) =>
  /Android/i.test(ua) && /Mobile/i.test(ua);

/** Слой 1: гейт (исполняем реальный код из index.html). */
const gatePhone = (ua) => runGate({ ua, innerWidth: 1400 }).verdict === 'install';

/** Слой 2: фолбэк sw.js (извлекаем реальную функцию и исполняем). */
const swFallback = (() => {
  const m = swJs.match(/function navigationFallbackUrl\(request\) \{[\s\S]*?\n\}/);
  if (!m) return null;
  try { return new Function(`${m[0]}; return navigationFallbackUrl;`)(); }
  catch { return null; }
})();
const swPhone = (ua) => {
  if (!swFallback) return null;
  const dest = swFallback({ headers: { get: () => ua } });
  return dest.includes('install.html');
};

/** Слой 3: nginx-шаблон из billiard-deploy.sh (парсим map-ы).
 *  Шаблон лежит в heredoc с экранированием: \$ -> $ в живом конфиге.
 *  Снимаем экранирование и разбираем эффективные map-ы. */
const nginx = (() => {
  const conf = deploySh.replace(/\\\\/g, '\\').replace(/\\\$/g, '$');
  const uaAndroid = /map\s+\$http_user_agent\s+\$ua_android\s*\{[^}]*\}/.exec(conf)?.[0];
  const uaMobile = /map\s+\$http_user_agent\s+\$ua_mobile\s*\{[^}]*\}/.exec(conf)?.[0];
  const phoneMap = /map\s+"\$ua_android:\$ua_mobile"\s+\$android_phone\s*\{[^}]*\}/.exec(conf)?.[0];
  if (!uaAndroid || !uaMobile || !phoneMap) return null;
  // nginx-регэкспы (~*Android, ~*Mobile) валидны и как JS-регэкспы
  const androidRe = /~\*(\S+)/.exec(uaAndroid)?.[1];            // "Android"
  const mobileRe = /~\*(\S+)/.exec(uaMobile)?.[1];              // "Mobile"
  const combination = /"(\d:\d)"\s+1/.exec(phoneMap)?.[1];      // "1:1"
  if (!androidRe || !mobileRe || !combination) return null;
  return (ua) => {
    const android = new RegExp(androidRe, 'i').test(ua);
    const mobile = new RegExp(mobileRe, 'i').test(ua);
    // $android_phone = "1:1" -> оба флага = 1 (WebView не исключается)
    return android && mobile && combination === '1:1';
  };
})();

check('C0 три реализации предиката извлечены из исходников',
  !!swFallback && !!nginx);
check('C1 nginx-шаблон: android_phone = Android И Mobile ("1:1")',
  /map\s+"\$ua_android:\$ua_mobile"\s+\$android_phone\s*\{[^}]*"1:1"\s+1/
    .test(deploySh.replace(/\\\\/g, '\\').replace(/\\\$/g, '$')));

const MATRIX = [
  ['desktop Chrome', UAS.desktopChrome, false],
  ['desktop Firefox', UAS.desktopFirefox, false],
  ['Android phone Chrome', UAS.androidPhone, true],
  ['Android phone Samsung Internet', UAS.samsungPhone, true],
  ['Android phone Firefox', UAS.firefoxPhone, true],
  ['Android tablet Chrome', UAS.androidTablet, false],
  // UA WebView классифицируется как телефон; реальный APK к предикату не
  // доходит — его перехватывают проверки Capacitor/localhost (G4, G8)
  ['Android WebView (wv)', UAS.capacitorWebview, true],
  ['in-app WebView (wv)', UAS.inAppWebview, true],
  ['iOS Safari (iPhone)', UAS.iosSafari, false],
];

let matrixOk = true;
const matrixLog = [];
for (const [name, ua, expected] of MATRIX) {
  const want = canonicalPhone(ua);
  if (want !== expected) { matrixOk = false; matrixLog.push(`${name}: эталон ${want}, ожидалось ${expected}`); }
  if (gatePhone(ua) !== want) { matrixOk = false; matrixLog.push(`${name}: гейт != эталон`); }
  if (swPhone(ua) !== want) { matrixOk = false; matrixLog.push(`${name}: sw.js != эталон`); }
  if (nginx && nginx(ua) !== want) { matrixOk = false; matrixLog.push(`${name}: nginx != эталон`); }
}
check('C2 матрица UA (9 профилей) — гейт, sw.js и nginx согласованы с эталоном',
  matrixOk, matrixLog.join('; '));

if (failures) {
  console.error(`\nТесты Android App Delivery gate провалены: ${failures}.`);
  process.exit(1);
}
console.log('\nВсе проверки Android App Delivery gate пройдены.');
