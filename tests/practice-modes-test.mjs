import './helpers/i18n.mjs'; // словари локализации для Node (до UI-проверок)
/**
 * tests/practice-modes-test.mjs — два варианта Practice:
 *   Free Practice  — без правил: любые шары в любые лузы, нет фолов,
 *                    биток возвращается при скрэтче; после 15-го забитого
 *                    шара тренировка завершается автоматически;
 *   Rules Practice — одиночная партия ПО ПРАВИЛАМ 8-Ball: разбой, открытый
 *                    стол, назначение группы, фолы/ball in hand у того же
 *                    игрока (ход не переходит), ранняя восьмёрка — поражение,
 *                    восьмёрка после расчистки группы — победа.
 *
 * Запуск: node tests/practice-modes-test.mjs
 */

import { PracticeGame } from '../js/practice.js';
import { RulesPracticeGame } from '../js/practice-rules.js';

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}`); failures++; }
}

const DT = 1 / 60;

function settle(g, maxFrames = 1300) {
  for (let i = 0; i < maxFrames; i++) {
    g.update(DT, null);
    if (!g.shotInProgress) return true;
  }
  return false;
}

function shootAndSettle(g, angle, power) {
  g.aim.angle = angle;
  g.shoot(power);
  return settle(g);
}

/** Тестовая расстановка: активны только биток и перечисленные шары. */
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

/** Прицел «призрачным шаром»: биток на (300,y) → шар (x,y) в лузу P3. */
function aimGhost(g, ballX, ballY, cueY = 360, pocket = { x: 1028, y: 548 }) {
  const dx = pocket.x - ballX, dy = pocket.y - ballY;
  const d = Math.hypot(dx, dy);
  const gx = ballX - (dx / d) * 28, gy = ballY - (dy / d) * 28;
  g.aim.angle = Math.atan2(gy - cueY, gx - 300);
}

const P3 = { x: 1028, y: 548 }; // нижняя правая луза

// ---------- FP. Free Practice ----------
console.log('FP. Free Practice — без правил');
{
  const g = new PracticeGame();
  g.startMatch(42);
  check('режим practice, без call shot', g.mode === 'practice' && g.callShotEnabled === false);
  check('правила партии отключены (match = null)', g.match === null);
  check('нет фолов и ball in hand', g.lastFoul === null && g.placing === false);
  check('соревновательный таймер хода не тикает', g.turnTime.armed === false);

  // прямое забивание любого шара (на столе остаётся ещё один — партия идёт)
  stage(g, { cue: { x: 300, y: 360 }, balls: [[1, 500, 360], [2, 700, 200]] });
  aimGhost(g, 500, 360);
  g.shoot(0.55);
  settle(g);
  check('шар забит в свободной игре', g.world.balls[1].active === false);
  check('партия продолжается, пока забиты не все шары',
    g.state === 'play' && g.ballsRemaining() === 1);

  // скрэтч: биток в лузу — просто возврат, без фолов (на столе есть шар)
  stage(g, { cue: { x: 300, y: 200 }, balls: [[9, 600, 600]] });
  const cue = g.world.balls[0];
  const ang = Math.atan2(P3.y - cue.y, P3.x - cue.x);
  shootAndSettle(g, ang, 0.9);
  check('скрэтч в свободной игре: биток возвращён на стол',
    g.world.balls[0].active === true && g.placing === false);
  check('скрэтч не считается фолом', g.lastFoul === null && g.state === 'play');

  // перезапуск расстановки
  g.restartLevel();
  check('новая расстановка: все 15 шаров на месте', g.ballsRemaining() === 15);
  check('перезапуск не завершает партию', g.state === 'play');
}

console.log('FP. Завершение Free Practice после 15-го шара');
{
  const g = new PracticeGame();
  g.startMatch(42);
  // 13 шаров уже забиты (в произвольном порядке, восьмёрка среди них —
  // в Free Practice она обычный шар); на столе 2 шара
  for (const b of g.world.balls) if (!b.isCue && b.num !== 14 && b.num !== 8) b.active = false;
  g.world.sleeping = false;

  // 14-й шар: партия ещё продолжается
  stage(g, { cue: { x: 300, y: 360 }, balls: [[14, 500, 360], [8, 700, 200]] });
  aimGhost(g, 500, 360);
  g.shoot(0.55);
  settle(g);
  check('после 14 забитых шаров игра продолжается',
    g.ballsRemaining() === 1 && g.state === 'play');

  // 15-й (последний) шар — здесь восьмёрка, забивается первой/последней —
  // не важно: завершение срабатывает по факту пустого стола
  stage(g, { cue: { x: 300, y: 360 }, balls: [[8, 500, 360]] });
  aimGhost(g, 500, 360);
  g.shoot(0.55);
  settle(g);
  check('после 15-го шара тренировка завершается автоматически', g.state === 'match-over');
  check('результат: все 15 шаров, winner 0', g.matchResult?.winner === 0
    && g.matchResult?.reason === 'practice-complete');
  check('после завершения удары недоступны', g.isAiming === false);
  const strokesBefore = g.strokes;
  g.shoot(0.5);
  check('shoot() после завершения игнорируется', g.strokes === strokesBefore
    && g.state === 'match-over');

  // новая расстановка возвращает тренировку в строй
  g.restartLevel();
  check('новая тренировка: state play, шары на месте', g.state === 'play'
    && g.ballsRemaining() === 15 && g.matchResult === null);
}

// ---------- RP. Rules Practice ----------
console.log('RP. Rules Practice — одиночная партия по правилам');
{
  // RP1: старт и валидация режима
  const g = new RulesPracticeGame();
  g.startMatch(42);
  check('режим practice-rules, с call shot', g.mode === 'practice-rules' && g.callShotEnabled === true);
  check('разбой с шара в руке за линией дома', g.placing && g.match.ballInHand === 'kitchen');
  check('соревновательный таймер хода не тикает', g.turnTime.armed === false);
  g.confirmCue();
  g.match.phase = 'open'; // разбой выполнен (WPA: разбой не назначает группы)

  // RP2: результативный удар при открытом столе назначает группу
  stage(g, { cue: { x: 300, y: 360 }, balls: [[1, 500, 360]] });
  aimGhost(g, 500, 360);
  g.shoot(0.55);
  settle(g);
  check('шар забит по правилам', g.world.balls[1].active === false);
  check('группа назначена движком по забитому шару (solids)',
    g.match.groups[0] === 'solids' && g.match.phase === 'play');
  check('ход остаётся у единственного игрока', g.match.currentPlayer === 0);
  check('фола нет, ball in hand снят', g.lastFoul === null && g.match.ballInHand === null);
  check('статус: продолжение удара за игроком', g.state === 'play');

  // RP3: промах → фол «нет контакта», ball in hand У ТОГО ЖЕ игрока
  stage(g, { cue: { x: 300, y: 250 }, balls: [[2, 900, 500]] });
  g.aim.angle = Math.atan2(150 - 250, 900 - 300) + 0.4; // мимо всех шаров
  g.shoot(0.4);
  settle(g);
  check('промах → фол', g.lastFoul === 'no-contact');
  check('шар в руке после фола', g.match.ballInHand === 'anywhere' && g.placing === true);
  check('после фола ход НЕ переходит (тренировка одиночная)',
    g.match.currentPlayer === 0);
}

console.log('RP. Назначение stripes первым забитым шаром (реальный движок)');
{
  const g = new RulesPracticeGame();
  g.startMatch(42);
  g.confirmCue();
  g.match.phase = 'open'; // разбой выполнен
  stage(g, { cue: { x: 300, y: 360 }, balls: [[9, 500, 360]] });
  aimGhost(g, 500, 360);
  g.shoot(0.55);
  settle(g);
  check('полосатый забит, движок назначил stripes',
    g.world.balls[9].active === false && g.match.groups[0] === 'stripes'
    && g.match.phase === 'play');
  check('ход у игрока 0, ball in hand нет',
    g.match.currentPlayer === 0 && g.match.ballInHand === null);
}

console.log('RP. Открытый стол и первый контакт');
{
  const g = new RulesPracticeGame();
  g.startMatch(42);
  g.confirmCue();
  g.match.phase = 'open'; // разбой выполнен
  stage(g, { cue: { x: 300, y: 250 }, balls: [[9, 500, 250]] });
  g.aim.angle = 0;
  g.shoot(0.45); // контакт без забития: стол остаётся открытым
  settle(g);
  check('первый контакт по полосатому легален при открытом столе',
    g.lastFoul === null && g.match.groups[0] === null && g.match.phase === 'open');
}

console.log('RP. Выбор группы при забитии шаров обеих групп');
{
  const g = new RulesPracticeGame();
  g.startMatch(42);
  g.confirmCue();
  // Имитация завершённого удара, забившего шары ОБЕИХ групп при открытом
  // столе: движок требует решение (group-choice) — тренировка назначает
  // группу автоматически по первому забитому шару.
  g.match.phase = 'open'; // разбой выполнен
  stage(g, { cue: { x: 300, y: 360 }, balls: [] });
  g.shoot(0.3);
  g._preActive = new Set([1, 9]);       // забиты 1 и 9
  g.world.balls[1].active = false;
  g.world.balls[9].active = false;
  g.world.trace = { firstContact: 1, cueRails: 1, objectRailBalls: new Set([9]) };
  g.finishShot();
  check('решение не ждёт игрока (выбирать некому)',
    g.match.pending === null && g.getDecision() === null);
  check('группа назначена по первому забитому шару (1 → solids)',
    g.match.groups[0] === 'solids' && g.match.phase === 'play');
  check('ход у игрока 0', g.match.currentPlayer === 0);
}

console.log('RP. Неправильный разбой — игрок принимает позицию сам');
{
  const g = new RulesPracticeGame();
  g.startMatch(42);
  g.confirmCue();
  // слабый разбой без забития и без 4 бортов → illegal-break → движок
  // ждёт решение «соперника»; в тренировке решение принимает сам игрок
  g.aim.angle = Math.atan2(
    g.world.balls[1].y - g.world.balls[0].y,
    g.world.balls[1].x - g.world.balls[0].x,
  );
  g.shoot(0.3); // контакт с пирамидой без забития и без 4 бортов
  settle(g);
  check('решение не ждёт игрока', g.match.pending === null && g.getDecision() === null);
  check('фол разбоя принят: биток в доме у того же игрока',
    g.lastFoul === 'illegal-break' && g.match.ballInHand === 'kitchen'
    && g.match.currentPlayer === 0 && g.match.phase === 'open');
}

console.log('RP. Восьмёрка раньше времени — поражение');
{
  // при открытом столе
  const g = new RulesPracticeGame();
  g.startMatch(42);
  g.confirmCue();
  g.match.phase = 'open'; // разбой выполнен
  stage(g, { cue: { x: 300, y: 360 }, balls: [[8, 500, 360]] });
  aimGhost(g, 500, 360);
  g.shoot(0.55);
  settle(g);
  check('ранняя восьмёрка (открытый стол) — партия завершена поражением',
    g.state === 'match-over');
  check('причина: eight-too-early, победитель — не игрок',
    g.matchResult?.reason === 'eight-too-early' && g.matchResult?.winner === 1);
  check('после поражения удары недоступны', g.isAiming === false);
}

console.log('RP. Восьмёрка после расчистки группы — победа');
{
  const g = new RulesPracticeGame();
  g.startMatch(42);
  g.confirmCue();
  // состояние правил: группа solids назначена и полностью забита,
  // полосатые на столе (в тренировке они не мешают финальной восьмёрке)
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  g.match.remaining = {
    solids: [],
    stripes: [9, 10, 11, 12, 13, 14, 15],
  };
  g.match.ballInHand = null;
  stage(g, { cue: { x: 300, y: 360 }, balls: [[8, 500, 360]] });
  check('статус «на восьмой»', g.isOnEight() === true);
  aimGhost(g, 500, 360);
  g.shoot(0.55);
  settle(g);
  check('легальная восьмёрка — победа', g.state === 'match-over');
  check('результат: winner 0, eight-pocketed',
    g.matchResult?.winner === 0 && g.matchResult?.reason === 'eight-pocketed');
}

console.log('RP. Перезапуск тренировки');
{
  const g = new RulesPracticeGame();
  g.startMatch(7);
  g.confirmCue();
  g.startMatch(7);
  check('перезапуск: новая партия с разбоя', g.state === 'play' && g.match.shotCount === 0
    && g.matchResult === null && g.match.ballInHand === 'kitchen'
    && g.match.groups[0] === null && g.match.phase === 'break');
}

// ---------- RP vs матч: тренировка не смешана с официальным матчем ----------
console.log('RP. Изоляция от официального матча WPA');
{
  const g = new RulesPracticeGame();
  g.startMatch(42);
  g.confirmCue();
  stage(g, { cue: { x: 300, y: 360 }, balls: [[1, 500, 360], [9, 520, 380]] });
  g.aim.angle = 0;
  g.shoot(0.8);
  settle(g);
  check('решения не ждут игрока после удара', g.getDecision() === null && g.match.pending === null);
  check('ход всегда у игрока 0', g.match.currentPlayer === 0);
  check('игрок один: playerName без индекса', g.playerName(0) === 'Игрок');
}

if (failures) {
  console.error(`\nТесты режимов Practice провалены: ${failures}.`);
  process.exit(1);
}
console.log('\nВсе проверки режимов Practice пройдены.');
