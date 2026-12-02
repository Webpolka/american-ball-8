#!/usr/bin/env bash
#
# scripts/build-android.sh — сборка Android-оболочки American 8-Ball (Capacitor).
#
# Что делает:
#   1. Собирает staging-каталог www/: клиентская статика репозитория
#      (index.html, css/, js/, assets/, manifest.webmanifest, sw.js)
#      + сгенерированный js/config.js с продовым WSS_URL (тот же механизм,
#      что patch_client в billiard-deploy.sh, но для APK).
#   2. npx cap sync android — копирует www/ в android/app/src/main/assets/public.
#   3. Gradle assembleDebug -> android/app/build/outputs/apk/debug/app-debug.apk.
#
# Использование:
#   scripts/build-android.sh            # staging + sync + APK
#   scripts/build-android.sh staging    # только www/ + sync (без Gradle)
#   scripts/build-android.sh apk        # только Gradle (www/ не трогаем)
#
# Переменные окружения (или android-build.env рядом с репо):
#   WSS_URL        — адрес WS-сервера для клиента (по умолчанию прод)
#   ANDROID_SDK_ROOT — путь к Android SDK (по умолчанию ~/android-sdk)
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# ── Конфигурация ──
# .env / android-build.env: DOMAIN и WSS_URL — те же значения, что для прода.
ENV_FILE="$ROOT/android-build.env"
if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  set -a; . "$ENV_FILE"; set +a
fi
DOMAIN="${DOMAIN:-blogeru.de5.net}"
WSS_URL="${WSS_URL:-wss://$DOMAIN/ws}"

log()  { printf '\033[1;32m[android]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[android]\033[0m %s\n' "$*" >&2; exit 1; }

MODE="${1:-all}"

# ── 1. Staging www/ ──
do_staging() {
  log "Готовлю www/ (WSS_URL=$WSS_URL)"
  rm -rf www
  mkdir -p www/js
  cp index.html manifest.webmanifest sw.js www/
  cp -r css assets www/
  # Клиентские модули — только js/, без server/, tests/, deploy-скриптов.
  cp js/*.js www/js/
  cp -r js/bot js/eightball js/net js/vs www/js/
  # js/config.js — генерируем (в репозитории dev-версия с null).
  cat > www/js/config.js <<EOF
/**
 * Сгенерировано scripts/build-android.sh — НЕ редактировать вручную.
 */
window.APP_CONFIG = {
  serverUrl: '$WSS_URL',
};
EOF
  # pwa.js: SW/установка/wake-lock в WebView бесполезны, но безопасны
  # (обёрнуты в проверки поддержки). Оставляем, чтобы index.html не править.
  log "www/: $(find www -type f | wc -l) файлов, $(du -sh www | cut -f1)"

  log "cap sync android"
  npx cap sync android
}

# ── 2. Gradle ──

# Найти полноценный JDK 21 (AGP 9 / Capacitor 9 компилируют с target Java 21):
#   1) JAVA_HOME, 2) $HOME/jdk21, 3) системная java.
# Годится только JDK с javac именно версии 21 — иначе понятная ошибка.
find_jdk21() {
  local candidates=()
  [ -n "${JAVA_HOME:-}" ] && candidates+=("$JAVA_HOME")
  [ -d "$HOME/jdk21" ] && candidates+=("$HOME/jdk21")
  local sys_java; sys_java="$(readlink -f "$(command -v java || true)")"
  [ -n "$sys_java" ] && candidates+=("$(dirname "$(dirname "$sys_java")")")

  local jdk
  for jdk in $candidates; do
    [ -x "$jdk/bin/javac" ] || continue
    # javac -version: "javac 21.0.x" — берём major до первой точки
    local major
    major="$("$jdk/bin/javac" -version 2>&1 | awk '{split($2,a,"."); print a[1]}')"
    [ "$major" = "21" ] && { printf '%s' "$jdk"; return 0; }
  done
  return 1
}

do_apk() {
  export ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT:-$HOME/android-sdk}"
  [ -d "$ANDROID_SDK_ROOT" ] || die "Android SDK не найден: $ANDROID_SDK_ROOT
Установи command-line tools и SDK (platforms;android-37, build-tools;37.0.0),
задай ANDROID_SDK_ROOT или создай android/local.properties со строкой sdk.dir=..."

  if ! JDK="$(find_jdk21)"; then
    die "Не найден полноценный JDK 21 (нужен javac версии 21 — AGP 9 / Capacitor 9).
Порядок поиска: \$JAVA_HOME → \$HOME/jdk21 → системная java.
Варианты: установи Temurin 21 в \$HOME/jdk21
  (https://adoptium.net, tar.gz -> распаковать в ~/jdk21)
или задай JAVA_HOME=/путь/к/jdk21"
  fi
  export JAVA_HOME="$JDK"
  log "JDK 21: $JDK"
  log "ANDROID_SDK_ROOT=$ANDROID_SDK_ROOT"
  cd "$ROOT/android"
  ./gradlew assembleDebug --console=plain -q
  local apk="$ROOT/android/app/build/outputs/apk/debug/app-debug.apk"
  [ -f "$apk" ] || die "APK не найден: $apk"

  # Версионированное имя — из package.json (тот же источник, что versionName
  # приложения). Оно публикуется на сайт (WEB_DIR/download/) командой
  # `billiard-deploy.sh apk` и раздаётся для скачивания.
  local version apk_named
  version="$(node -p "require('$ROOT/package.json').version" 2>/dev/null || true)"
  [ -n "$version" ] || die "Не удалось прочитать версию из package.json"
  apk_named="$ROOT/android/app/build/outputs/apk/debug/American-Ball-8-v${version}-debug.apk"
  cp -f "$apk" "$apk_named"
  log "APK готов: $apk_named ($(du -h "$apk_named" | cut -f1))"
  log "  (сырой артефакт gradle: $apk)"
}
case "$MODE" in
  staging) do_staging ;;
  apk)     do_apk ;;
  all)     do_staging; do_apk ;;
  *)       die "Использование: $0 [all|staging|apk]" ;;
esac
