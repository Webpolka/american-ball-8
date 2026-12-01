/**
 * tests/eightball-hud-test.mjs — тесты HUD American 8-Ball (v2):
 *   H1  practice: hud--eb снят, 8-Ball-элементы скрыты, HUD свободной игры
 *   H2  матч: на панели есть класс hud--eb
 *   H3  статус стола: разбой/открытый → «ОТКРЫТ СТОЛ»
 *   H4  мини-шары при открытом столе: обе группы, цвета из ballStyle8
 *   H5  после назначения группы: только своя группа
 *   H6  мини-шары обновляются без устаревшего DOM
 *   H7  восьмёрка: ready только после расчистки группы (isOnEight)
 *   H8  сообщение фола + ball in hand: показывается и исчезает после
 *       размещения битка (нет устаревших сообщений)
 *   H9  сообщение подавлено при pending (панель решения уже показывает)
 *   H10 переключение 8-Ball → practice: HUD возвращается к свободной игре
 *   H11 причина фола lastFoul сбрасывается ударом без фола
 *
 * Запуск: node tests/eightball-hud-test.mjs
 */

// ---------- Минимальные заглушки DOM (как в app-smoke) ----------
const noop = () => {};

function makeElement(id = '') {
  const listeners = {};
  const el = {
    id,
    dataset: {},
    style: {},
    children: [],
    textContent: '',
    title: '',
    classList: {
      _set: new Set(['hidden']), // HTML по умолчанию: eb-only скрыты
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
    trigger(type, ev = {}) { (listeners[type] ??= []).forEach((fn) => fn(ev)); },
    appendChild(child) { this.children.push(child); return child; },
    set innerHTML(v) { this.children = []; },
    get innerHTML() { return ''; },
    setAttribute: noop,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
    click() { (listeners.click ?? []).forEach((fn) => fn()); },
  };
  return el;
}

const elements = new Map();
const el = (id) => {
  if (!elements.has(id)) elements.set(id, makeElement(id));
  return elements.get(id);
};

globalThis.window = { addEventListener: noop, dispatchEvent: noop, devicePixelRatio: 1, localStorage: { getItem: () => null, setItem: () => {} } };
globalThis.document = {
  getElementById: (id) => el(id),
  querySelectorAll: () => [],
  createElement: () => makeElement(),
};
globalThis.performance = { now: () => Date.now() };

// ---------- Импорт приложения ----------
const { PracticeGame } = await import('../js/practice.js');
const { EightBallGame } = await import('../js/eightball/game.js');
const { UI } = await import('../js/ui.js');
const { Storage } = await import('../js/storage.js');

let failures = 0;
const check = (name, cond, detail) => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
};

// ---------- Каркас: Practice + EightBallGame + UI ----------
Storage.init();
const practice = new PracticeGame();
const eb = new EightBallGame();
UI.init(practice, Storage, null); // audio не нужен для HUD

/** Переключить UI на 8-Ball (как main.js при смене режима). */
function useEightball() {
  UI.game = eb;
  eb.onStateChange = (s) => UI.onState(s);
}

function usePractice() {
  UI.game = practice;
  practice.onStateChange = (s) => UI.onState(s);
}

const hudPanel = el('hud-panel');
const status = el('hud-eb-status');
const balls = el('hud-eb-balls');
const eight = el('hud-eb-eight');
const hudBalls = el('hud-balls');

// ---------- H1: practice — 8-Ball элементы скрыты ----------
practice.startMatch(1);
UI.updateHUD();
check('H1 practice: hud--eb снят', !hudPanel.classList.contains('hud--eb'));
check('H1 practice: hud-eb-status скрыт', status.classList.contains('hidden'));
check('H1 practice: HUD свободной игры (Шары: N)',
  /^Шары: \d+$/.test(hudBalls.textContent), hudBalls.textContent);

// ---------- H2–H4: 8-Ball, разбой/открытый стол ----------
useEightball();
eb.startMatch(12345);
check('H2 hud--eb на панели', hudPanel.classList.contains('hud--eb'));

UI.updateHUD();
check('H3 статус на разбое — ОТКРЫТ СТОЛ', status.textContent === 'ОТКРЫТ СТОЛ', status.textContent);

const dots = balls.children;
check('H4 открытый стол: 14 мини-шаров', dots.length === 14, String(dots.length));
check('H4 мини-шар 1 — сплошной жёлтый (ballStyle8)',
  dots[0]?.className.includes('solid') && dots[0]?.style.background === '#ffce3a',
  `${dots[0]?.className}|${dots[0]?.style.background}`);
check('H4 мини-шар 9 — полосатый с жёлтой полосой',
  dots[7]?.className.includes('stripe') && dots[7]?.style.background.includes('#ffce3a'),
  `${dots[7]?.className}|${dots[7]?.style.background}`);
check('H4 мини-шары обеих групп (сплошные и полосатые)',
  dots.some?.((d) => d.className.includes('solid')) &&
  dots.some?.((d) => d.className.includes('stripe')),
  'нет обеих групп');
check('H4 ход: Игрок 1', hudBalls.textContent === 'Ход: Игрок 1', hudBalls.textContent);

// ---------- H5–H6: назначение группы ----------
eb.match.groups = ['solids', 'stripes'];
eb.match.phase = 'play';
UI.updateHUD();
const solidDots = balls.children;
check('H5 статус — СПЛОШНЫЕ', status.textContent === 'СПЛОШНЫЕ', status.textContent);
check('H5 только своя группа: 7 мини-шаров', solidDots.length === 7, String(solidDots.length));
check('H5 все сплошные', solidDots.every?.((d) => d.className.includes('solid')));

// обновление состава без устаревшего DOM
eb.match.remaining.solids = [1, 2];
UI.updateHUD();
check('H6 после забития — 2 мини-шара', balls.children.length === 2, String(balls.children.length));

// ---------- H7: восьмёрка ----------
check('H7 восьмёрка недоступна — без ready', !eight.classList.contains('ready'));
eb.match.remaining.solids = [];
UI.updateHUD();
check('H7 isOnEight() = true после расчистки', eb.isOnEight() === true);
check('H7 восьмёрка ready', eight.classList.contains('ready'));
check('H7 статус группы сохранён', status.textContent === 'СПЛОШНЫЕ');

// ---------- H8: фол + ball in hand → тост поверх игры (не в HUD-панели) ----------
const toast = el('game-toast');
eb.match.remaining.solids = [1, 2];
eb.match.ballInHand = 'anywhere';
eb.lastFoul = 'scratch';
UI.updateHUD();
check('H8 сообщение фола показано (тост)',
  !toast.classList.contains('hidden') && toast.textContent.includes('Биток в лузе'),
  toast.textContent);
check('H8 ball in hand в сообщении', toast.textContent.includes('Шар в руке'), toast.textContent);
check('H8 панель HUD без элемента сообщений',
  !hudPanel.children.some((c) => c.id === 'hud-eb-message'));

eb.match.ballInHand = null; // биток размещён — движок правил снял ballInHand
eb.lastFoul = null;
UI.updateHUD();
check('H8 сообщение не дублируется после размещения (тост живёт свой срок)',
  toast.textContent.includes('Биток в лузе'), toast.textContent);

// авто-исчезновение тоста
UI.showToast('временное', 30);
check('H8 тост виден сразу', !toast.classList.contains('hidden'));
await new Promise((r) => setTimeout(r, 80));
check('H8 тост исчезает сам (~3 с по умолчанию, здесь 30 мс)',
  toast.classList.contains('hidden'), toast.textContent);

// новое сообщение заменяет предыдущее
UI.showToast('первое', 5000);
UI.showToast('второе', 30);
check('H8 новое сообщение заменяет предыдущее', toast.textContent === 'второе',
  toast.textContent);
await new Promise((r) => setTimeout(r, 80));

// смена состояния игры/экрана НЕ гасит активный тост раньше его срока
// (например, «СОПЕРНИК ПОКИНУЛ КОМНАТУ» при авто-возврате в лобби)
UI.showToast('долгий тост', 5000);
UI._hideToast(); // имитация _hideToast из onState при смене экрана
check('H8 активный тост не скрыт сменой состояния', !toast.classList.contains('hidden'));
UI._toastUntil = Date.now() - 1; // срок вышел — cleanup-вызов скрывает
UI._hideToast();
check('H8 после истечения срока cleanup скрывает тост', toast.classList.contains('hidden'));

// ---------- H9: pending подавляет сообщение (показывает панель решения) ----------
eb.match.ballInHand = 'kitchen';
eb.match.pending = { type: 'break-foul' };
eb.lastFoul = 'illegal-break';
UI.updateHUD();
check('H9 при pending новое сообщение не показывается',
  toast.textContent !== 'Фол: неправильный разбой · Шар в руке: кухня', toast.textContent);
eb.match.pending = null;
eb.match.ballInHand = null;

// ---------- H10: возврат в Practice ----------
usePractice();
UI.updateHUD();
check('H10 practice: hud--eb снят', !hudPanel.classList.contains('hud--eb'));
check('H10 practice: HUD свободной игры прежний',
  /^Шары: \d+$/.test(hudBalls.textContent), hudBalls.textContent);

// ---------- H11: lastFoul сбрасывается ударом без фола ----------
useEightball();
eb.startMatch(777);
// биток за линией дома — подтвердим размещение перед ударом
if (eb.placing) eb.confirmCue();
// легальный разбой: полная сила строго по апексу пирамиды
const cue = eb.world.balls[0];
const apex = eb.world.balls[1];
eb.aim.angle = Math.atan2(apex.y - cue.y, apex.x - cue.x);
eb.lastFoul = 'scratch'; // имитация предыдущего фола
eb.shoot(1.0);
for (let i = 0; i < 1300 && eb.shotInProgress; i++) eb.update(1 / 60, null);
check('H11 удар завершился', !eb.shotInProgress);
check('H11 lastFoul после легального разбоя — null', eb.lastFoul === null, String(eb.lastFoul));

console.log(failures === 0
  ? '\nВсе тесты HUD American 8-Ball пройдены.'
  : `\nПровалено проверок: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
