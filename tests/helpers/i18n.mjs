/**
 * helpers/i18n.mjs — загрузка словарей локализации для Node-тестов.
 *
 * В браузере js/i18n.js тянет locales/*.json через fetch; в Node словари
 * подставляются напрямую через setDictionary. Импорт модуля — side effect:
 * загружаются ru и en, активным становится ru (как в игре по умолчанию
 * для русскоязычного браузера). Все тесты, проверяющие UI-строки, должны
 * импортировать этот хелпер ДО обращения к DOM/рендеру.
 */

import { readFileSync } from 'node:fs';
import { setDictionary, setLangSync } from '../../js/i18n.js';

for (const code of ['ru', 'en']) {
  const url = new URL(`../../locales/${code}.json`, import.meta.url);
  setDictionary(code, JSON.parse(readFileSync(url, 'utf8')));
}
setLangSync('ru');
