/**
 * storage.js — обёртка LocalStorage: настройки игры.
 * Безопасна при недоступном LocalStorage (приватный режим).
 * V2: прогресс кампании удалён вместе с кампанией; хранятся только
 * настройки (громкости, качество, помощь прицеливания).
 */

import { t } from './i18n.js'; // локализованный дефолт имени («Игрок»/«Player»)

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

  // ------------------------- имя игрока -------------------------
  // ЕДИНСТВЕННЫЙ ключ american8_player_name: само имя И факт первого
  // запуска (ключ отсутствует → показать окно имени ровно один раз).
  // Отдельного флага первого запуска больше нет: «Позже» пишет значение
  // по умолчанию, и ключ существует → окно не повторяется. Старый ключ
  // playerName переносится однократно и удаляется (один источник истины).

  /**
   * Нормализация имени: обрезка пробелов, удаление управляющих символов,
   * максимум 16 символов. Пустое/некорректное → null.
   */
  sanitizePlayerName(raw) {
    if (typeof raw !== 'string') return null;
    const name = raw.trim().replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 16);
    return name || null;
  },

  /** Значение по умолчанию, локализованное («Игрок»/«Player»). */
  defaultPlayerName() {
    try { return t('practice.playerName') || 'Игрок'; }
    catch (e) { return 'Игрок'; }
  },

  /**
   * Сохранённое имя или null, если ключа ещё нет (первый запуск — окно
   * имени). Повреждённое значение восстанавливается дефолтом на месте
   * (окно повторно не показывается). Возвращает именно содержимое ключа.
   */
  getPlayerName() {
    try {
      let raw = window.localStorage.getItem(PLAYER_NAME_KEY);
      if (raw === null) {
        // однократный перенос старого ключа (имена существующих пользователей)
        const legacy = window.localStorage.getItem(LEGACY_NAME_KEY);
        if (legacy !== null) {
          let legacyValue = legacy;
          try { if (legacy.startsWith('"')) legacyValue = JSON.parse(legacy); } catch (e) { void e; }
          const name = this.sanitizePlayerName(legacyValue) ?? this.defaultPlayerName();
          window.localStorage.setItem(PLAYER_NAME_KEY, JSON.stringify(name));
          window.localStorage.removeItem(LEGACY_NAME_KEY);
          return name;
        }
        this._memName = null;
        return null; // именно отсутствие ключа, а не пустая строка
      }
      let value = raw;
      try { if (raw.startsWith('"')) value = JSON.parse(raw); } catch (e) { void e; }
      const name = this.sanitizePlayerName(value);
      if (name === null) {
        // некорректное содержимое: безопасный дефолт вместо окна-цикла
        const def = this.defaultPlayerName();
        window.localStorage.setItem(PLAYER_NAME_KEY, JSON.stringify(def));
        return def;
      }
      this._memName = name;
      return name;
    } catch (e) {
      // localStorage недоступен (запрет хранения): держим имя в памяти —
      // окно в сессии не зациклится, игра работает без сохранения
      return this._memName ?? null;
    }
  },

  /**
   * Сохранить имя. Пустое/некорректное → значение по умолчанию: ключ
   * ВСЕГДА оказывается существующим, поэтому модальное окно больше
   * не появляется. Возвращает сохранённое (нормализованное) значение.
   */
  setPlayerName(raw) {
    const name = this.sanitizePlayerName(raw) ?? this.defaultPlayerName();
    this._memName = name;
    try {
      window.localStorage.setItem(PLAYER_NAME_KEY, JSON.stringify(name));
    } catch (e) {
      // запись не удалась — честно держим имя только в памяти этой сессии
    }
    return name;
  },

  /**
   * Существует ли ключ имени (= первый запуск уже обработан). При
   * недоступном localStorage — по имени в памяти сессии: после первого
   * выбора окно в текущей сессии не повторяется.
   */
  hasPlayerNameKey() {
    try {
      if (window.localStorage.getItem(PLAYER_NAME_KEY) !== null) return true;
    } catch (e) { /* недоступен — фолбэк ниже */ }
    return this._memName != null;
  },
};

const PLAYER_NAME_KEY = 'american8_player_name';
const LEGACY_NAME_KEY = 'playerName'; // старый ключ — только для однократного переноса
