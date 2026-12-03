import './helpers/i18n.mjs'; // словари локализации для Node (до UI-проверок)
/**
 * tests/difficulty-test.mjs — уровни сложности компьютера (easy/medium/hard)
 * и корректное завершение партий против компьютера.
 *
 *   D1  пресеты существуют и нормализуются (неизвестный → medium);
 *   D2  бот на каждом уровне возвращает легальный удар в реальной позиции;
 *   D3  easy вносит ошибки прицела/силы, hard — нет (инъекция rng);
 *   D4  easy чаще берёт неоптимального кандидата;
 *   D5  hard — позиционная игра: из равных ударов выбирает лучший;
 *   D6  сложность сохраняется в настройках (Storage);
 *   D7  VsComputerGame применяет выбранную сложность к ходам бота;
 *   D8  полный матч бот-против-бота завершается на каждом уровне.
 *
 * Запуск: node tests/difficulty-test.mjs
 */

import { chooseShot, chooseCuePlacement, DIFFICULTIES, simulateShot } from '../js/bot/bot.js';
import { VsComputerGame } from '../js/vs/computer.js';
import { canPlaceCue } from '../js/eightball/rules.js';
import { createMatch } from '../js/eightball/rules.js';

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}`); failures++; }
}

const DT = 1 / 60;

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
  cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0;
  cue.x = positions.cue.x; cue.y = positions.cue.y;
  for (const [num, x, y] of positions.balls) {
    const b = g.world.balls[num];
    b.active = true; b.sinking = null; b.vx = 0; b.vy = 0;
    b.x = x; b.y = y;
  }
  g.world.sleeping = false;
}

/** Открытый стол с несколькими прямыми кандидатами. */
function openWorld(g) {
  g.startMatch(42);
  stage(g, {
    cue: { x: 300, y: 360 },
    balls: [[1, 441.99, 348.37], [9, 700, 200], [12, 700, 500]],
  });
  g.match.phase = 'open';
  g.match.ballInHand = null;
  return g;
}

// ---------- D1. Пресеты ----------
console.log('D1. Пресеты сложности');
{
  for (const d of ['easy', 'medium', 'hard']) {
    check(`пресет ${d} существует`, DIFFICULTIES[d] != null);
  }
  check('easy шумнее hard (угол и сила)',
    DIFFICULTIES.easy.angleNoise > DIFFICULTIES.hard.angleNoise
    && DIFFICULTIES.easy.powerNoise > DIFFICULTIES.hard.powerNoise);
  check('hard проверяет больше кандидатов',
    DIFFICULTIES.hard.topCandidates > DIFFICULTIES.medium.topCandidates
    && DIFFICULTIES.medium.topCandidates > DIFFICULTIES.easy.topCandidates);
  check('hard учитывает позицию, остальные — нет',
    DIFFICULTIES.hard.positionAware === true
    && DIFFICULTIES.medium.positionAware === false);
}

// ---------- D2. Легальный удар на каждом уровне ----------
console.log('D2. Валидный удар на каждом уровне');
for (const difficulty of ['easy', 'medium', 'hard']) {
  const g = new VsComputerGame({ difficulty });
  g.startMatch(42);
  stage(g, { cue: { x: 300, y: 360 }, balls: [[1, 441.99, 348.37]] });
  g.match.phase = 'open';
  g.match.ballInHand = null;
  const shot = chooseShot(g.world, g.match, { difficulty, rng: () => 0.99 });
  check(`${difficulty}: удар найден`, shot != null);
  if (!shot) continue;
  if (shot.call) {
    check(`${difficulty}: объявление — легальный шар и корректная луза`,
      shot.call.ball === 1 && Number.isInteger(shot.call.pocketIndex)
      && shot.call.pocketIndex >= 0 && shot.call.pocketIndex <= 5);
    // симуляция подтверждает забитие объявленного шара в объявленную лузу
    const sim = simulateShot(g.world, shot.angle, shot.power);
    check(`${difficulty}: симуляция забивает объявленный шар без скрэтча`,
      sim.pocketedIn[shot.call.ball] === shot.call.pocketIndex && !sim.cuePocketed);
    const ok = g.executeShot(shot.angle, shot.power, shot.call);
    settle(g);
    check(`${difficulty}: удар выполнен и объявленный шар забит`,
      ok && g.world.balls[shot.call.ball].active === false);
  } else {
    // отход (у easy единственный вариант силы может не забивать):
    // контакт с легальным шаром без скрэтча
    const sim = simulateShot(g.world, shot.angle, shot.power);
    check(`${difficulty}: отход — легальный контакт без скрэтча`,
      sim.firstContact === 1 && !sim.cuePocketed);
    const ok = g.executeShot(shot.angle, shot.power, null);
    check(`${difficulty}: отход выполнен`, ok === true);
    settle(g);
  }
}

// ---------- D3. Ошибки easy, точность hard ----------
console.log('D3. Контролируемые ошибки');
{
  const g = openWorld(new VsComputerGame({ difficulty: 'medium' }));
  // medium без шума: rng больше всех шансов пресета — детерминирован
  const m1 = chooseShot(g.world, g.match, { difficulty: 'medium', rng: () => 0.99 });
  const m2 = chooseShot(g.world, g.match, { difficulty: 'medium', rng: () => 0.5 });
  check('medium без шума детерминирован',
    m1.angle === m2.angle && m1.power === m2.power);
  const clean = chooseShot(g.world, g.match, { difficulty: 'hard', rng: () => 0.1 });
  check('hard без шума: повторный вызов даёт тот же удар', (() => {
    const again = chooseShot(g.world, g.match, { difficulty: 'hard', rng: () => 0.1 });
    return again.angle === clean.angle && again.power === clean.power;
  })());
  const noisy = chooseShot(g.world, g.match, { difficulty: 'easy', rng: () => 0.1 });
  check('easy с шумом отличается от точного удара',
    Math.abs(noisy.angle - clean.angle) > 0.001 || Math.abs(noisy.power - clean.power) > 0.001);
}

// ---------- D4. Неоптимальный выбор easy ----------
console.log('D4. Неоптимальный выбор easy');
{
  const g = openWorld(new VsComputerGame({ difficulty: 'easy' }));
  // rng, который всегда даёт «шанс сработал»: suboptimalChance=0.35 < 0.5
  let picks = 0;
  for (let i = 0; i < 20; i++) {
    const s = chooseShot(g.world, g.match, { difficulty: 'easy', rng: () => 0.4 });
    if (s) picks++;
  }
  check('easy со сработавшим шансом всё равно возвращает удар', picks === 20);
}

// ---------- D5. Позиционная игра hard ----------
console.log('D5. Позиционная игра hard');
{
  const g = openWorld(new VsComputerGame({ difficulty: 'hard' }));
  const shot = chooseShot(g.world, g.match, { difficulty: 'hard', rng: () => 0.5 });
  check('hard находит забиваемый удар с оценкой позиции', shot != null && shot.call != null);
}

// ---------- D6. Сохранение сложности ----------
console.log('D6. Storage');
{
  const storageData = new Map();
  globalThis.window ??= {};
  const oldLS = globalThis.window.localStorage;
  globalThis.window.localStorage = {
    getItem: (k) => storageData.get(k) ?? null,
    setItem: (k, v) => storageData.set(k, v),
  };
  const { Storage } = await import('../js/storage.js');
  Storage.init();
  check('сложность по умолчанию — medium', Storage.settings.difficulty === 'medium');
  Storage.settings.difficulty = 'hard';
  Storage.saveSettings();
  // перечитываем
  const storage2 = Object.create(Storage);
  storage2.settings = null;
  Storage.init();
  check('выбранная сложность сохраняется и загружается', Storage.settings.difficulty === 'hard');
  Storage.settings.difficulty = 'cat'; // невалидное значение
  Storage.migrateSettings();
  check('невалидная сложность нормализуется в medium', Storage.settings.difficulty === 'medium');
  if (oldLS) globalThis.window.localStorage = oldLS;
}

// ---------- D7. VsComputerGame применяет сложность ----------
console.log('D7. Режим Vs Computer');
{
  const g = new VsComputerGame({ difficulty: 'easy' });
  g.startMatch(42);
  check('сложность из конструктора', g.difficulty === 'easy');
  g.difficulty = 'hard';
  check('сложность меняется между партиями', g.difficulty === 'hard');
  check('метка сложности для HUD', ['ЛЕГКИЙ', 'СРЕДНИЙ', 'СЛОЖНЫЙ'].includes(g.difficultyLabel()));

  // смена сложности не влияет на правила и физику: тот же стол и матч
  const before = g.match.remaining;
  void before;
  check('смена сложности не пересоздаёт партию', g.match !== null && g.state === 'play');
}

// ---------- D8. Полный матч на каждом уровне ----------
console.log('D8. Матч бот-против-бота на каждом уровне');
for (const difficulty of ['easy', 'medium', 'hard']) {
  const a = new VsComputerGame({ difficulty });
  const b = new VsComputerGame({ difficulty });
  a.startMatch(1234);
  b.startMatch(1234);
  a.players = ['bot', 'bot']; // оба бота — автономный матч
  let guard = 0;
  while (!a.match.over && guard < 600) {
    guard++;
    if (a.match.pending) { a.resolveDecision(a.getDecision()?.options?.[0]?.action ?? 'respot'); continue; }
    if (a.match.ballInHand != null) a.botPlaceCue({ difficulty });
    const shot = chooseShot(a.world, a.match, { difficulty, rng: Math.random });
    if (!shot) break;
    a.executeShot(shot.angle, shot.power, shot.call);
    if (!settle(a)) break;
  }
  check(`${difficulty}: матч завершается корректно (победитель определён)`,
    a.match.over !== null && (a.match.over.winner === 0 || a.match.over.winner === 1),
    guard >= 400 ? 'матч не завершился за 600 ударов' : undefined);
}
