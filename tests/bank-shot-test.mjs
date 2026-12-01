/**
 * tests/bank-shot-test.mjs — банковские удары бота (одно отражение от борта).
 *
 *   B1  прямой удар по-прежнему работает (medium, удар без отражений);
 *   B2  прямой приоритетен: когда доступны и прямой, и банк, выбирается прямой;
 *   B3  прямой путь перекрыт — medium находит корректный банковский удар;
 *   B4  то же для hard;
 *   B5  симуляция независимо подтверждает реальное забитие банковского удара;
 *   B6  easy не использует банковские удары (в той же позиции играет отход).
 *
 * Запуск: node tests/bank-shot-test.mjs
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

function fixture(cuePos, ballList) {
  const g = new VsComputerGame({ difficulty: 'medium' });
  g.startMatch(42);
  for (const b of g.world.balls) if (!b.isCue) b.active = false;
  const cue = g.world.balls[0];
  cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0;
  cue.x = cuePos.x; cue.y = cuePos.y;
  for (const [num, x, y] of ballList) {
    const b = g.world.balls[num];
    b.active = true; b.sinking = null; b.vx = 0; b.vy = 0;
    b.x = x; b.y = y;
  }
  g.match.phase = 'open';
  g.match.ballInHand = null;
  g.world.sleeping = false;
  return g;
}

// ---------- B1. Прямой удар не сломан ----------
console.log('B1. Прямой удар по-прежнему работает');
{
  const g = fixture({ x: 300, y: 360 }, [[1, 441.99, 348.37]]);
  const shot = chooseShot(g.world, g.match, { difficulty: 'medium', rng: stableRng });
  check('medium: удар найден', shot != null);
  if (shot) {
    check('medium: это прямой удар (rails === 0)', shot.rails === 0);
    check('medium: объявлен легальный шар 1', shot.call && shot.call.ball === 1);
    const sim = simulateShot(g.world, shot.angle, shot.power);
    check('medium: симуляция забивает объявленный шар без скрэтча',
      sim.pocketedIn[1] === shot.call.pocketIndex && !sim.cuePocketed
      && sim.firstContact === 1);
  }
}

// ---------- B2. Прямой удар приоритетнее банковского ----------
console.log('B2. Прямой выбирается, когда доступен');
{
  // Шар в центре, биток снизу слева: есть прямые (верхние лузы) и
  // банковский (правый борт → левая нижняя). Прямой обязан победить.
  const g = fixture({ x: 300, y: 500 }, [[1, 500, 360]]);
  const shot = chooseShot(g.world, g.match, { difficulty: 'medium', rng: stableRng });
  check('medium: удар найден', shot != null);
  if (shot) {
    check('medium: выбран прямой удар (rails === 0)', shot.rails === 0);
    const sim = simulateShot(g.world, shot.angle, shot.power);
    check('medium: симуляция забивает без скрэтча',
      sim.pocketedIn[1] === shot.call.pocketIndex && !sim.cuePocketed);
  }
}

// ---------- B3/B4. Банк находится, когда прямые перекрыты ----------
// Позиция: у бота остался один легальный шар 1 (280,440). Пять нелегальных
// шаров-блокеров стоят точно на прямых линиях «шар → луза»; прямые на лузы
// 1/4/5 отсекаются сами (биток стоит ниже-правее шара — угол резки
// отрицателен). Единственный физически корректный удар — банк от правого
// борта в правую верхнюю лузу (зеркальная луза, отражение центра на
// x≈1026, y≈325; шар идёт вдоль борта и падает в угловую лузу).
// Примечание: прежняя сцена (шар в (280,470), банк в верхнюю среднюю) была
// откалибрована под CCD-регрессию контакта: линия «точка отражения → центр
// лузы» задевала угол устья (~1–4 px клиренса), и удар забивался только
// благодаря систематической ошибке нормали (надёжность 0). При точном
// контакте (CCD) она пережата геометрически, поэтому сцена перенесена на
// физически надёжный банк.
const BANK_BALLS = [
  [1, 280, 440],   // прицельный шар (цель)
  [2, 266, 322],   // блокер прямой на левую верхнюю
  [3, 386, 501],   // блокер прямой на нижнюю среднюю
  [4, 368, 435],   // блокер прямой на правую верхнюю
  [5, 429, 486],   // блокер прямой на правую нижнюю
  [6, 267, 508],   // блокер прямой на левую нижнюю
];
const BANK_CUE = { x: 367, y: 534 };

/** Фикстура B3–B6: группы назначены, у текущего игрока остался только шар 1. */
function bankFixture() {
  const g = fixture(BANK_CUE, BANK_BALLS);
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  g.match.remaining = { solids: [1], stripes: [] };
  return g;
}

console.log('B3. medium находит банковский удар');
{
  const g = bankFixture();
  const shot = chooseShot(g.world, g.match, { difficulty: 'medium', rng: stableRng });
  check('medium: удар найден', shot != null);
  if (shot) {
    check('medium: это банковский удар (rails === 1)', shot.rails === 1);
    check('medium: объявлен шар 1 в правую верхнюю лузу (индекс 2)',
      shot.call && shot.call.ball === 1 && shot.call.pocketIndex === 2);
  }
}

console.log('B4. hard находит банковский удар');
{
  const g = bankFixture();
  const shot = chooseShot(g.world, g.match, { difficulty: 'hard', rng: stableRng });
  check('hard: удар найден', shot != null);
  if (shot) {
    check('hard: это банковский удар (rails === 1)', shot.rails === 1);
    check('hard: объявлен шар 1 в правую верхнюю лузу (индекс 2)',
      shot.call && shot.call.ball === 1 && shot.call.pocketIndex === 2);
  }
}

// ---------- B5. Симуляция подтверждает реальное забитие ----------
console.log('B5. Физическая симуляция банковского удара');
{
  const g = bankFixture();
  const shot = chooseShot(g.world, g.match, { difficulty: 'medium', rng: stableRng });
  if (!shot) { check('medium: удар найден (для B5)', false); }
  else {
    const sim = simulateShot(g.world, shot.angle, shot.power);
    check('симуляция: шар 1 упал в объявленную лузу',
      sim.pocketedIn[1] === shot.call.pocketIndex);
    check('симуляция: первый контакт — объявленный шар', sim.firstContact === 1);
    check('симуляция: без скрэтча', !sim.cuePocketed);
  }
}

// ---------- B6. easy банки не использует ----------
console.log('B6. easy играет как прежде (без банков)');
{
  const g = bankFixture();
  const shot = chooseShot(g.world, g.match, { difficulty: 'easy', rng: stableRng });
  check('easy: легальный удар найден (отход)', shot != null);
  if (shot) {
    check('easy: банковского удара нет (rails не 1)', shot.rails !== 1);
    check('easy: нет объявления банковского забития', shot.call == null);
    const sim = simulateShot(g.world, shot.angle, shot.power);
    check('easy: шар 1 не забит банковским ударом', sim.pocketedIn[1] !== 1);
    check('easy: контакт легальный, без скрэтча',
      sim.firstContact !== null && !sim.cuePocketed);
  }
}

if (failures) {
  console.error(`\nТесты банковских ударов провалены: ${failures}.`);
  process.exit(1);
}
console.log('\nВсе тесты банковских ударов пройдены.');
