/**
 * js/config.js — конфиг клиента, перегенерируется billiard-deploy.sh при
 * деплое (.env -> WSS_URL). В репозитории — dev-значение (null: онлайн-режим
 * требует ?server=... в адресе или запуска рядом с сервером).
 *
 * Порядок определения адреса сервера (см. js/main.js):
 *   1) query-параметр ?server=wss://...
 *   2) window.APP_CONFIG.serverUrl (этот файл, зашивается при деплое)
 *   3) null — онлайн недоступен, показываем подсказку
 */
window.APP_CONFIG = {
  serverUrl: null,
};
