/**
 * bot/banks.js — генерация банковских ударов (одно отражение прицельного
 * шара от борта) для уровней medium/hard.
 *
 * Метод зеркального отражения: луза зеркалится относительно линии реального
 * сегмента борта; прицельный шар, посланный «в зеркальную лузу», после
 * отражения летит в настоящую лузу. Учитываются три физические детали:
 *
 *  1. Реальные сегменты бортов: контур cushions с разрывами-устьями; длинные
 *     рёбра — борта, короткие (губы, дно карманов) отсеиваются порогом
 *     длины. Точка отражения обязана лежать внутри сегмента с отступом от
 *     концов.
 *  2. Эффективная линия отражения центра шара: центр прицельного шара
 *     отражается не от линии борта, а от линии, смещённой на R в сторону
 *     шара (зеркалим лузу относительно смещённой линии).
 *  3. Асимметрия отскока в физике (physics.resolveWalls): нормальная
 *     составляющая умножается на E_WALL (0.85), касательная — на
 *     WALL_TANGENT (0.985). Чистое зеркало ведёт мимо, поэтому требуемое
 *     НАПРАВЛЕНИЕ ВХОДА вычисляется обратным преобразованием:
 *       d_in ∝ −(wn/E_WALL)·n + (wt/WALL_TANGENT)·t,
 *     где w — желаемое направление выхода (на лузу), n/t — нормаль/касательная
 *     борта. Две итерации (точка отражения уточняется) сходятся с точностью
 *     порядка пикселя.
 *
 * Все участки траектории проверяются на чужие шары: биток→ghost,
 * шар→точка отражения, точка отражения→луза. Финальный арбитр — пробная
 * симуляция в bot.js: кандидат принимается, только если симуляция реально
 * забивает объявленный шар в объявленную лузу без скрэтча.
 *
 * Модуль самодостаточен (без импортов из bot.js — нет цикла зависимостей).
 */

import { BALL_RADIUS, E_WALL, WALL_TANGENT } from '../physics.js';

const R = BALL_RADIUS;
const MIN_RAIL_LEN = 60;        // только настоящие борта (не губы и дно кармана)
const EDGE_MARGIN = 2 * R + 4;  // отступ точки отражения от концов сегмента борта
const MIN_CUT = 0.45;           // банку нужна более прямая резка, чем прямому удару
const RAIL_PENALTY = 0.35;      // штраф за одно отражение — прямые всегда приоритетнее

/** Пересечение луча (x,y)+(dx,dy) с окружностью (cx,cy,r): дистанция или null. */
function rayCircle(ox, oy, dx, dy, cx, cy, r) {
  const mx = cx - ox, my = cy - oy;
  const proj = mx * dx + my * dy;
  if (proj < 0) return null;
  const d2 = mx * mx + my * my - proj * proj;
  if (d2 > r * r) return null;
  const t = proj - Math.sqrt(r * r - d2);
  return t >= 0 ? t : null;
}

/** Путь от (x,y) вдоль (dx,dy) до дистанции dist свободен от чужих шаров? */
function pathClear(world, x, y, dx, dy, dist, ignore) {
  for (const b of world.balls) {
    if (!b.active || b.sinking || ignore.has(b)) continue;
    const t = rayCircle(x, y, dx, dy, b.x, b.y, 2 * R);
    if (t != null && t < dist) return false;
  }
  return true;
}

/** Пересечение луча (ox,oy)+(dx,dy) с отрезком ab: {s, u, x, y} или null
 *  (s — вдоль луча, u — вдоль отрезка 0..1). */
function raySegment(ox, oy, dx, dy, a, b) {
  const ex = b.x - a.x, ey = b.y - a.y;
  const den = dx * ey - dy * ex;
  if (Math.abs(den) < 1e-9) return null;
  const s = ((a.x - ox) * ey - (a.y - oy) * ex) / den;
  const u = ((a.x - ox) * dy - (a.y - oy) * dx) / den;
  if (s < 0 || u < 0 || u > 1) return null;
  return { s, u, x: ox + dx * s, y: oy + dy * s };
}

/**
 * Требуемое направление входа прицельного шара в борт, чтобы после отскока
 * (с асимметрией E_WALL/WALL_TANGENT) из точки X шар ушёл точно в pocket.
 * Итеративно: X зависит от направления входа, поэтому уточняется дважды.
 * Возвращает { dir, X } (dir — единичное направление входа, X — точка
 * отражения центра шара) или null.
 */
function compensatedBounce(ball, pocket, aOff, bOff, nIn, tHat) {
  let dir = null, X = null;
  // старт: чистое зеркало — направление на зеркальный образ лузы
  const mx = 2 * (aOff.x + (bOff.x - aOff.x) * projT(pocket, aOff, bOff)) - pocket.x;
  const my = 2 * (aOff.y + (bOff.y - aOff.y) * projT(pocket, aOff, bOff)) - pocket.y;
  let aim = { x: mx - ball.x, y: my - ball.y };

  for (let iter = 0; iter < 3; iter++) {
    const L = Math.hypot(aim.x, aim.y) || 1;
    const hit = raySegment(ball.x, ball.y, aim.x / L, aim.y / L, aOff, bOff);
    if (!hit) return null;
    X = { x: hit.x, y: hit.y };
    const wx = pocket.x - X.x, wy = pocket.y - X.y;
    const wl = Math.hypot(wx, wy) || 1;
    const wn = (wx / wl) * nIn.x + (wy / wl) * nIn.y; // выход: компонента по нормали (от борта)
    const wt = (wx / wl) * tHat.x + (wy / wl) * tHat.y;
    if (wn <= 0.05) return null; // выход не «от борта» — отражения нет
    // обратное преобразование отскока → требуемое направление входа
    let dix = -(wn / E_WALL) * nIn.x + (wt / WALL_TANGENT) * tHat.x;
    let diy = -(wn / E_WALL) * nIn.y + (wt / WALL_TANGENT) * tHat.y;
    const dl = Math.hypot(dix, diy) || 1;
    dir = { x: dix / dl, y: diy / dl };
    aim = { x: dir.x * 1000, y: dir.y * 1000 }; // следующая итерация — уточнение X
  }
  return { dir, X };
}

/** Параметр проекции точки p на прямую ab (0..1 не гарантируется). */
function projT(p, a, b) {
  const ex = b.x - a.x, ey = b.y - a.y;
  const len2 = ex * ex + ey * ey || 1e-9;
  return ((p.x - a.x) * ex + (p.y - a.y) * ey) / len2;
}

/**
 * Сгенерировать банковских кандидатов (одно отражение) по всем парам
 * (легальный шар, луза, реальный сегмент борта).
 * Формат кандидата совпадает с evaluateCandidate из bot.js плюс rails: 1.
 */
export function generateBankCandidates(world, legalSet) {
  const cue = world.balls[0];
  const out = [];

  // Длинные рёбра контура cushions — настоящие борта; короткие (губы, дно
  // карманов) отсеиваются порогом длины.
  const rails = [];
  const pts = world.table.cushions ?? world.table.points;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len >= MIN_RAIL_LEN) rails.push({ a, b, len });
  }

  for (const ball of world.balls) {
    if (ball.isCue || !ball.active || ball.sinking || !legalSet.has(ball.num)) continue;
    for (let pi = 0; pi < world.table.pockets.length; pi++) {
      const pocket = world.table.pockets[pi];

      for (const { a, b, len } of rails) {
        // Нормаль борта в сторону шара и эффективная линия отражения центра
        // (смещённая на R от линии борта).
        let nx = b.y - a.y, ny = -(b.x - a.x);
        const nl = Math.hypot(nx, ny) || 1;
        nx /= nl; ny /= nl;
        if (nx * (ball.x - a.x) + ny * (ball.y - a.y) < 0) { nx = -nx; ny = -ny; }
        const aOff = { x: a.x + nx * R, y: a.y + ny * R };
        const bOff = { x: b.x + nx * R, y: b.y + ny * R };
        const tHat = { x: -ny, y: nx };

        const bounce = compensatedBounce(ball, pocket, aOff, bOff, { x: nx, y: ny }, tHat);
        if (!bounce) continue;
        const { dir, X } = bounce;

        // Точка отражения — внутри реального сегмента с отступом от концов
        // (у концов — устья и губы луз: попадание туда недостоверно).
        const along = projT(X, a, b) * len;
        if (along < EDGE_MARGIN || along > len - EDGE_MARGIN) continue;

        // Ghost-точка битка и угол резки (банку нужна прямая резка).
        const g = { x: ball.x - dir.x * 2 * R, y: ball.y - dir.y * 2 * R };
        const adx = g.x - cue.x, ady = g.y - cue.y;
        const aimDist = Math.hypot(adx, ady);
        if (aimDist < R) continue;
        const cut = (adx / aimDist) * dir.x + (ady / aimDist) * dir.y;
        if (cut < MIN_CUT) continue;

        // Все участки траектории свободны от чужих шаров. На участках
        // прицельного шара биток игнорируется: в момент контакта он у ghost,
        // с противоположной стороны от направления отлёта шара. Участок
        // битка проверяется до самой ghost-точки (обрез последних Rpx
        // пропускал реальные контакты у самого шара).
        if (!pathClear(world, cue.x, cue.y, adx / aimDist, ady / aimDist, aimDist,
          new Set([cue, ball]))) continue;
        const ignoreObj = new Set([ball, cue]);
        const distToRail = Math.hypot(X.x - ball.x, X.y - ball.y);
        if (!pathClear(world, ball.x, ball.y, dir.x, dir.y, distToRail, ignoreObj)) continue;
        const rdx = pocket.x - X.x, rdy = pocket.y - X.y;
        const rLen = Math.hypot(rdx, rdy) || 1;
        if (!pathClear(world, X.x, X.y, rdx / rLen, rdy / rLen, rLen, ignoreObj)) continue;

        // Дистанция с учётом потери энергии нормальной составляющей на борту.
        const alongRail = distToRail;
        const afterRail = rLen / E_WALL;
        const bankDist = alongRail + afterRail;
        const score = cut * 2 - aimDist / 1200 - bankDist / 1200 - RAIL_PENALTY;
        const need = (aimDist + bankDist * (1 / Math.max(cut, 0.3))) / 900;
        const power = Math.max(0.3, Math.min(0.95, need));

        out.push({
          score,
          angle: Math.atan2(ady, adx),
          power,
          ball: ball.num,
          pocketIndex: pi,
          rails: 1,
        });
      }
    }
  }
  return out;
}
