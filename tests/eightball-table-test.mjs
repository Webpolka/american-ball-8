/**
 * tests/eightball-table-test.mjs — этап 1 режима American 8-Ball:
 * геометрия стола и расстановки пирамиды. Запуск: node tests/eightball-table-test.mjs
 */

import {
  EIGHTBALL_TABLE, HEAD_STRING_X, FOOT_SPOT,
  makeRack, makeLevel, isSolids, isStripes, isEight, mulberry32,
} from '../js/eightball/table.js';
import {
  createWorld, updateWorld, BALL_RADIUS,
} from '../js/physics.js';

let failures = 0;
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name} ${extra}`); failures++; }
};

const TABLE = EIGHTBALL_TABLE;
const X1 = Math.min(...TABLE.points.map(p => p.x));
const X2 = Math.max(...TABLE.points.map(p => p.x));
const Y1 = Math.min(...TABLE.points.map(p => p.y));
const Y2 = Math.max(...TABLE.points.map(p => p.y));

// ---------- 1. Стол: формат и геометрия ----------
console.log('1. Стол');
{
  check('E1 формат совместим с физикой: points и pockets',
    Array.isArray(TABLE.points) && TABLE.points.length === 4
    && TABLE.pockets.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y) && p.r > 0));
  check('E1 стол — прямоугольник 2:1 (стандарт 8-Ball)',
    (X2 - X1) / (Y2 - Y1) === 2, `${X2 - X1}×${Y2 - Y1}`);
  check('E1 ровно шесть луз', TABLE.pockets.length === 6);
  // угловые: по одной в каждом углу, утоплены внутрь
  const corners = TABLE.pockets.filter((p) =>
    (p.x < 640 ? p.x < X1 + 20 : p.x > X2 - 20) && (p.y < 360 ? p.y < Y1 + 20 : p.y > Y2 - 20));
  check('E1 четыре угловые лузы в каждом углу', corners.length === 4);
  const sides = TABLE.pockets.filter((p) => Math.abs(p.x - 640) < 1);
  check('E1 две средние лузы на длинных бортах, симметрично',
    sides.length === 2 && Math.abs((sides[0].y - Y1) - (Y2 - sides[1].y)) < 0.5);
  // угловые лузы утоплены внутрь поля; средние — ЗА линией борта (карман
  // в толще борта, устье открыто в поле)
  check('E1 угловые лузы внутри контура, средние — за линией борта',
    TABLE.pockets.every((p, i) => i % 3 === 1
      ? (p.y < Y1 || p.y > Y2)                     // средние: центр вне поля
      : (p.x > X1 && p.x < X2 && p.y > Y1 && p.y < Y2)));
  // Шар, катящийся вдоль борта (центр в 14px от линии борта), НЕ входит
  // в зону захвата средней лузы — регрессия «воронки» у борта.
  const CAP = 22 * 0.75;
  const topSide = TABLE.pockets.find((p) => p.x === 640 && p.y < 360);
  const railDist = BALL_RADIUS + Math.abs(topSide.y - Y1); // 14+16=30
  check('E1 средняя луза: шар вдоль борта НЕ попадает в зону захвата',
    railDist > CAP && railDist > 22,
    `dist=${railDist}, cap=${CAP}`);
}

// ---------- 2. Расстановка: структура ----------
console.log('2. Расстановка (200 случайных раскладов)');
{
  let allOk = true;
  const bad = [];
  for (let seed = 1; seed <= 200; seed++) {
    const { cue, balls } = makeRack(mulberry32(seed * 977));
    const errs = [];
    if (balls.length !== 15) errs.push('не 15 шаров');
    if (cue.x >= HEAD_STRING_X) errs.push(`биток за линией дома (x=${cue.x})`);
    // номера 1..15 по одному разу — гарантировано построением, проверяем позиции
    // восьмёрка в центре пирамиды: слот 4 = ряд 2, средний
    const apex = balls[0]; // номер 1 в слоте 0? НЕТ: номер ≠ слот. Ищем позиции по номерам ниже.
    void apex;
    const p8 = balls[7]; // номер 8
    const center = { x: FOOT_SPOT.x + 2 * (2 * BALL_RADIUS + 0.6) * Math.sqrt(3) / 2, y: FOOT_SPOT.y };
    if (Math.hypot(p8.x - center.x, p8.y - center.y) > 0.5) errs.push(`8 не в центре (${p8.x},${p8.y})`);
    if (errs.length) bad.push({ seed, errs });
    allOk = allOk && errs.length === 0;
  }
  check('E2 8-я в центре пирамиды во всех раскладах', allOk, JSON.stringify(bad.slice(0, 2)));
}
{
  // задние углы: сплошной + полосатый; проверяем по позициям слотов 10 и 14
  let ok = true, seen = { solids: new Set(), stripes: new Set() };
  for (let seed = 1; seed <= 200; seed++) {
    const { balls } = makeRack(mulberry32(seed * 977));
    // слоты 10 и 14: ряд 4, j=0 и j=4
    const rowDx = (2 * BALL_RADIUS + 0.6) * Math.sqrt(3) / 2;
    const touch = 2 * BALL_RADIUS + 0.6;
    const cornerPos = [
      { x: FOOT_SPOT.x + 4 * rowDx, y: FOOT_SPOT.y - 2 * touch },
      { x: FOOT_SPOT.x + 4 * rowDx, y: FOOT_SPOT.y + 2 * touch },
    ];
    const at = (pos) => balls.findIndex((b) => Math.hypot(b.x - pos.x, b.y - pos.y) < 0.5) + 1; // номер
    const nums = cornerPos.map(at);
    if (nums.some((n) => n <= 0)) { ok = false; break; } // нет шара в угловом слоте
    const [a, b] = nums;
    if (!((isSolids(a) && isStripes(b)) || (isStripes(a) && isSolids(b)))) { ok = false; break; }
    if (isSolids(a)) seen.solids.add(a); else seen.stripes.add(a);
    if (isSolids(b)) seen.solids.add(b); else seen.stripes.add(b);
    if (isEight(a) || isEight(b)) { ok = false; break; }
  }
  check('E2 задние углы: сплошной + полосатый (не 8-я), 200 раскладов', ok);
  check('E2 угловые шары варьируются между раскладами (перемешаны)',
    seen.solids.size >= 5 && seen.stripes.size >= 5,
    `solids=${seen.solids.size} stripes=${seen.stripes.size}`);
}
{
  // перемешивание: каждый номер 1..15 встречается ровно один раз; разные расклады различаются
  const first = makeRack(mulberry32(42)).balls.map((b, i) => ({ n: i + 1, ...b }));
  const counts = new Array(16).fill(0);
  const xs = new Set();
  for (const b of first) { counts[b.n]++; xs.add(b.x.toFixed(2)); }
  check('E2 каждый номер 1..15 ровно один раз', counts.slice(1).every((c) => c === 1));
  // в одном ряду X одинаков (5 различных X по рядам пирамиды), проверяем форму
  check('E2 пирамида: 5 рядов по X', xs.size === 5, `xs=${xs.size}`);
  // перемешивание: номер 1 занимает разные слоты в разных раскладах
  const pos1 = new Set();
  for (let seed = 1; seed <= 50; seed++) {
    const r = makeRack(mulberry32(seed * 31));
    const b = r.balls[0]; // шар номер 1
    pos1.add(`${b.x.toFixed(1)},${b.y.toFixed(1)}`);
  }
  check('E2 позиции варьируются между раскладами (номер 1 в ≥ 8 разных слотах)',
    pos1.size >= 8, `позиций=${pos1.size}`);
}

// ---------- 3. Геометрия: внутри стола, без пересечений ----------
console.log('3. Геометрия (300 раскладов)');
{
  let ok = true, detail = '';
  for (let seed = 1; seed <= 300; seed++) {
    const { cue, balls } = makeRack(mulberry32(seed * 13));
    const all = [cue, ...balls];
    for (const b of all) {
      const inX = b.x - BALL_RADIUS >= X1 && b.x + BALL_RADIUS <= X2;
      const inY = b.y - BALL_RADIUS >= Y1 && b.y + BALL_RADIUS <= Y2;
      if (!inX || !inY) { ok = false; detail = `шар вне стола seed=${seed} (${b.x},${b.y})`; break; }
      // шары не внутри зоны лузы (губы): центр дальше r_luzy от её центра
      for (const p of TABLE.pockets) {
        if (Math.hypot(b.x - p.x, b.y - p.y) < p.r + BALL_RADIUS) {
          ok = false; detail = `шар в зоне лузы seed=${seed}`;
        }
      }
    }
    if (!ok) break;
    // попарные расстояния: строго больше 2r (нет пересечений)
    for (let i = 0; i < all.length && ok; i++) {
      for (let j = i + 1; j < all.length; j++) {
        const d = Math.hypot(all[i].x - all[j].x, all[i].y - all[j].y);
        if (d < BALL_RADIUS * 2 - 1e-9) { ok = false; detail = `пересечение seed=${seed} d=${d.toFixed(2)}`; break; }
      }
    }
    if (!ok) break;
  }
  check('E3 все 16 шаров внутри стола и вне зон луз', ok, detail);
  check('E3 нет пересечений шаров (расстояние ≥ 2r)', ok, detail);
}
{
  // все шары пирамиды на стороне дома за foot spot (x > HEAD_STRING_X)
  let ok = true;
  for (let seed = 1; seed <= 100; seed++) {
    const { balls } = makeRack(mulberry32(seed * 7));
    if (balls.some((b) => b.x <= HEAD_STRING_X)) { ok = false; break; }
  }
  check('E3 пирамида полностью за линией дома (x > 440)', ok);
}

// ---------- 4. Совместимость с физикой ----------
console.log('4. Совместимость с физикой');
{
  const lvl = makeLevel(mulberry32(2024));
  const w = createWorld(lvl);
  check('E4 createWorld: 16 шаров', w.balls.length === 16);
  check('E4 balls[0] — биток (isCue), как требует физика',
    w.balls[0].isCue === true && w.balls[0].x === lvl.cue.x && w.balls[0].y === lvl.cue.y);
  check('E4 номера шаров 1..15 по индексам (num = i+1)',
    w.balls.slice(1).every((b, i) => b.num === i + 1));
  check('E4 стол и лузы переданы физике', w.table.pockets.length === 6);

  // пирамида стоит: 5 секунд симуляции без удара — шары на местах
  let maxShift = 0;
  const start = w.balls.map((b) => ({ x: b.x, y: b.y }));
  for (let i = 0; i < 60 * 5; i++) updateWorld(w, 1 / 60);
  w.balls.forEach((b, i) => {
    maxShift = Math.max(maxShift, Math.hypot(b.x - start[i].x, b.y - start[i].y));
  });
  check('E4 пирамида статична без удара (сдвиг < 1px)', maxShift < 1, `shift=${maxShift.toFixed(2)}`);
  check('E4 нет NaN после симуляции', w.balls.every((b) => Number.isFinite(b.x) && Number.isFinite(b.y)));
}
{
  // разбой на полной силе: мир не ломается, шары остаются в столе
  const w = createWorld(makeLevel(mulberry32(555)));
  const cue = w.balls[0];
  cue.vx = 2200; cue.vy = 0; // разбой в лоб по пирамиде
  w.sleeping = false;
  let violated = false;
  const R = BALL_RADIUS;
  for (let i = 0; i < 60 * 15 && !w.sleeping; i++) {
    updateWorld(w, 1 / 60);
    for (const b of w.balls) {
      if (!b.active || b.sinking) continue; // забитые — законно вне поля
      if (b.x < 240 + R - 2 || b.x > 1040 - R + 2 || b.y < 160 + R - 2 || b.y > 560 - R + 2) violated = true;
    }
    if (!w.balls.every((b) => Number.isFinite(b.x) && Number.isFinite(b.y))) violated = true;
  }
  const pocketed = w.balls.filter((b) => !b.active).length;
  check('E4 разбой 2200px/с: шары в столе или в лузах, без NaN', !violated);
  check('E4 разбой физически состоятелен (есть забитые или пирамида разлетелась)',
    pocketed > 0 || w.balls.slice(1).some((b) => Math.hypot(b.vx, b.vy) > 0 || Math.abs(b.x - 840) > 60));
}

// ---------- 5. Вспомогательные функции ----------
console.log('5. Классификация шаров');
{
  check('E5 isSolids 1..7, isStripes 9..15, isEight(8)',
    [1, 2, 3, 4, 5, 6, 7].every(isSolids)
    && [9, 10, 11, 12, 13, 14, 15].every(isStripes)
    && isEight(8) && !isSolids(8) && !isStripes(8)
    && !isSolids(0) && !isStripes(16) && !isEight(7) && !isEight(9));
}

// ---------- 6. Контур бортов (cushions) и поведение у луз ----------
console.log('6. Устья луз: реальные разрывы бортов и губы');
{
  const C = TABLE.cushions;
  check('E6 cushions: замкнутый контур из 24 вершин', Array.isArray(C) && C.length === 24);

  // Разрывы: на линии каждого борта нет сегмента напротив центра лузы.
  const segOn = (px, py) => {
    for (let i = 0; i < C.length; i++) {
      const a = C[i], b = C[(i + 1) % C.length];
      const ex = b.x - a.x, ey = b.y - a.y;
      const len2 = ex * ex + ey * ey || 1e-9;
      const t = Math.max(0, Math.min(1, ((px - a.x) * ex + (py - a.y) * ey) / len2));
      if (Math.hypot(px - (a.x + ex * t), py - (a.y + ey * t)) < 1) return true;
    }
    return false;
  };
  check('E6 в устьях средних луз борта нет (разрыв)',
    !segOn(640, TABLE.points[0].y) && !segOn(640, TABLE.points[2].y));
  check('E6 в углах борта нет (разрыв по диагонали)',
    !segOn(TABLE.points[0].x, TABLE.points[0].y)
    && !segOn(TABLE.points[2].x, TABLE.points[2].y));

  // Губы (jaws): у каждой лузы ровно два конца губ внутри круга кармана —
  // горловина перекрыта кругом лузы, шар захватывается до «дна» устья.
  const throatOk = TABLE.pockets.every((p) =>
    C.filter((v) => Math.hypot(v.x - p.x, v.y - p.y) < 24).length === 2);
  check('E6 у каждой лузы два конца губ внутри круга кармана', throatOk);

  const shoot = (x, y, vx, vy) => {
    const w = createWorld(makeLevel(mulberry32(7)));
    for (const b of w.balls) b.active = false;
    const cue = w.balls[0];
    cue.active = true; cue.x = x; cue.y = y; cue.vx = vx; cue.vy = vy;
    w.sleeping = false;
    for (let i = 0; i < 60 * 12 && !w.sleeping; i++) updateWorld(w, 1 / 60);
    return w;
  };
  const pocketedAt = (w) =>
    (w.events ?? []).filter((e) => e.type === 'pocket' && e.num === 0)
      .map((e) => `${e.x},${e.y}`);

  // Шар вдоль верхнего борта прокатывается МИМО средней лузы (любая скорость)
  const MID = '640,144';
  for (const power of [0.15, 0.5, 1]) {
    const w = shoot(400, TABLE.points[0].y + BALL_RADIUS, 2200 * power, 0);
    const pocks = pocketedAt(w);
    check(`E6 шар вдоль борта, сила ${power}: средняя луза не захватывает`,
      !pocks.includes(MID), `pockets=${pocks.join(';') || 'нет'}`);
  }
  // Прямой удар в среднюю лузу — захват
  {
    const w = shoot(640, 400, 0, -2200 * 0.6);
    check('E6 прямой удар в среднюю лузу: захват', pocketedAt(w).includes(MID));
  }
  // Удар вдоль борта в угловую лузу — естественный захват
  {
    const w = shoot(900, TABLE.points[0].y + BALL_RADIUS, -2200 * 0.7, 0);
    const pocks = pocketedAt(w);
    check('E6 шар вдоль борта в угловую лузу: захват',
      pocks.length === 1 && !pocks.includes(MID), `pockets=${pocks.join(';') || 'нет'}`);
  }
}

if (failures) {
  console.error(`\nТесты стола 8-Ball провалены: ${failures}.`);
  process.exit(1);
}
console.log('\nВсе тесты стола American 8-Ball пройдены.');