import './helpers/i18n.mjs'; // словари локализации для Node (до UI-проверок)
/**
 * tests/eightball-hud-test.mjs — тесты HUD American 8-Ball (v3, Premium HUD):
 *   H1  practice: hud--eb снят, 8-Ball-элементы скрыты, HUD свободной игры
 *   H2  матч: на панели есть класс hud--eb
 *   H3  до назначения групп: нейтральные точки в обеих плашках, имена
 *   H4  активный игрок: класс active (зелёная рамка) на плашке
 *   H5  после назначения группы: свои 7 шаров у каждого, цвета ballStyle8
 *   H6  забитые шары приглушены, место в ряду сохраняется (7 точек)
 *   H7  восьмёрка появляется в ряду после расчистки группы (ready)
 *   H7b смена хода: рамка переключается, плашки не меняются местами
 *   H7c таймер хода: 60 с, взведён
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
  const classSet = new Set(['hidden']); // HTML по умолчанию: eb-only скрыты
  const el = {
    id,
    dataset: {},
    style: {},
    children: [],
    title: '',
    classList: {
      _set: classSet,
      add(c) { classSet.add(c); },
      remove(c) { classSet.delete(c); },
      contains(c) { return classSet.has(c); },
      toggle(c, force) {
        const has = classSet.has(c);
        const target = force === undefined ? !has : force;
        if (target) classSet.add(c); else classSet.delete(c);
        return target;
      },
    },
    // className синхронизирован с classList (как в реальном DOM):
    // ui.js смешивает присваивание className и classList.add
    get className() { return [...classSet].join(' '); },
    set className(v) {
      classSet.clear();
      for (const c of String(v).split(/\s+/)) if (c) classSet.add(c);
    },
    get textContent() { return this._text ?? ''; },
    set textContent(v) { this._text = v; },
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
const hudBalls = el('hud-balls');
const plate0 = el('hud-eb-p0');
const plate1 = el('hud-eb-p1');
const name0 = el('plate-name-0');
const name1 = el('plate-name-1');
const ballsRow0 = el('plate-balls-0');
const ballsRow1 = el('plate-balls-1');

// ---------- H1: practice — 8-Ball элементы скрыты ----------
practice.startMatch(1);
UI.updateHUD();
check('H1 practice: hud--eb снят', !hudPanel.classList.contains('hud--eb'));
check('H1 practice: hud-eb-status скрыт', status.classList.contains('hidden'));
check('H1 practice: HUD свободной игры (Шары: N)',
  /^Шары: \d+$/.test(hudBalls.textContent), hudBalls.textContent);

// ---------- H2–H3: 8-Ball, разбой: нейтральное состояние до групп ----------
useEightball();
eb.startMatch(12345);
check('H2 hud--eb на панели', hudPanel.classList.contains('hud--eb'));

UI.updateHUD();
check('H3 до групп: 7 нейтральных точек у Игрока 1',
  ballsRow0.children.length === 7 && ballsRow0.children.every?.((d) => d.className.includes('neutral')),
  String(ballsRow0.children.length));
check('H3 до групп: 7 нейтральных точек у Игрока 2',
  ballsRow1.children.length === 7 && ballsRow1.children.every?.((d) => d.className.includes('neutral')),
  String(ballsRow1.children.length));
check('H3 имена игроков в плашках (сохранённое имя; без него — «Игрок»)',
  name0.textContent === 'Игрок' && name1.textContent === 'Игрок',
  `${name0.textContent}|${name1.textContent}`);

// ---------- H4: активный игрок — зелёная рамка (класс active) ----------
check('H4 на разбое активен Игрок 1',
  plate0.classList.contains('active') && !plate1.classList.contains('active'));

// ---------- H5: назначение групп: свои 7 шаров у каждого ----------
eb.match.groups = ['solids', 'stripes'];
eb.match.phase = 'play';
UI.updateHUD();
check('H5 Игрок 1: 7 сплошных шаров',
  ballsRow0.children.length === 7 && ballsRow0.children.every?.((d) => d.className.includes('solid')),
  String(ballsRow0.children.length));
check('H5 Игрок 2: 7 полосатых шаров',
  ballsRow1.children.length === 7 && ballsRow1.children.every?.((d) => d.className.includes('stripe')),
  String(ballsRow1.children.length));
check('H5 цвета из ballStyle8 (шар 1 — жёлтый)',
  ballsRow0.children[0]?.style.background === '#ffce3a', ballsRow0.children[0]?.style.background);

// ---------- H6: забитые шары приглушены, место в ряду сохраняется ----------
eb.match.remaining.solids = [1, 2];
UI.updateHUD();
check('H6 в ряду по-прежнему 7 шаров', ballsRow0.children.length === 7, String(ballsRow0.children.length));
const pottedCount = ballsRow0.children.filter?.((d) => d.className.includes('potted')).length;
check('H6 забитые приглушены (5 из 7)', pottedCount === 5, String(pottedCount));

// ---------- H7: восьмёрка появляется после расчистки группы ----------
check('H7 восьмёрки нет, пока группа не расчищена',
  !ballsRow0.children.some?.((d) => d.className.includes('eight')));
eb.match.remaining.solids = [];
UI.updateHUD();
check('H7 isOnEight() = true после расчистки', eb.isOnEight() === true);
const eightDot = ballsRow0.children.find?.((d) => d.className.includes('eight'));
check('H7 восьмёрка в ряду Игрока 1 и подсвечена (ready)',
  !!eightDot && eightDot.className.includes('ready'),
  eightDot ? eightDot.className : 'нет восьмёрки');
check('H7 у Игрока 2 восьмёрки нет',
  !ballsRow1.children.some?.((d) => d.className.includes('eight')));

// ---------- H7b: смена хода — рамка переключается, плашки не меняются местами ----------
eb.match.currentPlayer = 1;
UI.updateHUD();
check('H7b активен Игрок 2',
  plate1.classList.contains('active') && !plate0.classList.contains('active'));
check('H7b плашки на своих местах (имена не поменялись)',
  name0.textContent === 'Игрок' && name1.textContent === 'Игрок');

// ---------- H7c: таймер хода в HUD ----------
const timerNum = el('turn-timer-num');
check('H7c таймер показывает 60', timerNum.textContent === '60', timerNum.textContent);
check('H7c таймер взведён', eb.turnTime?.armed === true);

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

// ---------- H12–H15: Rules Practice — панель группы в HUD ----------
{
  const { RulesPracticeGame } = await import('../js/practice-rules.js');
  const rp = new RulesPracticeGame();
  rp.startMatch(1);
  rp.confirmCue();
  UI.game = rp;
  rp.onStateChange = (s) => UI.onState(s);
  rp.setState('play');
  rp.match.phase = 'open'; // разбой выполнен, стол открыт

  UI.updateHUD();
  check('H12 RP: панель группы показана (hidden снят)',
    !status.classList.contains('hidden') && !balls.classList.contains('hidden'));
  check('H12 RP: открытый стол — статус СТОЛ ОТКРЫТ',
    status.textContent === 'СТОЛ ОТКРЫТ', status.textContent);
  check('H12 RP: открытый стол — ряд из 14 оставшихся + восьмёрка',
    balls.children.length === 15, String(balls.children.length));
  check('H12 RP: восьмёрка в конце ряда без подсветки (открытый стол)',
    balls.children[14].dataset.num === '8'
    && !balls.children[14].classList.contains('ready'));

  // solids: назначена движком, шар 1 забит
  rp.match.groups = ['solids', 'stripes'];
  rp.match.phase = 'play';
  rp.match.remaining = { solids: [2, 3, 4, 5, 6, 7], stripes: [9, 10, 11, 12, 13, 14, 15] };
  UI.updateHUD();
  check('H13 RP solids: статус СПЛОШНЫЕ 1–7', status.textContent === 'СПЛОШНЫЕ 1–7',
    status.textContent);
  check('H13 RP solids: 7 шаров группы + восьмёрка отдельно',
    balls.children.length === 8, String(balls.children.length));
  check('H13 RP solids: первый шар — забитая 1 (затемнена)',
    balls.children[0].dataset.num === '1' && balls.children[0].classList.contains('potted'));
  check('H13 RP solids: шар 2 на месте, не затемнён',
    balls.children[1].dataset.num === '2' && !balls.children[1].classList.contains('potted'));
  check('H13 RP solids: восьмёрка в конце ряда без подсветки',
    balls.children[7].dataset.num === '8'
    && balls.children[7].classList.contains('eight')
    && !balls.children[7].classList.contains('ready'));

  // stripes: назначена движком, шар 9 забит
  rp.match.groups = ['stripes', 'solids'];
  rp.match.remaining = { solids: [1, 2, 3, 4, 5, 6, 7], stripes: [10, 11, 12, 13, 14, 15] };
  UI.updateHUD();
  check('H14 RP stripes: статус ПОЛОСАТЫЕ 9–15', status.textContent === 'ПОЛОСАТЫЕ 9–15',
    status.textContent);
  check('H14 RP stripes: первый шар — забитая 9 (затемнена)',
    balls.children[0].dataset.num === '9' && balls.children[0].classList.contains('potted'));
  check('H14 RP stripes: шар 10 на месте, не затемнён',
    balls.children[1].dataset.num === '10' && !balls.children[1].classList.contains('potted'));

  // группа расчистена: осталась только финальная восьмёрка (подсвечена)
  rp.match.remaining = { solids: [1, 2, 3, 4, 5, 6, 7], stripes: [] };
  UI.updateHUD();
  check('H15 RP: статус ВОСЬМЁРКА', status.textContent === 'ВОСЬМЁРКА', status.textContent);
  check('H15 RP: восьмёрка подсвечена как финальная цель',
    balls.children[7].dataset.num === '8' && balls.children[7].classList.contains('ready'));

  // возврат в 8-Ball: панель группы снова скрыта
  useEightball();
  eb.startMatch(1);
  UI.updateHUD();
  check('H15 RP: в 8-Ball панель группы скрыта', status.classList.contains('hidden'));
}

console.log(failures === 0
  ? '\nВсе тесты HUD American 8-Ball пройдены.'
  : `\nПровалено проверок: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
