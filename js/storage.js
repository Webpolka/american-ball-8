/**
 * storage.js — обёртка LocalStorage: настройки игры.
 * Безопасна при недоступном LocalStorage (приватный режим).
 * V2: прогресс кампании удалён вместе с кампанией; хранятся только
 * настройки (громкости, качество, помощь прицеливания).
 */

const SETTINGS_KEY = 'lbh_settings_v1';

const DEFAULT_SETTINGS = {
  volume: 0.8,        // 0..1 общая громкость (мастер)
  muted: false,       // общий mute (мастер)
  sfx: true,          // эффекты вкл/выкл (легаси-переключатель, совместимость)
  sfxVolume: 0.8,     // 0..1 громкость эффектов
  music: true,        // музыка вкл/выкл
  musicVolume: 0.2,   // 0..1 громкость музыки (фоновый уровень)
  quality: 'high',    // 'high' | 'medium' | 'low'
  aimHelp: 'full',    // 'full' | 'line' | 'off'
  difficulty: 'medium', // 'easy' | 'medium' | 'hard' — сложность компьютера
};

function read(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return { ...fallback };
    const parsed = JSON.parse(raw);
    return { ...fallback, ...parsed };
  } catch (e) {
    console.warn(`[storage] ${key} недоступен, играем без сохранения:`, e.message);
    return { ...fallback };
  }
}

function write(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (e) {
    console.warn('[storage] запись не удалась:', e.message);
    return false;
  }
}

export const Storage = {
  settings: null,

  init() {
    this.settings = read(SETTINGS_KEY, DEFAULT_SETTINGS);
    this.migrateSettings();
  },

  /**
   * Миграция старых сохранений: новые ключи громкости получают значения
   * из легаси-полей, если в сохранении их ещё нет (проверка по «сырым»
   * данным — чтобы не затирать осознанные пользовательские значения).
   */
  migrateSettings() {
    let raw = {};
    try { raw = JSON.parse(window.localStorage.getItem(SETTINGS_KEY)) || {}; } catch (e) { void e; }
    const s = this.settings;
    if (!('sfxVolume' in raw)) s.sfxVolume = s.sfx === false ? 0 : DEFAULT_SETTINGS.sfxVolume;
    if (!('musicVolume' in raw)) s.musicVolume = DEFAULT_SETTINGS.musicVolume;
    if (!('muted' in raw)) s.muted = DEFAULT_SETTINGS.muted;
    if (!('music' in raw)) s.music = DEFAULT_SETTINGS.music;
    // нормализация диапазонов
    for (const k of ['volume', 'sfxVolume', 'musicVolume']) {
      const v = Number(s[k]);
      s[k] = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : DEFAULT_SETTINGS[k];
    }
    if (!['easy', 'medium', 'hard'].includes(s.difficulty)) {
      s.difficulty = DEFAULT_SETTINGS.difficulty;
    }
    // перечислимые настройки: из повреждённого/подменённого сохранения
    // не должно прийти невалидное значение (рендерер и логика сворятся)
    if (!['high', 'medium', 'low'].includes(s.quality)) {
      s.quality = DEFAULT_SETTINGS.quality;
    }
    if (!['full', 'line', 'off'].includes(s.aimHelp)) {
      s.aimHelp = DEFAULT_SETTINGS.aimHelp;
    }
  },

  saveSettings() { write(SETTINGS_KEY, this.settings); },
};
