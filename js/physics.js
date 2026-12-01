/**
 * physics.js — чистый детерминированный физический модуль (без DOM/Canvas).
 *
 * Модель:
 *  - фиксированный шаг 120 Гц с аккумулятором; внутри шага — подсаги так,
 *    чтобы смещение шара за подсаг не превышало r/2 (защита от туннелирования);
 *  - шар–шар: импульсное разрешение равных масс, restitution 0.95,
 *    позиционная коррекция перекрытия (шары не проходят друг сквозь друга);
 *  - шар–борт: отражение нормальной компоненты, restitution 0.85,
 *    лёгкое тангенциальное затухание; корректная обработка вершин (углов);
 *  - трение: экспоненциальное затухание v *= (1 - k·dt), при малой скорости
 *    затухание усиливается, ниже порога шар останавливается точно (v = 0);
 *  - луза: захват, если центр шара вошёл в радиус захвата (или шар движется
 *    медленно и его центр уже над лузой — висеть на краю он не может);
 *    полоса «губы»: однократное прогрессивное отклонение при входе — чем
 *    глубже промах, тем сильнее рикошет (лёгкое касание края почти не
 *    отклоняет шар, тогда как раньше любой промах получал одинаковый пинок);
 *  - сон: при полном покое симуляция засыпает и не тратит время.
 */

// IEEE-точно: заменяет Math.hypot (недетерминирован между движками — SpiderMonkey/V8
// могут давать разные результаты в последних битах). Кросс-движковый детерминизм
// сетевого реплея опирается на то, что в физике нет трансцендентных функций.
const hyp = (x, y) => Math.sqrt(x * x + y * y);

export const PHYSICS_DT = 1 / 120;   // фиксированный шаг симуляции, с
export const BALL_RADIUS = 14;
export const MAX_SPEED = 2200;       // px/s при 100% силы

const E_BALL = 0.95;      // упругость шар–шар
export const E_WALL = 0.85;      // упругость шар–борт
export const WALL_TANGENT = 0.985; // тангенциальное затухание при отскоке
const STOP_SPEED = 4;     // px/s — порог полной остановки
const LOW_SPEED_T = 150;  // ниже этой скорости трение усиливается
const LOW_BOOST = 3;
const SINK_TIME = 0.3;    // длительность анимации погружения в лузу
export const POCKET_CAPTURE = 0.75; // радиус захвата лузы = pocket.r * POCKET_CAPTURE
const LIP = 0.95;         // внешняя граница полосы губы
const LIP_EXIT = 1.06;
export const SLOW_DROP_R = 1.0;      // медленный шар падает, когда центр внутри круга лузы (d < r)
export const SLOW_DROP_SPEED = 140;  // порог «медленного» шара, px/s
const MAX_EVENTS = 64;

export function createWorld(levelData) {
  return {
    dt: PHYSICS_DT,
    friction: levelData.friction ?? 0.8,
    table: levelData.table,
    cueStart: { x: levelData.cue.x, y: levelData.cue.y },
    balls: [
      { x: levelData.cue.x, y: levelData.cue.y, vx: 0, vy: 0, r: BALL_RADIUS, m: 1, isCue: true, active: true, num: 0, sinking: null, _lip: false },
      ...levelData.balls.map((b, i) => ({
        x: b.x, y: b.y, vx: 0, vy: 0, r: BALL_RADIUS, m: 1, isCue: false, active: true, num: i + 1, sinking: null, _lip: false,
      })),
    ],
    events: [],
    acc: 0,
    sleeping: false,
    cueRespawnPending: false,
  };
}

function fire(world, type, x, y, strength = 0, extra = null) {
  // Событие 'pocket' не отбрасывается при переполнении буфера: по нему
  // правила определяют, в какую лузу упал шар (call-shot, pocketedIn).
  // При переполнении вместо нового 'pocket' вытесняется самый старый
  // шумовой кадр ('hit-ball'/'hit-wall'), чтобы лимит не рос.
  const important = type === 'pocket';
  if (world.events.length < MAX_EVENTS) {
    world.events.push(extra ? { type, x, y, strength, ...extra } : { type, x, y, strength });
    return;
  }
  if (!important) return;
  const idx = world.events.findIndex((e) => e.type !== 'pocket' && e.type !== 'strike');
  if (idx >= 0) world.events.splice(idx, 1);
  world.events.push(extra ? { type, x, y, strength, ...extra } : { type, x, y, strength });
}

/** Все ли шары в покое (нет движения и погружений). */
export function isSettled(world) {
  for (const b of world.balls) {
    if (!b.active) continue;
    if (b.sinking) return false;
    if (b.vx * b.vx + b.vy * b.vy > STOP_SPEED * STOP_SPEED) return false;
  }
  return true;
}

/** Осталось целевых шаров на столе. */
export function targetsRemaining(world) {
  return world.balls.filter((b) => !b.isCue && b.active).length;
}

/** Вернуть биток на старт (или ближайшую свободную точку к центру). */
export function respawnCue(world) {
  const cue = world.balls[0];
  const pts = world.table.points;
  let sx = world.cueStart.x, sy = world.cueStart.y;
  const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length;
  const cy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
  let guard = 300;
  while (guard-- > 0) {
    const blocked = world.balls.some((b) =>
      b !== cue && b.active && !b.sinking &&
      hyp(b.x - sx, b.y - sy) < b.r + cue.r + 2);
    if (!blocked) break;
    // шаг к центру стола
    const dx = cx - sx, dy = cy - sy, d = hyp(dx, dy) || 1;
    sx += (dx / d) * 12; sy += (dy / d) * 12;
  }
  cue.x = sx; cue.y = sy;
  cue.vx = 0; cue.vy = 0;
  cue.active = true; cue.sinking = null; cue._lip = false;
  world.sleeping = false;
}

// ------------------------- внутренняя механика -------------------------

function applyFriction(world, b, h) {
  const sp = hyp(b.vx, b.vy);
  if (sp === 0) return;
  const k = world.friction * (sp < LOW_SPEED_T ? LOW_BOOST : 1);
  const f = Math.max(0, 1 - k * h);
  b.vx *= f; b.vy *= f;
  const sp2 = hyp(b.vx, b.vy);
  if (sp2 < STOP_SPEED) { b.vx = 0; b.vy = 0; }
}

/**
 * CCD-разрешение шар–шар. Схема «движение → разрешение» даёт проникновение
 * до ~r/2 за подсаг: нормаль, посчитанная по уже проникшим позициям,
 * систематически искажена (биток «перескакивает» точку призрака — на дальнем
 * резаном ударе это ~1.6° ошибки и промах по лузе). Поэтому перед вычислением
 * нормали отматываем пару к моменту ПЕРВОГО касания:
 *   - момент входа в контакт решается квадратурой |Δ + Δv·t|² = R² по текущим
 *     позициям и скоростям (линейная экстраполяция назад);
 *   - вход мог произойти только при движении ТЕКУЩЕГО подшага: окно
 *     −h ≤ tHit ≤ 0 (h — длительность подсага). Если пара уже пересекалась
 *     раньше (tHit < −h), отмотки нет — работает прежняя позиционная коррекция;
 *   - каждый шар отматывается СВОЕЙ скоростью (не относительной);
 *   - после импульса пара доразыгрывает остаток подшага (−tHit) уже новыми
 *     скоростями — столкновение «съедает» только время до точки касания.
 * Только арифметика и sqrt — IEEE-детерминизм реплея сохранён.
 */
function resolveBallBall(world, h) {
  const balls = world.balls;
  for (let iter = 0; iter < 2; iter++) {
    for (let i = 0; i < balls.length; i++) {
      const a = balls[i];
      if (!a.active || a.sinking) continue;
      for (let j = i + 1; j < balls.length; j++) {
        const b = balls[j];
        if (!b.active || b.sinking) continue;
        let dx = b.x - a.x, dy = b.y - a.y;
        const rr = a.r + b.r;
        const d2 = dx * dx + dy * dy;
        if (d2 >= rr * rr) continue;
        // --- CCD: отмотка к моменту первого касания в пределах подшага ---
        let tRem = 0; // остаток подшага после столкновения (−tHit)
        const rvx0 = a.vx - b.vx, rvy0 = a.vy - b.vy;
        const rv2 = rvx0 * rvx0 + rvy0 * rvy0;
        if (rv2 > 1e-9) {
          const bd = dx * rvx0 + dy * rvy0;            // Δ·Δv
          const c0 = d2 - rr * rr;                     // |Δ|² − R²
          const disc = bd * bd - rv2 * c0;
          if (disc >= 0) {
            const tHit = (bd - Math.sqrt(disc)) / rv2; // вход в контакт (в прошлом)
            if (tHit <= 0 && tHit >= -h) {
              a.x += a.vx * tHit; a.y += a.vy * tHit;
              b.x += b.vx * tHit; b.y += b.vy * tHit;
              dx = b.x - a.x; dy = b.y - a.y;
              tRem = -tHit;
            }
          }
        }
        let d = Math.sqrt(dx * dx + dy * dy), nx, ny;
        if (d < 1e-6) { // совпадение центров — раздвигаем произвольно
          nx = 1; ny = 0; d = rr;
        } else { nx = dx / d; ny = dy / d; }
        const overlap = Math.max(0, rr - d);
        // Аддитивная инструментировка для правил 8-Ball: первый контакт битка.
        // Только если мир создал world.trace (в Free Practice его нет);
        // на расчёт столкновения не влияет.
        if (world.trace && world.trace.firstContact === null
            && (a.isCue || b.isCue) && a.isCue !== b.isCue) {
          world.trace.firstContact = a.isCue ? b.num : a.num;
        }
        // позиционная коррекция: равные массы — пополам
        a.x -= nx * overlap / 2; a.y -= ny * overlap / 2;
        b.x += nx * overlap / 2; b.y += ny * overlap / 2;
        // импульс: относительная нормальная скорость (a → b)
        const rvn = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny;
        if (rvn > 0) {
          const J = (1 + E_BALL) * rvn / (1 / a.m + 1 / b.m);
          a.vx -= J * nx / a.m; a.vy -= J * ny / a.m;
          b.vx += J * nx / b.m; b.vy += J * ny / b.m;
          if (rvn > 25) fire(world, 'hit-ball', (a.x + b.x) / 2, (a.y + b.y) / 2, rvn);
          if (tRem > 0) {
            // остаток подшага с новыми скоростями: шар после соударения
            // проходит ровно столько, сколько прошло от точки касания
            a.x += a.vx * tRem; a.y += a.vy * tRem;
            b.x += b.vx * tRem; b.y += b.vy * tRem;
          }
        }
      }
    }
  }
}

function resolveWalls(world) {
  // Реальная геометрия бортов: полигон cushions с разрывами-устьями и губами.
  // Для устаревших столов (сплошной прямоугольник без cushions) сохранён
  // вырез рта лузы (inMouth) — иначе пологие удары вдоль борта не входят.
  const legacy = !world.table.cushions;
  const segs = world.table.cushions ?? world.table.points;
  for (let pass = 0; pass < 2; pass++) { // 2 прохода — корректные углы/вершины
    for (const b of world.balls) {
      if (!b.active || b.sinking) continue;
      for (let i = 0; i < segs.length; i++) {
        const a = segs[i], c = segs[(i + 1) % segs.length];
        const ex = c.x - a.x, ey = c.y - a.y;
        const len2 = ex * ex + ey * ey || 1e-9;
        let t = ((b.x - a.x) * ex + (b.y - a.y) * ey) / len2;
        t = Math.max(0, Math.min(1, t));
        const px = a.x + ex * t, py = a.y + ey * t; // ближайшая точка борта
        let dx = b.x - px, dy = b.y - py;
        const d = hyp(dx, dy);
        if (d >= b.r || d === 0) continue;
        // Рот лузы (только устаревший формат без cushions): контакт внутри
        // круга лузы и шар движётся к её центру — борт в этом месте «вырезан».
        // Столы с cushions имеют настоящие разрывы бортов и губы.
        let inMouth = false;
        if (legacy) {
          for (const p of world.table.pockets) {
            if (hyp(px - p.x, py - p.y) < p.r &&
                (p.x - b.x) * b.vx + (p.y - b.y) * b.vy > 0) { inMouth = true; break; }
          }
        }
        if (inMouth) continue;
        const nx = dx / d, ny = dy / d;
        // выталкивание из борта
        b.x += nx * (b.r - d); b.y += ny * (b.r - d);
        const vn = b.vx * nx + b.vy * ny;
        if (vn < 0) {
          // Аддитивно: касание борта конкретным шаром после первого контакта
          // (для правил 8-Ball; работает только при наличии world.trace).
          if (world.trace && world.trace.firstContact !== null) {
            if (b.isCue) world.trace.cueRails++;
            else world.trace.objectRailBalls.add(b.num);
          }
          b.vx -= (1 + E_WALL) * vn * nx;
          b.vy -= (1 + E_WALL) * vn * ny;
          // тангенциальное затухание
          const tx = -ny, ty = nx;
          const vt = b.vx * tx + b.vy * ty;
          b.vx += tx * vt * (WALL_TANGENT - 1);
          b.vy += ty * vt * (WALL_TANGENT - 1);
          if (-vn > 60) fire(world, 'hit-wall', px, py, -vn);
        }
      }
    }
  }
}

function resolvePockets(world, h) {
  for (const b of world.balls) {
    if (!b.active || b.sinking) continue;
    for (const p of world.table.pockets) {
      const dx = p.x - b.x, dy = p.y - b.y;
      const d = hyp(dx, dy);
      const sp = hyp(b.vx, b.vy);
      if (d < p.r * POCKET_CAPTURE ||
          (sp <= SLOW_DROP_SPEED && d < p.r * SLOW_DROP_R)) {
        // захват: шар засасывается в лузу. Дополнение: медленный шар, чей центр
        // оказался над лузой (d < 0.9r), падает — висеть на краю он не может.
        // Быстрые проходящие мимо шары (sp > SLOW_DROP_SPEED) это не затрагивает.
        b.sinking = { t: 0, px: p.x, py: p.y };
        b.vx = 0; b.vy = 0;
        fire(world, 'pocket', p.x, p.y, 0, { num: b.num }); // num — аддитивно
        break;
      }
      if (d < p.r * LIP) {
        // полоса губы: однократное отклонение при входе
        if (!b._lip) {
          b._lip = true;
          if (sp > 1) {
            // если траектория ведёт в захват — шар падает сам, не отклоняем
            // (порог = радиус захвата: отклоняем только истинные промахи,
            // иначе захваты на 0.9–1.0 радиуса отбивались бы губой)
            const miss = Math.abs(dx * b.vy - dy * b.vx) / sp;
            if (miss > p.r * POCKET_CAPTURE) {
              // Прогрессивная губа: сила отклонения растёт с глубиной промаха.
              // У границы захвата шар лишь задевает губу (почти не отклоняется),
              // у внешнего края полосы — явный рикошет (прежнее поведение).
              // Раньше постоянный пинок 0.25sp превращал пограничные траектории
              // (промах 19.5–24px, типично после задевания борта) в резкий отскок.
              const band = p.r * (LIP - POCKET_CAPTURE);
              const k = Math.min(1, (miss - p.r * POCKET_CAPTURE) / band);
              const ax = -dx / d, ay = -dy / d; // от лузы
              b.vx = b.vx * (1 - 0.2 * k) + ax * 0.25 * k * sp;
              b.vy = b.vy * (1 - 0.2 * k) + ay * 0.25 * k * sp;
              fire(world, 'hit-lip', b.x, b.y, sp * 0.3 * (0.5 + 0.5 * k)); // тише при лёгком касании
            }
          }
        }
      } else if (d > p.r * LIP_EXIT) {
        b._lip = false;
      }
    }
  }
}

function microStep(world, h) {
  for (const b of world.balls) {
    if (!b.active || b.sinking) continue;
    b.x += b.vx * h;
    b.y += b.vy * h;
  }
  resolveBallBall(world, h);
  resolveWalls(world);
  resolvePockets(world, h);
  for (const b of world.balls) {
    if (!b.active || b.sinking) continue;
    applyFriction(world, b, h);
  }
}

function step(world, DT) {
  // анимация погружения в лузы
  for (const b of world.balls) {
    if (!b.sinking) continue;
    b.sinking.t += DT / SINK_TIME;
    if (b.sinking.t >= 1) {
      b.active = false; b.sinking = null; b._lip = false;
      if (b.isCue) world.cueRespawnPending = true;
    } else {
      const k = Math.min(1, DT * 12);
      b.x += (b.sinking.px - b.x) * k;
      b.y += (b.sinking.py - b.y) * k;
    }
  }

  let maxV = 0;
  for (const b of world.balls) {
    if (!b.active || b.sinking) continue;
    const sp = hyp(b.vx, b.vy);
    if (sp > maxV) maxV = sp;
  }
  // подсаги: смещение за подсаг ≤ r/2 → туннелирование невозможно
  const n = Math.min(6, Math.max(1, Math.ceil((maxV * DT) / (BALL_RADIUS * 0.5))));
  const h = DT / n;
  for (let s = 0; s < n; s++) microStep(world, h);
}

/**
 * Продвинуть симуляцию на один кадр. Возвращает true, если всё в покое.
 */
export function updateWorld(world, frameDt) {
  if (world.sleeping) return true;
  world.acc += Math.min(frameDt, 0.05);
  while (world.acc >= PHYSICS_DT) {
    step(world, PHYSICS_DT);
    world.acc -= PHYSICS_DT;
  }
  if (isSettled(world)) {
    for (const b of world.balls) { b.vx = 0; b.vy = 0; }
    world.sleeping = true;
    return true;
  }
  return false;
}
