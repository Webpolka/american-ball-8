/**
 * tests/practice-modes-test.mjs — два варианта Practice:
 *   Free Practice  — без правил: любые шары в любые лузы, нет фолов,
 *                    биток возвращается при скрэтче, перезапуск расстановки;
 *   Rules Practice — одиночная тренировка по правилам: фолы (первый контакт,
 *                    промах, скрэтч, нет борта), ball in hand, ранняя
 *                    восьмёрка → выставление, победа после расчистки стола.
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

// Биток (300,360) → шар (500,360) → нижняя правая луза (1028,548):
// продолжение линии (300,360)→(500,360) — y=360, мимо лузы 4 (548).
// Забивание возможно косым ударом; для Free Practice важен сам факт.
const P3 = { x: 1028, y: 548 }; // нижняя правая

// ---------- FP. Free Practice ----------
console.log('FP. Free Practice — без правил');
{
  const g = new PracticeGame();
  g.startMatch(42);
  check('режим practice, без call shot', g.mode === 'practice' && g.callShotEnabled === false);
  check('правила партии отключены (match = null)', g.match === null);
  check('нет фолов и ball in hand', g.lastFoul === null && g.placing === false);

  // прямое забивание любого шара
  stage(g, { cue: { x: 300, y: 360 }, balls: [[1, 500, 360]] });
  g.aim.angle = Math.atan2(P3.y - 360, P3.x - 500) * 0; // прицел прямо на шар
  void g;
  // прицелимся так, чтобы шар 1 ушёл в нижнюю правую: ghost-точка
  const ball = g.world.balls[1];
  const dx = P3.x - ball.x, dy = P3.y - ball.y;
  const d = Math.hypot(dx, dy);
  const gx = ball.x - (dx / d) * 28, gy = ball.y - (dy / d) * 28;
  g.aim.angle = Math.atan2(gy - 360, gx - 300);
  g.shoot(0.55);
  settle(g);
  check('шар забит в свободной игре', g.world.balls[1].active === false);
  check('нет смены состояния match-over', g.state === 'play');

  // скрэтч: биток в лузу — просто возврат, без фолов
  stage(g, { cue: { x: 300, y: 200 }, balls: [] });
  // прямой удар в нижнюю правую лузу вдоль диагонали
  const cue = g.world.balls[0];
  const ang = Math.atan2(P3.y - cue.y, P3.x - cue.x);
  shootAndSettle(g, ang, 0.9);
  check('скрэтч в свободной игре: биток возвращён на стол',
    g.world.balls[0].active === true && g.placing === false);
  check('скрэтч не считается фолом', g.lastFoul === null && g.state === 'play');

  // перезапуск расстановки
  const before = g.ballsRemaining();
  g.restartLevel();
  check('новая расстановка: все 15 шаров на месте', g.ballsRemaining() === 15 && before <= 15);
  check('перезапуск не завершает партию', g.state === 'play');
}

// ---------- RP. Rules Practice ----------
console.log('RP. Rules Practice — тренировка по правилам');
{
  // RP1: старт и валидация режима
  const g = new RulesPracticeGame();
  g.startMatch(42);
  check('режим practice-rules, с call shot', g.mode === 'practice-rules' && g.callShotEnabled === true);
  check('разбой с шара в руке за линией дома', g.placing && g.match.ballInHand === 'kitchen');
  g.confirmCue();

  // RP2: забитие шара — ход остаётся у игрока, фола нет
  stage(g, { cue: { x: 300, y: 360 }, balls: [[1, 500, 360]] });
  const b1 = g.world.balls[1];
  const d1 = Math.hypot(P3.x - b1.x, P3.y - b1.y);
  const g1x = b1.x - ((P3.x - b1.x) / d1) * 28, g1y = b1.y - ((P3.y - b1.y) / d1) * 28;
  g.aim.angle = Math.atan2(g1y - 360, g1x - 300);
  g.shoot(0.55);
  settle(g);
  check('шар забит по правилам', g.world.balls[1].active === false);
  check('ход остаётся у единственного игрока', g.match.currentPlayer === 0);
  check('фола нет, ball in hand снят', g.lastFoul === null && g.match.ballInHand === null);
  check('партия не завершена забитием обычного шара', g.state === 'play');

  // RP3: промах → фол «нет контакта», ball in hand
  stage(g, { cue: { x: 300, y: 250 }, balls: [[2, 900, 500]] });
  g.aim.angle = Math.atan2(150 - 250, 900 - 300) + 0.4; // мимо всех шаров
  g.shoot(0.4);
  settle(g);
  check('промах → фол', g.lastFoul === 'no-contact');
  check('шар в руке после фола', g.match.ballInHand === 'anywhere' && g.placing === true);

  // RP4: первым задет чужой... в тренировке все шары «свои» — фола нет;
  // проверяем, что первый контакт ЛЮБОГО объектного шара легален
  g.previewCue(320, 200); g.confirmCue();
  stage(g, { cue: { x: 300, y: 250 }, balls: [[9, 500, 250]] });
  g.aim.angle = 0;
  g.shoot(0.65); // достаточная сила: после контакта полосатый коснётся борта
  settle(g);
  check('первый контакт по полосатому легален (стол всегда открыт)',
    g.lastFoul === null && g.match.groups[0] === null);

  // RP5: восьмёрка раньше времени → выставление на точку, шар в руке
  stage(g, { cue: { x: 300, y: 360 }, balls: [[8, 500, 360], [3, 700, 200]] });
  const b8 = g.world.balls[8];
  const d8 = Math.hypot(P3.x - b8.x, P3.y - b8.y);
  const g8x = b8.x - ((P3.x - b8.x) / d8) * 28, g8y = b8.y - ((P3.y - b8.y) / d8) * 28;
  g.aim.angle = Math.atan2(g8y - 360, g8x - 300);
  g.shoot(0.55);
  settle(g);
  check('восьмёрка возвращена на стол (забита раньше времени)',
    g.world.balls[8].active === true);
  check('поражения в тренировке нет', g.state === 'play' && g.match.over === null);
  check('после ранней восьмёрки — шар в руке', g.match.ballInHand === 'anywhere');

  // RP6: расчищаем стол и забиваем восьмёрку → тренировка завершена
  // (нужные шары убираем со стола, оставляя только восьмёрку)
  g.previewCue(300, 300); g.confirmCue();
  for (const b of g.world.balls) {
    if (!b.isCue && b.num !== 8) b.active = false;
  }
  g.match.remaining = { solids: [], stripes: [] };
  stage(g, { cue: { x: 300, y: 360 }, balls: [[8, 500, 360]] });
  g.aim.angle = Math.atan2(g8y - 360, g8x - 300);
  g.shoot(0.55);
  settle(g);
  check('тренировка завершена', g.state === 'match-over');
  check('результат: winner 0, reason training-complete',
    g.matchResult?.winner === 0 && g.matchResult?.reason === 'training-complete');

  // RP7: перезапуск тренировки сбрасывает всё
  g.startMatch(7);
  check('перезапуск: новая партия с разбоя', g.state === 'play' && g.match.shotCount === 0
    && g.matchResult === null && g.match.ballInHand === 'kitchen');
}

// ---------- RP vs матч: тренировка не смешана с официальными правилами ----------
console.log('RP. Изоляция от официального матча WPA');
{
  const g = new RulesPracticeGame();
  g.startMatch(42);
  g.confirmCue();
  // в тренировке не бывает pending-решений и смены бьющего
  stage(g, { cue: { x: 300, y: 360 }, balls: [[1, 500, 360], [9, 520, 380]] });
  g.aim.angle = 0;
  g.shoot(0.8);
  settle(g);
  check('нет решений (выбор группы) в тренировке', g.getDecision() === null && g.match.pending === null);
  check('ход всегда у игрока 0', g.match.currentPlayer === 0);
  check('игрок один: playerName без индекса', g.playerName(0) === 'Игрок');
}

if (failures) {
  console.error(`\nТесты режимов Practice провалены: ${failures}.`);
  process.exit(1);
}
console.log('\nВсе проверки режимов Practice пройдены.');
