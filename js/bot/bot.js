/**
 * bot/bot.js — логика компьютера для режима Vs Computer.
 *
 * Собственный эвристический алгоритм — без внешних AI-движков, нейросетей
 * и сторонних сервисов. Модуль отделён от правил и физического движка:
 * он только ВЫБИРАЕТ удар по текущему миру и состоянию правил; выполнение
 * удара — задача режима (executeShot). Физика используется только для
 * ПРОБНОЙ СИМУЛЯЦИИ кандидатов на клоне мира (детерминированно, без
 * побочных эффектов на реальный стол).
 *
 * Алгоритм:
 *  1. Легальные прицельные шары — из движка правил (legalObjectBalls).
 *  2. Для каждой пары (шар, луза): позиция призрачного шара (ghost),
 *     проверка проходимости пути биток→ghost и шар→луза, угол резки.
 *  2a. Medium/Hard дополнительно: банковские удары (одно отражение
 *     прицельного шара от борта, js/bot/banks.js) — тем же форматом
 *     кандидата, со штрафом за борт; easy банки не рассматривает.
 *  3. Геометрическая оценка кандидатов; лучшие — проверяются пробной
 *     симуляцией на клоне мира (компенсирует дискретность физики при
 *     столкновениях): удар принят, только если симуляция реально забивает
 *     объявленный шар в объявленную лузу без скрэтча и с легальным
 *     первым контактом.
 *  4. Call shot: боту всегда объявляется {ball, pocketIndex} (движок
 *     правил сам трактует очевидные удары корректно).
 *  5. Нет забиваемых кандидатов — «отход» (chooseSafetyShot): лёгкий удар
 *     по ближайшему легальному шару (контакт есть — фола «промах» нет),
 *     проверенный симуляцией на отсутствие скрэтча; у hard валидные
 *     варианты ранжируются по оценке позиции СОПЕРНИКА.
 *  6. Ball in hand — позиция, с которой лучший геометрический кандидат
 *     максимально прост (поиск по сетке в разрешённой зоне).
 *
 * Уровни сложности (задаются ПАРАМЕТРАМИ, физика не искажается):
 *   easy   — мало кандидатов, грубая сетка размещения, случайные ошибки
 *            прицела и силы, нередко берётся не лучший кандидат;
 *   medium — базовый уровень (бывшее поведение по умолчанию);
 *   hard   — больше кандидатов и вариантов силы, точная сетка размещения,
 *            оценка ПОЗИЦИИ битка после удара (качество следующего удара)
 *            и ТАКТИКА: из одинаково надёжных забиваний предпочитаются те,
 *            что затрудняют сопернику следующий удар (надёжность первична).
 * Ошибки реализованы через управляемый ГПСЧ (rng, по умолчанию
 * Math.random) — детерминируется в тестах инъекцией.
 *
 * Публичный API:
 *   DIFFICULTIES                       — пресеты уровней
 *   chooseShot(world, match, opts?)    → { angle, power, call } | null
 *   chooseSafetyShot(world, match, opts?) → { angle, power, call: null } | null
 *   simulateShot(world, angle, power)  → итог симуляции (валидатор)
 *   estimateReliability(world, ...)    → 0..1 (устойчивость удара)
 *   opponentShotQuality(world, match)  → лёгкость удара соперника (0..~2)
 *   chooseCuePlacement(world, match, canPlaceCue, opts?) → { x, y } | null
 *   choosePendingAction(match)         → 'respot' | 'rerack' | 'accept' | group
 */

import { MAX_SPEED, BALL_RADIUS, updateWorld } from '../physics.js';
import { legalObjectBalls, GROUPS } from '../eightball/rules.js';
import { generateBankCandidates } from './banks.js';

const R = BALL_RADIUS;

/**
 * Пресеты сложности. Новые уровни добавляются здесь же — параметры:
 *  topCandidates   — сколько лучших кандидатов проверять симуляцией;
 *  powerVariants   — варианты силы на кандидата;
 *  angleNoise / angleNoiseChance — случайная ошибка угла (рад) и её шанс;
 *  powerNoise / powerNoiseChance — случайная ошибка силы (доля) и её шанс;
 *  suboptimalChance— шанс взять случайного кандидата из лучших;
 *  placementStep   — шаг сетки размещения битка при ball in hand (px);
 *  positionAware   — учитывать качество позиции битка после удара;
 *  bankShots       — искать банковские удары (одно отражение от борта);
 *  reliabilitySims / reliabilityAngle / reliabilityPower — оценка надёжности:
 *     серия коротких симуляций с отклонениями угла/силы; доля легальных
 *     забитий участвует в ранжировании (0 — оценка отключена, easy).
 */
export const DIFFICULTIES = {
  easy: {
    topCandidates: 2, powerVariants: 1,
    angleNoise: 0.055, angleNoiseChance: 0.6,
    powerNoise: 0.22, powerNoiseChance: 0.5,
    suboptimalChance: 0.35, placementStep: 90, positionAware: false,
    bankShots: false,
    reliabilitySims: 0, reliabilityAngle: 0, reliabilityPower: 0,
  },
  medium: {
    topCandidates: 5, powerVariants: 3,
    angleNoise: 0.012, angleNoiseChance: 0.25,
    powerNoise: 0.08, powerNoiseChance: 0.2,
    suboptimalChance: 0.08, placementStep: 40, positionAware: false,
    bankShots: true,
    reliabilitySims: 4, reliabilityAngle: 0.008, reliabilityPower: 0.06,
  },
  hard: {
    topCandidates: 10, powerVariants: 4,
    angleNoise: 0, angleNoiseChance: 0,
    powerNoise: 0, powerNoiseChance: 0,
    suboptimalChance: 0, placementStep: 24, positionAware: true,
    bankShots: true,
    reliabilitySims: 6, reliabilityAngle: 0.006, reliabilityPower: 0.05,
  },
};

const normalizeOpts = (opts = {}) => {
  const d = DIFFICULTIES[opts.difficulty] ? opts.difficulty : 'medium';
  return { ...DIFFICULTIES[d], rng: opts.rng ?? Math.random };
};

// ────────────────────────── вспомогательная геометрия ──────────────────────────

/** Пересечение луча (x,y)+(dx,dy) с окружностью (cx,cy,r):
 *  расстояние до ближней точки или null. */
function rayCircle(ox, oy, dx, dy, cx, cy, r) {
  const mx = cx - ox, my = cy - oy;
  const proj = mx * dx + my * dy;
  if (proj < 0) return null;
  const d2 = mx * mx + my * my - proj * proj;
  if (d2 > r * r) return null;
  const t = proj - Math.sqrt(r * r - d2);
  return t >= 0 ? t : null;
}

/** Позиция призрачного шара: биток должен прийти центром сюда, чтобы
 *  послать ball в направлении pocket. */
function ghostPoint(ball, pocket) {
  const dx = pocket.x - ball.x, dy = pocket.y - ball.y;
  const d = Math.hypot(dx, dy) || 1;
  return { x: ball.x - (dx / d) * 2 * R, y: ball.y - (dy / d) * 2 * R, nx: dx / d, ny: dy / d };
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

// ────────────────────────── пробная симуляция ──────────────────────────

/** Клон мира для симуляции (таблица общая — физика её не изменяет). */
function cloneWorld(world) {
  return {
    ...world,
    balls: world.balls.map((b) => ({
      ...b,
      sinking: b.sinking ? { ...b.sinking } : null,
    })),
    events: [],
    trace: null,
  };
}

/**
 * Прокатить удар на клоне мира. Возвращает:
 * { firstContact, pocketedIn: {num → pocketIndex}, cuePocketed, settled }
 */
export function simulateShot(world, angle, power, maxFrames = 600) {
  const w = cloneWorld(world);
  const cue = w.balls[0];
  cue.vx = Math.cos(angle) * MAX_SPEED * power;
  cue.vy = Math.sin(angle) * MAX_SPEED * power;
  w.sleeping = false;
  // тот же аддитивный трассировщик, что и в матчевом ударе: физика сама
  // запишет первый контакт битка
  w.trace = { firstContact: null, cueRails: 0, objectRailBalls: new Set() };

  const pocketedIn = {};
  for (let i = 0; i < maxFrames; i++) {
    const settled = updateWorld(w, 1 / 60);
    for (const ev of w.events) {
      if (ev.type === 'pocket' && ev.num != null && pocketedIn[ev.num] === undefined) {
        const idx = w.table.pockets.findIndex((p) => p.x === ev.x && p.y === ev.y);
        if (idx >= 0) pocketedIn[ev.num] = idx;
      }
    }
    w.events.length = 0;
    if (settled) break;
  }
  return {
    firstContact: w.trace.firstContact,
    pocketedIn,
    cuePocketed: !w.balls[0].active,
    settled: true,
    rails: { cue: w.trace.cueRails, object: w.trace.objectRailBalls.size },
    world: w, // итоговая позиция — для оценки позиции (уровень hard)
  };
}

// ────────────────────────── выбор удара ──────────────────────────

/**
 * Геометрическая оценка кандидата (шар → луза). Возвращает
 * { score, angle, power, ball, pocketIndex } или null.
 */
function evaluateCandidate(world, ball, pocket) {
  const cue = world.balls[0];
  const g = ghostPoint(ball, pocket);

  const adx = g.x - cue.x, ady = g.y - cue.y;
  const aimDist = Math.hypot(adx, ady);
  if (aimDist < R) return null;
  const ax = adx / aimDist, ay = ady / aimDist;

  // угол резки: 1 — прямой, 0 — 90°, <0 — невозможно
  const cut = ax * g.nx + ay * g.ny;
  if (cut < 0.25) return null;

  // пути не должны быть перекрыты. Участок битка проверяется до САМОЙ
  // ghost-точки: контакт с чужим шаром физически возможен вплоть до неё
  // (центры сходятся на 2R), обрез последних Rpx был слепым пятном.
  if (!pathClear(world, cue.x, cue.y, ax, ay, aimDist, new Set([cue, ball]))) return null;
  const pdx = pocket.x - ball.x, pdy = pocket.y - ball.y;
  const pDist = Math.hypot(pdx, pdy) || 1;
  if (!pathClear(world, ball.x, ball.y, pdx / pDist, pdy / pDist, pDist, new Set([ball]))) return null;

  const score = cut * 2 - aimDist / 1200 - pDist / 1200;
  const need = (aimDist + pDist * (1 / Math.max(cut, 0.3))) / 900;
  const power = Math.max(0.28, Math.min(0.95, need));

  return {
    score, angle: Math.atan2(ady, adx), power,
    ball: ball.num, pocketIndex: world.table.pockets.indexOf(pocket),
  };
}

/** Качество позиции битка после удара: счёт лучшего кандидата из итоговой
 *  позиции (0..~2). Используется уровнем hard при выборе удара. */
function bestCandidateScore(resultWorld, legalSet) {
  let best = null;
  const cue = resultWorld.balls[0];
  for (const b of resultWorld.balls) {
    if (b.isCue || !b.active || b.sinking || !legalSet.has(b.num)) continue;
    for (const pocket of resultWorld.table.pockets) {
      const c = evaluateCandidate(resultWorld, b, pocket);
      if (c && (best === null || c.score > best)) best = c.score;
    }
  }
  return best;
}

function nextShotQuality(resultWorld, legalSet) {
  const cue = resultWorld.balls[0];
  if (!cue.active) return -1; // скрэтч — позиция худшая
  return bestCandidateScore(resultWorld, legalSet) ?? 0;
}

/** Легальные прицельные шары СОПЕРНИКА в итоговой позиции (приближение:
 *  группы и «на восьмой» читаются из состояния правил, остаток группы —
 *  из активных шаров итогового мира). */
function opponentLegalBalls(resultWorld, match) {
  const opp = 1 - match.currentPlayer;
  const actives = resultWorld.balls
    .filter((b) => !b.isCue && b.active && !b.sinking)
    .map((b) => b.num);
  const g = match.groups?.[opp] ?? null;
  if (match.phase === 'open' || !g) {
    return actives.filter((n) => n !== 8); // открытый стол: 8-ю первым нельзя
  }
  const rest = actives.filter((n) => (g === GROUPS.SOLIDS ? n >= 1 && n <= 7 : n >= 9 && n <= 15));
  return rest.length ? rest : actives.filter((n) => n === 8);
}

/**
 * Тактическая оценка: насколько ЛЁГКИЙ удар останется сопернику в итоговой
 * позиции (лучший геометрический кандидат соперника, 0..~2; ниже — лучше
 * для нас). Соперник без прямых кандидатов (снукер) → −1; скрэтч бьющего
 * (мяч в руках у соперника) → 2. Переиспользует геометрию evaluateCandidate.
 */
export function opponentShotQuality(resultWorld, match) {
  const cue = resultWorld.balls[0];
  if (!cue.active) return 2; // скрэтч → ball in hand у соперника
  const legal = opponentLegalBalls(resultWorld, match);
  if (!legal.length) return 2;
  return bestCandidateScore(resultWorld, new Set(legal)) ?? -1; // снукер
}

// ────────────────────────── оценка надёжности ──────────────────────────

// Детерминированная сетка отклонений [kAngle, kPower]: устойчивость удара
// проверяется симметрично по углу и по силе. Без ГПСЧ — оценка чистая
// функция позиции (детерминизм при любом rng, см. D3).
const RELIABILITY_PATTERNS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1]];
const RELIABILITY_FRAMES = 480; // «короткая» симуляция (8 с игрового времени)
const RELIABILITY_POOL = 3;     // сколько лучших успехов проверять на надёжность

/**
 * Оценка надёжности удара: доля симуляций с малыми отклонениями угла/силы,
 * в которых заявленный шар упал в заявленную лузу, без скрэтча и с легальным
 * первым контактом. 0..1; при отключённой оценке (reliabilitySims = 0) — 1.
 * Детерминирована: отклонения берутся из фиксированной сетки, rng не тратится.
 */
export function estimateReliability(world, angle, power, ballNum, pocketIndex, opts = {}) {
  const cfg = normalizeOpts(opts);
  const n = Math.min(cfg.reliabilitySims, RELIABILITY_PATTERNS.length);
  if (n <= 0) return 1;
  let ok = 0;
  for (let i = 0; i < n; i++) {
    const [ka, kp] = RELIABILITY_PATTERNS[i];
    const a = angle + ka * cfg.reliabilityAngle;
    const p = Math.max(0.15, Math.min(0.98, power * (1 + kp * cfg.reliabilityPower)));
    const sim = simulateShot(world, a, p, RELIABILITY_FRAMES);
    if (sim.pocketedIn[ballNum] === pocketIndex
        && !sim.cuePocketed && sim.firstContact === ballNum) ok++;
  }
  return ok / n;
}

/**
 * Выбор удара компьютером. opts: { difficulty = 'medium', rng = Math.random }.
 * Возвращает { angle, power, call, rails, reliability } или null. Кандидаты
 * проверяются пробной симуляцией: удар принимается, только если симуляция
 * забивает объявленный шар в объявленную лузу, без скрэтча, с легальным
 * первым контактом. Несколько лучших принятых ударов дополнительно
 * ранжируются по НАДЁЖНОСТИ (устойчивость к отклонениям прицела/силы):
 * надёжные удары получают преимущество перед рискованными.
 */
export function chooseShot(world, match, opts = {}) {
  if (!world || !match || match.over || match.pending) return null;
  const cfg = normalizeOpts(opts);
  const cue = world.balls[0];
  if (!cue.active) return null;

  const legal = legalObjectBalls(match);
  if (!legal.length) return null;
  const legalSet = new Set(legal);

  // ── разбой: сильный прямой удар по пирамиде; WPA требует забитый шар
  //    или ≥4 объектных шаров в бортах — проверяем симуляцией ──
  if (match.phase === 'break') {
    const apex = world.balls.find((b) => b.active && !b.isCue && legalSet.has(b.num));
    if (apex) {
      const base = Math.atan2(apex.y - cue.y, apex.x - cue.x);
      for (const off of [0, 0.05, -0.05, 0.1, -0.1]) {
        for (const pw of [1, 0.9, 0.8]) {
          const sim = simulateShot(world, base + off, pw);
          const legalBreak = Object.keys(sim.pocketedIn).length > 0
            || sim.rails.object >= 4;
          if (legalBreak && !sim.cuePocketed) {
            return { angle: base + off, power: pw, call: null };
          }
        }
      }
    }
    // проверенный сильный разбой не найден — уходим в общий поиск
  }

  // геометрические кандидаты, лучшие — первыми
  const candidates = [];
  for (const b of world.balls) {
    if (b.isCue || !b.active || b.sinking || !legalSet.has(b.num)) continue;
    for (const pocket of world.table.pockets) {
      const c = evaluateCandidate(world, b, pocket);
      if (c) candidates.push(c);
    }
  }
  // банковские удары (одно отражение от борта) — medium/hard; штраф за борт
  // в счёте кандидата (banks.js) гарантирует приоритет прямых ударов
  if (cfg.bankShots) {
    candidates.push(...generateBankCandidates(world, legalSet));
  }
  candidates.sort((a, b) => b.score - a.score);

  // контролируемая «неоптимальность»: шанс взять не лучшего из лучших
  const top = candidates.slice(0, cfg.topCandidates);
  let pool = top;
  if (cfg.suboptimalChance > 0 && top.length > 1 && cfg.rng() < cfg.suboptimalChance) {
    pool = [top[Math.floor(cfg.rng() * top.length)]];
  }

  // пробная симуляция кандидатов (варианты силы; у hard — учёт позиции);
  // при включённой оценке надёжности собирается несколько лучших успехов
  const poolCap = cfg.reliabilitySims > 0 ? RELIABILITY_POOL : 1;
  const successes = [];
  let order = 0;
  for (const c of pool) {
    const powers = [c.power];
    if (cfg.powerVariants >= 3) {
      powers.push(Math.min(0.95, c.power * 0.78), Math.min(0.95, c.power * 1.15));
    }
    if (cfg.powerVariants >= 4) powers.push(Math.min(0.95, c.power * 0.9));
    for (const pw of powers) {
      const sim = simulateShot(world, c.angle, pw);
      const targetIn = sim.pocketedIn[c.ball] === c.pocketIndex;
      const legalFirst = sim.firstContact === c.ball;
      if (targetIn && legalFirst && !sim.cuePocketed) {
        successes.push({
          angle: c.angle, power: pw,
          call: { ball: c.ball, pocketIndex: c.pocketIndex },
          rails: c.rails ?? 0, // 0 — прямой, 1 — банковский (одно отражение)
          order: order++,
          quality: cfg.positionAware ? nextShotQuality(sim.world, legalSet) : 0,
          // итоговый мир — для тактической оценки соперника (hard)
          simWorld: cfg.positionAware ? sim.world : null,
        });
        if (!cfg.positionAware) break; // остальным уровням хватает одной силы
      }
    }
    if (successes.length >= poolCap && !cfg.positionAware) break;
  }

  if (successes.length) {
    // Ранжирование принятых ударов: надёжность (доля забитий при отклонениях)
    // первична; при равной надёжности — качество позиции (hard) или
    // геометрический порядок кандидатов. Оценка надёжности выполняется для
    // шортлиста: первые по счёту плюс (у hard) лучшие по позиции — чтобы
    // фильтр по качеству не отрезал надёжные кандидаты до оценки.
    // Шортлист: первые РАЗЛИЧНЫЕ кандидаты по счёту плюс (у hard) лучшие
    // по позиции — фильтр по качеству не должен отрезать надёжные кандидаты,
    // а варианты силы одного кандидата не должны занимать весь шортлист.
    const keyOf = (s) => `${s.call.ball}:${s.call.pocketIndex}:${s.rails}`;
    const pickDistinct = (arr, n) => {
      const seen = new Set(), out = [];
      for (const s of arr) {
        const k = keyOf(s);
        if (seen.has(k)) continue;
        seen.add(k); out.push(s);
        if (out.length >= n) break;
      }
      return out;
    };
    const byOrder = [...successes].sort((a, b) => a.order - b.order);
    const shortSet = new Set(pickDistinct(byOrder, RELIABILITY_POOL));
    if (cfg.positionAware) {
      const byQuality = [...successes].sort((a, b) => b.quality - a.quality);
      for (const s of pickDistinct(byQuality, RELIABILITY_POOL)) shortSet.add(s);
    }
    const shortlist = [...shortSet];
    for (const s of shortlist) {
      s.reliability = cfg.reliabilitySims > 0
        ? estimateReliability(world, s.angle, s.power, s.call.ball, s.call.pocketIndex, opts)
        : 1;
    }
    // Тактический итог (hard): качество своей позиции минус лёгкость удара
    // соперника (ниже оценка соперника — труднее ему следующий удар).
    // НАДЁЖНОСТЬ остаётся первичным критерием: тактика сравнивает только
    // одинаково надёжные удары, каждое из которых реально забивает шар, —
    // очевидно надёжное забитие тактикой не жертвуется.
    const tactical = (s) => (s.simWorld
      ? s.quality - opponentShotQuality(s.simWorld, match)
      : s.quality);
    const best = shortlist.reduce((a, b) => {
      if (b.reliability !== a.reliability) return b.reliability > a.reliability ? b : a;
      const ta = tactical(a);
      const tb = tactical(b);
      if (tb !== ta) return tb > ta ? b : a;
      return b.order < a.order ? b : a;
    });
    // Шум прицела/силы (easy/medium) применяется ДО исполнения, и проверяется
    // симуляцией ИМЕННО тот угол/сила, которые будут сыграны: шумный вариант
    // принимается только при легальном первом контакте (объявленный шар) и
    // без скрэтча; иначе — откат к проверенному чистому удару. Промах по
    // лузе при шуме остаётся возможен: уровни по-прежнему ошибаются при
    // забитии, но не бьют через посторонние шары. Hard (noise = 0) проходит
    // ветку без изменений.
    const noisy = applyNoise(best.angle, best.power, cfg);
    if (noisy.angle !== best.angle || noisy.power !== best.power) {
      const noisySim = simulateShot(world, noisy.angle, noisy.power);
      if (noisySim.firstContact === best.call.ball && !noisySim.cuePocketed) {
        return {
          angle: noisy.angle, power: noisy.power, call: best.call,
          rails: best.rails, reliability: best.reliability ?? 1,
        };
      }
    }
    return {
      angle: best.angle, power: best.power, call: best.call,
      rails: best.rails, reliability: best.reliability ?? 1,
    };
  }

  // ── отход: по ближайшим легальным шарам, с такой силой и небольшими
  //    вариациями угла, чтобы контакт был легальным, без скрэтча и
  //    желательно с доводом до борта (иначе — фол «нет борта») ──
  const safety = chooseSafetyShot(world, match, opts);
  return safety;
}

/**
 * Защитный удар («отход») при отсутствии забиваемых кандидатов. По трём
 * ближайшим легальным шарам перебираются небольшие отклонения прицела и
 * варианты силы; принимается первый вариант с легальным контактом, без
 * скрэтча и с доводом до борта (pocketed тоже считается доводом).
 *
 * Уровень hard (positionAware) дополнительно применяет оценку позиции
 * соперника: из валидных вариантов (лимит — 2 на шар, 6 всего, чтобы не
 * раздувать число симуляций) выбирается тот, после которого СОПЕРНИКУ
 * остаётся самый трудный удар (минимум opponentShotQuality итогового мира).
 * Easy/medium ведут себя как раньше — берут первый валидный вариант.
 *
 * Возвращает { angle, power, call: null } или null.
 */
export function chooseSafetyShot(world, match, opts = {}) {
  const cfg = normalizeOpts(opts);
  const cue = world.balls[0];
  if (!cue.active) return null;
  const legalSet = new Set(legalObjectBalls(match));
  if (!legalSet.size) return null;
  const byDist = [];
  for (const b of world.balls) {
    if (b.isCue || !b.active || b.sinking || !legalSet.has(b.num)) continue;
    byDist.push({ b, d: Math.hypot(b.x - cue.x, b.y - cue.y) });
  }
  byDist.sort((a, b) => a.d - b.d);
  const tactical = cfg.positionAware;
  const collected = [];
  const perBallCap = tactical ? 2 : Infinity;
  const totalCap = tactical ? 6 : Infinity;
  outer: for (const { b } of byDist.slice(0, 3)) {
    let forBall = 0;
    const base = Math.atan2(b.y - cue.y, b.x - cue.x);
    for (const off of [0, 0.12, -0.12, 0.24, -0.24]) {
      for (const pw of [0.5, 0.7, 0.35, 0.85]) {
        const sim = simulateShot(world, base + off, pw);
        const droveRail = sim.rails.cue + sim.rails.object > 0
          || Object.keys(sim.pocketedIn).length > 0;
        if (droveRail && !sim.cuePocketed && sim.firstContact === b.num) {
          if (!tactical) return { angle: base + off, power: pw, call: null };
          collected.push({ angle: base + off, power: pw, simWorld: sim.world });
          if (++forBall >= perBallCap || collected.length >= totalCap) continue outer;
        }
      }
    }
  }
  if (collected.length) {
    // у hard: предпочитаем отход, максимально затрудняющий сопернику
    // следующий удар (оценка позиции соперника по итоговому миру)
    let best = collected[0];
    let bestQ = opponentShotQuality(best.simWorld, match);
    for (const s of collected.slice(1)) {
      const q = opponentShotQuality(s.simWorld, match);
      if (q < bestQ) { best = s; bestQ = q; }
    }
    return { angle: best.angle, power: best.power, call: null };
  }
  // крайний случай: ни одного удара с доводом до борта — берём проверенно
  // БЕЗ скрэтча (фол «нет борта» лучше скрэтча и лучше бесконечного цикла)
  for (const { b } of byDist.slice(0, 3)) {
    const base = Math.atan2(b.y - cue.y, b.x - cue.x);
    for (const pw of [0.3, 0.4, 0.5, 0.25]) {
      const sim = simulateShot(world, base, pw);
      if (!sim.cuePocketed && sim.firstContact === b.num) {
        return { angle: base, power: pw, call: null };
      }
    }
  }
  return byDist.length
    ? { angle: Math.atan2(byDist[0].b.y - cue.y, byDist[0].b.x - cue.x), power: 0.25, call: null }
    : null;
}

/** Контролируемые ошибки прицела/силы (easy/medium): смещение по шансам
 *  пресета. Физика не меняется — ошибается только ВЫБОР параметров удара.
 *  Зашумлённый вариант проверяется симуляцией в chooseShot ДО исполнения:
 *  нелегальный первый контакт или скрэтч откатывают удар к чистому. */
function applyNoise(angle, power, cfg) {
  let a = angle;
  let p = power;
  if (cfg.angleNoise > 0 && cfg.rng() < cfg.angleNoiseChance) {
    a += (cfg.rng() * 2 - 1) * cfg.angleNoise;
  }
  if (cfg.powerNoise > 0 && cfg.rng() < cfg.powerNoiseChance) {
    p = Math.max(0.15, Math.min(0.98, p * (1 + (cfg.rng() * 2 - 1) * cfg.powerNoise)));
  }
  return { angle: a, power: p };
}

/**
 * Позиция битка при ball in hand у компьютера: сетка в разрешённой зоне,
 * из каждой — лучшая геометрическая оценка удара; берём позицию
 * с максимальным счётом. opts: { difficulty = 'medium' } — шаг сетки.
 */
export function chooseCuePlacement(world, match, canPlaceCue, opts = {}) {
  const cfg = normalizeOpts(opts);
  const step = cfg.placementStep;
  const p = world.table.points;
  const X1 = p[0].x, Y1 = p[0].y, X2 = p[2].x, Y2 = p[2].y;
  const kitchen = match.ballInHand === 'kitchen';
  const xMin = X1 + R + 2;
  const xMax = kitchen ? Math.min(X2 - R - 2, matchHeadString(world)) : X2 - R - 2;
  const yMin = Y1 + R + 2, yMax = Y2 - R - 2;
  const cue = world.balls[0];
  const orig = { x: cue.x, y: cue.y };

  const legal = new Set(legalObjectBalls(match));
  // позиции у самых луз склонны к скрэтчу — не рассматриваем их
  const nearPocket = (x, y) => world.table.pockets.some(
    (p) => Math.hypot(p.x - x, p.y - y) < (p.r ?? 24) + 2.5 * R,
  );
  let best = null;
  for (let x = xMin; x <= xMax; x += step) {
    for (let y = yMin; y <= yMax; y += step) {
      if (!canPlaceCue(match, x, y, world.balls.filter((b) => !b.isCue && b.active && !b.sinking)).ok) continue;
      if (nearPocket(x, y)) continue;
      cue.x = x; cue.y = y;
      for (const b of world.balls) {
        if (b.isCue || !b.active || b.sinking || !legal.has(b.num)) continue;
        for (const pocket of world.table.pockets) {
          const c = evaluateCandidate(world, b, pocket);
          if (c && (!best || c.score > best.score)) best = c;
        }
      }
    }
  }
  if (best) return { x: cue.x, y: cue.y }; // cue уже передвинут на лучшую
  cue.x = orig.x; cue.y = orig.y;          // кандидатов нет — вернуть как было
  return null;
}

function matchHeadString(world) {
  const p = world.table.points;
  return p[0].x + (p[2].x - p[0].x) / 4;
}

/**
 * Решение в pending-ситуации от имени компьютера.
 *   break-eight → 'respot' (проще и безопаснее для бота);
 *   break-foul  → 'accept' (играть с позиции);
 *   group-choice→ группа с большим остатком своих шаров на столе —
 *                  больше возможностей продолжить серию.
 */
export function choosePendingAction(match) {
  const p = match?.pending;
  if (!p) return null;
  if (p.type === 'break-eight') return 'respot';
  if (p.type === 'break-foul') return 'accept';
  if (p.type === 'group-choice') {
    return match.remaining.solids.length >= match.remaining.stripes.length
      ? GROUPS.SOLIDS : GROUPS.STRIPES;
  }
  return null;
}
