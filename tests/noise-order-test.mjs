/**
 * tests/noise-order-test.mjs — порядок «шум → валидация» в chooseShot.
 *
 * Регрессия к аудиту: раньше applyNoise применялся ПОСЛЕ пробной симуляции,
 * поэтому исполненный (зашумлённый) угол мог задеть шар, стоящий рядом с
 * чистой траекторией. Теперь шумный вариант проверяется симуляцией до
 * исполнения; при нелегальном первом контакте или скрэтче происходит откат
 * к проверенному чистому удару.
 *
 *   N1  easy/прямой: шумная траектория задевает посторонний шар (fc=9),
 *       chooseShot откатывается к чистому удару, исполненный удар легален
 *       и забивает;
 *   N2  easy: безопасный шум по-прежнему применяется (бот не безошибочен,
 *       промах по лузе возможен), первый контакт остаётся легальным;
 *   N3  medium/прямой: то же, что N1, для шума medium;
 *   N4  medium/банк: шумный вариант банки задевает посторонний шар —
 *       откат к чистому банковскому удару, исполненный банк забивает;
 *   N5  результат детерминирован при фиксированном rng;
 *   N6  hard остаётся точным: шум = 0, исполняется валидированный удар;
 *   N7  слепое пятно pathClear устранено: препятствие в последних Rpx перед
 *       ghost отсекается геометрией, выбирается другой легальный удар.
 *
 * Запуск: node tests/noise-order-test.mjs
 */

import { chooseShot, simulateShot } from '../js/bot/bot.js';
import { VsComputerGame } from '../js/vs/computer.js';

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}`); failures++; }
}

// rng без «ошибок»: 0.99 не срабатывает ни на один шанс шума/неоптимальности
const stableRng = () => 0.99;
// rng по фиксированной последовательности (дальше — 0.99, шансов не срабатывает)
const seqRng = (seq) => {
  let i = 0;
  return () => (i < seq.length ? seq[i++] : 0.99);
};

/** Сценарий аудита: биток (300,360) → шар 1 (640,360) → луза 2 (правая
 *  верхняя). ball9 — позиция постороннего (страйп) шара-препятствия. */
function auditFixture(difficulty, ball9) {
  const g = new VsComputerGame({ difficulty });
  g.startMatch(42);
  for (const b of g.world.balls) if (!b.isCue) b.active = false;
  const cue = g.world.balls[0];
  cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0;
  cue.x = 300; cue.y = 360;
  const list = [[1, 640, 360]];
  if (ball9) list.push([9, ball9.x, ball9.y]);
  for (const [num, x, y] of list) {
    const b = g.world.balls[num];
    b.active = true; b.sinking = null; b.vx = 0; b.vy = 0; b.x = x; b.y = y;
  }
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  g.match.remaining = { solids: [1], stripes: ball9 ? [9] : [] };
  g.world.sleeping = false;
  return g;
}

/** Фикстура банковского теста B3: все прямые перекрыты, банк от правого
 *  борта в правую верхнюю лузу (шар 1 в (280,440); сцена перенесена с
 *  (280,470) — прежний банк в верхнюю среднюю пережат у устья при точном
 *  контакте, CCD). ball9 — посторонний шар-препятствие. */
function bankFixture(ball9) {
  const g = new VsComputerGame({ difficulty: 'medium' });
  g.startMatch(42);
  for (const b of g.world.balls) if (!b.isCue) b.active = false;
  const cue = g.world.balls[0];
  cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0;
  cue.x = 367; cue.y = 534;
  const list = [[1, 280, 440], [2, 266, 322], [3, 386, 501], [4, 368, 435], [5, 429, 486], [6, 267, 508]];
  if (ball9) list.push([9, ball9.x, ball9.y]);
  for (const [num, x, y] of list) {
    const b = g.world.balls[num];
    b.active = true; b.sinking = null; b.vx = 0; b.vy = 0; b.x = x; b.y = y;
  }
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  g.match.remaining = { solids: [1], stripes: ball9 ? [9] : [] };
  g.world.sleeping = false;
  return g;
}

/** Точка на расстоянии t вдоль направления (dx,dy) из (x0,y0), отложенная
 *  на perp по правой нормали (dy,−dx) — туда, куда вращает удар
 *  уменьшение угла (шум в тестах берётся отрицательным). */
function offsetPoint(x0, y0, dx, dy, t, perp) {
  return { x: x0 + dx * t + dy * perp, y: y0 + dy * t - dx * perp };
}

// ---------- N1. easy/прямой: шумная траектория бьёт по постороннему шару ----------
console.log('N1. easy: шумный вариант задевает шар — откат к чистому');
{
  const g0 = auditFixture('easy', null);
  const clean = chooseShot(g0.world, g0.match, { difficulty: 'easy', rng: stableRng });
  check('easy: чистый удар найден и забивает',
    clean && clean.call && simulateShot(g0.world, clean.angle, clean.power).pocketedIn[1] !== undefined);

  // Препятствие в 30px от чистой линии (сторона, куда уводит шум −0.055 рад)
  const dx = Math.cos(clean.angle), dy = Math.sin(clean.angle);
  const p9 = offsetPoint(300, 360, dx, dy, 200, 30);
  const g = auditFixture('easy', p9);

  // Шумовая последовательность: suboptimal мимо (0.4), угол — срабатывает с
  // максимальным отклонением (0.1 < 0.6, значение 0.0 → −0.055 рад), сила мимо.
  const rng = seqRng([0.4, 0.1, 0.0, 0.9]);
  const noisyProbe = simulateShot(g.world, clean.angle - 0.055, clean.power);
  check('шумная траектория действительно задевает посторонний шар (fc=9)',
    noisyProbe.firstContact === 9);

  const shot = chooseShot(g.world, g.match, { difficulty: 'easy', rng });
  check('easy: удар найден', shot != null);
  if (shot) {
    check('easy: исполнен проверенный чистый угол и сила (откат)',
      shot.angle === clean.angle && shot.power === clean.power);
    const sim = simulateShot(g.world, shot.angle, shot.power);
    check('easy: исполненный удар — легальный первый контакт (объявленный шар)',
      sim.firstContact === shot.call.ball);
    check('easy: исполненный удар забивает без скрэтча',
      sim.pocketedIn[1] === shot.call.pocketIndex && !sim.cuePocketed);
  }
}

// ---------- N2. easy: безопасный шум по-прежнему применяется ----------
console.log('N2. easy: безопасный шум применяется, промах возможен');
{
  const g0 = auditFixture('easy', null);
  const clean = chooseShot(g0.world, g0.match, { difficulty: 'easy', rng: stableRng });
  // Препятствие далеко от обеих траекторий
  const g = auditFixture('easy', { x: 250, y: 250 });
  const rng = seqRng([0.4, 0.1, 0.0, 0.9]);
  const shot = chooseShot(g.world, g.match, { difficulty: 'easy', rng });
  check('easy: шум применён (угол смещён на −0.055)',
    Math.abs(shot.angle - (clean.angle - 0.055)) < 1e-9);
  const sim = simulateShot(g.world, shot.angle, shot.power);
  check('easy: первый контакт зашумлённого удара легальный', sim.firstContact === shot.call.ball);
}

// ---------- N3. medium/прямой: тот же откат ----------
console.log('N3. medium: шумный вариант задевает шар — откат к чистому');
{
  const g0 = auditFixture('medium', null);
  const clean = chooseShot(g0.world, g0.match, { difficulty: 'medium', rng: stableRng });
  const dx = Math.cos(clean.angle), dy = Math.sin(clean.angle);
  const p9 = offsetPoint(300, 360, dx, dy, 200, 30);
  const g = auditFixture('medium', p9);
  const noisyProbe = simulateShot(g.world, clean.angle - 0.012, clean.power);
  check('шум medium (−0.012 рад) задевает посторонний шар (fc=9)',
    noisyProbe.firstContact === 9);
  const rng = seqRng([0.4, 0.1, 0.0, 0.9]);
  const shot = chooseShot(g.world, g.match, { difficulty: 'medium', rng });
  check('medium: исполнен проверенный чистый угол и сила (откат)',
    shot.angle === clean.angle && shot.power === clean.power);
  const sim = simulateShot(g.world, shot.angle, shot.power);
  check('medium: исполненный удар забивает без скрэтча',
    sim.firstContact === 1 && sim.pocketedIn[1] === shot.call.pocketIndex && !sim.cuePocketed);
}

// ---------- N4. medium/банк: откат к чистой банке ----------
console.log('N4. medium/банк: шумный банк задевает шар — откат к чистому');
{
  const g0 = bankFixture(null);
  const clean = chooseShot(g0.world, g0.match, { difficulty: 'medium', rng: stableRng });
  check('medium: чистый банковский удар найден', clean && clean.rails === 1);

  // Препятствие в 28.6px от чистой линии битка (t=60 вдоль неё): чистая
  // траектория проходит, шум −0.012 рад доводит до контакта.
  const dx = Math.cos(clean.angle), dy = Math.sin(clean.angle);
  const p9 = offsetPoint(367, 534, dx, dy, 60, 28.6);
  const g = bankFixture(p9);
  const cleanSim = simulateShot(g.world, clean.angle, clean.power);
  check('чистый банк с препятствием забивает, шар 9 не тронут',
    cleanSim.pocketedIn[1] === clean.call.pocketIndex
    && Math.hypot(cleanSim.world.balls[9].x - p9.x, cleanSim.world.balls[9].y - p9.y) < 0.01);
  const noisyProbe = simulateShot(g.world, clean.angle - 0.012, clean.power);
  check('шумный банк задевает посторонний шар (fc=9)', noisyProbe.firstContact === 9);

  // top здесь один кандидат → suboptimal-розыгрыша нет: [угол: да, значение, сила: нет]
  const rng = seqRng([0.1, 0.0, 0.9]);
  const shot = chooseShot(g.world, g.match, { difficulty: 'medium', rng });
  check('medium: исполнен проверенный чистый банк (откат)',
    shot.rails === 1 && shot.angle === clean.angle && shot.power === clean.power);
  const sim = simulateShot(g.world, shot.angle, shot.power);
  check('medium: исполненный банк забивает без скрэтча',
    sim.firstContact === 1 && sim.pocketedIn[1] === shot.call.pocketIndex && !sim.cuePocketed);
}

// ---------- N5. Детерминизм при фиксированном rng ----------
console.log('N5. Детерминизм при фиксированном rng');
{
  const g = auditFixture('easy', { x: 250, y: 250 });
  const a = chooseShot(g.world, g.match, { difficulty: 'easy', rng: seqRng([0.4, 0.1, 0.0, 0.9]) });
  const b = chooseShot(g.world, g.match, { difficulty: 'easy', rng: seqRng([0.4, 0.1, 0.0, 0.9]) });
  check('два вызова с одинаковым rng дают одинаковый результат',
    JSON.stringify(a) === JSON.stringify(b));
}

// ---------- N6. hard остаётся точным ----------
console.log('N6. hard: исполняется валидированный удар');
{
  const g0 = auditFixture('hard', null);
  const clean = chooseShot(g0.world, g0.match, { difficulty: 'hard', rng: stableRng });
  const dx = Math.cos(clean.angle), dy = Math.sin(clean.angle);
  const p9 = offsetPoint(300, 360, dx, dy, 200, 30);
  const g = auditFixture('hard', p9);
  const shot = chooseShot(g.world, g.match, { difficulty: 'hard', rng: seqRng([0.01, 0.01, 0.01, 0.01]) });
  check('hard: шум не применяется (угол и сила бит-в-бит)',
    shot.angle === clean.angle && shot.power === clean.power);
  const sim = simulateShot(g.world, shot.angle, shot.power);
  check('hard: исполненный удар забивает без скрэтча',
    sim.firstContact === 1 && sim.pocketedIn[1] === shot.call.pocketIndex && !sim.cuePocketed);
}

// ---------- N7. Слепое пятно pathClear устранено ----------
console.log('N7. Препятствие в последних Rpx перед ghost отсекается');
{
  // Биток (300,360) → шар 1 (640,360) → луза 2. Препятствие в 27px от линии
  // битка с проекцией t = aimDist − 10 (раньше — вне зоны pathClear).
  const g = new VsComputerGame({ difficulty: 'hard' });
  g.startMatch(42);
  for (const b of g.world.balls) if (!b.isCue) b.active = false;
  const cue = g.world.balls[0];
  cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0;
  cue.x = 300; cue.y = 360;
  for (const [num, x, y] of [[1, 640, 360]]) {
    const b = g.world.balls[num];
    b.active = true; b.sinking = null; b.vx = 0; b.vy = 0; b.x = x; b.y = y;
  }
  const P = { x: 1028, y: 172 }; // луза 2
  const d = Math.hypot(P.x - 640, P.y - 360);
  const gx = 640 - ((P.x - 640) / d) * 28, gy = 360 - ((P.y - 360) / d) * 28;
  const aimDist = Math.hypot(gx - 300, gy - 360);
  const ax = (gx - 300) / aimDist, ay = (gy - 360) / aimDist;
  const t0 = aimDist - 10;
  const b9 = g.world.balls[9];
  b9.active = true; b9.sinking = null; b9.vx = 0; b9.vy = 0;
  b9.x = 300 + ax * t0 - ay * 27;
  b9.y = 360 + ay * t0 + ax * 27;
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  g.match.remaining = { solids: [1], stripes: [9] };
  g.world.sleeping = false;

  const shot = chooseShot(g.world, g.match, { difficulty: 'hard', rng: stableRng });
  check('hard: удар найден', shot != null && shot.call);
  if (shot && shot.call) {
    const sim = simulateShot(g.world, shot.angle, shot.power);
    check('выбранный удар не задевает препятствие у ghost (легальный контакт)',
      sim.firstContact === shot.call.ball);
    check('выбранный удар забивает объявленный шар без скрэтча',
      sim.pocketedIn[shot.call.ball] === shot.call.pocketIndex && !sim.cuePocketed);
  }
}

console.log(failures ? `\nПРОВАЛОВ: ${failures}` : '\nВсе тесты порядка «шум → валидация» пройдены.');
process.exit(failures ? 1 : 0);
