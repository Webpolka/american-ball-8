import './helpers/i18n.mjs'; // словари локализации для Node (до UI-проверок)
/**
 * tests/app-smoke.mjs — интеграционная проверка каркаса v2 в Node без
 * браузера: минимальные заглушки DOM/Canvas + переключение режимов
 * (Practice Free/Rules / Vs Computer / Online) + реальный main.js.
 * Запуск: node tests/app-smoke.mjs
 */

// ---------- Минимальные заглушки DOM ----------
const noop = () => {};

function makeCtx() {
  return new Proxy({}, {
    get(target, prop) {
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') {
        return (...args) => ({ addColorStop: noop });
      }
      return noop;
    },
    set() { return true; },
  });
}

function makeElement(id = '') {
  const listeners = {};
  const el = {
    id,
    dataset: {},
    style: {},
    children: [],
    textContent: '',
    title: '',
    value: '',
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); },
      toggle(c, force) {
        const has = this._set.has(c);
        const target = force === undefined ? !has : force;
        if (target) this._set.add(c); else this._set.delete(c);
        return target;
      },
    },
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    removeEventListener: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
    trigger(type, ev = {}) { (listeners[type] ??= []).forEach((fn) => fn(ev)); },
    appendChild(child) { this.children.push(child); return child; },
    set innerHTML(v) { this.children = []; },
    get innerHTML() { return ''; },
    setAttribute: noop,
    toggleAttribute: noop,
    getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 40, width: 1280, height: 720 }),
    click() { (listeners.click ?? []).forEach((fn) => fn()); },
  };
  return el;
}

const elements = new Map();
function el(id) {
  if (!elements.has(id)) elements.set(id, makeElement(id));
  return elements.get(id);
}

const canvas = el('game-canvas');
canvas.width = 1280; canvas.height = 720;
canvas.getContext = () => makeCtx();

const storageData = new Map();
globalThis.window = {
  addEventListener: noop,
  dispatchEvent: noop,
  devicePixelRatio: 1,
  localStorage: {
    getItem: (k) => storageData.get(k) ?? null,
    setItem: (k, v) => storageData.set(k, v),
  },
};
globalThis.document = {
  addEventListener: noop, // visibilitychange и пр. (фоновый цикл main.js)
  getElementById: (id) => (id === 'game-canvas' ? canvas : el(id)),
  querySelectorAll: () => [],
  createElement: (tag) => {
    const e = makeElement();
    if (tag === 'canvas') {
      e.width = 300; e.height = 150;
      e.getContext = () => makeCtx();
    }
    return e;
  },
};
globalThis.performance = { now: () => Date.now() };

// ---------- Импорт модулей ----------
const { PracticeGame } = await import('../js/practice.js');
const { RulesPracticeGame } = await import('../js/practice-rules.js');
const { VsComputerGame } = await import('../js/vs/computer.js');
const { OnlineGame } = await import('../js/net/online.js');
const { Storage } = await import('../js/storage.js');
const { Audio } = await import('../js/audio.js');
const { UI } = await import('../js/ui.js');
const { Input } = await import('../js/input.js');
const { Renderer } = await import('../js/renderer.js');
const { STATE } = await import('../js/states.js');

let rafCb = null; // назначается при импорте main.js (раздел 6)
let failures = 0;
const check = (name, cond, detail) => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
};

Storage.init();
Renderer.init(canvas);
Audio.init(Storage.settings);

// ---------- Каркас как в main.js ----------
const practice = new PracticeGame();
const practiceRules = new RulesPracticeGame();
const vs = new VsComputerGame({ difficulty: Storage.settings.difficulty });
const online = new OnlineGame();
let activeGame = practice;

UI.init(practice, Storage, Audio);
UI.onModeSwitch = (mode) => {
  if (mode === 'practice') { activeGame.setState(STATE.PRACTICE_SELECT); return; }
  if (mode === 'vs') { activeGame.setState(STATE.DIFFICULTY); return; }
  const target = mode === 'practice-free' ? practice
    : mode === 'practice-rules' ? practiceRules
    : mode === 'vs' ? vs
    : mode === 'online' ? online
    : null;
  if (target === null) { activeGame.setState(STATE.MENU); return; }
  if (target === activeGame) {
    if (mode === 'online') target.setState(STATE.ONLINE);
    else if (target.state !== 'play') target.startMatch();
    return;
  }
  activeGame = target;
  UI.game = activeGame;
  activeGame.onStateChange = (s) => UI.onState(s);
  if (mode === 'online') activeGame.setState(STATE.ONLINE);
  else activeGame.startMatch();
};
UI.onDifficultySelect = (difficulty) => {
  Storage.settings.difficulty = difficulty;
  Storage.saveSettings();
  vs.difficulty = difficulty;
  if (activeGame === vs) { vs.startMatch(); return; }
  activeGame = vs;
  UI.game = vs;
  vs.onStateChange = (s) => UI.onState(s);
  vs.startMatch();
};

const handler = (g) => ({
  onPause: () => { if (g.state === 'play' || g.state === 'pause') g.pause(); },
  chargeStart: () => g.beginCharge(Input.mouse.x, Input.mouse.y),
  chargeEnd: () => g.releaseCharge(),
  chargeCancel: () => g.cancelCharge(),
  setPower: (p) => g.setPower(p),
  aimAt: (x, y) => g.aimAt(x, y),
  shoot: () => g.shoot(g.aim.power),
  restart: () => { if (g.state === 'play' || g.state === 'pause') g.restartLevel(); },
});

// ---------- 1. Free Practice ----------
console.log('1. Free Practice');
UI.onModeSwitch('practice');
check('practice: открыт экран выбора варианта', activeGame.state === STATE.PRACTICE_SELECT);
UI.onModeSwitch('practice-free');
check('practice: партия идёт', activeGame === practice && practice.state === 'play' && practice.world !== null);
check('practice: биток сразу на столе', practice.isAiming === true);
practice.aim.angle = 0;
practice.shoot(0.5);
check('practice: удар выполняется', practice.shotInProgress);
for (let i = 0; i < 1300 && practice.shotInProgress; i++) practice.update(1 / 60, null);
check('practice: удар завершается', !practice.shotInProgress);
UI.game = practice;
UI.updateHUD();
check('practice: HUD свободной тренировки', el('hud-level').textContent === 'СВОБОДНАЯ ТРЕНИРОВКА');

// ---------- 2. Rules Practice ----------
console.log('2. Rules Practice');
UI.onModeSwitch('practice-rules');
check('rules: активна тренировка по правилам', UI.game === practiceRules && practiceRules.state === 'play');
check('rules: один игрок, Call Shot добровольный', practiceRules.players[0] === 'human' && practiceRules.callShotEnabled === true);
check('rules: разбой начинается с шара в руке (за линией дома)',
  practiceRules.placing === true && practiceRules.match.ballInHand === 'kitchen');
practiceRules.confirmCue();
practiceRules.aim.angle = 0;
practiceRules.shoot(0.7);
check('rules: удар выполняется', practiceRules.shotInProgress);
for (let i = 0; i < 1300 && practiceRules.shotInProgress; i++) practiceRules.update(1 / 60, null);
check('rules: удар завершается без ошибок', !practiceRules.shotInProgress && practiceRules.match !== null);
check('rules: ход не передаётся второму игроку', practiceRules.match.currentPlayer === 0);
UI.updateHUD();
check('rules: HUD тренировки по правилам', el('hud-level').textContent === 'ТРЕНИРОВКА ПО ПРАВИЛАМ');
check('rules: Call Shot доступен добровольно', practiceRules.callShotEnabled === true);

// ---------- 3. Vs Computer ----------
console.log('3. Vs Computer');
UI.onModeSwitch('vs');
check('vs: сначала экран сложности, партия не начата',
  activeGame.state === STATE.DIFFICULTY && vs.world === null);
UI.onDifficultySelect('hard');
check('vs: сложность выбрана и сохранена', vs.difficulty === 'hard' && Storage.settings.difficulty === 'hard');
check('vs: партия начата', vs.state === 'play' && vs.match !== null);
check('vs: игрок 0 — человек, игрок 1 — бот', vs.players[0] === 'human' && vs.players[1] === 'bot');
vs.confirmCue();
vs.aim.angle = 0;
vs.shoot(1);
check('vs: разбой выполняется', vs.shotInProgress);
for (let i = 0; i < 1300 && vs.shotInProgress; i++) vs.update(1 / 60, null);
check('vs: разбой завершён', !vs.shotInProgress);
UI.updateHUD();
check('vs: HUD 8-Ball на панели', el('hud-panel').classList.contains('hud--eb'));

// ---------- 4. Online ----------
console.log('4. Online');
UI.onModeSwitch('online');
check('online: активная игра сменилась', UI.game === online);
check('online: партия НЕ начата без сервера', online.world === null && online.state !== 'play');
check('online: подключение недоступно (честно)', online.connectionAvailable === false);
const created = await online.createRoom();
check('online: createRoom возвращает false', created === false);
check('online: статус error с сообщением', online.net.status === 'error');
UI.onState(online.state);
check('online: экран показывает статус', el('online-status').textContent.length > 0);

// ---------- 5. Возврат в меню и повторные запуски ----------
console.log('5. Повторные запуски');
UI.onModeSwitch(null);
check('возврат в меню: экран меню', UI.game.state === STATE.MENU);
UI.onModeSwitch('practice');
check('повторно: экран выбора practice', activeGame.state === STATE.PRACTICE_SELECT);
UI.onModeSwitch('practice-free');
check('повторный запуск practice — партия идёт', UI.game === practice && UI.game.state === 'play');
UI.onModeSwitch(null);
UI.onModeSwitch('vs');
check('повторный вход в vs — снова экран сложности', activeGame.state === STATE.DIFFICULTY);
UI.onDifficultySelect('easy');
check('повторный запуск vs — новая партия, сложность сменилась',
  vs.state === 'play' && vs.difficulty === 'easy' && vs.match.shotCount === 0);

function hudPanelHasEb() { return el('hud-panel').classList.contains('hud--eb'); }
void hudPanelHasEb;

// ---------- 6. main.js: полный каркас ----------
console.log('6. main.js (реальный)');
{
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
  check('main.js: кампания и уровни полностью удалены',
    !src.includes('game.js') && !src.includes('levels.js') && !src.includes("from './game.js'"));
  check('main.js: четыре режима создаются',
    src.includes('PracticeGame') && src.includes('RulesPracticeGame')
    && src.includes('VsComputerGame') && src.includes('OnlineGame'));
  // один цикл: ровно 2 вызова rAF(loopRaf) — самопродление внутри loopRaf
  // и старт; таймерные тики воркера/интервала в rAF не вмешиваются
  check('main.js: ровно один цикл requestAnimationFrame',
    (src.match(/requestAnimationFrame\(loopRaf\)/g) ?? []).length === 2
    && !/requestAnimationFrame\(frame\)/.test(src));

  globalThis.requestAnimationFrame = (fn) => { rafCb = fn; return 1; };
  await import('../js/main.js');
  check('main.js: загружается без ошибок и планирует кадр', typeof rafCb === 'function');
  let ok = true;
  try { for (let t = 0; t < 3; t++) rafCb(1000 + t * 16); } catch (e) { ok = false; console.error(e.message); }
  check('main.js: кадры в меню выполняются без ошибок', ok);

  ok = true;
  try {
    UI.onModeSwitch('practice');        // экран выбора
    UI.onModeSwitch('practice-free');   // старт свободной тренировки
    const act = UI.game;
    check('main.js: активной стала свободная тренировка', act?.mode === 'practice' && act.state === 'play');
    act.world.events.push({ type: 'hit-ball', x: 0, y: 0, strength: 100 });
    rafCb(1100);
    check('main.js: кадр с событием физики — без ошибок, буфер очищен', act.world.events.length === 0);
    UI.onModeSwitch('practice-rules');
    check('main.js: переключение в Rules Practice', UI.game?.mode === 'practice-rules');
    UI.onModeSwitch('vs');
    check('main.js: переход в vs открывает экран сложности', UI.game.state === STATE.DIFFICULTY);
    UI.onDifficultySelect('medium');
    check('main.js: выбор сложности запускает партию', UI.game === mainVs() && UI.game.state === 'play');
    UI.onModeSwitch(null);
    rafCb(1200);
    check('main.js: возврат в меню, кадры идут', ok);
  } catch (e) { ok = false; console.error(e.message); }

  check('QA-хук window.LBH содержит четыре режима',
    typeof globalThis.window.LBH === 'object' && 'practice' in globalThis.window.LBH
    && 'practiceRules' in globalThis.window.LBH
    && 'vs' in globalThis.window.LBH && 'online' in globalThis.window.LBH);
}
function mainVs() { return globalThis.window.LBH.vs; }

// ---------- 7. Скины шаров: только eb ----------
console.log('7. Скины');
{
  UI.onModeSwitch('practice');       // экран выбора
  UI.onModeSwitch('practice-free');  // свободная тренировка
  rafCb(1300);
  check('спрайты шаров строятся скином eb', Renderer.ballSprites.has('eb|1'));
  check('спрайт битка eb', Renderer.ballSprites.has('eb|cue'));
}

if (failures) {
  console.error(`\nИнтеграционный тест провален: ${failures} ошибок.`);
  process.exit(1);
}
console.log('\nВсе интеграционные проверки пройдены.');
