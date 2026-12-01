/**
 * aim.js — геометрическое предсказание траектории для прицеливания.
 * Чистые функции без побочных эффектов; физическая модель (physics.js)
 * не изменяется — используется только её константа радиуса захвата лузы.
 *
 * Правила (ТЗ, задача 1):
 *  - основной луч заканчивается на первом препятствии: борт, шар или зона
 *    захвата лузы (учитываются радиусы шаров);
 *  - от борта показывается ровно одно отражение; второй сегмент заканчивается
 *    на следующем препятствии, без второго отражения и новых лучей;
 *  - при встрече с шаром — один короткий дополнительный луч вдоль нормали
 *    столкновения (линия центров, физика равных масс), без отражений;
 *  - при касательном ударе (слабая передача импульса) луч не показывается.
 */

import { POCKET_CAPTURE, E_WALL, WALL_TANGENT } from './physics.js';

const hyp = (x, y) => Math.sqrt(x * x + y * y); // IEEE-точно (см. physics.js)
export const OBJECT_RAY_LEN = 100; // длина луча прицельного шара (≈3.5 диаметра)
export const MIN_TRANSFER = 0.2;   // минимальный cos угла резки для показа луча

/** Пересечение луча с окружностью; t — расстояние до ближней точки. */
function rayCircle(ox, oy, dx, dy, cx, cy, R) {
  const mx = cx - ox, my = cy - oy;
  const proj = mx * dx + my * dy;
  if (proj < 0) return null;
  const d2 = mx * mx + my * my - proj * proj;
  if (d2 > R * R) return null;
  const t = proj - Math.sqrt(R * R - d2);
  return t >= 0 ? t : null;
}

/** Пересечение луча с контуром стола (ближайший борт). */
export function rayWall(ox, oy, dx, dy, points) {
  let best = null;
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    const ex = b.x - a.x, ey = b.y - a.y;
    const den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-9) continue;
    const t = ((a.x - ox) * ey - (a.y - oy) * ex) / den;
    const u = ((a.x - ox) * dy - (a.y - oy) * dx) / den;
    if (t > 0 && u >= 0 && u <= 1 && (!best || t < best.t)) {
      const n = hyp(ex, ey);
      best = { t, nx: ey / n, ny: -ex / n };
    }
  }
  if (best && best.nx * dx + best.ny * dy > 0) { best.nx = -best.nx; best.ny = -best.ny; }
  return best;
}

/** Первое препятствие на луче: {kind:'wall'|'ball'|'pocket', t, ...}. */
export function firstHit(world, ox, oy, dx, dy, selfBall) {
  let best = null;
  // та же геометрия бортов, что у физики: cushions с устьями (или легаси)
  const w = rayWall(ox, oy, dx, dy, world.table.cushions ?? world.table.points);
  if (w) best = { kind: 'wall', t: w.t, nx: w.nx, ny: w.ny };
  for (const p of world.table.pockets) {
    const t = rayCircle(ox, oy, dx, dy, p.x, p.y, p.r * POCKET_CAPTURE);
    if (t != null && (!best || t < best.t)) best = { kind: 'pocket', t, pocket: p };
  }
  for (const b of world.balls) {
    if (b === selfBall || !b.active || b.sinking) continue;
    const t = rayCircle(ox, oy, dx, dy, b.x, b.y, selfBall.r + b.r);
    if (t != null && (!best || t < best.t)) best = { kind: 'ball', t, ball: b };
  }
  return best;
}

/**
 * Траектория прицеливания из битка вдоль dir.
 * Возвращает { kind, end, ghost, reflect, objectRay }:
 *  - end — конец основного луча;
 *  - ghost — центр призрачного шара (борт/шар) или null;
 *  - reflect — { dir, end } единственного отражения от борта или null;
 *  - objectRay — { from, dir, end } короткий луч прицельного шара или null.
 */
export function computeAimPath(cue, dir, world) {
  const len = hyp(dir.x, dir.y) || 1;
  const dx = dir.x / len, dy = dir.y / len;

  const hit = firstHit(world, cue.x, cue.y, dx, dy, cue);
  // откат вдоль луча до центра шара в момент касания борта: r / |dir·n̂|
  // (перпендикулярный удар: r; косой — больше; чистое «t − r» топит ghost в борте)
  const pullWall = (nx, ny) => cue.r / Math.max(Math.abs(dx * nx + dy * ny), 1e-6);
  const t = hit ? Math.max(hit.t - (hit.kind === 'wall' ? pullWall(hit.nx, hit.ny) : 0), 8) : 1200;
  const end = { x: cue.x + dx * t, y: cue.y + dy * t };

  if (!hit) return { kind: 'none', end, ghost: null, reflect: null, objectRay: null };

  if (hit.kind === 'pocket') {
    // линия заканчивается в зоне захвата лузы
    return { kind: 'pocket', end, ghost: null, reflect: null, objectRay: null };
  }

  const ghost = end; // центр призрачного шара (точка касания центров)

  if (hit.kind === 'ball') {
    // прицельный шар после столкновения движется вдоль линии центров
    let nx = hit.ball.x - ghost.x, ny = hit.ball.y - ghost.y;
    const nl = hyp(nx, ny) || 1;
    nx /= nl; ny /= nl;
    const transfer = dx * nx + dy * ny; // cos угла резки
    const objectRay = transfer > MIN_TRANSFER ? {
      from: { x: hit.ball.x, y: hit.ball.y },
      dir: { x: nx, y: ny },
      end: { x: hit.ball.x + nx * OBJECT_RAY_LEN, y: hit.ball.y + ny * OBJECT_RAY_LEN },
    } : null;
    // конец основного луча — точно на поверхности прицельного шара
    const contact = { x: ghost.x + dx * hit.ball.r, y: ghost.y + dy * hit.ball.r };
    return { kind: 'ball', end: contact, ghost, reflect: null, objectRay };
  }

  // борт: ровно одно отражение; второй сегмент — до следующего препятствия.
  // Исход соответствует физике (resolveWalls): нормальная составляющая
  // умножается на E_WALL, тангенциальная — на WALL_TANGENT, поэтому
  // предсказанный угол совпадает с реальным отскоком (не чистое зеркало).
  const dot = dx * hit.nx + dy * hit.ny;
  const tx = -hit.ny, ty = hit.nx;
  const vt = dx * tx + dy * ty;
  let rx = -E_WALL * dot * hit.nx + WALL_TANGENT * vt * tx;
  let ry = -E_WALL * dot * hit.ny + WALL_TANGENT * vt * ty;
  const rl = hyp(rx, ry) || 1;
  rx /= rl; ry /= rl;
  const hit2 = firstHit(world, ghost.x, ghost.y, rx, ry, cue);
  let rEnd;
  if (!hit2) {
    rEnd = { x: ghost.x + rx * 600, y: ghost.y + ry * 600 };
  } else {
    const pull2 = hit2.kind === 'wall' ? pullWall(hit2.nx, hit2.ny) : 0;
    const t2 = Math.max(hit2.t - pull2, 8);
    rEnd = { x: ghost.x + rx * t2, y: ghost.y + ry * t2 };
  }
  return { kind: 'wall', end, ghost, reflect: { dir: { x: rx, y: ry }, end: rEnd }, objectRay: null };
}
