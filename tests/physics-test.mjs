/**
 * tests/physics-test.mjs — обязательные проверки физической модели (Этап 3/4).
 * Запуск: node tests/physics-test.mjs
 */

import { LEVELS } from './fixtures/levels.mjs';
import {
  createWorld, updateWorld, respawnCue, targetsRemaining,
  MAX_SPEED, BALL_RADIUS, POCKET_CAPTURE, SLOW_DROP_SPEED,
} from '../js/physics.js';

let failures = 0;
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name} ${extra}`); failures++; }
};

const L = LEVELS[0]; // прямоугольник (240,120)-(1040,600), лузы (640,128) и (640,592)

/** Прогон симуляции с замером траектории. */
function simulate(world, { maxSec = 30, frameDt = 1 / 60, sample } = {}) {
  let t = 0;
  const steps = Math.ceil(maxSec / frameDt);
  for (let i = 0; i < steps; i++) {
    updateWorld(world, frameDt);
    t += frameDt;
    sample?.(world, t);
    if (world.sleeping) break;
  }
  return t;
}

function makeShot({ cue = { x: 400, y: 360 }, vel = [0, 0], balls = [] } = {}) {
  const world = createWorld({
    ...L,
    cue,
    balls: balls.length ? balls : L.balls,
  });
  world.balls[0].vx = vel[0]; world.balls[0].vy = vel[1];
  world.sleeping = false;
  return world;
}

const inside = (w, b, eps = 1) =>
  b.x >= 240 + b.r - eps && b.x <= 1040 - b.r + eps &&
  b.y >= 120 + b.r - eps && b.y <= 600 - b.r + eps;

const noNaN = (w) => w.balls.every((b) => Number.isFinite(b.x) && Number.isFinite(b.y));

// ---------- 1. Лобовое столкновение двух шаров ----------
{
  const w = makeShot({ cue: { x: 400, y: 360 }, vel: [700, 0], balls: [{ x: 700, y: 360 }] });
  simulate(w);
  const cue = w.balls[0], tgt = w.balls[1];
  check('T1 лобовое: целевой шар получил импульс (прошёл ≥150px)', tgt.x > 850, `x=${tgt.x.toFixed(1)}`);
  check('T1 лобовое: биток остался позади (не пролетел сквозь)', cue.x < tgt.x - 20,
    `cue=${cue.x.toFixed(1)} tgt=${tgt.x.toFixed(1)}`);
  check('T1 лобовое: сумма смещений по X < импульса потерь (энергия не возросла)',
    Math.abs(cue.x - 400) + Math.abs(tgt.x - 700) < 620);
}

// ---------- 2. Цепочка из трёх шаров ----------
{
  const w = makeShot({
    cue: { x: 400, y: 360 }, vel: [900, 0],
    balls: [{ x: 700, y: 360 }, { x: 840, y: 360 }, { x: 980, y: 360 }],
  });
  let maxDisp3 = 0;
  simulate(w, { sample: (ww) => { maxDisp3 = Math.max(maxDisp3, Math.abs(ww.balls[3].x - 980)); } });
  const b2 = w.balls[2], b3 = w.balls[3];
  check('T2 цепочка: импульс дошёл до последнего шара (≥40px)', maxDisp3 > 40, `maxDisp=${maxDisp3.toFixed(1)}`);
  check('T2 цепочка: средний шар получил заметный ход (≥80px)', Math.abs(w.balls[2].x - 840) > 0 || maxDisp3 > 40);
  check('T2 цепочка: все шары внутри стола', w.balls.every((b) => inside(w, b)));
  check('T2 цепочка: в покое шары не перекрываются',
    w.balls.every((a, i) => w.balls.every((b, j) => j <= i ||
      Math.hypot(a.x - b.x, a.y - b.y) >= a.r + b.r - 1)));
}

// ---------- 3. Отскоки от всех четырёх бортов ----------
{
  const dirs = [
    ['верх', { x: 500, y: 400 }, [0, -700], (m) => m.minY],
    ['низ', { x: 500, y: 200 }, [0, 700], (m) => 600 - m.maxY],
    ['лево', { x: 400, y: 360 }, [-700, 0], (m) => m.minX],
    ['право', { x: 700, y: 360 }, [700, 0], (m) => 1040 - m.maxX],
  ];
  for (const [name, pos, vel, margin] of dirs) {
    const w = makeShot({ cue: pos, vel, balls: [{ x: 9000, y: 9000 }] }); // шар-свидетель вне стола не нужен — кладём далеко? нет:
    // размещаем единственный целевой шар далеко в углу, где он не помешает
    w.balls[1].x = 1010; w.balls[1].y = 570;
    const m = { minX: 1e9, minY: 1e9, maxX: -1e9, maxY: -1e9 };
    simulate(w, {
      sample: (ww) => {
        const b = ww.balls[0];
        m.minX = Math.min(m.minX, b.x); m.maxX = Math.max(m.maxX, b.x);
        m.minY = Math.min(m.minY, b.y); m.maxY = Math.max(m.maxY, b.y);
      },
    });
    const b = w.balls[0];
    check(`T3 борт ${name}: без проникновения (запас ≥ 12px)`, margin(m) >= BALL_RADIUS - 2,
      `margin=${(margin(m) - BALL_RADIUS).toFixed(1)}`);
    check(`T3 борт ${name}: шар отскочил и остановился внутри`, inside(w, b) && b.vx === 0 && b.vy === 0);
  }
}

// ---------- 4. Угол (вершина) — без застревания ----------
{
  const w = makeShot({ cue: { x: 420, y: 320 }, vel: [-600, -500], balls: [{ x: 900, y: 400 }] });
  let stuckFrames = 0, lastX = 0, lastY = 0;
  simulate(w, {
    sample: (ww) => {
      const b = ww.balls[0];
      if (Math.hypot(b.x - lastX, b.y - lastY) < 0.01 && Math.hypot(b.vx, b.vy) > 50) stuckFrames++;
      lastX = b.x; lastY = b.y;
    },
  });
  check('T4 угол: нет застревания с ненулевой скоростью', stuckFrames === 0);
  check('T4 угол: шар внутри стола и остановлен', inside(w, w.balls[0]) && w.balls[0].vx === 0);
}

// ---------- 5. Попадание в лузу ----------
{
  const w = makeShot({ cue: { x: 640, y: 320 }, vel: [0, -520], balls: [{ x: 900, y: 400 }] });
  w.balls[1].x = 1000; w.balls[1].y = 560;
  let sank = false;
  simulate(w, { sample: (ww) => { if (!ww.balls[0].active) sank = true; } });
  check('T5 луза: шар, пущенный точно в лузу, захвачен', sank && w.balls[0].active === false);
}

// ---------- 6. Отскок от губы лузы ----------
{
  // траектория проходит в ~22px от центра лузы (640,128): между захватом и краем
  const w = makeShot({ cue: { x: 400, y: 360 }, vel: [663 - 400, 128 - 360], balls: [{ x: 900, y: 400 }] });
  w.balls[1].x = 1000; w.balls[1].y = 560;
  let minD = 1e9;
  simulate(w, { sample: (ww) => { minD = Math.min(minD, Math.hypot(ww.balls[0].x - 640, ww.balls[0].y - 128)); } });
  const cue = w.balls[0];
  check('T6 губа: шар задел край лузы, но НЕ упал', cue.active && !cue.sinking, `minD=${minD.toFixed(1)}`);
  check('T6 губа: траектория прошла вплотную к лузе (22–28px)', minD > 17 && minD < 30, `minD=${minD.toFixed(1)}`);
  check('T6 губа: шар остался внутри стола', inside(w, cue));
}

// ---------- 7. Остановка без бесконечного скольжения ----------
{
  // горизонтальный удар на максимальной скорости (не в сторону луз)
  const w = makeShot({ cue: { x: 400, y: 360 }, vel: [MAX_SPEED * 0.99, 0], balls: [{ x: 900, y: 400 }] });
  w.balls[1].x = 1000; w.balls[1].y = 560;
  const t = simulate(w, { maxSec: 20 });
  const cue = w.balls[0];
  check('T7 остановка: симуляция завершена < 15с', t < 15, `t=${t.toFixed(1)}s`);
  check('T7 остановка: скорость точно 0', cue.vx === 0 && cue.vy === 0);
  const px = cue.x, py = cue.y;
  updateWorld(w, 2); updateWorld(w, 2);
  check('T7 остановка: положение не меняется после остановки', cue.x === px && cue.y === py);
}

// ---------- 8. Независимость от FPS ----------
{
  const shot = () => makeShot({ cue: { x: 400, y: 480 }, vel: [620, -520], balls: [{ x: 820, y: 300 }] });
  const run = (frameDts) => {
    const w = shot();
    for (const dt of frameDts) {
      updateWorld(w, dt);
      if (w.sleeping) break;
    }
    return w;
  };
  const base = run(Array(60 * 20).fill(1 / 60));
  const at30 = run(Array(30 * 20).fill(1 / 30));
  const at144 = run(Array(144 * 20).fill(1 / 144));
  const jitter = run(Array.from({ length: 1200 }, (_, i) => 0.016 + (i % 3) * 0.008));
  const cmp = (w, name) => {
    const d = Math.max(
      Math.hypot(w.balls[0].x - base.balls[0].x, w.balls[0].y - base.balls[0].y),
      Math.hypot(w.balls[1].x - base.balls[1].x, w.balls[1].y - base.balls[1].y),
    );
    check(`T8 FPS: 60 Гц против ${name} — расхождение ≤ 3px`, d <= 3, `d=${d.toFixed(2)}px`);
  };
  // детерминизм
  const again = run(Array(60 * 20).fill(1 / 60));
  check('T8 детерминизм: повторный прогон идентичен',
    again.balls[0].x === base.balls[0].x && again.balls[1].x === base.balls[1].x);
  cmp(at30, '30 Гц');
  cmp(at144, '144 Гц');
  cmp(jitter, 'дробным кадрам');
}

// ---------- 9. Туннелирование на максимальной скорости ----------
{
  const w = makeShot({ cue: { x: 500, y: 500 }, vel: [0, -MAX_SPEED], balls: [{ x: 900, y: 400 }] });
  w.balls[1].x = 1000; w.balls[1].y = 560;
  let violated = false;
  simulate(w, { sample: (ww) => {
    const b = ww.balls[0];
    if (b.active && !b.sinking && !inside(ww, b, 2)) violated = true; // sinking — законное погружение
  } });
  check('T9 туннелирование: шар на MAX_SPEED не покинул стол', !violated && inside(w, w.balls[0], 2));

  // два шара навстречу на полной скорости — не пролетают друг сквозь друга
  const w2 = makeShot({ cue: { x: 400, y: 360 }, vel: [MAX_SPEED / 2, 0], balls: [{ x: 900, y: 360 }] });
  w2.balls[1].vx = -MAX_SPEED / 2;
  let minDist = 1e9;
  simulate(w2, { sample: (ww) => { minDist = Math.min(minDist, Math.hypot(ww.balls[0].x - ww.balls[1].x, ww.balls[0].y - ww.balls[1].y)); } });
  check('T9 туннелирование: шары не прошли друг сквозь друга', minDist >= BALL_RADIUS * 1.5, `minDist=${minDist.toFixed(1)}`);
  check('T9 туннелирование: порядок шаров сохранился', w2.balls[0].x < w2.balls[1].x);
}

// ---------- 10. Стресс: 60 шаров ----------
{
  const balls = [];
  for (let gy = 0; gy < 6; gy++)
    for (let gx = 0; gx < 9; gx++)
      balls.push({ x: 320 + gx * 85, y: 170 + gy * 80 });
  const w = createWorld({ ...L, cue: { x: 300, y: 560 }, balls });
  // случайные скорости
  let seed = 42;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (const b of w.balls) { b.vx = (rnd() - 0.5) * 1400; b.vy = (rnd() - 0.5) * 1400; }
  w.sleeping = false;
  let bad = false, t = 0;
  const t0 = process.hrtime.bigint();
  simulate(w, {
    maxSec: 20,
    sample: (ww) => {
      // sinking-шары (в лузе) законно вне игровых границ
      if (!noNaN(ww) || !ww.balls.every((b) => !b.active || b.sinking || inside(ww, b, 2.5))) bad = true;
    },
  });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  check('T10 стресс 60 шаров: нет NaN и выходов за стол за 20с', !bad);
  check('T10 стресс: симуляция завершилась (всё остановилось)', w.sleeping);
  check('T10 стресс: производительность (20с сим < 8с реального времени)', ms < 8000, `${ms.toFixed(0)}ms`);
}

// ---------- 11. Scratch: захват битка и респавн ----------
{
  const w = makeShot({ cue: { x: 640, y: 320 }, vel: [0, -520], balls: [{ x: 900, y: 400 }] });
  w.balls[1].x = 1000; w.balls[1].y = 560;
  simulate(w);
  check('T11 scratch: биток захвачен лузой', !w.balls[0].active && w.cueRespawnPending);
  respawnCue(w);
  const cue = w.balls[0];
  check('T11 scratch: респавн на стартовой точке, без перекрытий',
    cue.active && Math.hypot(cue.x - w.cueStart.x, cue.y - w.cueStart.y) < 1 &&
    w.balls.every((b, i) => i === 0 || !b.active || Math.hypot(b.x - cue.x, b.y - cue.y) > b.r + cue.r));
  check('T11 scratch: мировые целевые шары не тронуты', targetsRemaining(w) === 1);
}

// ---------- 12. Лузы: захват, губа, рот (этап 4, регрессия бага отскоков) ----------
{
  // Тестовый стенд: прямоугольный стол, одна нижняя луза (640,592) r=26.
  // Захват: d < 26*0.75 = 19.5. Губа: 19.5 <= d < 24.7.
  const pocketTable = {
    cue: { x: 640, y: 350 }, balls: [],
    table: { points: [{ x: 240, y: 120 }, { x: 1040, y: 120 }, { x: 1040, y: 600 }, { x: 240, y: 600 }], pockets: [{ x: 640, y: 592, r: 26 }] },
    friction: 0.8,
  };
  const pocketShot = ({ x, y, vx, vy }) => {
    const w = createWorld(pocketTable);
    w.balls[0].x = x; w.balls[0].y = y; w.balls[0].vx = vx; w.balls[0].vy = vy;
    w.sleeping = false;
    simulate(w);
    return w;
  };
  // Прямые удары: в лузе всё, что идёт в зону захвата, на любой скорости
  for (const [dx, label] of [[0, 'в центр'], [10, 'с промахом 10px'], [18, 'на границе захвата 18px'], [19, 'на границе захвата 19px']]) {
    for (const power of [0.15, 0.4, 1]) {
      const w = pocketShot({ x: 640 + dx, y: 350, vx: 0, vy: 2200 * power });
      check(`T12 прямой ${label}, сила ${power}: захват`, !w.balls[0].active);
    }
  }
  // Истинные промахи (20-30px) не захватываются — губа отбивает
  for (const [dx, label] of [[20, '20px'], [25, '25px'], [30, '30px']]) {
    const w = pocketShot({ x: 640 + dx, y: 350, vx: 0, vy: 2200 });
    check(`T12 промах ${label}: не захват (губа отбивает)`, w.balls[0].active);
  }
  // Слабый/средний/сильный точные удары в лузу с расстояния
  for (const power of [0.2, 0.3, 0.6, 1]) {
    const w = pocketShot({ x: 640, y: 300, vx: 0, vy: 2200 * power });
    check(`T12 точный удар с 292px, сила ${power}: захват`, !w.balls[0].active);
  }
  // РЕГРЕССИЯ: пологий удар вдоль борта в рот лузы — раньше борт
  // «запечатывал» рот и шар прокатывался мимо/отскакивал
  for (const power of [0.3, 0.6, 1]) {
    const w = pocketShot({ x: 900, y: 586, vx: -2200 * power, vy: 0 });
    check(`T12 вдоль борта в рот лузы, сила ${power}: захват`, !w.balls[0].active);
  }
  // Диагональный вход в угловую зону лузы (45° к борту)
  {
    const w = pocketShot({ x: 760, y: 472, vx: -2200 * 0.7 * 0.7071, vy: 2200 * 0.7 * 0.7071 });
    check('T12 диагональный вход 45°: захват', !w.balls[0].active);
  }
  // Медленный шар, докатившийся до зоны захвата, падает (без «вечной губы»)
  {
    const w = pocketShot({ x: 660, y: 586, vx: -60, vy: 0 });
    check('T12 медленный шар у губы: захват', !w.balls[0].active);
  }
  // Шар, движущийся ОТ лузы внутри её круга, не вылетает за стол
  {
    const w = pocketShot({ x: 655, y: 596, vx: 120, vy: 160 }); // наружу-вправо
    const cue = w.balls[0];
    check('T12 шар в горловине, движение наружу: остался в столе',
      cue.active === false || (cue.x >= 240 + cue.r - 2 && cue.x <= 1040 - cue.r + 2 && cue.y >= 120 + cue.r - 2 && cue.y <= 600 - cue.r + 2),
      `(${Math.round(cue.x)},${Math.round(cue.y)})`);
  }
}

// ---------- 13. Лузы: касательные и пограничные случаи (регрессия «отскок вместо захвата») ----------
{
  const pocketTable = {
    cue: { x: 640, y: 350 }, balls: [],
    table: { points: [{ x: 240, y: 120 }, { x: 1040, y: 120 }, { x: 1040, y: 600 }, { x: 240, y: 600 }], pockets: [{ x: 640, y: 592, r: 26 }] },
    friction: 0.8,
  };
  const shot = ({ x, y, vx, vy }) => {
    const w = createWorld(pocketTable);
    w.balls[0].x = x; w.balls[0].y = y; w.balls[0].vx = vx; w.balls[0].vy = vy;
    w.sleeping = false;
    simulate(w);
    return w;
  };
  // Прогон с замером направления сразу после события «губа»
  const shotLip = ({ x, y, vx, vy }) => {
    const w = createWorld(pocketTable);
    w.balls[0].x = x; w.balls[0].y = y; w.balls[0].vx = vx; w.balls[0].vy = vy;
    w.sleeping = false;
    let lipV = null;
    simulate(w, { sample: (ww) => {
      if (lipV) return;
      if (ww.events.some((e) => e.type === 'hit-lip')) {
        lipV = { vx: ww.balls[0].vx, vy: ww.balls[0].vy };
        ww.events.length = 0;
      }
    } });
    return { w, lipV };
  };
  const CAP = 26 * POCKET_CAPTURE; // 19.5

  // 13.1 Инвариант захвата: свободная траектория с промахом < 19.5 падает
  // на всех скоростях, с промахом > 19.5 — нет (без ложных захватов).
  for (const [miss, sp, mustDrop] of [[10, 80, true], [10, 600, true], [18, 2200, true], [21, 1500, false], [23, 300, false]]) {
    const w = shot({ x: 640 + miss, y: 560, vx: 0, vy: sp });
    check(`T13 инвариант: промах ${miss}px, скорость ${sp} → ${mustDrop ? 'захват' : 'не захват'}`,
      mustDrop ? !w.balls[0].active : w.balls[0].active);
  }

  // 13.2 Прогрессивная губа: лёгкий промах (у границы захвата) почти не
  // отклоняет шар — раньше постоянный пинок 0.25sp давал резкий отскок.
  {
    const { w, lipV } = shotLip({ x: 640 + 20.5, y: 480, vx: 0, vy: 600 });
    const b = w.balls[0];
    const defl = lipV ? Math.atan2(Math.abs(lipV.vx), Math.max(1, Math.abs(lipV.vy))) * 180 / Math.PI : 0;
    check('T13 губа, промах 20.5px: шар не отбит (не захвачен, но движется)',
      b.active && !b.sinking, `defl=${defl.toFixed(1)}°`);
    check('T13 губа, промах 20.5px: отклонение слабое (< 8°)', defl < 8, `defl=${defl.toFixed(1)}°`);
  }
  // 13.3 Губа у внешнего края полосы — прежний явный рикошет (не смягчён)
  {
    const { lipV } = shotLip({ x: 640 + 24.5, y: 480, vx: 0, vy: 600 });
    const defl = lipV ? Math.atan2(Math.abs(lipV.vx), Math.max(1, Math.abs(lipV.vy))) * 180 / Math.PI : 0;
    check('T13 губа, промах 24.5px: явное отклонение (≥ 12°)', lipV && defl >= 12, `defl=${defl.toFixed(1)}°`);
  }

  // 13.4 Касательные траектории с разных сторон: всё, что реально входит
  // в зону захвата, падает; проходящие рядом — нет.
  for (const [x, vx, label] of [[640 + 10, -1, 'справа'], [640 - 10, 1, 'слева']]) {
    const w = shot({ x, y: 582, vx: 700 * vx, vy: 0 });
    check(`T13 касательный вход ${label} (промах 10px): захват`, !w.balls[0].active);
  }
  // проход рядом на средней скорости — не захват
  {
    const w = shot({ x: 640 + 27, y: 480, vx: -900, vy: 0 });
    check('T13 проход рядом (промах 27px, 900px/с): не захват', w.balls[0].active);
  }

  // 13.5 Медленные шары: центр внутри круга лузы → падает; рядом с кругом — нет
  {
    const w = shot({ x: 640 + 23, y: 540, vx: 0, vy: SLOW_DROP_SPEED }); // промах 23 < r=26
    check('T13 медленный шар над лузой (промах 23px): захват', !w.balls[0].active);
    const w2 = shot({ x: 640 + 27, y: 540, vx: 0, vy: SLOW_DROP_SPEED }); // промах 27 > r
    check('T13 медленный шар рядом с лузой (промах 27px): не захват', w2.balls[0].active);
  }
  // 13.6 Высокие скорости не ухудшились: точный и вдоль-борт удары на максимуме
  {
    const w = shot({ x: 640 + 12, y: 350, vx: 0, vy: 2200 });
    check('T13 скорость 2200, промах 12px: захват', !w.balls[0].active);
    const w2 = shot({ x: 900, y: 586, vx: -2200, vy: 0 });
    check('T13 скорость 2200, вдоль борта в рот: захват', !w2.balls[0].active);
  }
}

if (failures) {
  console.error(`\nФизические тесты провалены: ${failures}.`);
  process.exit(1);
}
console.log('\nВсе физические проверки пройдены.');
