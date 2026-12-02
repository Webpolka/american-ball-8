import type { CapacitorConfig } from '@capacitor/cli';

/**
 * capacitor.config.ts — конфигурация Android-оболочки American 8-Ball.
 *
 * webDir: 'www' — staging-каталог, который собирает scripts/build-android.sh
 * из клиентской статики репозитория + сгенерированный js/config.js (продовый
 * WSS_URL). Игровой код (js/, css/, index.html) НЕ меняется: браузерная
 * версия и PWA продолжают работать как раньше.
 */
const config: CapacitorConfig = {
  appId: 'net.webpolka.americanball8',
  appName: 'American 8-Ball',
  webDir: 'www',
  android: {
    // WebView не должен заменяться системным обновлением webview-провайдера
    // с другим поведением fullscreen — фиксируем поведение через allowMixedContent off.
    allowMixedContent: false,
  },
  server: {
    // Для прототипа продовый WSS зашивается в js/config.js при сборке (см.
    // scripts/build-android.sh). androidScheme https — WebView работает в
    // безопасном контексте (нужно для WebAudio/модулей), wss к прод-серверу
    // проходит без исключений в сетевой политике.
    androidScheme: 'https',
  },
};

export default config;
