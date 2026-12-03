#!/usr/bin/env bash
#
# billiard-deploy.sh — деплой American 8-Ball (github.com/Webpolka/american-ball-8)
# на VPS с Debian/Ubuntu + nginx (с другими сайтами) + systemd/pm2 + certbot.
#
# Команды:
#   sudo bash billiard-deploy.sh setup    полный первичный деплой
#   sudo bash billiard-deploy.sh update   обновление до свежей версии с GitHub
#   sudo bash billiard-deploy.sh ssl      выпустить Let's Encrypt сертификат
#                                        (если DNS подвязали уже после setup)
#   sudo bash billiard-deploy.sh status   показать состояние (сервис/health/nginx/cert)
#   sudo bash billiard-deploy.sh apk ФАЙЛ опубликовать APK в /download/
#                                        (использовать ПОСЛЕ setup; файл сначала
#                                        скопировать на сервер, например в /tmp)
#
# Переменные окружения (необязательно):
#   PATCH_CLIENT=0    не зашивать wss://-адрес в клиент (по умолчанию зашивается)
#   APP_PORT=8181     свой порт Node-сервера (по умолчанию 8081; если занят —
#                     скрипт сам возьмёт ближайший свободный)
#   RUN_USER=ivan     пользователь, от которого работает игровой сервер
#                     (по умолчанию — тот, кто вызвал sudo)
#
set -euo pipefail

DOMAIN="blogeru.de5.net"
REPO_URL="https://github.com/Webpolka/american-ball-8"
REPO_BRANCH="main"
APP_NAME="american-8-ball"
SRC_DIR="/opt/american-8-ball"
STATE_FILE="$SRC_DIR/.deploy-state"
RUN_USER="${RUN_USER:-${SUDO_USER:-$(id -un)}}"
PM2_BIN=""

log()  { printf '\033[1;32m[деплой]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[внимание]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[ошибка]\033[0m %s\n' "$*" >&2; exit 1; }

# .env лежит рядом со скриптом (в репозитории) или в SRC_DIR (на сервере).
# Переменные из окружения имеют приоритет над .env.
for _env_file in "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/.env" "$SRC_DIR/.env"; do
  if [ -f "$_env_file" ]; then
    # shellcheck disable=SC1090
    set -a; . "$_env_file"; set +a
    log "Читаю конфиг: $_env_file"
  fi
done
unset _env_file

# Значения по умолчанию — если нет ни .env, ни переменных окружения
DOMAIN="${DOMAIN:-blogeru.de5.net}"
WSS_URL="${WSS_URL:-wss://$DOMAIN/ws}"
PATCH_CLIENT="${PATCH_CLIENT:-1}"
PORT="${APP_PORT:-8081}"
WEB_DIR="/var/www/$DOMAIN"
NGINX_CONF_NAME="$DOMAIN.conf"
SERVICE_UNIT="american-8-ball.service"

# Выполнить команду от пользователя RUN_USER (login shell -> виден nvm и его pm2/node).
as_user() {
  if [ "$(id -un)" = "$RUN_USER" ]; then
    bash -lc "$1"
  else
    su -l "$RUN_USER" -c "$1"
  fi
}

require_root() {
  [ "$(id -u)" -eq 0 ] || die "Запусти от root:  sudo bash $0 $1"
}

# Найти pm2 в login-окружении пользователя (виден и apt-, и nvm-установленный)
# и запомнить абсолютный путь — su -l сбрасывает PATH, поэтому дальше
# вызываем именно по абсолютному пути.
resolve_pm2() {
  [ -n "$PM2_BIN" ] && return 0
  PM2_BIN=$(as_user "command -v pm2 || true")
  if [ -z "$PM2_BIN" ]; then
    warn "pm2 не найден — перезапуск пойдёт через systemd ($SERVICE_UNIT), если юнит есть"
    return 1
  fi
  log "pm2: $PM2_BIN (пользователь $RUN_USER)"
}

# Рестарт игрового сервера: pm2, если найден; иначе systemd-юнит;
# если нет ни того, ни другого — предупреждение и продолжаем.
restart_service() {
  if [ -n "$PM2_BIN" ]; then
    pm2_manage
    as_user "'$PM2_BIN' save" >/dev/null 2>&1 || true
    return
  fi
  if systemctl list-unit-files 2>/dev/null | awk '{print $1}' | grep -qx "$SERVICE_UNIT"; then
    systemctl restart "$SERVICE_UNIT"
    if systemctl is-active --quiet "$SERVICE_UNIT"; then
      log "Сервис $SERVICE_UNIT перезапущен (systemd)"
    else
      warn "$SERVICE_UNIT не поднялся — глянь: journalctl -u $SERVICE_UNIT -n 20"
    fi
  else
    warn "Ни pm2, ни юнит $SERVICE_UNIT не найдены — сервер не перезапускался."
    warn "Если менялся server/, перезапусти игровой сервер вручную."
  fi
}

pm2_pid_of_app() {
  local pid
  pid=$(as_user "'$PM2_BIN' pid '$APP_NAME' 2>/dev/null" || true)
  # пусто или 0 — процесса нет
  case "$pid" in ""|0) echo "";; *) echo "$pid";; esac
}

port_busy() {
  ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${PORT}\$"
}

# Выбирает свободный порт начиная с текущего $PORT.
pick_free_port() {
  while port_busy; do
    warn "Порт $PORT занят — беру следующий"
    PORT=$((PORT + 1))
  done
}

fetch_code() {
  if [ ! -d "$SRC_DIR/server" ]; then
    log "Качаю код из GitHub в $SRC_DIR"
    mkdir -p "$SRC_DIR"
    if command -v git >/dev/null 2>&1; then
      git clone --depth 1 -b "$REPO_BRANCH" "$REPO_URL.git" "$SRC_DIR"
    else
      warn "git не найден — качаю tarball"
      curl -fsSL "$REPO_URL/archive/refs/heads/$REPO_BRANCH.tar.gz" \
        | tar -xz -C "$SRC_DIR" --strip-components=1
    fi
  fi
}

# Обновить код до последней версии ветки main.
update_code() {
  if [ -d "$SRC_DIR/.git" ]; then
    log "Обновляю код (git)"
    # наш патч js/main.js сбрасываем, чтобы не мешал обновлению
    git -C "$SRC_DIR" checkout -- js/main.js 2>/dev/null || true
    git -C "$SRC_DIR" fetch --depth 1 origin "$REPO_BRANCH"
    git -C "$SRC_DIR" reset --hard FETCH_HEAD >/dev/null
  else
    log "Обновляю код (tarball с GitHub)"
    rm -rf "$SRC_DIR"
    fetch_code
  fi
}

# Зашить адрес WSS-сервера в клиент: перегенерировать js/config.js,
# чтобы игра работала просто по https://<домен>/ без параметра ?server=.
# Раньше патчили sed'ом js/main.js — ломалось при каждом update из GitHub.
patch_client() {
  if [ "$PATCH_CLIENT" != "1" ]; then
    log "Генерация js/config.js отключена (PATCH_CLIENT=0)"
    return
  fi
  cat > "$SRC_DIR/js/config.js" <<EOF
/**
 * Сгенерировано billiard-deploy.sh из .env — НЕ редактировать вручную:
 * перезапишется при следующем setup/update.
 */
window.APP_CONFIG = {
  serverUrl: '$WSS_URL',
};
EOF
  log "Сгенерирован js/config.js: serverUrl = $WSS_URL"
}

# Статика клиента -> /var/www/<домен> (без server/ и tests/).
# /download/ (публикуемые APK) исключён: rsync --delete не трогает его,
# обновление игры физически не может удалить или подменить APK.
sync_web() {
  mkdir -p "$WEB_DIR"
  rsync -a --delete --exclude='/download' --chmod=Du=rwx,Do=rx,Fu=rw,Fo=r \
    "$SRC_DIR/index.html" "$SRC_DIR/manifest.webmanifest" "$SRC_DIR/sw.js" \
    "$SRC_DIR/favicon.ico" \
    "$SRC_DIR/js" "$SRC_DIR/css" "$SRC_DIR/assets" "$SRC_DIR/locales" \
    "$WEB_DIR/"
  log "Статика клиента синхронизирована: $WEB_DIR (download/ не тронут)"
}

# Найти apksigner на сервере (проверка подписи публикуемого APK).
find_apksigner_server() {
  if [ -n "${APK_SIGNER:-}" ] && [ -x "${APK_SIGNER}" ]; then
    printf '%s' "${APK_SIGNER}"; return 0
  fi
  local sdk="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-}}"
  if [ -n "$sdk" ] && [ -d "$sdk/build-tools" ]; then
    find "$sdk/build-tools" -maxdepth 2 -name apksigner -type f 2>/dev/null | sort | tail -1
  fi
}

# Публикация APK: billiard-deploy.sh apk /путь/до/American-Ball-8-vX.Y.Z.apk
#
# Публикуются ТОЛЬКО release APK с валидной подписью:
#   - имя строго American-Ball-8-v<версия>.apk (debug — отказ, не предупреждение);
#   - подпись проверяется apksigner (если подписи нет/битая — отказ);
#   - debug-сертификат (если debug.keystore есть на сервере) — отказ;
#   - пин сертификата: APK_EXPECTED_CERT_SHA256 (если задан) должен совпасть.
# Рядом с APK публикуется download/latest.json (атомарно) — его читает
# install.html; nginx отдаёт его с no-store, APK — с вечным кэшем.
sync_apk() {
  local src="${1:-}"
  [ -n "$src" ] || die "Укажи файл: sudo bash $0 apk /путь/American-Ball-8-vX.Y.Z.apk"
  [ -f "$src" ] || die "Файл не найден: $src"
  local base; base="$(basename "$src")"

  # Имя задаёт версию для latest.json — отступать нельзя.
  case "$base" in
    American-Ball-8-v*.apk) : ;;
    *) die "Имя '$base' не по шаблону American-Ball-8-v<версия>.apk
Пересобери через scripts/build-android.sh release (версия берётся из package.json)." ;;
  esac
  # Debug-сборки не публикуются вовсе (не «предупреждаем», а отказываем).
  case "$base" in
    *debug*|*unsigned*) die "'$base' — debug/unsigned сборка: публикация запрещена.
Собери release: scripts/build-android.sh release (нужен keystore, см. аудит signing)." ;;
  esac

  # Подпись: только apksigner (v1+v2+v3), не по имени файла.
  local signer; signer="$(find_apksigner_server)"
  [ -n "$signer" ] || die "apksigner не найден. Установи Android build-tools на сервер
или укажи путь: APK_SIGNER=/путь/apksigner (или ANDROID_SDK_ROOT=...)"
  local verify_out
  if ! verify_out="$("$signer" verify --print-certs "$src" 2>&1)"; then
    die "apksigner verify провален для '$base' — APK не подписан или подпись битая:
${verify_out##*$'\n'*}"
  fi
  local cert_sha
  cert_sha="$(printf '%s\n' "$verify_out" \
    | awk '/certificate SHA-256 digest: /{print $NF; exit}')"
  [ -n "$cert_sha" ] || die "Не удалось извлечь SHA-256 сертификата из apksigner"

  # Debug-сертификат (если debug.keystore есть на этом сервере) — отказ.
  local debug_ks="$HOME/.android/debug.keystore"
  if [ -f "$debug_ks" ] && [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/keytool" ]; then
    local debug_sha
    debug_sha="$("$JAVA_HOME/bin/keytool" -list -v -keystore "$debug_ks" \
      -storepass android 2>/dev/null | awk '/SHA256: /{print $2; exit}')"
    if [ -n "$debug_sha" ] && [ "$cert_sha" = "$debug_sha" ]; then
      die "APK подписан DEBUG-сертификатом — публикация запрещена"
    fi
  fi

  # Пин release-сертификата: если задан APK_EXPECTED_CERT_SHA256 и не совпал — отказ.
  if [ -n "${APK_EXPECTED_CERT_SHA256:-}" ] \
     && [ "${APK_EXPECTED_CERT_SHA256,,}" != "${cert_sha,,}" ]; then
    die "Сертификат APK не совпадает с ожидаемым (APK_EXPECTED_CERT_SHA256).
Ожидался: ${APK_EXPECTED_CERT_SHA256}
В APK:    ${cert_sha}
Если это плановая смена ключа — обнови APK_EXPECTED_CERT_SHA256 осознанно."
  fi

  mkdir -p "$WEB_DIR/download"
  local dst="$WEB_DIR/download/$base"
  # Копируем во временный файл и переименовываем: частичная загрузка недоступна.
  cp -f "$src" "$dst.part" && mv -f "$dst.part" "$dst"
  chmod 644 "$dst"

  # latest.json — единственный источник версии/ссылки для install.html.
  # Атомарная запись (.part -> mv); nginx отдаёт с no-store.
  local ver size sha
  ver="${base#American-Ball-8-v}"; ver="${ver%.apk}"
  size="$(stat -c %s "$dst")"
  sha="$(sha256sum "$dst" | awk '{print $1}')"
  cat > "$WEB_DIR/download/latest.json.part" <<EOF
{"version":"$ver","file":"$base","size":$size,"sha256":"$sha","certSha256":"$cert_sha","publishedAt":"$(date -u +%FT%TZ)"}
EOF
  mv -f "$WEB_DIR/download/latest.json.part" "$WEB_DIR/download/latest.json"
  chmod 644 "$WEB_DIR/download/latest.json"

  log "Release-APK опубликован: /download/$base"
  log "  размер: $(du -h "$dst" | cut -f1), sha256: $sha"
  log "  сертификат: $cert_sha${APK_EXPECTED_CERT_SHA256:+ (пин совпал)}"
  [ -n "${APK_EXPECTED_CERT_SHA256:-}" ] || \
    log "  подсказка: зафиксируй сертификат — APK_EXPECTED_CERT_SHA256=$cert_sha"
  log "  latest.json: $(cat "$WEB_DIR/download/latest.json")"
  log "  ссылка: https://${DOMAIN:-<домен>}/download/$base"
}

# Обёртка для pm2: в server/main.js авто-старт сравнивает process.argv[1] с именем
# файла, а pm2 запускает скрипты через свою обёртку (ProcessContainerFork.js),
# поэтому под pm2 сервер без этой обёртки просто не стартует.
write_pm2_wrapper() {
  cat > "$SRC_DIR/server/pm2-start.mjs" <<'EOF'
// Сгенерировано billiard-deploy.sh: точка входа под pm2.
import { startServer } from './main.js';

const port = Number(process.env.PORT) || 8081;
const { port: actual } = await startServer({ port });
console.log(`[American 8-Ball server] слушает ws://127.0.0.1:${actual}/ws (pm2)`);
EOF
  log "Обёртка pm2: $SRC_DIR/server/pm2-start.mjs"
}

# Запустить/перезапустить Node-сервер под pm2.
pm2_manage() {
  resolve_pm2 || true
  [ -n "$PM2_BIN" ] || return 0
  local pid
  pid=$(pm2_pid_of_app)
  if [ -n "$pid" ]; then
    as_user "PORT=$PORT '$PM2_BIN' restart '$APP_NAME' --update-env" >/dev/null
    log "pm2: '$APP_NAME' перезапущен (порт $PORT)"
  else
    as_user "cd '$SRC_DIR' && PORT=$PORT '$PM2_BIN' start server/pm2-start.mjs --name '$APP_NAME' --time" >/dev/null
    log "pm2: запущен '$APP_NAME' (порт $PORT)"
  fi
}

# Сохранить процесс-лист pm2 и напомнить про автозапуск при ребуте.
pm2_persist() {
  as_user "'$PM2_BIN' save" >/dev/null 2>&1 || warn "pm2 save не удался — сохрани сам: pm2 save"
  if systemctl list-unit-files 2>/dev/null | grep -q "^pm2-$RUN_USER"; then
    log "Автозапуск pm2 для $RUN_USER уже настроен"
  else
    warn "Автозапуск pm2 при ребуте не настроен для $RUN_USER."
    warn "Зайди под этим пользователем и выполни:  pm2 startup systemd"
    warn "— затем sudo-команду, которую он предложит, и снова:  pm2 save"
  fi
}

reload_nginx() {
  if systemctl reload nginx 2>/dev/null; then
    :
  else
    nginx -s reload
  fi
}

# Конфиг nginx: отдельный файл под наш домен, чужие сайты не трогаем.
write_nginx_conf() {
  local dir="/etc/nginx/conf.d"
  [ -d /etc/nginx/sites-available ] && dir=/etc/nginx/sites-available
  local conf_path="$dir/$NGINX_CONF_NAME"

  # ── Защита HTTPS-конфигурации certbot ──
  # Шаблон ниже описывает ТОЛЬКО HTTP-блок :80; certbot --nginx после setup
  # дописывает в живой файл 443-блок и редирект. Перезапись такого файла
  # шаблоном уничтожит SSL, а issue_ssl при существующем сертификате
  # пересоздавать конфиг не будет -> сайт останется без HTTPS.
  # Поэтому: если в живом конфиге есть SSL — останавливаемся с понятной
  # ошибкой, вместо молчаливой порчи.
  if [ -f "$conf_path" ] && grep -Eq 'listen[[:space:]][^;]*443|ssl_certificate' "$conf_path"; then
    die "Существующий конфиг $conf_path содержит HTTPS-настройки certbot,
а этот шаблон описывает только HTTP :80 — перезапись уничтожит SSL.
Варианты:
  1) внести правки (Android UA redirect, latest.json, APK MIME) в живой файл
     вручную по шаблону из billiard-deploy.sh, затем nginx -t && reload;
  2) удалить конфиг и прогнать заново:  sudo bash $0 setup  +  sudo bash $0 ssl
     (кратковременный даунтайм, certbot пересоздаст 443-блок)."
  fi

  cat > "$conf_path" <<EOF
# American 8-Ball — $DOMAIN (сгенерировано billiard-deploy.sh)
#
# Android phone detection (Android App Delivery): Android + Mobile.
# WebView НЕ исключается: in-app-браузеры соцприложений — тоже телефоны,
# им install page. Установленный Capacitor APK грузится с localhost и
# распознаётся ранним гейтом index.html (window.Capacitor / localhost).
# map-ы объявлены на уровне http (файл инклюдится внутрь http{}) и общие
# для всех server-блоков (80/443 — certbot допишет их сам).
map \$http_user_agent \$ua_android { default 0; ~*Android 1; }
map \$http_user_agent \$ua_mobile  { default 0; ~*Mobile 1; }
map "\$ua_android:\$ua_mobile" \$android_phone {
    default 0;
    "1:1" 1;
}

server {
    listen 80;
    server_name $DOMAIN;

    root $WEB_DIR;
    index index.html;

    # Android phone browser -> ТОЛЬКО страница установки приложения.
    # Точные location: /install.html, /download/*, /ws и ассеты не задеваются.
    location = / {
        if (\$android_phone) { return 302 /install.html; }
    }
    location = /index.html {
        if (\$android_phone) { return 302 /install.html; }
        try_files \$uri =404;
    }

    # статика игрового клиента
    location / {
        try_files \$uri \$uri/ =404;
    }

    # PWA: MIME для манифеста (в базовых mime.types nginx его нет).
    # types{} здесь пуст — только для этого location, глобальные не трогаем.
    location = /manifest.webmanifest {
        types { }
        default_type application/manifest+json;
    }

    # latest.json для install.html: всегда свежий (страница читает с no-store,
    # сервер дублирует запрет кэширования).
    location = /download/latest.json {
        default_type application/json;
        add_header Cache-Control "no-store, must-revalidate" always;
    }

    # APK: корректный MIME для Android + вечный кэш безопасен, т.к. имя
    # файла версионированное (American-Ball-8-vX.Y.Z.apk).
    location ~* ^/download/.*\.apk\$ {
        types { }
        default_type application/vnd.android.package-archive;
        add_header Cache-Control "public, max-age=31536000, immutable" always;
    }

    # WebSocket -> Node (pm2: $APP_NAME)
    location /ws {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        # > 60 с молчания: серверный heartbeat (ping каждые 15 с) держит соединение
        proxy_read_timeout 90s;
        proxy_send_timeout 90s;
    }
}
EOF
  # включаем сайт (layout Debian/Ubuntu)
  if [ "$dir" = "/etc/nginx/sites-available" ] \
     && [ ! -e "/etc/nginx/sites-enabled/$NGINX_CONF_NAME" ]; then
    ln -s "$dir/$NGINX_CONF_NAME" "/etc/nginx/sites-enabled/$NGINX_CONF_NAME"
  fi
  local out
  if ! out=$(nginx -t 2>&1); then
    echo "$out" >&2
    die "nginx -t не прошёл. Проверь вывод выше (виноват может быть и чужой конфиг). Наш сайт НЕ включён."
  fi
  reload_nginx
  log "nginx: конфиг $DOMAIN установлен и перечитан ($dir/$NGINX_CONF_NAME)"
}

domain_resolves_here() {
  local resolved ext_ip
  resolved=$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1; exit}')
  [ -n "$resolved" ] || return 1
  # есть ли этот IP на интерфейсах сервера
  case " $(hostname -I 2>/dev/null) " in
    *" $resolved "*) return 0 ;;
  esac
  # запасной вариант: внешний IP (VPS за NAT)
  ext_ip=$(curl -fsS -m 6 https://api.ipify.org 2>/dev/null || true)
  [ -n "$ext_ip" ] && [ "$ext_ip" = "$resolved" ]
}

issue_ssl() {
  if [ -d "/etc/letsencrypt/live/$DOMAIN" ]; then
    log "Сертификат уже есть (обновляет certbot renew по таймеру)"
    return
  fi
  if ! certbot plugins 2>/dev/null | grep -q nginx; then
    warn "У certbot нет nginx-плагина. Установи:  apt-get install -y python3-certbot-nginx"
    return
  fi
  if ! domain_resolves_here; then
    warn "Домен $DOMAIN пока не смотрит на этот сервер (A-запись?)."
    warn "Настрой A-запись на IP этого VPS и выполни:  sudo bash $0 ssl"
    return
  fi
  log "Выпускаю сертификат Let's Encrypt (certbot спросит e-mail — это один раз)"
  if certbot --nginx -d "$DOMAIN"; then
    log "Готово: https://$DOMAIN работает (WSS: $WSS_URL)"
  else
    warn "certbot не смог выпустить сертификат — сайт работает по HTTP. Смотри вывод выше."
  fi
}

check_health() {
  local out
  if out=$(curl -fsS -m 5 "http://127.0.0.1:$PORT/" 2>/dev/null); then
    log "Health-check Node-сервера: $out"
  else
    warn "Health-check на порту $PORT не прошёл. Логи: pm2 logs $APP_NAME --lines 50"
  fi
}

print_summary() {
  cat <<EOF

============================================================
  Готово! Проверь:
    https://$DOMAIN/                     — игра
    https://$DOMAIN/?server=$WSS_URL     — то же, с явным адресом

  Полезное:
    pm2 logs $APP_NAME        — логи игрового сервера
    sudo bash $0 status       — состояние (pm2/health/nginx/cert)
    sudo bash $0 update       — обновить игру до свежей версии
============================================================
EOF
}

cmd_setup() {
  require_root setup
  command -v node  >/dev/null 2>&1 || die "node не найден"
  command -v nginx >/dev/null 2>&1 || die "nginx не найден"
  command -v rsync >/dev/null 2>&1 || die "rsync не найден"
  resolve_pm2 || true

  fetch_code
  write_pm2_wrapper

  # порт: из прошлого деплоя, иначе ближайший свободный
  if [ -f "$STATE_FILE" ]; then
    # shellcheck disable=SC1090
    . "$STATE_FILE"
    if [ -z "$(pm2_pid_of_app)" ] && port_busy; then
      pick_free_port   # приложение не работает, а порт кем-то занят
    fi
  else
    pick_free_port
  fi

  patch_client
  sync_web
  restart_service
  printf 'PORT=%s\n' "$PORT" > "$STATE_FILE"
  write_nginx_conf
  if command -v certbot >/dev/null 2>&1; then
    issue_ssl
  else
    warn "certbot не найден — SSL пропущен (apt-get install -y certbot python3-certbot-nginx)"
  fi
  check_health
  print_summary
}

cmd_update() {
  require_root update
  [ -d "$SRC_DIR/server" ] || die "Проект не найден. Сначала: sudo bash $0 setup"
  if [ -f "$STATE_FILE" ]; then
    # shellcheck disable=SC1090
    . "$STATE_FILE"
  fi
  update_code
  write_pm2_wrapper
  patch_client
  sync_web
  resolve_pm2 || true
  restart_service
  check_health
  log "Обновление установлено (nginx не трогал). Активные партии при рестарте сбрасываются — это ожидаемо."
}

cmd_ssl() {
  require_root ssl
  [ -d "$SRC_DIR/server" ] || die "Проект не найден. Сначала: sudo bash $0 setup"
  if [ ! -f "/etc/nginx/sites-enabled/$NGINX_CONF_NAME" ] \
     && [ ! -f "/etc/nginx/conf.d/$NGINX_CONF_NAME" ]; then
    die "Конфиг nginx для $DOMAIN не найден. Сначала: sudo bash $0 setup"
  fi
  issue_ssl
}

cmd_status() {
  if [ -f "$STATE_FILE" ]; then
    # shellcheck disable=SC1090
    . "$STATE_FILE"
  fi
  echo "== pm2 =="
  PM2_BIN=$(as_user "command -v pm2 || true")
  if [ -n "$PM2_BIN" ]; then
    as_user "'$PM2_BIN' ls" 2>/dev/null || true
  else
    warn "pm2 не найден в PATH пользователя $RUN_USER"
  fi
  echo "== health-check (порт $PORT) =="
  curl -fsS -m 5 "http://127.0.0.1:$PORT/" 2>/dev/null || echo "не отвечает"
  echo
  echo "== nginx =="
  nginx -t 2>&1 || true
  echo "== сертификат =="
  certbot certificates 2>/dev/null | grep -A4 "$DOMAIN" || echo "сертификата нет"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  CMD="${1:-}"
  case "$CMD" in
    setup)  cmd_setup ;;
    update) cmd_update ;;
    ssl)    cmd_ssl ;;
    status) cmd_status ;;
    apk)
      require_root apk
      [ -d "$WEB_DIR" ] || die "$WEB_DIR не найден. Сначала: sudo bash $0 setup"
      sync_apk "${2:-}"
      ;;
    *)
      # шапка-usage — комментарий в начале файла, до первой пустой строки
      awk 'NR>1 && /^#/ {sub(/^# ?/, ""); print; next} NR>1 {exit}' "$0"
      die "Команда не указана. См. usage выше (setup | update | ssl | status | apk)."
      ;;
  esac
fi 