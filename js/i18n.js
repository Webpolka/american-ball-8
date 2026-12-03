/**
 * i18n.js — единый модуль локализации American 8-Ball.
 *
 * Расширяемая система: язык добавляется двумя шагами —
 *   1) файл locales/<code>.json (та же структура ключей, что у других);
 *   2) запись в реестр LANGUAGES ниже.
 * Ни ui.js, ни main.js, ни игровые модули при этом не меняются.
 *
 * API:
 *   t(key, params)        — перевод по вложенному ключу ('menu.practice'),
 *                           {name} подстановки, fallback на базовый язык;
 *   getLang() / setLang() — текущий язык / переключение (async загрузка);
 *   onChange(cb)          — подписка на смену языка (мгновенное обновление UI);
 *   applyDOM(root)        — перевод статических элементов по data-i18n*;
 *   init()                — определение языка (localStorage → браузер) + загрузка.
 *
 * В Node-тестах сетевой загрузки нет: справочные словари подставляются
 * напрямую через setDictionary(code, dict).
 */

// ── Реестр доступных языков (единственное место списка языков) ──────────
// code — код и имя localStorage; native — название на родном языке;
// path — путь к JSON от корня сайта; dir — направление текста (RTL — задел).
export const LANGUAGES = [
  { code: 'ru', native: 'Русский', name: 'RU', flag: '🇷🇺', path: 'locales/ru.json', dir: 'ltr' },
  { code: 'en', native: 'English', name: 'EN', flag: '🇬🇧', path: 'locales/en.json', dir: 'ltr' },
];

export const BASE_LANGUAGE = 'en';   // базовый язык fallback (полный словарь)
const STORAGE_KEY = 'american8.lang';

let currentLang = null;       // активный язык (код)
let dicts = new Map();        // code → словарь (кэш/подставленные)
let listeners = [];           // подписчики смены языка
const warned = new Set();     // ключи, о которых уже предупреждали

const isBrowser = () => typeof window !== 'undefined' && typeof document !== 'undefined';

function readStored() {
  try { return localStorage.getItem(STORAGE_KEY); } catch { return null; }
}

function persist(code) {
  try { localStorage.setItem(STORAGE_KEY, code); } catch { /* приватный режим */ }
}

/** Определить стартовый язык: ручной выбор → язык браузера → базовый. */
export function detectLanguage() {
  const codes = new Set(LANGUAGES.map((l) => l.code));
  const stored = readStored();
  if (stored && codes.has(stored)) return stored; // ручной выбор — приоритет
  try {
    const nav = (typeof navigator !== 'undefined' ? navigator.language : '') || '';
    if (/^ru\b|^-/i.test(nav) && codes.has('ru')) return 'ru';
  } catch { /* не браузерное окружение */ }
  return codes.has(BASE_LANGUAGE) ? BASE_LANGUAGE : LANGUAGES[0]?.code ?? 'en';
}

/** Загрузить словарь языка (fetch в браузере; кэш; test — setDictionary). */
export async function loadDictionary(code) {
  if (dicts.has(code)) return dicts.get(code);
  const meta = LANGUAGES.find((l) => l.code === code);
  if (!meta) return null;
  try {
    const res = await fetch(meta.path, { cache: 'force-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const dict = await res.json();
    dicts.set(code, dict);
    return dict;
  } catch (e) {
    console.warn(`[i18n] не удалось загрузить locales/${code}.json:`, e?.message ?? e);
    return null;
  }
}

/** Прямая подстановка словаря (тесты/оффлайн-сборки без fetch). */
export function setDictionary(code, dict) {
  dicts.set(code, dict);
}

/** Загрузка без сети недоступна — для тестов и оффлан-инициализации. */
export function hasDictionary(code) { return dicts.has(code); }

/**
 * Перевод по ключу ('hud.strokes', { n: 3 }).
 * Fallback: активный язык → базовый язык → сам ключ (+dev-предупреждение).
 */
export function t(key, params = null) {
  const val = lookup(currentLang, key) ?? lookup(BASE_LANGUAGE, key);
  if (val == null) {
    if (!warned.has(key)) {
      warned.add(key);
      console.warn(`[i18n] нет перевода для «${key}» (lang=${currentLang})`);
    }
    return key;
  }
  if (params) {
    return val.replace(/\{(\w+)\}/g, (m, name) =>
      params[name] !== undefined ? String(params[name]) : m);
  }
  return val;
}

function lookup(lang, key) {
  if (!lang) return null;
  const dict = dicts.get(lang);
  if (!dict) return null;
  let node = dict;
  for (const part of key.split('.')) {
    if (node == null || typeof node !== 'object' || !(part in node)) return null;
    node = node[part];
  }
  return typeof node === 'string' ? node : null;
}

/** Активный язык (null до init/setLang). */
export function getLang() { return currentLang; }

/** Направление текста активного языка (LTR/RTL). */
export function getDir() {
  return LANGUAGES.find((l) => l.code === currentLang)?.dir ?? 'ltr';
}

/**
 * Переключить язык. Если словарь уже в кэше — применяется синхронно;
 * подписчики получают уведомление в любом случае.
 */
export async function setLang(code) {
  const meta = LANGUAGES.find((l) => l.code === code);
  if (!meta) return currentLang;
  if (!dicts.has(code)) {
    const dict = await loadDictionary(code);
    if (!dict) {
      // безопасный fallback: недоступный словарь → базовый язык
      console.warn(`[i18n] fallback на «${BASE_LANGUAGE}»`);
      return currentLang;
    }
  }
  if (currentLang !== code) {
    currentLang = code;
    persist(code);
    if (isBrowser()) {
      try { document.documentElement.lang = code; } catch { /* тесты */ }
    }
    for (const cb of listeners) {
      try { cb(code); } catch (e) { console.warn('[i18n] listener error:', e); }
    }
  }
  return currentLang;
}

/** Синхронное применение уже загруженного языка (тесты, первый рендер). */
export function setLangSync(code) {
  if (dicts.has(code)) {
    currentLang = code;
    persist(code);
  }
  return currentLang;
}

/** Подписка на смену языка; возвращает функцию отписки. */
export function onChange(cb) {
  listeners.push(cb);
  return () => { listeners = listeners.filter((c) => c !== cb); };
}

/**
 * Перевести статические элементы DOM:
 *   data-i18n            → textContent
 *   data-i18n-html       → innerHTML (строки с <b>/<br>)
 *   data-i18n-title      → атрибут title
 *   data-i18n-placeholder→ атрибут placeholder
 *   data-i18n-aria-label → атрибут aria-label
 */
export function applyDOM(root = null) {
  if (!isBrowser()) return;
  const doc = root ?? document;
  const walk = (attr, fn) => {
    for (const el of doc.querySelectorAll(`[${attr}]`)) fn(el, el.getAttribute(attr));
  };
  walk('data-i18n', (el, k) => { el.textContent = t(k); });
  walk('data-i18n-html', (el, k) => { el.innerHTML = t(k); });
  walk('data-i18n-title', (el, k) => { el.title = t(k); });
  walk('data-i18n-placeholder', (el, k) => { el.placeholder = t(k); });
  walk('data-i18n-aria-label', (el, k) => { el.setAttribute('aria-label', t(k)); });
}

/**
 * Инициализация: определить язык и загрузить его словарь.
 * Возвращает применённый код языка.
 */
export async function init() {
  const code = detectLanguage();
  await setLang(code);
  return currentLang;
}

export default {
  LANGUAGES, BASE_LANGUAGE, t, getLang, getDir, setLang, setLangSync,
  setDictionary, hasDictionary, detectLanguage, loadDictionary, onChange, applyDOM, init,
};
