# American Ball 8 — архитектура, разработка, сборка и публикация

Актуально на релиз 3.0.0. Эксплуатационная шпаргалка сервера — в `HELP.md`,
чек-лист прод-деплоя — в `PROD-DEPLOY-CHECKLIST.md`.

## 1. Структура проекта

```
index.html            — игра (gate, экраны, HUD, джойстики)
install.html          — установочная страница APK (Android-смартфоны в браузере)
manifest.webmanifest  — PWA-манифест
sw.js                 — Service Worker (прекеш + офлайн)
css/style.css         — все стили (вкл. capacitor-native и mobile)
js/                   — клиент (ES-модули, без сборщика)
  main.js             — точка входа: цикл, resize, связывание модулей
  renderer.js         — Canvas-рендер (стол, шары-спрайты, эффекты), ballStyle8
  input.js            — мышь/клавиатура + виртуальные джойстики (тач)
  physics.js          — физика шаров (фиксированный шаг)
  aim.js              — линия прицеливания и предсказание
  eightball/          — правила 8-Ball: game.js (сессия), rules.js, table.js
  vs/computer.js      — режим против бота
  practice*.js        — свободная практика и Rules Practice
  net/                — client.js (WS-клиент), protocol.js, online.js
  bot/banks.js, bot.js— ИИ бота
  audio.js            — WebAudio-синтез + фоновая музыка (assets/ogg)
  i18n.js, locales/   — локализация ru/en (JSON-словари)
  storage.js          — localStorage: настройки + имя игрока
  ui.js               — экраны, HUD, плашки, лобби, настройки
  pwa.js, install-page.js, config.js, states.js, fancy-select.js
server/               — авторитетный WS-сервер (Node, без зависимостей)
  main.js (HTTP+WS), ws.js (RFC6455), rooms.js (комнаты, матчи, таймеры), session.js
tests/                — Node-тесты (tests/*.mjs, `npm test`)
scripts/build-android.sh — staging www/ + cap sync + Gradle (debug|release)
billiard-deploy.sh    — деплой веба и публикация APK на прод
android/              — Capacitor-проект (нативные правки в git)
assets/               — иконки, курсоры, логотип, музыка
www/                  — генерируемый staging (в .gitignore)
```

## 2. Клиент

- **Цикл:** rAF (видимая вкладка) + Web Worker-таймер 100 мс (фон — не
  троттлится) + страничный setInterval-фолбэк; тики разбирают общее
  реальное время порциями ≤50 мс (догон ≤5 с). В фоне рендер пропускается.
- **Рендер:** спрайт-кэш шаров (`Renderer.getBallSprite`) — один и тот же
  спрайт на столе и в HUD-плашках; полосатые 9–15 — белое тело + цветная
  полоса (ballStyle8).
- **Имена игроков:** ключ `american8_player_name` (localStorage) — имя и
  факт первого запуска (ключ отсутствует → одноразовое окно «Как вас
  называть?», «Позже» пишет дефолт). Лимит 16 символов, trim + чистка
  управляющих символов, пустое/битое → дефолт «Игрок»/«Player».
  Старый ключ `playerName` мигрируется однократно. Имена едут в `hello`,
  сервер нормализует и рассылает roster (`room:joined`, `match:start`);
  HUD-плашки показывают реальные имена обоих (`playerName(idx)` ← roster).
- **Локализация:** `locales/{ru,en}.json`, `t(key, params)`; словари
  прекешируются SW.
- **Хранение:** `lbh_settings_v1` (настройки), `american8_player_name`,
  языковой ключ i18n.

## 3. Сервер и протокол

- `server/main.js` — HTTP (health-check `/health`) + WebSocket `/ws`;
  порт 8081 (по умолчанию), systemd-юнит `american-8-ball.service`.
- `rooms.js` — комнаты (код 4 симв.), roster с именами, авторитетные
  правила: физика и матч считаются ТОЛЬКО на сервере; клиентам —
  `state:sync` (снапшот + `turn.remainingMs`), намерения удара (`shot`),
  `pause`, `cue:place/move/placed`, rematch-серия. Таймер хода 60 с и
  переход хода — на сервере.
- Клиент между sync'ами дорасчитывает время/физику локально (визуализация),
  источник истины — сервер.
- Heartbeat, переподключение, `peer:left`, лобби-снапшоты (`lobby:list`).

## 4. Web / PWA

- **Кеширование (sw.js):** `VERSION` (`vN`) — при любом изменении
  прекешируемого списка или файлов **обязательно** поднимать; иначе SW
  байт-в-байт совпадает и клиенты остаются на старом коде.
  - навигация и `js/config.js` — network-first;
  - остальное — stale-while-revalidate (RUNTIME-кэш);
  - CORE_ASSETS (PRECACHE) — офлайн-старт; музыка .ogg не прекешируется;
  - `/download/*` (APK, latest.json) — мимо SW;
  - офлайн-фолбэк навигации: Android-смартфон → install.html, остальные →
    index.html (канонический предикат Android+Mobile).
- **Поведение по устройствам** (gate в index.html + nginx-шаблон):
  - Android-смартфон в браузере → install.html (страница установки APK);
  - установленный APK (Capacitor/localhost) → полная игра, landscape,
    immersive fullscreen, safe-area-паддинги отключены
    (`html.capacitor-native`);
  - Android-планшет, iPhone/iPad → браузерная игра/PWA;
  - узкое desktop-окно (<900px без coarse) → заглушка #narrow-stub.
- **Иконки:** `assets/icons/icon-{192,512}{,-maskable}.png` (шар с 8),
  `favicon.ico` (16/32/48), `apple-touch-icon.png` (180); Android mipmap —
  из того же исходника (adaptive: foreground-шар на фоне #080E20).

## 5. Android / Capacitor

- `capacitor.config.ts`: appId `net.webpolka.americanball8`, webDir `www`,
  androidScheme https. Ориентация landscape — в AndroidManifest
  (`sensorLandscape`); immersive + cutout SHORT_EDGES + gesture exclusion —
  `MainActivity.java`.
- Сборка: `scripts/build-android.sh release` → staging `www/` (копия
  статики + генерация `js/config.js` с WSS_URL из `.env`) → `cap sync` →
  Gradle. Требования: Node 20+, JDK 21 (`~/jdk21`), Android SDK
  (`~/android-sdk`, build-tools 37).
- **Подпись:** release keystore `~/keystores/american-ball-8.jks`
  (alias `american-ball-8`), конфигурация в `android/` + секреты в
  `android-build.env` (в git не хранятся). Подпись проверяется
  `apksigner verify` при каждой release-сборке.
- **Версионирование:** источник правды — `package.json` (versionName
  X.Y.Z); versionCode = major*1e6 + minor*1e3 + patch (3.0.0 → 3000000).
- APK: `android/app/build/outputs/apk/release/American-Ball-8-vX.Y.Z.apk`.

## 6. Публикация

- **Реальный корень сайта (nginx):** `/opt/american-8-ball`
  (sites-enabled/blogeru.de5.net.conf, строка `root`), HTTP→HTTPS-редирект,
  WSS → `127.0.0.1:8081/ws`.
- **`billiard-deploy.sh`:**
  - `update` — git pull в SRC_DIR (`/opt/american-8-ball`), сборка статики
    в `WEB_DIR` (`/var/www/blogeru.de5.net`) + rsync; **внимание:** nginx
    отдаёт `/opt/american-8-ball`, поэтому после `update` нужна сверка/зеркало
    (см. HELP.md, шаг 3 зеркала; постоянное исправление WEB_DIR — отдельная
    согласованная правка);
  - `apk <file>` — проверка имени/подписи (apksigner, путь в `.env` →
    `APK_SIGNER`) и атомарная публикация APK + `latest.json` в
    `WEB_DIR/download/`; для отдачи nginx требуется зеркало в
    `/opt/american-8-ball/download/`;
  - после `update` **всегда** `sudo systemctl restart american-8-ball`
    (Node не подхватывает код сам) и проверка `grep serverUrl js/config.js`.
- **Обновление SW у клиентов:** bump `VERSION` в sw.js при любом изменении
  прекешируемых файлов; клиенты получат новый SW при следующем визите,
  старые кэши удаляются на activate.
- `install.html` берёт версию и файл APK из `download/latest.json`
  (`no-store`).

## 7. Известные ограничения

- Смена имени в уже открытой комнате не рассылается сопернику (новое имя
  подхватится в следующей комнате/сессии).
- `hud-desktop-p1-preview.png` в корне — исторический дизайн-превью
  (удерживается по решению владельца).
- Проверки PWA/APK на реальных устройствах выполняются вручную (см.
  PROD-DEPLOY-CHECKLIST.md); автоматика покрывает логику gate/протокола.
