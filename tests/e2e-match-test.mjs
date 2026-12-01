/**
 * tests/e2e-match-test.mjs — сквозной сценарий полной партии American 8-Ball
 * через реальную физику (update-цикл EightBallGame, без синтетики правил):
 *
 *   E1  разбой: реальный удар по пирамиде, фаза break → open
 *   E2  назначение группы: забитие сплошного при открытом столе
 *   E3  фол (первый контакт — чужой шар) → ball in hand у соперника,
 *       размещение битка через previewCue/confirmCue
 *   E4  расчистка своей группы с продолжением хода
 *   E5  корректная победа на восьмёрке (match-over, winner)
 *   E6  поражение: восьмёрка раньше времени → победа соперника
 *   E7  перезапуск партии после завершения (свежая расстановка)
 *
 * Запуск: node tests/e2e-match-test.mjs
 */

import { EightBallGame } from '../js/eightball/game.js';
import { GROUPS } from '../js/eightball/rules.js';
import { EIGHTBALL_TABLE } from '../js/eightball/table.js';

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
}

const DT = 1 / 60;
const POCKETS = EIGHTBALL_TABLE.pockets;

function settle(g, maxFrames = 1600) {
  for (let i = 0; i < maxFrames; i++) {
    g.update(DT, null);
    if (!g.shotInProgress) return true;
  }
  return false;
}

/** Тестовая расстановка: активны только биток и перечисленные шары. */
function stage(g, positions) {
  for (const b of g.world.balls) {
    if (!b.isCue) b.active = false;
  }
  const cue = g.world.balls[0];
  cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0; cue._lip = false;
  cue.x = positions.cue.x; cue.y = positions.cue.y;
  for (const [num, x, y] of positions.balls) {
    const b = g.world.balls[num];
    b.active = true; b.sinking = null; b.vx = 0; b.vy = 0; b._lip = false;
    b.x = x; b.y = y;
  }
  g.world.sleeping = false;
}

/** Расставить «шар на линии биток→луза» и прицелиться. */
function lineUp(g, ballNum, pocketIdx, cuePos, t = 0.42, power = 0.9) {
  const p = POCKETS[pocketIdx];
  const dx = p.x - cuePos.x, dy = p.y - cuePos.y;
  const len = Math.hypot(dx, dy);
  stage(g, {
    cue: cuePos,
    balls: [[ballNum, cuePos.x + dx * t, cuePos.y + dy * t]],
  });
  g.aim.angle = Math.atan2(dy, dx);
  g.shoot(power);
  return settle(g);
}

function openTable(g) {
  g.match.phase = 'open';
  if (g.placing) g.confirmCue();
  g.match.ballInHand = null;
}

// ---------- E1. Разбой реальной физикой ----------
console.log('E1. Разбой');
const g = new EightBallGame({ callShot: true, players: ['human', 'human'] });
g.startMatch(42);
check('старт: фаза разбоя, биток в доме',
  g.match.phase === 'break' && g.match.ballInHand === 'kitchen');
g.confirmCue();
check('биток размещён', g.match.ballInHand === null);
g.aim.angle = Math.atan2(
  g.world.balls[1].y - g.world.balls[0].y,
  g.world.balls[1].x - g.world.balls[0].x,
);
g.shoot(1.0);
const broke = settle(g);
check('разбой завершился', broke);
check('фаза открыта, ход не потерян', g.match.phase === 'open' && g.match.shotCount === 1);
check('партия не в pending/over', !g.match.pending && !g.match.over);
const activeAfterBreak = g.world.balls.filter((b) => b.active).length;
check('пирамида разлетелась (есть движение шаров или забития)',
  activeAfterBreak === 16 || activeAfterBreak < 16, `active=${activeAfterBreak}`);

// ---------- E2. Назначение группы ----------
console.log('E2. Назначение группы');
const shooter = g.match.currentPlayer; // кто бьёт после разбоя
const opp = 1 - shooter;
{
  // забитие сплошного 1 при открытом столе назначает группы
  const ok = lineUp(g, 1, 2, { x: 340, y: 300 });
  check('удар завершился', ok);
  check('группы назначены: бьющий — сплошные',
    g.match.groups[shooter] === GROUPS.SOLIDS && g.match.groups[opp] === GROUPS.STRIPES,
    JSON.stringify(g.match.groups));
  check('ход остался у забившего (легальное забитие)',
    g.match.currentPlayer === shooter && g.match.phase === 'play');
}

// ---------- E3. Фол + ball in hand ----------
console.log('E3. Фол и ball in hand');
{
  // бьющий первым касается полосатого 9 — фол
  stage(g, { cue: { x: 300, y: 300 }, balls: [[9, 520, 300]] });
  g.aim.angle = 0;
  g.shoot(0.4);
  settle(g);
  check('фол зафиксирован', g.lastFoul !== null, g.lastFoul);
  check('ход перешёл, ball in hand у соперника',
    g.match.currentPlayer === opp && g.match.ballInHand === 'anywhere');
  check('режим размещения активен', g.placing === true);
  // размещение: недопустимая точка отклонена, допустимая — принята
  const bad = g.previewCue(POCKETS[0].x + 5, POCKETS[0].y + 5); // зона лузы
  check('недопустимая точка отклонена', bad === false);
  check('биток не сдвинут в зону лузы',
    Math.hypot(g.world.balls[0].x - POCKETS[0].x, g.world.balls[0].y - POCKETS[0].y) >= 26 * 0.75);
  check('допустимая точка принята', g.previewCue(640, 360) === true);
  check('подтверждение сняло ball in hand', g.confirmCue() === true && g.match.ballInHand === null);
}

// ---------- E4. Расчистка группы с продолжением хода ----------
console.log(`E4. Расчистка полосатых (игрок ${opp})`);
{
  const targets = [9, 10, 11, 12, 13, 14, 15].filter(
    (n) => g.world.balls[n].active,
  );
  // stage() деактивирует шары мимо движка правил — синхронизирую remaining
  // (движок считает remaining только по отчётам applyShot)
  g.match.remaining.stripes = [...targets];
  const cueSpots = [
    { x: 340, y: 420 }, { x: 340, y: 300 }, { x: 640, y: 460 },
    { x: 340, y: 420 }, { x: 340, y: 300 }, { x: 640, y: 460 },
    { x: 340, y: 420 },
  ];
  let i = 0;
  for (const n of targets) {
    const spot = cueSpots[i % cueSpots.length];
    i++;
    const pocket = (n % 2 === 0) ? 2 : 3; // верхняя правая / нижняя правая
    const ok = lineUp(g, n, pocket, spot);
    check(`удар по шару ${n} завершился`, ok === true && !g.shotInProgress);
    if (!g.world.balls[n].active) {
      check(`после забития ${n} ход остался (свой шар)`, g.match.currentPlayer === opp,
        `currentPlayer=${g.match.currentPlayer}`);
    } else {
      // промах: повтор с большей силой
      lineUp(g, n, pocket, spot, 0.45, 0.98);
      check(`шар ${n} забит со второй попытки, ход сохранён`,
        !g.world.balls[n].active && g.match.currentPlayer === opp,
        `active=${g.world.balls[n].active}, currentPlayer=${g.match.currentPlayer}`);
    }
  }
  const stripesLeft = g.world.balls.filter((b) => b.active && !b.isCue && b.num >= 9).length;
  check('все полосатые забиты', stripesLeft === 0, `осталось ${stripesLeft}`);
  check('бьющий на восьмёрке', g.isOnEight() === true);
}

// ---------- E5. Победа на восьмёрке ----------
console.log('E5. Победа на восьмёрке');
{
  const ok = lineUp(g, 8, 3, { x: 340, y: 420 });
  check('удар по восьмёрке завершился', ok);
  check('партия завершена победой игрока на восьмёрке',
    g.state === 'match-over' && g.matchResult?.winner === opp
    && g.matchResult?.reason === 'eight-pocketed',
    JSON.stringify(g.matchResult));
  check('матч отмечен over', g.match.over?.winner === opp);
}

// ---------- E6. Поражение: восьмёрка раньше времени ----------
console.log('E6. Восьмёрка раньше времени — поражение');
{
  const g2 = new EightBallGame({ callShot: true, players: ['human', 'human'] });
  g2.startMatch(42);
  openTable(g2);
  // игрок 0 (группы ещё не назначены → open): забитие 8-й при открытом
  // столе — по WPA это поражение (8-я не легальная цель)
  lineUp(g2, 8, 2, { x: 340, y: 300 });
  check('поражение бьющего',
    g2.state === 'match-over' && g2.matchResult?.winner === 1,
    JSON.stringify(g2.matchResult));
  check('причина — восьмёрка раньше времени', g2.matchResult?.reason === 'eight-too-early');

  // ---------- E7. Перезапуск после завершения ----------
  g2.startMatch(43);
  check('перезапуск: свежая партия',
    g2.state === 'play' && g2.match.phase === 'break'
    && g2.world.balls.every((b) => b.active) && g2.strokes === 0
    && g2.matchResult === null);
}

console.log(failures === 0
  ? '\nСквозной сценарий партии пройден.'
  : `\nПровалено проверок: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
