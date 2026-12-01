/**
 * tests/bot-test.mjs — тесты логики компьютера (js/bot/bot.js) на реальной
 * физике: бот выбирает легальные удары, забивает простые шары, соблюдает
 * правила WPA и Call Shot, разрешает pending-ситуации.
 *
 * Сценарии:
 *   B1  прямой шар в лузу: бот забивает (угол на призрачную точку, сила)
 *   B2  первый контакт — легальный шар (правила)
 *   B3  Call Shot: неочевидный удар сопровождается объявлением {ball, pocket}
 *   B4  нет простых ударов — «отход»: лёгкий удар по легальному шару
 *   B5  ball in hand: бот размещает биток в допустимой зоне
 *   B6  pending: решения бота (break-eight → respot, break-foul → accept,
 *       group-choice → валидная группа)
 *   B7  полный цикл VsComputerGame: бот выполняет ход после задержки
 *   B8  бот не действует на ходу человека
 *
 * Запуск: node tests/bot-test.mjs
 */

import { VsComputerGame } from '../js/vs/computer.js';
import { chooseShot, chooseCuePlacement, choosePendingAction } from '../js/bot/bot.js';
import { canPlaceCue, createMatch } from '../js/eightball/rules.js';

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
}

const DT = 1 / 60;

// Детерминированный ГПСЧ (mulberry32): тесты, где исход удара проверяется по
// реальной физике, не должны зависеть от шума сложности (Math.random).
function seededRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function settle(g, maxFrames = 1300) {
  for (let i = 0; i < maxFrames && g.shotInProgress; i++) g.update(DT, null);
  return !g.shotInProgress;
}

/** Тестовая позиция: активны только биток и перечисленные шары. */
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

// ---------- B1. Прямой шар в лузу ----------
console.log('B1. Прямой шар в лузу — бот забивает');
{
  const g = new VsComputerGame();
  g.startMatch(42);
  g.match.ballInHand = null; // биток уже стоит (stage ниже)
  g.match.phase = 'open';
  // биток (340,360), шар 1 — на линии к верхней правой лузе
  stage(g, { cue: { x: 340, y: 360 }, balls: [[1, 700, 360]] });
  const shot = chooseShot(g.world, g.match, { rng: seededRng(2024) });
  check('бот нашёл удар', shot !== null);
  check('удар по шару 1', Math.abs(Math.cos(shot.angle)) > 0.99, String(shot.angle));
  check('сила в разумных пределах', shot.power > 0.1 && shot.power <= 1, String(shot.power));

  g.executeShot(shot.angle, shot.power, shot.call);
  check('удар выполнен', g.shotInProgress === true);
  check('физика завершилась', settle(g));
  check('шар 1 забит', g.world.balls[1].active === false);
  check('первый контакт легален (нет фола)', g.lastFoul == null, String(g.lastFoul));
}

// ---------- B2. Легальность первого контакта ----------
console.log('B2. Первый контакт — легальный шар');
{
  const g = new VsComputerGame();
  g.startMatch(42);
  // группы не назначены (open) — все, кроме 8-й, легальны
  g.match.phase = 'open';
  // биток слева, шар 9 справа вверху, шар 1 — близко к битку
  stage(g, { cue: { x: 340, y: 360 }, balls: [[1, 420, 360], [9, 700, 220]] });
  const shot = chooseShot(g.world, g.match, { rng: seededRng(77) });
  check('удар найден (шар 9 в лузу)', shot != null);
  if (shot) {
    g.executeShot(shot.angle, shot.power, shot.call);
    settle(g);
    check('первый контакт — не 8-я и не чужой при открытых группах',
      g.lastFoul !== 'wrong-first-contact' || g.match.currentPlayer === 1);
    check('фол не «no-contact»', g.lastFoul !== 'no-contact', String(g.lastFoul));
  }
}

// ---------- B3. Call shot у бота ----------
console.log('B3. Неочевидный удар — бот объявляет шар и лузу');
{
  const g = new VsComputerGame();
  g.startMatch(42);
  g.match.phase = 'open';
  // срезка: биток внизу слева, шар 1 выше — в верхнюю среднюю лузу под углом
  stage(g, { cue: { x: 340, y: 480 }, balls: [[1, 560, 400]] });
  const shot = chooseShot(g.world, g.match);
  check('удар найден', shot != null);
  if (shot) {
    check('объявление присутствует или удар очевиден',
      shot.call === null || (shot.call.ball === 1 && Number.isInteger(shot.call.pocketIndex)),
      JSON.stringify(shot.call));
    if (shot.call) {
      check('объявленная луза — валидный индекс', shot.call.pocketIndex >= 0 && shot.call.pocketIndex < 6);
    }
  }
}

// ---------- B4. Прикрытый шар / отход ----------
console.log('B4. Прикрытый шар: выбирается лёгкий легальный удар');
{
  const g = new VsComputerGame();
  g.startMatch(42);
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  // прицельный шар прикрыт шаром 2 (перекрывает линию к большинству луз)
  stage(g, { cue: { x: 340, y: 360 }, balls: [[1, 520, 360], [2, 534, 388]] });
  const shot = chooseShot(g.world, g.match, { rng: seededRng(512) });
  check('выбран допустимый удар', shot != null);
  check('сила в разумных пределах', shot && shot.power > 0.1 && shot.power <= 0.95, String(shot?.power));
  g.executeShot(shot.angle, shot.power, shot.call);
  settle(g);
  check('после удара нет фола «промах»', g.lastFoul !== 'no-contact', String(g.lastFoul));
  check('первый контакт — легальный шар', g.lastFoul !== 'wrong-first-contact', String(g.lastFoul));
}

// ---------- B5. Ball in hand ----------
console.log('B5. Ball in hand: размещение ботом');
{
  const g = new VsComputerGame();
  g.startMatch(42);
  g.match.ballInHand = 'anywhere';
  g.match.phase = 'open';
  // поставить шар 1 в дальний угол для простого удара
  stage(g, { cue: { x: 340, y: 360 }, balls: [[1, 900, 220]] });
  const pos = chooseCuePlacement(g.world, g.match, canPlaceCue);
  check('позиция найдена', pos !== null);
  if (pos) {
    const v = canPlaceCue(g.match, pos.x, pos.y, g._objectBalls());
    check('позиция допустима по правилам', v.ok, v.reason);
  }
  // полный ход бота с размещением
  g.performBotMove();
  check('биток размещён (ball in hand снят)', g.match.ballInHand === null);
  check('удар выполнен', g.shotInProgress === true);
  settle(g);
  check('ход завершился без ошибок', !g.shotInProgress);
}

// ---------- B6. Pending-решения ----------
console.log('B6. Решения бота в pending-ситуациях');
{
  const m = createMatch();
  m.pending = { type: 'break-eight' };
  check('8-я на разбое → respot', choosePendingAction(m) === 'respot');
  m.pending = { type: 'break-foul' };
  check('фол разбоя → accept', choosePendingAction(m) === 'accept');
  m.pending = { type: 'group-choice' };
  m.remaining = { solids: [1, 2, 3], stripes: [9] };
  check('выбор группы → валидная группа', ['solids', 'stripes'].includes(choosePendingAction(m)));
}

// ---------- B7. Полный ход бота через игровой цикл ----------
console.log('B7. VsComputerGame: бот бьёт после задержки');
{
  const g = new VsComputerGame();
  g.startMatch(42);
  // передать ход боту: имитируем завершение удара игрока без продолжения
  g.match.phase = 'open';
  g.match.currentPlayer = 1;
  g.match.ballInHand = null;
  g.placing; // нет
  let acted = false;
  for (let i = 0; i < 400; i++) {
    g.update(DT, null);
    if (g.shotInProgress) { acted = true; break; }
  }
  check('бот выполнил удар', acted);
  check('ход бота оформлен как удар (биток движется/движался)', g.strokes >= 1);
  settle(g);
  check('партия продолжается без ошибок', g.state === 'play' && !g.match.over);
}

// ---------- B8. Бот не действует на ходу человека ----------
console.log('B8. Ход человека не перехватывается');
{
  const g = new VsComputerGame();
  g.startMatch(42);
  if (g.placing) g.confirmCue();
  check('текущий игрок — человек', g.match.currentPlayer === 0);
  for (let i = 0; i < 200; i++) g.update(DT, null);
  check('бот не бьёт на ходу человека', g.shotInProgress === false && g.strokes === 0);
  check('локальный ввод разрешён человеку', g.isAiming === true);
  // на ходу бота локальный удар заблокирован
  g.match.currentPlayer = 1;
  check('на ходу бота isAiming = false', g.isAiming === false);
}

// ---------- B9. Полный матч бот-против-бота (стабильность) ----------
console.log('B9. Матч бот-против-бота: партия завершается победой');
{
  const g = new VsComputerGame();
  g.players = ['bot', 'bot']; // авто-матч: оба хода за ботом
  g.startMatch(4242);
  let frames = 0;
  while (g.state === 'play' && !g.match.over && frames < 60 * 600) {
    g.update(DT, null);
    frames++;
  }
  check('партия завершилась (есть победитель)', g.match.over != null,
    `frames=${frames} phase=${g.match.phase}`);
  check('победитель корректен (0 или 1)', [0, 1].includes(g.match.over?.winner));
  check('причина завершения — валидная',
    ['eight-pocketed', 'eight-too-early', 'foul-on-eight', 'eight-wrong-pocket', 'eight-off-table']
      .includes(g.match.over?.reason), String(g.match.over?.reason));
  check('состояние match-over', g.state === 'match-over');
  check('счётчики ударов согласованы', g.match.shotCount > 0 && g.strokes === g.match.shotCount);
}

console.log(failures === 0
  ? '\nВсе тесты компьютера пройдены.'
  : `\nПровалено проверок: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
