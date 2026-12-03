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
#   scripts/build-android.sh            # staging + sync + debug-APK
#   scripts/build-android.sh staging    # только www/ + sync (без Gradle)
#   scripts/build-android.sh apk        # только debug-Gradle (www/ не трогаем)
#   scripts/build-android.sh release    # release-APK (требует секретов подписи
#                                       # в android-build.env или окружении)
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
  # install.html — страница установки для Android phone browser (гейт в
  # index.html ведёт на неё); в APK она не нужна, но безвредна.
  cp index.html install.html manifest.webmanifest sw.js favicon.ico www/
  cp -r css assets www/
  # Языковые словари i18n (locales/*.json) — входят в APK автоматически.
  cp -r locales www/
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

# ── 3. Release ──

# Найти apksigner из установленных build-tools (свежей версии).
find_apksigner() {
  find "$ANDROID_SDK_ROOT/build-tools" -maxdepth 2 -name apksigner -type f 2>/dev/null \
    | sort | tail -1
}

# Подписан ли APK debug-ключом (защита от случайной debug-подписи release).
# Пароли и содержимое keystore не печатаются: сравниваются только отпечатки.
is_debug_signed() {
  local apk="$1" apksigner="$2"
  local debug_ks="$HOME/.android/debug.keystore"
  [ -f "$debug_ks" ] || return 1
  local apk_cert debug_cert
  apk_cert="$("$apksigner" verify --print-certs "$apk" 2>/dev/null \
    | awk '/certificate SHA-256 digest: /{print $NF; exit}')"
  [ -n "$apk_cert" ] || return 1
  debug_cert="$("$JAVA_HOME/bin/keytool" -list -v \
    -keystore "$debug_ks" -storepass android 2>/dev/null \
    | awk '/SHA256: /{print $2; exit}')"
  [ -n "$debug_cert" ] || return 1
  [ "$apk_cert" = "$debug_cert" ]
}

do_release() {
  # SDK и JDK — как в do_apk (release собирается тем же тулчейном).
  export ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT:-$HOME/android-sdk}"
  [ -d "$ANDROID_SDK_ROOT" ] || die "Android SDK не найден: $ANDROID_SDK_ROOT"
  if ! JDK="$(find_jdk21)"; then
    die "Не найден JDK 21 для release-сборки (см. подсказку в do_apk): задай \$JAVA_HOME или поставь Temurin 21 в \$HOME/jdk21"
  fi
  export JAVA_HOME="$JDK"

  # Валидация signing-конфигурации ДО Gradle. Ошибки печатают только имена
  # переменных — никогда значения паролей.
  local missing=()
  if [ -z "${APK_KEYSTORE:-}" ]; then
    missing+=("APK_KEYSTORE (путь к release-keystore)")
  elif [ ! -f "${APK_KEYSTORE}" ]; then
    die "APK_KEYSTORE: файл не найден (${APK_KEYSTORE})"
  elif [ ! -r "${APK_KEYSTORE}" ]; then
    die "APK_KEYSTORE: файл не читается (${APK_KEYSTORE}) — проверь права"
  fi
  [ -n "${APK_KEY_ALIAS:-}" ]     || missing+=("APK_KEY_ALIAS")
  [ -n "${APK_KEYSTORE_PASS:-}" ] || missing+=("APK_KEYSTORE_PASS")
  if [ "${#missing[@]}" -gt 0 ]; then
    die "Release-подпись не настроена. Отсутствуют: ${missing[*]}
Задай их в android-build.env (в .gitignore, значения в Git не попадут):
  APK_KEYSTORE=/home/webpolka/keystores/american-ball-8.jks
  APK_KEY_ALIAS=american-ball-8
  APK_KEYSTORE_PASS=...
  APK_KEY_PASS=...        # опционально: по умолчанию = APK_KEYSTORE_PASS"
  fi
  # APK_KEY_PASS не задан — используем пароль хранилища (значения не печатаем).
  export APK_KEY_PASS="${APK_KEY_PASS:-$APK_KEYSTORE_PASS}"

  log "Signing: настроен (alias: ${APK_KEY_ALIAS}, keystore: ${APK_KEYSTORE})"
  cd "$ROOT/android"
  ./gradlew assembleRelease --console=plain -q
  cd "$ROOT"

  local out_dir="$ROOT/android/app/build/outputs/apk/release"
  local apk="$out_dir/app-release.apk"
  if [ ! -f "$apk" ] && [ -f "$out_dir/app-release-unsigned.apk" ]; then
    die "Gradle собрал UNSIGNED APK — signing-конфигурация не применилась, сборка прервана"
  fi
  [ -f "$apk" ] || die "Release-APK не найден: $apk"

  # Проверка подписи (apksigner): APK действительно подписан и не debug-ключом.
  local apksigner; apksigner="$(find_apksigner)"
  [ -n "$apksigner" ] || die "apksigner не найден в $ANDROID_SDK_ROOT/build-tools"
  if ! "$apksigner" verify --print-certs "$apk" >/dev/null 2>&1; then
    die "apksigner verify провален: APK не подписан корректно"
  fi
  if is_debug_signed "$apk" "$apksigner"; then
    die "Release-APK подписан DEBUG-ключом — публикация запрещена"
  fi
  log "Подпись проверена: apksigner verify OK, не debug-ключ"

  local version apk_named
  version="$(node -p "require('$ROOT/package.json').version" 2>/dev/null || true)"
  [ -n "$version" ] || die "Не удалось прочитать версию из package.json"
  apk_named="$ROOT/android/app/build/outputs/apk/release/American-Ball-8-v${version}.apk"
  cp -f "$apk" "$apk_named"
  log "Release-APK готов: $apk_named ($(du -h "$apk_named" | cut -f1))"
}

case "$MODE" in
  staging) do_staging ;;
  apk)     do_apk ;;
  release) do_staging; do_release ;;
  all)     do_staging; do_apk ;;
  *)       die "Использование: $0 [all|staging|apk|release]" ;;
esac
