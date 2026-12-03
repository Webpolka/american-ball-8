/**
 * tests/starfield-test.mjs — инструментальная проверка живого звёздного неба.
 * Проверяет фактическое поведение слоя js/renderer.js, а не синтаксис:
 *   1. Нарисованные позиции звёзд совпадают с аналитической формулой дрейфа.
 *   2. Координаты звёзд реально меняются между кадрами (движение заметно):
 *      смещение за 8 с попадает в диапазон скоростей своего слоя.
 *   3. Падающая звезда пролетает заметное расстояние, а не стоит на месте.
 *   4. Мерцание работает: альфа одной и той же звезды меняется во времени.
 * Запуск: node tests/starfield-test.mjs
 */

const noop = () => {};

// ---------- Заглушка window (matchMedia: prefers-reduced-motion = off) ----------
globalThis.window = {
  addEventListener: noop,
  matchMedia: () => ({ matches: false, addEventListener: noop }),
};

const { Renderer } = await import('../js/renderer.js');

// ---------- Рисующий контекст-прокси: пишет все arc/текст стилей ----------
const grad = { addColorStop: noop };
const drawn = []; // { kind:'arc', x, y, r } | { kind:'fillStyle', v }
const ctx = new Proxy({}, {
  get(_t, p) {
    if (p === 'drawn') return drawn;
    if (['globalAlpha', 'strokeStyle', 'fillStyle', 'lineWidth', 'lineCap'].includes(p)) return 1;
    if (p === 'createLinearGradient') return () => grad;
    return (...a) => {
      if (p === 'arc') drawn.push({ kind: 'arc', x: a[0], y: a[1], r: a[2] });
    };
  },
  set(_t, p, v) {
    if (p === 'fillStyle') drawn.push({ kind: 'fillStyle', v });
    return true;
  },
});

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`ok  - ${name}`); }
  else { fail++; console.log(`FAIL - ${name}${extra ? ' :: ' + extra : ''}`); }
}

function alphaOf(st, t) {
  const tw = 0.62 + 0.38 * Math.sin(t * st.speed + st.phase);
  let a = st.base * tw;
  if (st.fade) a *= 0.5 + 0.5 * Math.sin(t * (Math.PI * 2 / st.fadePeriod) + st.fadePhase);
  return a;
}
function analytic(sf, t, w, h) {
  return sf.stars.map((st) => ({
    px: (((st.nx * w + st.vx * t) % w) + w) % w,
    py: (((st.ny * h + st.vy * t) % h) + h) % h,
    a: alphaOf(st, t),
  }));
}

/** Кадр слоя при заданном времени: чистит лог, ставит _animT, рисует. */
function snapAt(T, w = 1280, h = 720) {
  drawn.length = 0;
  Renderer._animT = T;
  Renderer._shoot = null;
  Renderer._nextShootAt = 1e9; // падающие звёзды отключены
  Renderer._renderStarfield(ctx, w, h, 0.016);
  const arcs = drawn.filter((e) => e.kind === 'arc');
  return { arcs, sf: Renderer._starfield };
}

// ---------- 1. Идентичность: нарисованное = формуле ----------
{
  Renderer._starfield = null; Renderer._rmQuery = undefined;
  const { arcs, sf } = snapAt(0);
  const exp = analytic(sf, 0, 1280, 720).filter((e) => e.a >= 0.02);
  check('слой построен (96 звёзд)', sf && sf.stars.length === 96, `got ${sf && sf.stars.length}`);
  check('число нарисованных звёзд совпадает с видимым по альфе',
    arcs.length === exp.length, `drawn ${arcs.length} vs expected ${exp.length}`);
  let ok = true, worst = 0;
  for (let i = 0; i < Math.min(arcs.length, exp.length); i++) {
    const dx = Math.abs(arcs[i].x - exp[i].px), dy = Math.abs(arcs[i].y - exp[i].py);
    const ex = Math.min(dx, 1280 - dx), ey = Math.min(dy, 720 - dy);
    worst = Math.max(worst, ex, ey);
    if (ex > 0.6 || ey > 0.6) { ok = false; break; }
  }
  check('позиции звёзд совпадают с формулой дрейфа (T=0)', ok, `max err ${worst.toFixed(3)}px`);
}

// ---------- 2. Движение: смещение за 8 с в диапазоне своего слоя ----------
{
  // Слои из _buildStarfield: скорость v ∈ [1.5,3.5] | [4,7] | [8,13] px/s.
  // Границы слоя определяем по фактической скорости звезды.
  const { sf } = snapAt(0);
  const dt = 8;
  const p0 = analytic(sf, 0, 1280, 720);
  const p1 = analytic(sf, dt, 1280, 720);
  let moved = 0, maxD = 0, dMaxStar = 0;
  const layerOK = [[], [], []];
  const bounds = [[1.5, 3.5], [4, 7], [8, 13]];
  sf.stars.forEach((st, i) => {
    const d = Math.min(Math.hypot(p1[i].px - p0[i].px, p1[i].py - p0[i].py), 1280 - Math.hypot(p1[i].px - p0[i].px, p1[i].py - p0[i].py));
    if (d > 0.5) moved++;
    if (d > maxD) { maxD = d; dMaxStar = i; }
    const sp = Math.hypot(st.vx, st.vy);
    const li = sp < 3.75 ? 0 : sp < 7.5 ? 1 : 2;
    const layerD = sp * dt; // модуль смещения за 8 с (до заворота)
    layerOK[li].push(layerD >= bounds[li][0] * dt * 0.98 && layerD <= bounds[li][1] * dt * 1.02);
  });
  check('звёзды реально сместились за 8 с', moved === 96, `moved ${moved}/96`);
  check('ближний слой проходит ≥ 60px за 8 с', maxD >= 60, `max ${maxD.toFixed(1)}px`);
  check('скорости звёзд соответствуют своим слоям',
    layerOK.every((arr) => arr.every(Boolean)),
    `far ok ${layerOK[0].filter(Boolean).length}/${layerOK[0].length}`);
  // Живая проверка рисунка: между T=0 и T=8 позиции на канвасе другие
  const a0 = snapAt(0).arcs;
  const a8 = snapAt(8).arcs;
  let same = 0;
  for (let i = 0; i < Math.min(a0.length, a8.length); i++) {
    if (Math.abs(a0[i].x - a8[i].x) < 0.5 && Math.abs(a0[i].y - a8[i].y) < 0.5) same++;
  }
  check('нарисованные кадры T=0 и T=8 различаются (движение видно)', same < a0.length * 0.1, `${same} совпали из ${a0.length}`);
}

// ---------- 3. Падающая звезда пролетает экран ----------
{
  Renderer._animT = 0; Renderer._shoot = null; Renderer._nextShootAt = 0.5;
  let first = null, last = null;
  for (let t = 0.5; t <= 2.4; t += 0.016) {
    Renderer._animT = t;
    Renderer._renderStarfield(ctx, 1280, 720, 0.016);
    const s = Renderer._shoot;
    if (s) {
      const px = s.x + s.vx * s.life, py = s.y + s.vy * s.life;
      if (!first) first = { px, py };
      last = { px, py };
    }
  }
  check('падающая звезда заспавнилась и жила', !!(first && last));
  if (first && last) {
    const travel = Math.hypot(last.px - first.px, last.py - first.py);
    check('падающая звезда пролетела заметное расстояние (>150px)', travel > 150, `${travel.toFixed(0)}px`);
  }
}

// ---------- 4. Мерцание: альфа звезды меняется во времени ----------
{
  const { sf } = snapAt(0);
  const st = sf.stars.find((s) => !s.fade) || sf.stars[0];
  const alphas = [];
  for (let t = 0; t <= 20; t += 0.1) alphas.push(alphaOf(st, t));
  const amin = Math.min(...alphas), amax = Math.max(...alphas);
  check('мерцание: альфа звезды меняется минимум на 40% размаха',
    (amax - amin) / Math.max(amax, 1e-6) > 0.4, `range ${amin.toFixed(3)}..${amax.toFixed(3)}`);
  // И в самом рисунке: fillStyle одной звезды в разные моменты различается
  const a0 = snapAt(0);
  const star0 = a0.sf.stars[0];
  const styles0 = a0.arcs.map((_, i) => drawn.filter((e) => e.kind === 'fillStyle')[i]?.v);
  const a5 = snapAt(5);
  const styles5 = a5.arcs.map((_, i) => drawn.filter((e) => e.kind === 'fillStyle')[i]?.v);
  // находим звезду[0] в обоих кадрах по позиции и сравниваем её альфу
  const p0 = analytic(a0.sf, 0, 1280, 720)[0];
  const p5 = analytic(a5.sf, 5, 1280, 720)[0];
  const idx0 = a0.arcs.findIndex((e) => Math.abs(e.x - p0.px) < 0.6 && Math.abs(e.y - p0.py) < 0.6);
  const idx5 = a5.arcs.findIndex((e) => Math.abs(e.x - p5.px) < 0.6 && Math.abs(e.y - p5.py) < 0.6);
  const al = (s) => (s && (s.match(/rgba\(\d+, \d+, \d+, ([\d.]+)\)/)) ? +s.match(/rgba\(\d+, \d+, \d+, ([\d.]+)\)/)[1] : -1);
  check('мерцание видно в fillStyle (альфа звезды различается между кадрами)',
    idx0 >= 0 && idx5 >= 0 && al(styles0[idx0]) !== al(styles5[idx5]),
    `alpha(T0)=${al(styles0[idx0])} alpha(T5)=${al(styles5[idx5])}`);
}

// ---------- 5. Гейт reduced-motion ----------
{
  globalThis.window.matchMedia = () => ({ matches: true, addEventListener: noop });
  Renderer._rmQuery = undefined;
  const n = snapAt(3).arcs.length;
  check('prefers-reduced-motion: слой не рисуется', n === 0, `drawn ${n}`);
  globalThis.window.matchMedia = () => ({ matches: false, addEventListener: noop });
  Renderer._rmQuery = undefined;
}

console.log(fail === 0 ? `\nALL OK (${pass} checks)` : `\nFAILURES: ${fail}`);
process.exit(fail === 0 ? 0 : 1);
