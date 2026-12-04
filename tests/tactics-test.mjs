/**
 * tests/tactics-test.mjs — тактическая оценка ударов бота hard.
 *
 *   T1  из двух одинаково надёжных забиваний (счёт/качество/надёжность
 *       равны) hard выбирает то, что оставляет сопернику более трудный
 *       удар; medium по-прежнему берёт первого кандидата (по порядку);
 *   T2  надёжность первична: надёжное забитие не жертвуется ради лучшей
 *       тактики (у тактически лучшего удара надёжность ниже);
 *   T3  отход (safety) у hard выбирается по оценке позиции соперника:
 *       вариант, оставляющий сопернику снукер, предпочитается варианту,
 *       после которого у соперника лёгкий удар; medium берёт первый
 *       валидный отход (прежнее поведение);
 *   T4  opponentShotQuality: лёгкая позиция соперника → высокий счёт,
 *       снукер → −1, скрэтч бьющего → 2;
 *   T5  результат детерминирован при фиксированном rng.
 *
 * Фикстуры: VsComputerGame + деактивация лишних шаров (как в
 * reliability-test). Запуск: node tests/tactics-test.mjs
 */

import {
  chooseShot, estimateReliability, opponentShotQuality, simulateShot,
} from '../js/bot/bot.js';
import { VsComputerGame } from '../js/vs/computer.js';

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}`); failures++; }
}

/** Фикстура T1/T2 (забития): биток (640,360) на вертикали стола; шары
 *  1 (640,250) и 2 (640,470) забиваются «прямо в лоб» в средние лузы
 *  (1 → верхняя индекс 1, 2 → нижняя индекс 4) — счёт, качество после
 *  удара и надёжность у вариантов РАВНЫ (зеркальная геометрия), различается
 *  только позиция соперника: шар 9 (450,220) после удара ВНИЗ остаётся под
 *  плохим углом (сопернику труднее), после удара ВВЕРХ — получает почти
 *  прямой удар в левую верхнюю. Шар 4 (413,360) отсекает банковские
 *  варианты (перекрывает отскок верх-низ). */
function potFixture() {
  const g = new VsComputerGame({ difficulty: 'hard' });
  g.startMatch(42);
  for (const b of g.world.balls) if (!b.isCue) b.active = false;
  const cue = g.world.balls[0];
  cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0;
  cue.x = 640; cue.y = 360;
  const balls = [[1, 640, 250], [2, 640, 470], [9, 450, 220], [4, 413, 360]];
  for (const [num, x, y] of balls) {
    const b = g.world.balls[num];
    b.active = true; b.sinking = null; b.vx = 0; b.vy = 0;
    b.x = x; b.y = y;
  }
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  g.match.remaining = { solids: [1, 2], stripes: [9] };
  g.world.sleeping = false;
  return g;
}

const upShot = { angle: -Math.PI / 2, power: 0.28 };   // 1 → луза 1 (после удара биток сверху, сопернику легче)
const downShot = { angle: Math.PI / 2, power: 0.28 };  // 2 → луза 4 (после удара биток снизу, сопернику труднее)

// ---------- T1. Тактика выбирает удар, затрудняющий соперника ----------
console.log('T1. Тактический выбор забивания (hard)');
{
  const g = potFixture();
  // фиксатор: оба варианта реально забивают
  check('фикстура: удар вверх забивает шар 1 в лузу 1',
    simulateShot(g.world, upShot.angle, upShot.power).pocketedIn[1] === 1);
  check('фикстура: удар вниз забивает шар 2 в лузу 4',
    simulateShot(g.world, downShot.angle, downShot.power).pocketedIn[2] === 4);
  // фиксатор: у вариантов равные счёт/качество/надёжность, а позиции
  // соперника действительно различаются (вниз — труднее)
  const qUp = opponentShotQuality(simulateShot(g.world, upShot.angle, upShot.power).world, g.match);
  const qDown = opponentShotQuality(simulateShot(g.world, downShot.angle, downShot.power).world, g.match);
  check(`фикстура: сопернику труднее после удара вниз (${qDown.toFixed(2)} < ${qUp.toFixed(2)})`,
    qDown < qUp - 0.3);

  const resHard = chooseShot(g.world, g.match, { difficulty: 'hard', rng: () => 0.99 });
  check(`hard выбирает удар вниз — шар 2 в лузу 4 (получено ${JSON.stringify(resHard.call)})`,
    resHard.call.ball === 2 && resHard.call.pocketIndex === 4);
  check('hard: выбранный удар надёжен и не банковский',
    resHard.reliability === 1 && resHard.rails === 0);

  // medium: тактики нет — берёт первого кандидата (шар 1, луза 1)
  const resMedium = chooseShot(g.world, g.match, { difficulty: 'medium', rng: () => 0.99 });
  check('medium не изменился: берёт первого кандидата (шар 1, луза 1)',
    resMedium.call.ball === 1 && resMedium.call.pocketIndex === 1);
}

// ---------- T2. Надёжное забитие не жертвуется ради тактики ----------
console.log('T2. Надёжность первичнее тактики (hard)');
{
  // фикстура из reliability-test + шар соперника 9 (320,400): после
  // НАДЁЖНОГО удара (шар 1 → луза 0) у соперника лёгкий удар (~1.75),
  // после ЧУВСТВИТЕЛЬНОГО (шар 2 → луза 2) — трудный (~0.26): тактика
  // предпочитает чувствительный, но надёжность должна победить.
  const g = new VsComputerGame({ difficulty: 'hard' });
  g.startMatch(42);
  for (const b of g.world.balls) if (!b.isCue) b.active = false;
  const cue = g.world.balls[0];
  cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0;
  cue.x = 723.9; cue.y = 476.1;
  const balls = [[1, 378.1, 253.2], [2, 830, 370], [3, 1006.8, 235.6],
    [4, 921.9, 235.7], [9, 320, 400]];
  for (const [num, x, y] of balls) {
    const b = g.world.balls[num];
    b.active = true; b.sinking = null; b.vx = 0; b.vy = 0;
    b.x = x; b.y = y;
  }
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  g.match.remaining = { solids: [1, 2], stripes: [9] };
  g.world.sleeping = false;

  const stable = { angle: Math.atan2(268.4 - 476.1, 401.5 - 723.9) - 0.005, power: (383.6 + 150) / 900 - 0.1 };
  const sens = { angle: Math.atan2(389.8 - 476.1, 810.2 - 723.9), power: (122.1 + 280) / 900 };
  check('фикстура: надёжный удар забивает шар 1 в лузу 0',
    simulateShot(g.world, stable.angle, stable.power).pocketedIn[1] === 0);
  check('фикстура: чувствительный удар забивает шар 2 в лузу 2',
    simulateShot(g.world, sens.angle, sens.power).pocketedIn[2] === 2);
  const relStable = estimateReliability(g.world, stable.angle, stable.power, 1, 0, { difficulty: 'hard' });
  const relSens = estimateReliability(g.world, sens.angle, sens.power, 2, 2, { difficulty: 'hard' });
  check(`фикстура: надёжности различаются (${relStable} > ${relSens})`, relStable >= 0.8 && relSens < 1);
  const qStable = opponentShotQuality(simulateShot(g.world, stable.angle, stable.power).world, g.match);
  const qSens = opponentShotQuality(simulateShot(g.world, sens.angle, sens.power).world, g.match);
  check(`фикстура: тактика предпочитает чувствительный (${qSens.toFixed(2)} < ${qStable.toFixed(2)})`,
    qSens < qStable - 1);

  const resHard = chooseShot(g.world, g.match, { difficulty: 'hard', rng: () => 0.99 });
  check(`hard выбирает надёжный удар — шар 1 в лузу 0 (получено ${JSON.stringify(resHard.call)})`,
    resHard.call.ball === 1 && resHard.call.pocketIndex === 0);
  check('выбранный удар: надёжность >= 0.8', resHard.reliability >= 0.8);
  // medium: тактики нет — прежний выбор по надёжности, тот же надёжный удар
  const resMedium = chooseShot(g.world, g.match, { difficulty: 'medium', rng: () => 0.99 });
  check('medium не изменился: тоже надёжный удар (шар 1, луза 0)',
    resMedium.call.ball === 1 && resMedium.call.pocketIndex === 0);
}

// ---------- T3. Отход у hard выбирается по позиции соперника ----------
console.log('T3. Тактический отход (hard)');
{
  const g = new VsComputerGame({ difficulty: 'hard' });
  g.startMatch(42);
  for (const b of g.world.balls) if (!b.isCue) b.active = false;
  const cue = g.world.balls[0];
  cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0;
  cue.x = 420; cue.y = 430;
  // Шар соперника 9 (280,470) у левой нижней лузы. Отход по ближайшему
  // шару 2 (450,350) оставляет биток выше шара 9 — у соперника почти
  // прямой удар в левую нижнюю (плохой отход). Отход по дальнему шару 1
  // (520,520) оставляет биток справа-снизу от шара 9 — все его прямые
  // удары отрезаны (хороший отход). Шары 4–8 отсекают забития и
  // банковские варианты шаров 1 и 2.
  const balls = [[1, 520, 520], [2, 450, 350], [9, 280, 470],
    [4, 580, 540], [5, 545, 247], [6, 560, 440], [7, 332, 325], [8, 739, 261]];
  for (const [num, x, y] of balls) {
    const b = g.world.balls[num];
    b.active = true; b.sinking = null; b.vx = 0; b.vy = 0;
    b.x = x; b.y = y;
  }
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  g.match.remaining = { solids: [1, 2], stripes: [9] };
  g.world.sleeping = false;

  const angleToBall1 = Math.atan2(520 - 430, 520 - 420);
  const angleToBall2 = Math.atan2(350 - 430, 450 - 420);
  const simBad = simulateShot(g.world, angleToBall2, 0.5);
  const simGood = simulateShot(g.world, angleToBall1, 0.5);
  check('фикстура: оба отхода легальны (контакт, без скрэтча)',
    simBad.firstContact === 2 && !simBad.cuePocketed
    && simGood.firstContact === 1 && !simGood.cuePocketed);
  const qBad = opponentShotQuality(simBad.world, g.match);
  const qGood = opponentShotQuality(simGood.world, g.match);
  check(`фикстура: отход по шару 1 оставляет сопернику трудный удар (${qGood.toFixed(2)} < ${qBad.toFixed(2)})`,
    qGood < qBad - 0.5);

  const resHard = chooseShot(g.world, g.match, { difficulty: 'hard', rng: () => 0.99 });
  check('hard: забиваний нет — отдан отход (call = null)', resHard && resHard.call === null);
  const simChosen = simulateShot(g.world, resHard.angle, resHard.power);
  check('hard: отход целяся в дальний шар 1 (хороший вариант)',
    simChosen.firstContact === 1 && !simChosen.cuePocketed);
  const qChosen = opponentShotQuality(simChosen.world, g.match);
  check(`hard: выбранный отход лучше плохого (${qChosen.toFixed(2)} < ${qBad.toFixed(2)})`,
    qChosen < qBad - 0.5);

  // medium: прежнее поведение — первый валидный отход (по ближайшему шару 2)
  const resMedium = chooseShot(g.world, g.match, { difficulty: 'medium', rng: () => 0.99 });
  check('medium не изменился: первый валидный отход — по шару 2',
    Math.abs(resMedium.angle - angleToBall2) < 0.01);
}

// ---------- T4. opponentShotQuality: шкала оценок ----------
console.log('T4. Оценка позиции соперника');
{
  const g = new VsComputerGame({ difficulty: 'hard' });
  g.startMatch(42);
  for (const b of g.world.balls) if (!b.isCue) b.active = false;
  const cue = g.world.balls[0];
  cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0;
  cue.x = 400; cue.y = 420;
  const place = (num, x, y) => {
    const b = g.world.balls[num];
    b.active = true; b.sinking = null; b.vx = 0; b.vy = 0;
    b.x = x; b.y = y;
  };
  place(9, 350, 450);
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  g.match.remaining = { solids: [1], stripes: [9] };
  g.world.sleeping = false;

  const qEasy = opponentShotQuality(g.world, g.match);
  check(`лёгкая позиция соперника: оценка высокая (${qEasy.toFixed(2)} > 1)`, qEasy > 1);

  place(1, 302, 498); // перекрывает единственный прямой удар шара 9 → снукер
  const qSnooker = opponentShotQuality(g.world, g.match);
  check(`снукер: оценка −1 (получено ${qSnooker})`, qSnooker === -1);
  check('снукер оценивается ниже лёгкой позиции', qSnooker < qEasy);

  cue.active = false;
  const qScratch = opponentShotQuality(g.world, g.match);
  check(`скрэтч: соперник получает мяч в руках — оценка 2 (получено ${qScratch})`, qScratch === 2);
}

// ---------- T5. Детерминизм при фиксированном rng ----------
console.log('T5. Детерминизм');
{
  const g1 = potFixture();
  const g2 = potFixture();
  const a = chooseShot(g1.world, g1.match, { difficulty: 'hard', rng: () => 0.3 });
  const b = chooseShot(g2.world, g2.match, { difficulty: 'hard', rng: () => 0.7 });
  check('разные rng → одинаковый выбор (оценки не тратят ГПСЧ)',
    a.angle === b.angle && a.power === b.power
    && a.call.ball === b.call.ball && a.call.pocketIndex === b.call.pocketIndex);
}

console.log(failures ? `\n${failures} проверок провалено` : '\nвсе проверки пройдены');
process.exit(failures ? 1 : 0);
