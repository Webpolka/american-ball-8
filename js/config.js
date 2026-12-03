/**
 * js/config.js — конфиг клиента, перегенерируется billiard-deploy.sh при
 * деплое и scripts/build-android.sh при сборке APK (.env -> WSS_URL,
 * production: wss://blogeru.de5.net/ws). В репозитории — DEV-значение:
 * локальный сервер (node server/main.js, порт 8081, путь /ws).
 *
 * Порядок определения адреса сервера (см. js/main.js):
 *   1) query-параметр ?server=wss://... (переопределяет всё — удобно в dev)
 *   2) window.APP_CONFIG.serverUrl (этот файл; в проде зашивается при деплое)
 *   3) null — онлайн недоступен, показываем подсказку
 */
window.APP_CONFIG = {
  serverUrl: 'ws://localhost:8081/ws',
};
