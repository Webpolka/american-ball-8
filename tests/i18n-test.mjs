import './helpers/i18n.mjs'; // словари локализации для Node (ru активен по умолчанию)
import { readFileSync } from 'node:fs';
import {
  LANGUAGES, BASE_LANGUAGE, t, getLang, setLang, setLangSync, setDictionary,
  detectLanguage, onChange, applyDOM,
} from '../js/i18n.js';
import { PracticeGame } from '../js/practice.js';

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}`); failures++; }
}

/** Плоский список ключей вложенного словаря ('menu.practice'). */
function flatKeys(obj, prefix = '') {
  const out = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object') out.push(...flatKeys(v, key));
    else out.push(key);
  }
  return out;
}

// ── 1. Паритет ключей ru/en: никаких пропавших и лишних ──────────────────
{
  const ru = JSON.parse(readJson('ru'));
  const en = JSON.parse(readJson('en'));
  const ruKeys = new Set(flatKeys(ru));
  const enKeys = new Set(flatKeys(en));
  const missingInEn = [...ruKeys].filter((k) => !enKeys.has(k));
  const extraInEn = [...enKeys].filter((k) => !ruKeys.has(k));
  check('1.1 все ключи ru есть в en', missingInEn.length === 0);
  check('1.2 в en нет лишних ключей', extraInEn.length === 0);
  check('1.3 все значения — непустые строки',
    [...ruKeys, ...enKeys].every((k) => typeof t(k) === 'string'));
}

function readJson(code) {
  return readFileSync(new URL(`../locales/${code}.json`, import.meta.url), 'utf8');
}

// ── 2. Вложенные ключи, подстановки, fallback, предупреждение ────────────
{
  setLangSync('ru');
  check('2.1 вложенный ключ', t('menu.practice') === 'ПРАКТИКА');
  check('2.2 подстановка {n}', t('hud.strokes', { n: 7 }) === 'Удары: 7');
  check('2.3 подстановка {name}',
    t('connection.peerLeft', { name: 'PLAYER 1' }) === 'PLAYER 1 ПОКИНУЛ КОМНАТУ');
  // отсутствующий ключ в активном языке → fallback на базовый (en)
  const ruDict = JSON.parse(readJson('ru'));
  const ruMissing = structuredClone(ruDict);
  delete ruMissing.hud.strokes;
  setDictionary('ru', ruMissing);
  setLangSync('ru');
  check('2.4 fallback на базовый язык', t('hud.strokes', { n: 3 }) === 'Shots: 3');
  setDictionary('ru', ruDict); // восстановить
  setLangSync('ru');
  // отсутствующий везде → сам ключ + одно предупреждение в консоли
  let warned = 0;
  const origWarn = console.warn;
  console.warn = () => { warned++; };
  const val = t('totally.absent.key');
  console.warn = origWarn;
  check('2.5 отсутствующий ключ → сам ключ', val === 'totally.absent.key');
  check('2.6 предупреждение в консоли (один раз)', warned === 1);
}

// ── 3. Определение языка: localStorage → браузер → базовый ───────────────
{
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const setNav = (l) => Object.defineProperty(globalThis, 'navigator', {
    value: { language: l }, configurable: true, writable: true,
  });
  const nav = setNav;
  nav('ru-RU');
  check('3.1 браузер ru-RU → ru', detectLanguage() === 'ru');
  nav('en-US');
  check('3.2 браузер en-US → en', detectLanguage() === 'en');
  nav('de-DE');
  check('3.3 неподдерживаемый язык браузера → базовый', detectLanguage() === BASE_LANGUAGE);
  store.set('american8.lang', 'ru');
  nav('en-US');
  check('3.4 ручной выбор приоритетнее браузера', detectLanguage() === 'ru');
  store.set('american8.lang', 'de'); // недоступный язык — игнорируется
  nav('en-US');
  check('3.5 недоступный сохранённый язык игнорируется', detectLanguage() === 'en');
  nav('ru-RU');
  delete globalThis.navigator;
  delete globalThis.localStorage;
}

// ── 4. Переключение языка: persist, слушатели, откаты ────────────────────
{
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  setLangSync('ru');
  const events = [];
  const off = onChange((code) => events.push(code));
  await setLang('en');
  check('4.1 setLang переключает язык', getLang() === 'en');
  check('4.2 выбор сохранён в localStorage', store.get('american8.lang') === 'en');
  check('4.3 слушатель onChange уведомлён', events.includes('en'));
  check('4.4 строка мгновенно на новом языке', t('menu.practice') === 'PRACTICE');
  off();
  await setLang('de'); // недоступный язык — не применяется
  check('4.5 недоступный язык не применяется (fallback)', getLang() === 'en');
  await setLang('ru');
  check('4.6 обратное переключение работает', getLang() === 'ru');
  check('4.7 реестр содержит ru и en с путями и dir',
    LANGUAGES.length >= 2
    && LANGUAGES.every((l) => l.code && l.native && l.name && l.path && l.dir));
  delete globalThis.localStorage;
}

// ── 5. applyDOM: статические data-i18n элементы без перезагрузки ─────────
{
  // браузерный контекст для applyDOM (в Node его нет)
  const translated = {};
  const els = {
    '[data-i18n]': [{
      getAttribute: () => 'pause.title',
      set textContent(v) { translated.title = v; },
      get textContent() { return translated.title; },
    }],
    '[data-i18n-placeholder]': [{
      getAttribute: () => 'multiplayer.searchPlaceholder',
      set placeholder(v) { translated.placeholder = v; },
    }],
  };
  globalThis.window = {};
  globalThis.document = {
    querySelectorAll: (sel) => els[sel] ?? [],
  };
  setLangSync('ru');
  applyDOM();
  check('5.1 applyDOM переводит textContent (ru)',
    translated.title === 'ПАУЗА');
  check('5.2 applyDOM переводит placeholder (ru)',
    translated.placeholder === 'Поиск по коду…');
  setLangSync('en');
  applyDOM();
  check('5.3 после смены языка элементы обновились без перезагрузки',
    translated.title === 'PAUSED'
    && translated.placeholder === 'Search by code…');
  delete globalThis.document;
  delete globalThis.window;
  setLangSync('ru');
}

// ── 6. Смена языка не меняет состояние игры ──────────────────────────────
{
  const g = new PracticeGame();
  g.startMatch(42);
  g.aim.angle = 0.3;
  const before = {
    world: g.world,
    match: g.match,
    strokes: g.strokes,
    angle: g.aim.angle,
    status: g.statusText(),
  };
  setLangSync('en');
  const after = {
    world: g.world,
    match: g.match,
    strokes: g.strokes,
    angle: g.aim.angle,
    status: g.statusText(),
  };
  check('6.1 мир/матч/счётчик — те же объекты и значения',
    before.world === after.world && before.match === after.match
    && before.strokes === after.strokes && before.angle === after.angle);
  check('6.2 статус HUD переведён динамически',
    before.status === 'Свободная игра' && after.status === 'Free play');
  setLangSync('ru');
}

// ── 7. Имя игрока для мультиплеера следует текущему языку ────────────────
{
  const { OnlineGame } = await import('../js/net/online.js');
  const g = new OnlineGame({ url: null });
  setLangSync('ru');
  check('7.1 HELLO-имя на русском', g._helloName() === 'Игрок');
  setLangSync('en');
  check('7.2 HELLO-имя на английском (без перезагрузки)', g._helloName() === 'Player');
  setLangSync('ru');
  const g2 = new OnlineGame({ url: null, playerName: 'Вася' });
  check('7.3 явно заданное имя не локализуется', g2._helloName() === 'Вася');
}

if (failures) {
  console.error(`\nТесты локализации провалены: ${failures}.`);
  process.exit(1);
}
console.log('\nВсе проверки i18n пройдены.');
