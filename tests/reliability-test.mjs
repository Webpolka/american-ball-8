/**
 * tests/reliability-test.mjs — оценка надёжности удара (medium/hard).
 *
 *   R1  надёжность устойчивого удара = 1, чувствительного к отклонениям — ниже;
 *   R2  ранжирование: из двух забиваемых кандидатов (у чувствительного
 *       геометрический счёт ВЫШЕ) бот выбирает надёжный — старая логика
 *       «первый успех в порядке счёта» выбрала бы чувствительного;
 *   R3  результат детерминирован при фиксированном rng (оценка не тратит
 *       ГПСЧ — сетка отклонений фиксирована);
 *   R4  easy не изменён: оценка надёжности не влияет на его выбор.
 *
 * Фикстура: общий биток (723.9,476.1); шар 1 (378,253.2) — устойчивый удар
 * в левую верхнюю лузу (промах при отклонении ≈16.5px < 19.5px захвата);
 * шар 2 (830,370) — «дорогой» удар в правую верхнюю лузу (счёт выше: короче
 * путь биток→луза), но у траектории на удалении 160 и 220px стоят шары 3 и 4
 * с зазором 2px от точного пути: отклонение угла на ±0.008 рад даёт промах
 * ~7.7px — удар заклинивается. Без оценки надёжности выбран был бы шар 2.
 *
 * Запуск: node tests/reliability-test.mjs
 */

import { chooseShot, estimateReliability, simulateShot } from '../js/bot/bot.js';
import { VsComputerGame } from '../js/vs/computer.js';

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}`); failures++; }
}

const stableAngle = Math.atan2(268.4 - 476.1, 401.5 - 723.9);   // шар 1 → левая верхняя (индекс 0)
const stablePower = (383.6 + 150) / 900;
const sensAngle = Math.atan2(389.8 - 476.1, 810.2 - 723.9);     // шар 2 → правая верхняя (индекс 2)
const sensPower = (122.1 + 280) / 900;

function fixture() {
  const g = new VsComputerGame({ difficulty: 'medium' });
  g.startMatch(42);
  for (const b of g.world.balls) if (!b.isCue) b.active = false;
  const cue = g.world.balls[0];
  cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0;
  cue.x = 723.9; cue.y = 476.1;
  const balls = [[1, 378.1, 253.2], [2, 830, 370], [3, 1006.8, 235.6], [4, 921.9, 235.7]];
  for (const [num, x, y] of balls) {
    const b = g.world.balls[num];
    b.active = true; b.sinking = null; b.vx = 0; b.vy = 0;
    b.x = x; b.y = y;
  }
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  g.match.remaining = { solids: [1, 2], stripes: [] };
  g.world.sleeping = false;
  return g;
}

// ---------- R1. Надёжность различает устойчивый и чувствительный удары ----------
console.log('R1. Оценка надёжности');
{
  const g = fixture();
  const relStable = estimateReliability(g.world, stableAngle, stablePower, 1, 0,
    { difficulty: 'medium' });
  const relSens = estimateReliability(g.world, sensAngle, sensPower, 2, 2,
    { difficulty: 'medium' });
  check(`устойчивый удар: надёжность 1 (получено ${relStable})`, relStable === 1);
  check(`чувствительный удар: надёжность ниже (получено ${relSens})`, relSens < relStable);
  // фиксатор фикстуры: оба удара в точности реально забивают
  const simS = simulateShot(g.world, stableAngle, stablePower);
  const simN = simulateShot(g.world, sensAngle, sensPower);
  check('фикстура: устойчивый удар забивает шар 1 в лузу 0', simS.pocketedIn[1] === 0);
  check('фикстура: чувствительный удар забивает шар 2 в лузу 2', simN.pocketedIn[2] === 2);
  // то же соотношение на hard (меньшие отклонения, больше симуляций)
  const relStableH = estimateReliability(g.world, stableAngle, stablePower, 1, 0,
    { difficulty: 'hard' });
  const relSensH = estimateReliability(g.world, sensAngle, sensPower, 2, 2,
    { difficulty: 'hard' });
  check(`hard: устойчивый 1, чувствительный ниже (${relStableH} / ${relSensH})`,
    relStableH === 1 && relSensH < relStableH);
}

// ---------- R2. Ранжирование выбирает надёжный удар ----------
console.log('R2. Надёжный удар побеждает более «дорогого» по счёту');
{
  const g = fixture();
  const shot = chooseShot(g.world, g.match, { difficulty: 'medium', rng: () => 0.99 });
  check('medium: удар найден', shot != null);
  if (shot) {
    check('medium: выбран УСТОЙЧИВЫЙ удар (шар 1 → луза 0)',
      shot.call && shot.call.ball === 1 && shot.call.pocketIndex === 0);
    check('medium: надёжность выбранного удара 1', shot.reliability === 1);
    check('medium: это прямой удар (rails === 0)', shot.rails === 0);
    const sim = simulateShot(g.world, shot.angle, shot.power);
    check('medium: выбранный удар реально забивает без скрэтча',
      sim.pocketedIn[1] === 0 && !sim.cuePocketed && sim.firstContact === 1);
  }
  const gh = new VsComputerGame({ difficulty: 'hard' });
  // тот же стол: пересобираем фиксатор через chooseShot hard
  const g2 = fixture();
  const shotH = chooseShot(g2.world, g2.match, { difficulty: 'hard', rng: () => 0.99 });
  check('hard: выбран устойчивый удар (шар 1 → луза 0)',
    shotH != null && shotH.call && shotH.call.ball === 1 && shotH.call.pocketIndex === 0
    && shotH.reliability === 1);
}

// ---------- R3. Детерминизм ----------
console.log('R3. Детерминизм при фиксированном rng');
{
  const g = fixture();
  const a = chooseShot(g.world, g.match, { difficulty: 'medium', rng: () => 0.99 });
  const b = chooseShot(g.world, g.match, { difficulty: 'medium', rng: () => 0.5 });
  check('medium: разные rng — тот же удар',
    a != null && b != null && a.angle === b.angle && a.power === b.power
    && a.reliability === b.reliability);
  const r1 = estimateReliability(g.world, sensAngle, sensPower, 2, 2, { difficulty: 'medium' });
  const r2 = estimateReliability(g.world, sensAngle, sensPower, 2, 2, { difficulty: 'medium' });
  check('estimateReliability: повторный вызов даёт то же значение', r1 === r2);
}

// ---------- R4. easy не изменён ----------
console.log('R4. easy без оценки надёжности');
{
  const g = fixture();
  const shot = chooseShot(g.world, g.match, { difficulty: 'easy', rng: () => 0.99 });
  check('easy: удар найден', shot != null);
  if (shot) {
    check('easy: поле надёжности нейтрально (1)', shot.reliability === 1);
    // easy не тратит симуляции на оценку: выбор совпадает со старой логикой
    // (первый успех в порядке счёта — чувствительный «дорогой» удар шар 2)
    check('easy: выбирает по-прежнему первый по счёту кандидат (шар 2 → луза 2)',
      shot.call && shot.call.ball === 2 && shot.call.pocketIndex === 2);
  }
}

if (failures) {
  console.error(`\nТесты оценки надёжности провалены: ${failures}.`);
  process.exit(1);
}
console.log('\nВсе тесты оценки надёжности пройдены.');
