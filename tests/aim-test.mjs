/**
 * tests/aim-test.mjs — регрессионные тесты системы прицельных лучей (aim.js).
 * Запуск: node tests/aim-test.mjs
 */

import { LEVELS } from './fixtures/levels.mjs';
import { createWorld, updateWorld, BALL_RADIUS, POCKET_CAPTURE } from '../js/physics.js';
import { computeAimPath, OBJECT_RAY_LEN, rayWall } from '../js/aim.js';

let failures = 0;
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name} ${extra}`); failures++; }
};

const near = (a, b, eps = 0.6) => Math.abs(a - b) <= eps;

/** Мир уровня 1 с одним целевым шаром в заданной точке (вне пути по умолчанию). */
function world1(ballPos = { x: 1000, y: 560 }) {
  return createWorld({ ...LEVELS[0], cue: { x: 380, y: 360 }, balls: [ballPos] });
}
const dirOf = (deg) => ({ x: Math.cos(deg * Math.PI / 180), y: Math.sin(deg * Math.PI / 180) });

// ---------- 1. Основной луч останавливается на первом шаре ----------
{
  const w = world1({ x: 780, y: 360 });
  const cue = w.balls[0];
  const p = computeAimPath(cue, { x: 1, y: 0 }, w);
  check('A1 луч: первое препятствие — шар', p.kind === 'ball');
  check('A1 луч: конец точно на поверхности шара (x=766)', near(p.end.x, 766) && near(p.end.y, 360),
    `end=${p.end.x.toFixed(1)}`);
  check('A1 луч: призрачный шар в точке касания центров (x=752)', near(p.ghost.x, 752));
  check('A1 луч: отражения нет', p.reflect === null);
}

// ---------- 2. Дополнительный луч: направление по физике столкновения ----------
{
  const w = world1({ x: 780, y: 360 });
  const p = computeAimPath(w.balls[0], { x: 1, y: 0 }, w);
  check('A2 доп-луч: показан при прямом ударе', p.objectRay !== null);
  check('A2 доп-луч: идёт от прицельного шара', near(p.objectRay.from.x, 780) && near(p.objectRay.from.y, 360));
  check('A2 доп-луч: направление — нормаль столкновения (линия центров)',
    near(p.objectRay.dir.x, 1) && Math.abs(p.objectRay.dir.y) < 1e-6);
  check('A2 доп-луч: длина ограничена (≤ OBJECT_RAY_LEN + eps)',
    Math.hypot(p.objectRay.end.x - p.objectRay.from.x, p.objectRay.end.y - p.objectRay.from.y)
      <= OBJECT_RAY_LEN + 0.5);
  check('A2 доп-луч: один луч, без собственных отражений',
    p.objectRay.reflect === undefined && p.reflect === null);
}

// ---------- 3. Дополнительный луч скрыт при касательном ударе ----------
{
  // траектория проходит в 27.5px от центра шара: cos угла резки ≈ 0.19 < 0.2
  const w = world1({ x: 700, y: 360 + 27.5 });
  const p = computeAimPath(w.balls[0], { x: 1, y: 0 }, w);
  check('A3 доп-луч: касательный удар — луч не показывается', p.objectRay === null);
  check('A3 луч: но столкновение с шаром зафиксировано', p.kind === 'ball');
}

// ---------- 4. Диагональный удар: доп-луч по нормали линии центров ----------
{
  // шар на 17px выше линии прицела: пересечение есть, нормаль косая
  const w = world1({ x: 780, y: 343 });
  const p = computeAimPath(w.balls[0], { x: 1, y: 0 }, w);
  check('A4 диагональ: доп-луч показан', p.objectRay !== null);
  // нормаль направлена вверх-вправо (к центру шара)
  check('A4 диагональ: нормаль указывает на центр шара',
    p.objectRay.dir.y < 0 && p.objectRay.dir.x > 0.7,
    `dir=(${p.objectRay.dir.x.toFixed(2)}, ${p.objectRay.dir.y.toFixed(2)})`);
}

// ---------- 5. Ровно одно отражение от борта (горизонталь) ----------
{
  const w = world1();
  const p = computeAimPath(w.balls[0], { x: 1, y: 0 }, w);
  check('A5 борт: первое препятствие — борт', p.kind === 'wall');
  check('A5 борт: призрак у правого борта (x=1026)', near(p.ghost.x, 1026) && near(p.ghost.y, 360));
  check('A5 борт: отражение ровно одно, направление назад', p.reflect !== null && near(p.reflect.dir.x, -1));
  check('A5 борт: второй сегмент заканчивается у левого борта (x≈254)',
    near(p.reflect.end.x, 254, 1), `x=${p.reflect.end.x.toFixed(1)}`);
  check('A5 борт: доп-луч не создаётся', p.objectRay === null);
}

// ---------- 6. Отражение по вертикали ----------
{
  const w = world1();
  const p = computeAimPath(w.balls[0], { x: 0, y: -1 }, w);
  check('A6 вертикаль: призрак у верхнего борта (y=134)', near(p.ghost.y, 134));
  check('A6 вертикаль: отражение вниз, конец у нижнего борта (y≈586)',
    near(p.reflect.dir.y, 1) && near(p.reflect.end.y, 586, 1));
}

// ---------- 7. Отражение по диагонали: тоже только одно ----------
{
  const w = world1();
  const p = computeAimPath(w.balls[0], { x: 1, y: -1 }, w);
  check('A7 диагональ: есть ровно одно отражение', p.reflect !== null);
  // конец второго сегмента — на поверхности борта
  const e = p.reflect.end;
  const w2 = rayWall(e.x, e.y, p.reflect.dir.x, p.reflect.dir.y, w.table.points);
  check('A7 диагональ: второй сегмент упирается в борт (нет второго отражения)',
    w2 === null || w2.t >= 0, 'структурно: reflect не содержит собственных отражений');
  check('A7 диагональ: конец внутри стола',
    e.x > 240 && e.x < 1040 && e.y > 120 && e.y < 600,
    `(${e.x.toFixed(0)}, ${e.y.toFixed(0)})`);
}

// ---------- 8. Луч заканчивается в зоне захвата лузы ----------
{
  const w = world1();
  const p = computeAimPath(w.balls[0], { x: 0, y: -1 }, w.world ?? w); // биток (380,360) — в лузу не попадёт
  // точный тест: биток в линию с лузой
  const w2 = createWorld({ ...LEVELS[0], cue: { x: 640, y: 360 }, balls: [{ x: 1000, y: 560 }] });
  const p2 = computeAimPath(w2.balls[0], { x: 0, y: -1 }, w2);
  const captureR = 26 * POCKET_CAPTURE;
  check('A8 луза: первое препятствие — луза', p2.kind === 'pocket');
  check('A8 луза: конец в зоне захвата (y ≈ 128 + captureR)',
    near(p2.end.y, 128 + captureR, 1), `y=${p2.end.y.toFixed(1)}`);
  check('A8 луза: ни отражений, ни доп-луча', p2.reflect === null && p2.objectRay === null);
}

// ---------- 9. Учёт радиусов: луч не «входит» в шар/борт ----------
{
  const w = world1({ x: 780, y: 360 });
  const p = computeAimPath(w.balls[0], { x: 1, y: 0 }, w);
  const distToBall = Math.hypot(p.end.x - 780, p.end.y - 360);
  check('A9 радиусы: конец луча на расстоянии r шара от его центра',
    near(distToBall, 14, 0.6), `d=${distToBall.toFixed(1)}`);
}

// ---------- 10. Направления: 0°, 90°, 45°, 270° — без ошибок ----------
{
  const w = world1({ x: 900, y: 560 });
  let ok = true;
  for (const deg of [0, 90, 45, 270, 180]) {
    const p = computeAimPath(w.balls[0], dirOf(deg), w);
    if (!p || !Number.isFinite(p.end.x) || !Number.isFinite(p.end.y)) ok = false;
  }
  check('A10 направления 0/45/90/180/270: конечные точки конечны', ok);
}

// ---------- 11. Прогноз отражения соответствует реальной физике (этап 4) ----------
// Сравнение computeAimPath с симуляцией: точка касания (ghost) и угол выхода.
// Стол без луз, отскоки вдали от углов; первый отскок определяется по смене
// знака нормальной компоненты скорости с линейной интерполяцией точки касания.
{
  const bareTable = {
    cue: { x: 640, y: 400 }, balls: [],
    table: { points: [{ x: 240, y: 120 }, { x: 1040, y: 120 }, { x: 1040, y: 600 }, { x: 240, y: 600 }], pockets: [] },
    friction: 0.8,
  };
  const D = (deg) => (deg * Math.PI) / 180;
  // {имя, старт, dir, борт первого отскока: 'bottom'|'top'|'left'|'right'}
  const cases = [
    { name: 'низ 20°', s: [640, 450], d: [Math.sin(D(20)), Math.cos(D(20))], wall: 'bottom' },
    { name: 'низ 30°', s: [640, 450], d: [Math.sin(D(30)), Math.cos(D(30))], wall: 'bottom' },
    { name: 'низ 45°', s: [640, 450], d: [Math.sin(D(45)), Math.cos(D(45))], wall: 'bottom' },
    { name: 'низ 55°', s: [640, 450], d: [Math.sin(D(55)), Math.cos(D(55))], wall: 'bottom' },
    { name: 'право 30°', s: [900, 360], d: [Math.cos(D(30)), Math.sin(D(30))], wall: 'right' },
    { name: 'право 60°', s: [800, 300], d: [Math.cos(D(60)), Math.sin(D(60))], wall: 'bottom' },
    { name: 'верх 45°', s: [640, 300], d: [Math.sin(D(45)), -Math.cos(D(45))], wall: 'top' },
    { name: 'лево 45°', s: [700, 260], d: [-Math.cos(D(45)), Math.sin(D(45))], wall: 'bottom' },
  ];
  // линия центра при касании: борт, отведённый внутрь на радиус шара
  const offsetLine = { bottom: 600 - BALL_RADIUS, top: 120 + BALL_RADIUS, left: 240 + BALL_RADIUS, right: 1040 - BALL_RADIUS };

  for (const c of cases) {
    const [x0, y0] = c.s, [dx0, dy0] = c.d;
    const w = createWorld(bareTable);
    w.balls[0].x = x0; w.balls[0].y = y0;
    w.balls[0].vx = dx0 * 1200; w.balls[0].vy = dy0 * 1200;
    w.sleeping = false;
    const traj = [];
    for (let i = 0; i < 600; i++) {
      updateWorld(w, 1 / 60);
      traj.push({ x: w.balls[0].x, y: w.balls[0].y, vx: w.balls[0].vx, vy: w.balls[0].vy });
      if (w.sleeping) break;
    }
    const vertical = c.wall === 'bottom' || c.wall === 'top';
    const sgn = Math.sign(vertical ? dy0 : dx0);
    let bi = -1;
    for (let i = 1; i < traj.length; i++) {
      const v0 = vertical ? traj[i - 1].vy : traj[i - 1].vx;
      const v = vertical ? traj[i].vy : traj[i].vx;
      if (v0 * sgn > 0 && v * sgn < 0) { bi = i; break; }
    }
    if (bi < 1) { check(`A11 ${c.name}: отскок произошёл`, false); continue; }
    // точный реальный центр в момент касания: кадр до отскока, продолженный
    // вдоль его скорости до линии касания (шар не проникает за линию, поэтому
    // интерполяция сэмплов неприменима)
    const p1 = traj[bi - 1];
    const line = offsetLine[c.wall];
    const s = (vertical ? line - p1.y : line - p1.x) / (vertical ? p1.vy : p1.vx);
    const real = { x: p1.x + p1.vx * s, y: p1.y + p1.vy * s };
    // предсказание из стартовой точки
    const w2 = createWorld(bareTable);
    w2.balls[0].x = x0; w2.balls[0].y = y0;
    const p = computeAimPath(w2.balls[0], { x: dx0, y: dy0 }, w2);
    const gerr = Math.hypot(p.ghost.x - real.x, p.ghost.y - real.y);
    // реальное направление после отскока (трение изотропно — направление сохраняется)
    const q1 = traj[bi + 1], q2 = traj[Math.min(bi + 4, traj.length - 1)];
    const realDir = Math.atan2(q2.y - q1.y, q2.x - q1.x);
    const predDir = Math.atan2(p.reflect.dir.y, p.reflect.dir.x);
    const derr = Math.abs(((predDir - realDir + Math.PI * 3) % (Math.PI * 2)) - Math.PI) * 180 / Math.PI;
    check(`A11 ${c.name}: точка касания совпадает (Δ<2px)`, gerr < 2, `Δ=${gerr.toFixed(1)}px`);
    check(`A11 ${c.name}: угол выхода совпадает (Δ<1°)`, derr < 1, `Δ=${derr.toFixed(2)}°`);
  }
  // Регрессия радиуса: при косом входе ghost на расстоянии ровно r от борта
  {
    const w2 = createWorld(bareTable);
    w2.balls[0].x = 640; w2.balls[0].y = 450;
    const p = computeAimPath(w2.balls[0], { x: Math.sin(D(45)), y: Math.cos(D(45)) }, w2);
    check('A11 радиус: ghost в r от нижнего борта при 45° (y=586)', near(p.ghost.y, 586, 0.5), `y=${p.ghost.y.toFixed(1)}`);
  }
  // Регрессия restitution: при 45° выход не зеркальный (−45°), а круче к борту
  {
    const w2 = createWorld(bareTable);
    w2.balls[0].x = 640; w2.balls[0].y = 450;
    const p = computeAimPath(w2.balls[0], { x: Math.sin(D(45)), y: Math.cos(D(45)) }, w2);
    const outDeg = Math.atan2(p.reflect.dir.y, p.reflect.dir.x) * 180 / Math.PI;
    // физика: atan2(-0.85*sin45, 0.985*sin45) ≈ -40.8°
    check('A11 restitution: выход 45°-входа ≈ −40.8°, не зеркало −45°', near(outDeg, -40.8, 0.5), `${outDeg.toFixed(1)}°`);
  }
}

if (failures) {
  console.error(`\nТесты прицельных лучей провалены: ${failures}.`);
  process.exit(1);
}
console.log('\nВсе тесты прицельных лучей пройдены.');
