import './helpers/i18n.mjs'; // словари локализации для Node (до UI-проверок)
/**
 * tests/match-over-test.mjs — определение победителя и проигравшего.
 *
 *   W1  человек забил восьмёрку правильно → победа человека (winner 0);
 *   W2  человек забил восьмёрку с нарушением (рано) → победа компьютера;
 *   W3  восьмёрка не в объявленной лузе → победа соперника бьющего;
 *   W4  бот забил восьмёрку правильно → победа компьютера (winner 1);
 *   W5  бот забил восьмёрку с нарушением → победа человека;
 *   W6  восьмёрка с фолом (движок правил, синтетический отчёт);
 *   W7  статус HUD с точки зрения локального игрока (перспектива);
 *   W8  текст экрана завершения: названы победитель И проигравший,
 *       причина однозначно связана с нарушившим;
 *   W9  текст экрана: победа человека / поражение человека — заголовок.
 *
 * Запуск: node tests/match-over-test.mjs
 */

import { EightBallGame } from '../js/eightball/game.js';
import { VsComputerGame } from '../js/vs/computer.js';
import { applyShot, createMatch } from '../js/eightball/rules.js';
import { Storage } from '../js/storage.js';
import { Audio } from '../js/audio.js';
import { UI } from '../js/ui.js';

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
}

const DT = 1 / 60;

function settle(g, maxFrames = 1300) {
  for (let i = 0; i < maxFrames; i++) {
    g.update(DT, null);
    if (!g.shotInProgress) return true;
  }
  return false;
}

function stage(g, positions) {
  for (const b of g.world.balls) {
    if (!b.isCue) b.active = false;
  }
  const cue = g.world.balls[0];
  cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0;
  cue.x = positions.cue.x; cue.y = positions.cue.y;
  for (const [num, x, y] of positions.balls) {
    const b = g.world.balls[num];
    b.active = true; b.sinking = null; b.vx = 0; b.vy = 0;
    b.x = x; b.y = y;
  }
  g.world.sleeping = false;
}

const P3 = { x: 1028, y: 548 }; // нижняя правая луза (индекс 3)
const P4 = { x: 640, y: 552 };  // нижняя средняя луза (индекс 4)

/** Поставить партию в состояние «игрок на восьмёрке». */
function onEight(g, player = 0) {
  g.match.phase = 'play';
  g.match.currentPlayer = player;
  // у бьющего своя группа расчищена, у соперника остался один шар
  g.match.groups = player === 0 ? ['solids', 'stripes'] : ['stripes', 'solids'];
  g.match.remaining = { solids: [], stripes: [11] };
  g.match.ballInHand = null;
}

/** Заглушки DOM для UI (минимум для showMatchOver). */
function setupUI(game) {
  const noop = () => {};
  const mk = (id = '') => ({
    id, dataset: {}, style: {}, textContent: '', children: [],
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); },
      toggle(c, f) { const h = this._s.has(c); const t = f === undefined ? !h : f; if (t) this._s.add(c); else this._s.delete(c); return t; },
    },
    addEventListener: noop, appendChild(c) { this.children.push(c); return c; },
    querySelector: () => null, querySelectorAll: () => [],
    set innerHTML(v) { this.children = []; }, get innerHTML() { return ''; },
  });
  const cache = new Map();
  globalThis.document = {
    getElementById: (id) => { if (!cache.has(id)) cache.set(id, mk(id)); return cache.get(id); },
    querySelector: () => null, // ui.js использует scoped-селекторы экранов
    querySelectorAll: () => [],
    createElement: (t) => mk(t),
  };
  globalThis.window ??= { addEventListener: noop, dispatchEvent: noop, devicePixelRatio: 1, localStorage: { getItem: () => null, setItem: noop } };
  const canvas = mk('game-canvas');
  canvas.getContext = () => new Proxy({}, { get: (t, p) => (p.includes('Gradient') ? () => ({ addColorStop: noop }) : noop), set: () => true });
  Storage.init();
  const audio = { click: noop, win: noop, setPaused: noop, init: noop, applySettings: noop };
  audio.init = noop;
  UI.init(game, Storage, audio);
  return UI;
}

// ────────────────── W1. Человек забил восьмёрку правильно ──────────────────
console.log('W1. Человек: правильная восьмёрка');
{
  const g = new VsComputerGame({ difficulty: 'medium' });
  g.startMatch(42);
  onEight(g, 0);
  stage(g, { cue: { x: 300, y: 360 }, balls: [[8, 500, 360]] });
  // Call Shot прямо на столе: шар → луза
  check('выбор шара и лузы', g.callSelectBall(500, 360) && g.callSelectPocket(P3.x, P3.y)
    && g.manualCall?.ball === 8 && g.manualCall?.pocketIndex === 3);
  const b8 = g.world.balls[8];
  const d = Math.hypot(P3.x - b8.x, P3.y - b8.y);
  const gx = b8.x - ((P3.x - b8.x) / d) * 28, gy = b8.y - ((P3.y - b8.y) / d) * 28;
  g.aim.angle = Math.atan2(gy - 360, gx - 300);
  g.shoot(0.55);
  settle(g);
  check('партия завершена', g.state === 'match-over');
  check('победитель — человек (однозначный winner)', g.matchResult?.winner === 0);
  check('причина — правильная восьмёрка', g.matchResult?.reason === 'eight-pocketed');
}

// ────────────────── W2. Человек забил восьмёрку рано ──────────────────
console.log('W2. Человек: восьмёрка раньше времени');
{
  const g = new VsComputerGame({ difficulty: 'medium' });
  g.startMatch(42);
  // у игрока ещё есть шары группы
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  g.match.remaining = { solids: [3, 5], stripes: [11] };
  g.match.ballInHand = null;
  stage(g, { cue: { x: 300, y: 360 }, balls: [[8, 500, 360]] });
  const b8 = g.world.balls[8];
  const d = Math.hypot(P3.x - b8.x, P3.y - b8.y);
  const gx = b8.x - ((P3.x - b8.x) / d) * 28, gy = b8.y - ((P3.y - b8.y) / d) * 28;
  g.aim.angle = Math.atan2(gy - 360, gx - 300);
  g.shoot(0.55);
  settle(g);
  check('партия завершена', g.state === 'match-over');
  check('победитель — компьютер (нарушил человек)', g.matchResult?.winner === 1);
  check('причина — восьмёрка раньше времени', g.matchResult?.reason === 'eight-too-early');
}

// ────────────────── W3. Восьмёрка не в объявленной лузе ──────────────────
console.log('W3. Восьмёрка не в объявленной лузе');
{
  const g = new VsComputerGame({ difficulty: 'medium' });
  g.startMatch(42);
  onEight(g, 0);
  stage(g, { cue: { x: 300, y: 360 }, balls: [[8, 500, 360]] });
  g.callSelectBall(500, 360);
  g.callSelectPocket(P4.x, P4.y); // объявлена НИЖНЯЯ СРЕДНЯЯ
  // а забьём в нижнюю правую (3)
  const b8 = g.world.balls[8];
  const d = Math.hypot(P3.x - b8.x, P3.y - b8.y);
  const gx = b8.x - ((P3.x - b8.x) / d) * 28, gy = b8.y - ((P3.y - b8.y) / d) * 28;
  g.aim.angle = Math.atan2(gy - 360, gx - 300);
  g.shoot(0.55);
  settle(g);
  check('партия завершена', g.state === 'match-over');
  check('победитель — компьютер', g.matchResult?.winner === 1);
  check('причина — не в объявленной лузе', g.matchResult?.reason === 'eight-wrong-pocket');
}

// ────────────────── W4/W5. Бот забивает/нарушает ──────────────────
console.log('W4–W5. Ход бота');
{
  // штатная проверенная геометрия: биток (300,300) → шар (441.99,348.37) → луза 3
  const BREAK_ANGLE = Math.atan2(248, 728);

  // бот забивает правильно → победа компьютера
  const g = new VsComputerGame({ difficulty: 'hard' });
  g.startMatch(42);
  onEight(g, 1);
  stage(g, { cue: { x: 300, y: 300 }, balls: [[8, 441.99, 348.37]] });
  const ok = g.executeShot(BREAK_ANGLE, 0.6, { ball: 8, pocketIndex: 3 });
  settle(g);
  check('удар бота выполнен', ok);
  check('победитель — компьютер (winner 1)', g.matchResult?.winner === 1 && g.state === 'match-over');

  // бот забивает рано → победа человека
  const g2 = new VsComputerGame({ difficulty: 'hard' });
  g2.startMatch(42);
  g2.match.phase = 'play';
  g2.match.currentPlayer = 1;
  g2.match.groups = ['stripes', 'solids'];
  g2.match.remaining = { solids: [3, 5], stripes: [11] }; // у бота есть шары
  g2.match.ballInHand = null;
  stage(g2, { cue: { x: 300, y: 300 }, balls: [[8, 441.99, 348.37]] });
  g2.executeShot(BREAK_ANGLE, 0.6, { ball: 8, pocketIndex: 3 });
  settle(g2);
  check('бот нарушил — победитель человек (winner 0)', g2.matchResult?.winner === 0);
  check('причина — восьмёрка раньше времени', g2.matchResult?.reason === 'eight-too-early');
}

// ────────────────── W6. Восьмёрка с фолом (движок) ──────────────────
console.log('W6. Фол при забитии восьмёрки (движок правил)');
{
  const s = createMatch();
  s.phase = 'play';
  s.groups = ['solids', 'stripes'];
  s.remaining = { solids: [], stripes: [11] }; // игрок 0 на восьмёрке
  const { state, result } = applyShot(s, {
    firstContact: 8,
    pocketed: [8],
    pocketedIn: { 8: 3 },
    cuePocketed: true, // скрэтч одновременно с восьмёркой
    cueOffTable: false,
    objectOffTable: [],
    railsAfterContact: { cue: 0, object: 0 },
    called: null,
  });
  check('поражение бьющего, победа соперника', state.over?.winner === 1 && result.loss);
  check('причина — фол при забитии восьмёрки', state.over?.reason === 'foul-on-eight');
}

// ────────────────── W7–W9. Экран завершения и HUD ──────────────────
console.log('W7–9. Экран завершения партии');
{
  const game = new VsComputerGame({ difficulty: 'medium' });
  const ui = setupUI(game);
  game.startMatch(42);

  // W7: человек победил
  game.matchResult = { winner: 0, reason: 'eight-pocketed' };
  game.setState('match-over');
  ui.showMatchOver();
  check('заголовок — ПОБЕДА (человек победил)',
    ui.els.moTitle.textContent === 'ПОБЕДА');
  check('победитель назван по имени (отдельная строка)',
    ui.els.moWinner.textContent.includes('Победил: Игрок'));
  check('проигравший назван по имени (отдельная строка)',
    ui.els.moLoser.textContent.includes('Проиграл: Компьютер'));
  check('причина привязана к победителю (он забил)',
    ui.els.moReason.textContent.includes('Игрок забил восьмёрку по правилам'));

  // W8: человек нарушил — компьютер победил
  game.matchResult = { winner: 1, reason: 'eight-too-early' };
  game.setState('match-over');
  ui.showMatchOver();
  check('заголовок — ПОРАЖЕНИЕ (человек проиграл)',
    ui.els.moTitle.textContent === 'ПОРАЖЕНИЕ');
  check('победитель — компьютер', ui.els.moWinner.textContent.includes('Победил: Компьютер'));
  check('проигравший — игрок', ui.els.moLoser.textContent.includes('Проиграл: Игрок'));
  check('причина привязана к нарушившему (игроку)',
    ui.els.moReason.textContent.includes('Игрок забил восьмёрку раньше времени'));
  check('нет ложного «Компьютер забил восьмёрку»',
    !ui.els.moReason.textContent.includes('Компьютер забил'));

  // W8b: неверная луза у бота
  game.matchResult = { winner: 0, reason: 'eight-wrong-pocket' };
  game.setState('match-over');
  ui.showMatchOver();
  check('причина — бот забил не в ту лузу',
    ui.els.moReason.textContent.includes('Компьютер забил восьмёрку не в объявленную лузу'));

  // W9: перспектива онлайн-игрока (локальный игрок = 1)
  const onlineLike = new VsComputerGame({ difficulty: 'medium' });
  const ui2 = setupUI(onlineLike);
  onlineLike.net = { myIndex: 1 };
  onlineLike.startMatch(42);
  onlineLike.matchResult = { winner: 1, reason: 'eight-pocketed' };
  onlineLike.setState('match-over');
  ui2.showMatchOver();
  check('online: локальный игрок (1) победил — ПОБЕДА',
    ui2.els.moTitle.textContent === 'ПОБЕДА');

  // W7-статус HUD: поражение/победа с точки зрения локального игрока
  const g3 = new VsComputerGame({ difficulty: 'medium' });
  g3.startMatch(42);
  g3.match.over = { winner: 1, reason: 'eight-pocketed' };
  check('статус HUD: локальный игрок проиграл', g3.statusText() === 'Поражение');
  g3.match.over = { winner: 0, reason: 'eight-pocketed' };
  check('статус HUD: локальный игрок победил', g3.statusText() === 'Победа!');
}
