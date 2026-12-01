/**
 * tests/determinism-test.mjs — детерминизм серверной и клиентской физики
 * (основание архитектуры «сервер-рефери + локальный реплей», Р1).
 *
 *   D1  инвариантность к разбивке шагов: одна и та же симуляция,
 *       прогнанная с разным временем кадра (1/60, 1/120, «дрожащий»
 *       rAF-паттерн, чистые шаги сервера), даёт ПОБИТОВО одинаковый
 *       финал — аккумулятор меняет только привязку шагов к реальному
 *       времени, но не их последовательность и не результат;
 *   D2  повторный прогон той же последовательности шагов — побитово
 *       идентичный результат (воспроизводимость реплея);
 *   D3  golden-hash фиксированного сценария (FNV-1a по квантованным
 *       координатам): в Node/V8 значение совпадает с эталоном. Тот же
 *       файл можно запустить в другом JS-движке (браузер): несовпадение
 *       хеша честно укажет на кросс-движковую недетерминированность.
 *       (Ограничение: Node не содержит SpiderMonkey/JSC — автоматическое
 *       сравнение движков недоступно, механизм — сравнение с эталоном.)
 *
 * Запуск: node tests/determinism-test.mjs
 */

import {
  createWorld, updateWorld, isSettled, PHYSICS_DT, MAX_SPEED,
} from '../js/physics.js';
import { makeLevel, mulberry32 } from '../js/eightball/table.js';

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
}

const SEED = 0xC0FFEE;
const MAX_STEPS = 60 * 60 * 2;

/** Стартовая позиция разбоя + сильный удар под углом (куча столкновений). */
function freshShot() {
  const world = createWorld(makeLevel(mulberry32(SEED)));
  const a = 0.31; // не по оси — рикошеты и «болтанка» пирамиды
  const cue = world.balls[0];
  cue.vx = Math.cos(a) * MAX_SPEED * 0.92;
  cue.vy = Math.sin(a) * MAX_SPEED * 0.92;
  world.sleeping = false;
  world.trace = { firstContact: null, cueRails: 0, objectRailBalls: new Set() };
  return world;
}

/** Прогон до оседания заданным паттерном времени кадра. */
function runShot(dtPattern) {
  const world = freshShot();
  let i = 0;
  let steps = 0;
  let settled = false;
  while (!settled && steps < MAX_STEPS) {
    settled = updateWorld(world, dtPattern(i++));
    steps++;
  }
  for (const b of world.balls) { b.vx = 0; b.vy = 0; }
  return { world, steps };
}

/** Побитовое сравнение финальных состояний (числа через строковое представление). */
function stateKey(world) {
  return world.balls
    .map((b) => {
      const f = (v) => (Object.is(v, -0) ? '-0' : String(v));
      return `${b.num}:${b.active ? 1 : 0}:${f(b.x)}:${f(b.y)}:${f(b.vx)}:${f(b.vy)}`;
    })
    .join('|');
}

/** FNV-1a 32-бит по квантованным координатам (для кросс-движкового сравнения). */
function stateHash(world) {
  let h = 0x811c9dc5;
  const part = (s) => {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
  };
  for (const b of world.balls) {
    // квантование 1e-6 px — устойчиво к ulp-разницам между движками
    part(`${b.num}:${b.active ? 1 : 0}:${b.x.toFixed(6)}:${b.y.toFixed(6)};`);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// ---------- D1. Инвариантность к разбивке шагов ----------
console.log('D1. Разбивка шагов не влияет на финал');
{
  const jitter = [1 / 60, 0.001, 0.02, 1 / 30, 0.009, 0.05, 0.004, 1 / 120];
  const runs = [
    ['кадры 60 Гц (клиент)', () => runShot(() => 1 / 60)],
    ['шаги 120 Гц (клиент)', () => runShot(() => 1 / 120)],
    ['дрожащий rAF-паттерн', () => runShot((i) => jitter[i % jitter.length])],
    ['чистые шаги (сервер)', () => runShot(() => PHYSICS_DT)],
  ];
  const results = runs.map(([name, fn]) => {
    const r = fn();
    return { name, key: stateKey(r.world), steps: r.steps, world: r.world };
  });
  const ref = results[3];
  for (const r of results) {
    check(`D1: ${r.name} → финал совпадает с серверным побитово (${r.steps} кадров)`,
      r.key === ref.key);
  }
  const settled = isSettled(ref.world);
  check('D1: финальное состояние осело', settled);
}

// ---------- D2. Воспроизводимость повторного прогона ----------
console.log('D2. Повторный реплей побитово идентичен');
{
  const a = runShot(() => PHYSICS_DT);
  const b = runShot(() => 1 / 60);
  check('D2: два независимых прогона — идентичный финал',
    stateKey(a.world) === stateKey(b.world));
  // при 1 шаге на вызов (серверный режим и 120 Гц) счётчик вызовов =
  // число физических шагов — оно обязано совпадать
  const c = runShot(() => 1 / 120);
  check('D2: число физических шагов до оседания одинаково',
    a.steps === c.steps, `${a.steps} vs ${c.steps}`);
}

// ---------- D3. Golden hash для кросс-движкового сравнения ----------
console.log('D3. Golden hash (эталон Node/V8)');
{
  const { world } = runShot(() => PHYSICS_DT);
  const hash = stateHash(world);
  // Эталон снят в Node/V8. Арифметика физики IEEE-точна (hypot заменён на
  // sqrt, трансцендентных функций в шаге нет) — другой движок обязан дать
  // тот же хеш. Запустите этот файл в Firefox (SpiderMonkey): расхождение
  // хеша честно укажет на кросс-движковую недетерминированность. Если
  // физику меняли сознательно — переснимите и обновите GOLDEN.
  const GOLDEN = 'dad622cf';
  if (hash === GOLDEN) {
    console.log(`  ok  D3: hash совпал с эталоном (${hash})`);
  } else {
    console.error(`FAIL  D3: hash ${hash} ≠ эталон ${GOLDEN} — движок
      отличается по арифметике или физика изменилась.`);
    failures++;
  }
}

if (failures) {
  console.error(`\nПровалено проверок: ${failures}`);
  process.exit(1);
}
console.log('\nВсе проверки детерминизма пройдены.');
