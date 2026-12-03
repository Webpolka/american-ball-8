/**
 * install-page.js — локализация и динамика страницы установки (install.html).
 *
 * Самостоятельный модуль (не часть игрового бандла): инициализирует i18n,
 * переводит статические data-i18n элементы и заполняет блок версии APK
 * из download/latest.json (публикуется рядом с APK при деплое).
 *
 * Версия и ссылка — только из latest.json. no-store + /download/ мимо
 * service worker: страница всегда видит актуальную версию, а не кэш.
 */

import * as I18n from './i18n.js';

await I18n.init();
I18n.applyDOM(document);
document.title = I18n.t('installation.title');

const btnInstall = document.getElementById('btn-install-apk');
const btnOpen = document.getElementById('btn-open-app');
const verInfo = document.getElementById('ver-info');

try {
  const r = await fetch('download/latest.json', { cache: 'no-store' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const info = await r.json();
  if (!info || !info.version || !info.file) throw new Error('bad latest.json');
  btnInstall.disabled = false;
  btnInstall.addEventListener('click', () => {
    location.href = 'download/' + encodeURIComponent(info.file);
  });
  const size = info.size
    ? ' · ' + Math.round(info.size / 1048576 * 10) / 10 + ' ' + I18n.t('installation.mb')
    : '';
  verInfo.textContent = I18n.t('installation.version', { v: info.version }) + size;
  if (info.sha256) verInfo.title = 'SHA-256: ' + info.sha256;
  // Кнопка «Открыть приложение»: кастомная схема; работает, когда
  // APK с intent-filter установлен. Фолбэк — инструкция ниже.
  if (btnOpen) {
    btnOpen.hidden = false;
    btnOpen.addEventListener('click', () => {
      location.href = 'intent://open#Intent;scheme=americanball8'
        + ';package=net.webpolka.americanball8;end';
    });
  }
} catch {
  verInfo.textContent = I18n.t('installation.apkNotPublished');
}
