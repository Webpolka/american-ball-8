/**
 * states.js — общие состояния приложения (v2: только American 8-Ball).
 * Экраны отображаются по состоянию активного режима (ui.js).
 */

export const STATE = {
  MENU: 'menu',               // главное меню (3 режима)
  PRACTICE_SELECT: 'practice-select', // выбор варианта Practice (Free / Rules)
  DIFFICULTY: 'difficulty',   // выбор сложности перед партией Vs Computer
  ONLINE: 'online',           // экран онлайн-режима
  SETTINGS: 'settings',
  ABOUT: 'about',
  PLAY: 'play',
  PAUSE: 'pause',
  MATCH_OVER: 'match-over',
};

/** Режимы главного меню. PRACTICE — только открывает экран выбора варианта. */
export const MODES = {
  PRACTICE: 'practice',
  PRACTICE_FREE: 'practice-free',   // Free Practice (свободная тренировка)
  PRACTICE_RULES: 'practice-rules', // Rules Practice (тренировка по правилам)
  VS: 'vs',
  ONLINE: 'online',
};
