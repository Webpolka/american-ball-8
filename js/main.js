/**
 * main.js — точка входа American 8-Ball (v2): инициализация модулей,
 * три игровых режима, игровой цикл.
 *
 * Режимы:
 *   practice        — Free Practice, свободная тренировка (js/practice.js);
 *   practice-rules  — Rules Practice, тренировка по правилам
 *                     (js/practice-rules.js);
 *   vs              — человек против компьютера (js/vs/computer.js +
 *                     js/bot/bot.js; сложность easy/medium/hard);
 *   online          — онлайн-мультиплеер (js/net/*, архитектура под
 *                     авторитетный WebSocket-сервер; без сервера — честный
 *                     экран недоступности).
 */

import { Renderer } from './renderer.js';
import { Input } from './input.js';
import { UI } from './ui.js';
import { Storage } from './storage.js';
import { Audio } from './audio.js';
import { STATE, MODES } from './states.js';
import { PracticeGame } from './practice.js';
import { RulesPracticeGame } from './practice-rules.js';
import { VsComputerGame } from './vs/computer.js';
import { OnlineGame } from './net/online.js';
import FancySelect from './fancy-select.js';
import * as I18n from './i18n.js';

const canvas = document.getElementById('game-canvas');
if (!canvas) {
  // без канваса игра невозможна — честное сообщение вместо белого экрана
  document.addEventListener('DOMContentLoaded', () => {
    document.body.innerHTML = '<p style="color:#fff;font:16px sans-serif;padding:2em">'
      + 'Error: #game-canvas not found — index.html is broken.</p>';
  });
  throw new Error('game-canvas не найден');
}

// Локализация до первого рендера: определение языка (localStorage → браузер)
// и загрузка словаря. Файлы locales/*.json входят в сборку APK.
await I18n.init();
I18n.applyDOM(document);

Storage.init();
Renderer.init(canvas);
Audio.init(Storage.settings);

// Четыре режима; ввод и рендер работают с активным.
const practice = new PracticeGame();                    // Free Practice
const practiceRules = new RulesPracticeGame();          // Rules Practice
const vs = new VsComputerGame({ difficulty: Storage.settings.difficulty });
// URL сервера для онлайн-режима. Приоритет:
//   1) ?server=ws://host:port/ws в адресе страницы
//   2) window.APP_CONFIG.serverUrl — js/config.js, зашивается при деплое из .env
//   3) null — онлайн недоступен (клиент покажет подсказку)
let onlineUrl = null;
try {
  const q = new URLSearchParams(window.location.search).get('server');
  if (typeof q === 'string' && /^wss?:\/\//.test(q)) onlineUrl = q;
} catch { /* не браузерное окружение — null */ }
if (onlineUrl === null && typeof window !== 'undefined'
    && window.APP_CONFIG && typeof window.APP_CONFIG.serverUrl === 'string') {
  onlineUrl = window.APP_CONFIG.serverUrl;
}
const online = new OnlineGame({ url: onlineUrl });
let activeGame = practice;

UI.init(practice, Storage, Audio);

// Кастомные dropdown'ы селектов настроек (только desktop; на тач/Capacitor
// остаются нативные селекты — см. js/fancy-select.js).
FancySelect.init();
I18n.onChange(() => FancySelect.onLanguageChanged());


// Мобильные устройства: по первому касанию (это «жест пользователя», без
// которого браузеры не дают fullscreen) разворачиваем игру на весь экран
// и блокируем landscape — стол занимает весь экран и не сжимается в портрете.
// iOS lock не поддерживает — там работает подсказка «поверните устройство».
// В Capacitor APK fullscreen не нужен: нативный immersive sticky в
// MainActivity; браузерный requestFullscreen в WebView бессмыслен.
// Раскладка — по primary pointer (pointer: coarse): тач-ноутбук с точным
// курсором получает десктопное поведение, даже если есть сенсорный экран.
try {
  const isNativeApp = !!(window.Capacitor
    && typeof window.Capacitor.isNativePlatform === 'function'
    && window.Capacitor.isNativePlatform());
  const host = (location && location.hostname) || '';
  const coarse = window.matchMedia
    && window.matchMedia('(pointer: coarse)').matches;
  if (!isNativeApp && host !== 'localhost' && host !== '127.0.0.1'
    && coarse && !window.matchMedia('(display-mode: fullscreen)').matches) {
    const enterImmersive = () => { UI.toggleFullscreen(); };
    window.addEventListener('pointerdown', enterImmersive, { once: true, capture: true });
    // Тап по заглушке «поверните устройство»: полный экран + лок landscape —
    // экран сам повернётся, и заглушка исчезнет.
    document.getElementById('rotate-hint')
      ?.addEventListener('click', enterImmersive);
  }
} catch { /* не браузерное окружение */ }
UI.onModeSwitch = (mode) => {
  // PRACTICE — только открыть выбор варианта (Free / Rules)
  if (mode === MODES.PRACTICE) {
    activeGame.setState(STATE.PRACTICE_SELECT);
    return;
  }
  // VS — всегда сначала экран сложности (партия стартует выбором сложности)
  if (mode === MODES.VS) {
    activeGame.setState(STATE.DIFFICULTY);
    return;
  }
  const target = mode === MODES.PRACTICE_FREE ? practice
    : mode === MODES.PRACTICE_RULES ? practiceRules
    : mode === MODES.VS ? vs
    : mode === MODES.ONLINE ? online
    : null; // null — возврат в главное меню
  // (PRACTICE обработан выше — это выбор варианта, а не режим)
  if (target === null) {
    // уход из онлайн-режима в меню закрывает соединение: иначе сокет
    // остаётся открытым, а входящие сообщения меняют скрытую партию
    if (activeGame === online) online.leave();
    activeGame.setState(STATE.MENU);
    return;
  }
  // переключение на другой режим тоже закрывает онлайн-соединение
  if (activeGame === online && target !== online) online.leave();
  if (target === activeGame) {
    // Повторный выбор того же режима из меню: войти/возобновить в нём.
    if (mode === MODES.ONLINE) target.setState(STATE.ONLINE);
    else if (target.state !== 'play') target.startMatch();
    return;
  }
  activeGame = target;
  UI.game = activeGame;
  activeGame.onStateChange = (s) => UI.onState(s);
  if (target === online) {
    online.onLobbyChange = (l) => UI.renderLobby(l);
    // сетевые уведомления (соперник покинул комнату) — тост поверх игры
    online.onNotice = (t) => UI.showToast(t, 3000);
    // предложение реванша — блок в окне завершения партии
    online.onRematch = (offer) => UI.renderRematch(offer);
  }
  if (mode === MODES.ONLINE) {
    // Экран онлайн-режима; партия начинается только по команде сервера
    // (match:start) — локального старта нет.
    activeGame.setState(STATE.ONLINE);
  } else {
    activeGame.startMatch(); // практики и vs стартуют немедленно
  }
};

// Выбор сложности перед партией Vs Computer (сохраняется в настройках).
UI.onDifficultySelect = (difficulty) => {
  Storage.settings.difficulty = difficulty;
  Storage.saveSettings();
  vs.difficulty = difficulty;
  if (activeGame === vs) {
    vs.startMatch(); // повторный вход: новая партия с новой сложностью
    return;
  }
  activeGame = vs;
  UI.game = vs;
  vs.onStateChange = (s) => UI.onState(s);
  vs.startMatch();
};

// разблокировка AudioContext после первого жеста (автоплей-политика браузеров)
const unlockAudio = () => Audio.unlock();
window.addEventListener('pointerdown', unlockAudio);
window.addEventListener('keydown', unlockAudio);

Input.init(canvas, {
  onPause: () => {
    if (activeGame.state === 'play' || activeGame.state === 'pause') activeGame.pause();
  },
  chargeStart: () => activeGame.beginCharge(Input.mouse.x, Input.mouse.y), // тач-джойстик силы
  chargeEnd: () => activeGame.releaseCharge(),
  chargeCancel: () => activeGame.cancelCharge(),
  // десктопная мышь: клик — Call Shot, drag — натяжка
  pressStart: () => activeGame.beginPress(Input.mouse.x, Input.mouse.y),
  pressDrag: () => activeGame.beginDragCharge(),
  chargeClick: () => activeGame.callClick(Input.mouse.x, Input.mouse.y),
  setPower: (p) => activeGame.setPower(p),
  aimAt: (x, y) => activeGame.aimAt(x, y),
  shoot: () => activeGame.shoot(activeGame.aim.power),
  restart: () => {
    if (activeGame.state === 'play' || activeGame.state === 'pause') activeGame.restartLevel();
  },
});

// Виртуальные сенсорные джойстики (работают только на тач-устройствах)
Input.initJoysticks();
// размещение битка касанием в American 8-Ball (все режимы с ball in hand)
for (const g of [practice, practiceRules, vs, online]) g.init(canvas, Input);

// Масштабирование под окно: canvas занимает весь экран, игровая сцена
// центрируется с сохранением пропорций (фон — на весь экран). На Desktop
// резервируем место под панель HUD (сверху) и панель подсказок (снизу).
// На мобильных (primary pointer coarse) стол ставим ВПЛОТНУЮ к панели: нахлёст
// ~14px под её полупрозрачный край, снизу резерва нет (джойстики лежат
// поверх стола) — стол занимает максимум высоты экрана.

/** Мобильная раскладка — по primary pointer coarse (тач-ноутбук с точным
    курсором получает десктопную компоновку). В окружениях без matchMedia
    (Node-тесты) — false, как и прежний maxTouchPoints-фолбэк. */
function isCoarsePointer() {
  try { return !!window.matchMedia('(pointer: coarse)').matches; }
  catch { return false; }
}

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cw = window.innerWidth;
  const ch = window.innerHeight;
  canvas.width = Math.round(cw * dpr);
  canvas.height = Math.round(ch * dpr);
  let topInset = 0;
  let bottomInset = 0;
  const isTouchDevice = isCoarsePointer();
  const hud = document.getElementById('hud');
  const hudPanel = document.getElementById('hud-panel');
  if (hud && hudPanel && !hud.classList.contains('hidden')) {
    const panelBottom = Math.ceil(hudPanel.getBoundingClientRect().bottom);
    topInset = isTouchDevice
      ? Math.max(0, panelBottom - 8)                // вплотную к панели
      : panelBottom + 6;                            // Desktop: с зазором
  }
  const hint = document.getElementById('controls-hint');
  if (hint && !isTouchDevice) {                     // на тач подсказки скрыты CSS
    const r = hint.getBoundingClientRect();
    if (r.height > 0) bottomInset = Math.ceil(ch - r.top) + 6; // + зазор
  }
  if (isTouchDevice) {
    // мобильный landscape: нижний край сцены подрезается сильнее верхнего
    // (−20px против −8px под панелью HUD) — нижний видимый зазор ≈20px,
    // стол крупнее по высоте. Последние 20px сцены — пустой резерв фона
    // (нижние лузы кончаются на ~602 из 650), стол их не занимает.
    bottomInset = -20;
  }
  Renderer.resize(cw, ch, topInset, bottomInset, isTouchDevice ? 'end' : 'center');
  Input.view = Renderer.view; // точный пересчёт координат мыши/касаний
  Renderer.invalidate(); // фон зависит от размера окна
}
resize();
window.addEventListener('resize', resize);

// Игровой цикл: физика на фиксированном шаге внутри game.update.
let last = performance.now();
let frameFailed = false;
function frame(now) {
  // одна ошибка кадра не должна «вешать» игру бесконечным спамом в консоль:
  // кадр пропускается, ошибка логируется один раз
  if (frameFailed) { requestAnimationFrame(frame); return; }
  try {
    tick(now);
  } catch (e) {
    frameFailed = true;
    console.error('[American 8-Ball] Ошибка игрового кадра:', e);
  }
  requestAnimationFrame(frame);
}

function tick(now) {
  const dt = Math.min((now - last) / 1000, 0.1); // защита от вкладки в фоне
  last = now;

  activeGame.update(dt, Input);
  Input.updateJoystickDOM('left');
  Input.updateJoystickDOM('right');

  // события физики → звук + визуальные эффекты
  if (activeGame.world && activeGame.world.events.length) {
    for (const ev of activeGame.world.events) {
      if (ev.type === 'hit-ball') Audio.hitBall(ev.strength);
      else if (ev.type === 'hit-wall') Audio.hitWall(ev.strength);
      else if (ev.type === 'hit-lip') Audio.hitLip(ev.strength);
      else if (ev.type === 'strike') Audio.strike(ev.strength);
      else if (ev.type === 'pocket') Audio.pocket();
      Renderer.spawnBurst(ev);
    }
    activeGame.world.events.length = 0;
  }

  Renderer.render(activeGame, Input);
  if (activeGame.state === 'play') UI.updateHUD();

  // Курсор Ball-in-Hand: собственная SVG-рука (css-классы #game-canvas):
  // открытая ладонь при наведении/перемещении, сжатый захват при зажатой
  // кнопке (в т.ч. когда биток ещё не подтверждён на недопустимой позиции).
  // Точка хвата курсора совпадает с центром битка. В обычном прицеливании
  // курсор не трогаем; на сенсорных экранах класса не будет (mouse.inside
  // не выставляется касаниями).
  {
    const placingHover = activeGame.placing && Input.mouse.inside;
    const want = !placingHover ? '' : (Input.charging ? 'cue-closed' : 'cue-open');
    if (canvas._cueCursorClass !== want) {
      canvas.classList.remove('cue-open', 'cue-closed');
      if (want) canvas.classList.add(want);
      canvas._cueCursorClass = want;
    }
  }
}
requestAnimationFrame(frame);

// QA-хук для автоматических визуальных тестов (tests/*.html)
window.LBH = {
  practice, practiceRules, vs, online,
  get active() { return activeGame; },
  Renderer, Input, Storage,
};

console.info('[American 8-Ball] Готово.');
