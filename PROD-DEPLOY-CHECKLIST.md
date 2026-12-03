# Prod-deploy checklist: Android App Delivery

> Чек-лист выкатки install page + APK-раздачи на blogeru.de5.net.
> Статус (обновлено перед релизом 3.0.0): install page и nginx-gate на
> проде РАБОТАЮТ (проверено владельцем в браузере телефона). Веб-версия
> обновляется `billiard-deploy.sh update`; APK 3.0.0 собран и ждёт публикации.
> Полная эксплуатационная шпаргалка — HELP.md, архитектура — ARCHITECTURE.md.

## 1. Код на сервер
- [x] (выполнено ранее) client gate, install.html, nginx-шаблон, latest.json
- [ ] На сервере: `cd /opt/american-8-ball && sudo bash billiard-deploy.sh update`
      (nginx не трогает)
- [ ] ⚠️ ПОСЛЕ update — `sudo systemctl restart american-8-ball` (Node держит
      старый код в памяти) и проверить `grep serverUrl js/config.js` → wss://
- [ ] ⚠️ nginx root = `/opt/american-8-ball` (НЕ /var/www): статика и
      `download/` должны быть доступны в ЭТОМ каталоге — при расхождении
      сделать зеркало (см. HELP.md)

## 2. Правка живого nginx — ВЫПОЛНЕНА ранее (gate работает).
Повторно не применять; на случай отката — бэкап conf + инструкция в HELP.md.
Исходная инструкция:
- [ ] Бэкап: `cp /etc/nginx/sites-available/blogeru.de5.net.conf{,.bak-$(date +%F)}`
- [ ] Добавить в файл (ОБА блока :80 и :443 — certbot уже дописал ssl):
      - map-ы `$ua_android / $ua_mobile / $ua_webview / $android_phone`
        (уровень http, один раз — шаблон в billiard-deploy.sh → write_nginx_conf)
      - `location = /` и `location = /index.html` с
        `if ($android_phone) { return 302 /install.html; }`
      - `location = /download/latest.json` (application/json, no-store)
      - `location ~* ^/download/.*\.apk$` (application/vnd.android.package-archive, immutable)
- [ ] НЕ трогать: `/ws`, certbot-блок, `/install.html` (иначе петля)
- [ ] `nginx -t` → только после успеха `systemctl reload nginx`

## 3. curl-матрица (после reload, на сервере)
- [ ] phone UA → `GET /` = **302 /install.html**; `GET /index.html` = 302
- [ ] tablet UA (Android без Mobile) → `GET /` = 200 (игра)
- [ ] desktop UA → `GET /` = 200 (игра)
- [ ] phone UA → `GET /install.html` = 200, без редиректа
- [ ] `GET /download/latest.json` = 200, application/json, `Cache-Control: no-store`
- [ ] `GET /download/American-Ball-8-v2.0.0.apk` = 200, правильный MIME
- [ ] `GET /ws` — upgrade-ответ не сломан
- [ ] https://blogeru.de5.net открывается как раньше на десктопе

## 4. Публикация APK
- [ ] На сервере нужен apksigner: установить build-tools ИЛИ задать `APK_SIGNER`
      (в android-build.env / окружении)
- [ ] Скопировать APK на сервер (scp в /tmp) и:
      `sudo bash billiard-deploy.sh apk /tmp/American-Ball-8-v2.0.0.apk`
- [ ] Скрипт сам проверит подпись (apksigner), откажет debug, напишет
      `APK_EXPECTED_CERT_SHA256=...` — зафиксировать его в android-build.env (пин)
- [ ] Повторная публикация должна пройти с пином; `latest.json` обновился

## 5. Проверки на устройствах
- [ ] Chrome на Android-смартфоне: сайт → install page; Back не возвращает в игру
- [ ] Chrome на Android-планшете: игра работает как раньше
- [ ] Установленное приложение: запускается, гейт не срабатывает
- [ ] Телефон со старым SW (был открыт сайт ранее): после обновления — install page
- [ ] Установка APK с install page: Play Protect, установка, запуск
- [ ] Онлайн-матч из приложения: `wss://blogeru.de5.net/ws` работает

## 6. Известные хвосты (после запуска)
- [ ] intent-filter для `americanball8://open` (кнопка «Открыть приложение»)
      → правка android/app/src/main/AndroidManifest.xml + пересборка APK
- [ ] nginx: убедиться, что будущий `setup` не потеряет 443-блок
      (write_nginx_conf теперь сам останавливается с ошибкой — свердить после setup)
- [ ] README: раздел про release-сборку и публикацию (README.md сейчас с правками
      владельца — согласовывать отдельно)
- [ ] Откат при проблемах: `cp .bak-дата conf && nginx -t && reload`
