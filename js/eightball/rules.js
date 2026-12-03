/**
 * eightball/rules.js — чистый движок правил American 8-Ball (WPA).
 * Без DOM, Canvas, рендерера и физики: потребляет явный отчёт об одном
 * ЗАВЕРШЁННОМ ударе и возвращает новое состояние партии.
 *
 * Версия 2: правила моделируют ДВУХ игроков (для Vs Computer и онлайн-
 * режима). Одноигроковой адаптации больше нет — движок единый для
 * компьютера, человека и будущего авторитетного сервера.
 *
 * ─── Контракт отчёта об ударе (ShotReport) ─────────────────────────────
 * {
 *   firstContact:      номер шара, которого биток коснулся первым, или null;
 *   pocketed:          [номера забитых шаров в порядке падения] (без битка);
 *   pocketedIn:        { номер → индекс лузы } — куда упал каждый шар
 *                      (нужно для call-shot; может отсутствовать);
 *   cuePocketed:       биток упал в лузу (scratch);
 *   cueOffTable:       биток вылетел за стол;
 *   objectOffTable:    [номера объектных шаров, вылетевших за стол];
 *   railsAfterContact: { cue: n, object: n } — касания бортов ПОСЛЕ первого
 *                      контакта битком (cue) и объектными шарами (object);
 *   called:            { ball, pocketIndex } | null
 * }
 *
 * «called: null» означает очевидный/необъявленный удар (правило WPA об
 * obvious shots): очевидность по геометрии прицеливания определяет игровой
 * слой, не движок правил. Если called указан, засчитан шар, упавший именно
 * в объявленную лузу (нужен pocketedIn).
 *
 * ─── Состояние партии (MatchState) ──────────────────────────────────────
 * {
 *   playerCount:   2 (зарезервировано: движок един для всех режимов);
 *   currentPlayer: 0 | 1 — кто бьёт;
 *   breaker:       0 | 1 — кто разбивал;
 *   phase:         'break' | 'open' | 'play' | 'over';
 *   groups:        [null|'solids'|'stripes', null|... ] — группа игрока;
 *   remaining:     { solids: [1..7], stripes: [9..15] } — шары на столе;
 *   ballInHand:    'kitchen' | 'anywhere' | null — у ТЕКУЩЕГО игрока;
 *   pending:       { type, ... } — ожидание решения текущего игрока;
 *   over:          { winner, reason } | null;
 *   eightSpotted:  bool, eightSpottedAt — 8-я выставлена после разбоя;
 *   shotCount, foulCount — счётчики.
 * }
 *
 * Смена хода: фол или отсутствие забития своего шара передаёт удар
 * сопернику (ballInHand у соперника). Забитие своего — удар продолжается.
 * Забитие чужого шара при легальном ударе НЕ фол — шары остаются забитыми
 * (WPA), ход переходит, если свой шар не забит.
 */

import { EIGHTBALL_TABLE, HEAD_STRING_X, FOOT_SPOT, isSolids, isStripes } from './table.js';
import { POCKET_CAPTURE } from '../physics.js';

export const GROUPS = { SOLIDS: 'solids', STRIPES: 'stripes' };

const hyp = (x, y) => Math.sqrt(x * x + y * y); // IEEE-точно (см. physics.js)
const R = 14; // радиус шара (согласован с physics.BALL_RADIUS)
const X1 = EIGHTBALL_TABLE.points[0].x;
const Y1 = EIGHTBALL_TABLE.points[0].y;
const X2 = EIGHTBALL_TABLE.points[2].x;
const Y2 = EIGHTBALL_TABLE.points[2].y;
const MIN_STEP = 1; // шаг поиска позиции для выставления 8-й

/** Новая партия (разбой): биток игрока 0 за линией дома (ball in hand). */
export function createMatch() {
  return {
    playerCount: 2,
    currentPlayer: 0,
    breaker: 0,
    phase: 'break',            // break | open | play | over
    groups: [null, null],      // 'solids' | 'stripes' | null (стол открыт)
    remaining: { solids: [1, 2, 3, 4, 5, 6, 7], stripes: [9, 10, 11, 12, 13, 14, 15] },
    ballInHand: 'kitchen',     // 'kitchen' | 'anywhere' | null
    pending: null,             // { type, ... } — ждёт решения текущего игрока
    over: null,                // { winner, reason } | null
    eightSpotted: false,
    eightSpottedAt: null,
    shotCount: 0,
    foulCount: 0,
  };
}

const clone = (s) => structuredClone(s);

/** Группа соперника (взаимодополняющая). */
const otherGroup = (g) => (g === GROUPS.SOLIDS ? GROUPS.STRIPES : GROUPS.SOLIDS);

/** Группа игрока (или null — стол открыт / группа не назначена). */
export function groupOf(state, playerIdx = state.currentPlayer) {
  return state.groups[playerIdx] ?? null;
}

/** Есть ли на столе хоть один не-восьмой объектный шар. */
const anyObjectBallsLeft = (state) =>
  state.remaining.solids.length + state.remaining.stripes.length > 0;

/** Шары, по которым ТЕКУЩЕМУ игроку легально бить первым контактом. */
export function legalObjectBalls(state, playerIdx = state.currentPlayer) {
  if (state.over || state.pending) return [];
  if (state.phase === 'break' || state.phase === 'open') {
    // Вырожденный случай: открытый стол, но не-восьмёрки закончились
    // (например, забиты при фоле) — группы назначить некому; бьющий
    // считается «на восьмой», иначе партия не может завершиться.
    if (state.phase === 'open' && !anyObjectBallsLeft(state)) return [8];
    return [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15]; // открытый стол: 8-ю первым — нельзя
  }
  const g = groupOf(state, playerIdx);
  if (!g) {
    // Защитный случай (state, созданный до взаимного назначения групп):
    // в 'play' без группы, когда не-восьмёрки закончились, игрок «на восьмой».
    return anyObjectBallsLeft(state)
      ? [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15]
      : [8];
  }
  const rest = state.remaining[g];
  return rest.length === 0 ? [8] : [...rest];
}

/** Момент удара по восьмёрке для игрока (по умолчанию — текущего). */
export function isOnEight(state, playerIdx = state.currentPlayer) {
  const g = groupOf(state, playerIdx);
  if (state.phase === 'open') {
    // вырожденный случай: открытый стол без не-восьмёрок (см. legalObjectBalls)
    return !anyObjectBallsLeft(state);
  }
  if (state.phase === 'play' && g === null) {
    // защитный случай: группы не назначены, но не-восьмёрки закончились
    return !anyObjectBallsLeft(state);
  }
  return state.phase === 'play' && g !== null && state.remaining[g].length === 0;
}

/**
 * Истечение лимита времени на удар: игрок теряет ход, очередь переходит
 * сопернику (без фола — ball in hand не назначается; если у пропустившего
 * ход был «шар в руке», он переходит сопернику вместе с ходом).
 * Вызывается ТОЛЬКО авторитетной стороной (сервер в online, локальная
 * игра иначе) ровно один раз на истёкший лимит — см. таймеры game.js /
 * server/session.js: они снимают дедлайн до повторного вызова.
 */
export function applyTurnTimeout(state) {
  if (state.over) return { ok: false, reason: 'матч завершён' };
  if (state.pending) return { ok: false, reason: 'матч ждёт решения игрока' };
  const s = clone(state);
  s.currentPlayer = 1 - s.currentPlayer;
  return { ok: true, state: s };
}

// ────────────────────────── проверка удара ──────────────────────────

/**
 * Разбор законности удара по ПРЕДЫДУЩЕМУ состоянию (первый контакт
 * оценивается против шаров, легальных на момент удара). Возвращает
 * причину фола или null.
 *
 * WPA: после контакта должен упасть шар ИЛИ любой шар (включая биток)
 * коснуться борта; на разбое — забит шар ИЛИ ≥4 объектных шаров
 * коснулись бортов; при открытом столе 8-ю нельзя касаться первой.
 */
function checkFoul(state, shot, isBreak) {
  if (shot.cueOffTable) return 'cue-off-table';
  if (shot.cuePocketed) return 'scratch';
  if (shot.objectOffTable && shot.objectOffTable.length > 0) return 'ball-off-table';
  if (shot.firstContact === null) return 'no-contact';

  if (!legalObjectBalls(state).includes(shot.firstContact)) return 'wrong-first-contact';

  if (isBreak) {
    return (shot.pocketed.length > 0 || shot.railsAfterContact.object >= 4)
      ? null : 'illegal-break';
  }
  const drove = shot.pocketed.length > 0
    || shot.railsAfterContact.cue > 0 || shot.railsAfterContact.object > 0;
  return drove ? null : 'no-rail-after-contact';
}

/**
 * Шары, «засчитанные» ударом: called-шар, упавший в объявленную лузу;
 * при called=null (очевидный удар) — всё забитое.
 */
function scoredBalls(shot) {
  if (!shot.called) return [...shot.pocketed];
  const { ball, pocketIndex } = shot.called;
  if (!shot.pocketed.includes(ball)) return [];
  // без pocketedIn луза не проверяется (данные не предоставлены)
  if (shot.pocketedIn && shot.pocketedIn[ball] !== pocketIndex) return [];
  return [ball];
}

// ────────────────────────── выставление 8-й ──────────────────────────

/**
 * Позиция для выставления восьмёрки (WPA): на задней точке; если место
 * занято — по длинной линии в сторону заднего борта, максимально близко
 * к точке, без касания шаров.
 */
export function spotEight(balls) {
  const occupied = (x, y) => balls.some((b) => hyp(b.x - x, b.y - y) < 2 * R - 1e-6);
  if (!occupied(FOOT_SPOT.x, FOOT_SPOT.y)) return { ...FOOT_SPOT };
  const maxX = X2 - 12 - R;
  for (let x = FOOT_SPOT.x + MIN_STEP; x <= maxX; x += MIN_STEP) {
    if (!occupied(x, FOOT_SPOT.y)) return { x, y: FOOT_SPOT.y };
  }
  for (let x = FOOT_SPOT.x - MIN_STEP; x > X1; x -= MIN_STEP) {
    if (!occupied(x, FOOT_SPOT.y)) return { x, y: FOOT_SPOT.y };
  }
  return { ...FOOT_SPOT }; // крайний случай — решит интеграция
}

// ────────────────────────── ball in hand ──────────────────────────

/**
 * Можно ли поставить биток в точку (x, y): в пределах стола, в разрешённой
 * зоне (после фола разбоя — за линией дома), без пересечения с шарами и
 * ВНЕ зоны захвата луз — биток, поставленный в зоне захвата, падает в лузу
 * сразу после подтверждения (мгновенный скретч).
 */
export function canPlaceCue(state, x, y, balls) {
  if (!state.ballInHand) return { ok: false, reason: 'ball-in-hand не активен' };
  if (state.pending || state.over) return { ok: false, reason: 'партия ждёт решения/завершена' };
  if (x < X1 + R || x > X2 - R || y < Y1 + R || y > Y2 - R) {
    return { ok: false, reason: 'вне стола' };
  }
  if (state.ballInHand === 'kitchen' && x > HEAD_STRING_X) {
    return { ok: false, reason: 'только за линией дома' };
  }
  for (const p of EIGHTBALL_TABLE.pockets) {
    if (hyp(p.x - x, p.y - y) < p.r * POCKET_CAPTURE) {
      return { ok: false, reason: 'в зоне лузы' };
    }
  }
  for (const b of balls) {
    if (hyp(b.x - x, b.y - y) < 2 * R - 1e-6) {
      return { ok: false, reason: 'пересечение с шаром' };
    }
  }
  return { ok: true, reason: null };
}

/** Поставить биток (снимает ball in hand). Позицию проверяет canPlaceCue. */
export function placeCue(state, x, y, balls) {
  const v = canPlaceCue(state, x, y, balls);
  if (!v.ok) return { state: clone(state), ok: false, reason: v.reason };
  const s = clone(state);
  s.ballInHand = null;
  return { state: s, ok: true, reason: null };
}

// ────────────────────────── применение удара ──────────────────────────

/**
 * Применить отчёт о завершённом ударе ТЕКУЩЕГО игрока. Чистая функция:
 * входное состояние не изменяется. Возвращает { state, result }, где result:
 * { ignored, foul, foulReason, legalPot, continues, pocketed,
 *   win, loss, winner }.
 *
 * win/loss — с точки зрения игрока, выполнявшего удар (старый state.currentPlayer).
 */
export function applyShot(state, shot) {
  if (state.pending) throw new Error('Партия ждёт решения игрока (pending)');
  if (state.over) return { state: clone(state), result: { ignored: true } };

  const me = state.currentPlayer;
  const opp = 1 - me;
  const isBreak = state.phase === 'break';
  const s = clone(state);
  // выполненный удар расходует привилегию ball in hand; фол ниже поставит её сопернику
  s.ballInHand = null;
  s.shotCount++;
  s.eightSpotted = false;
  s.eightSpottedAt = null;

  // законность — по состоянию ДО удара
  const foul = checkFoul(state, shot, isBreak);

  // шары уходят со стола при забитии И при вылете за борт (WPA: упавшие
  // остаются, вылетевшие не выставляются обратно); даже при фоле
  const gone = [...shot.pocketed, ...(shot.objectOffTable ?? [])];
  for (const n of gone) {
    const g = isSolids(n) ? 'solids' : 'stripes';
    s.remaining[g] = s.remaining[g].filter((m) => m !== n);
  }

  const result = {
    ignored: false, foul: false, foulReason: null, legalPot: false,
    continues: false, pocketed: [...shot.pocketed], win: false, loss: false,
    winner: null, shooter: me,
  };

  const eightPocketed = shot.pocketed.includes(8);
  const eightOff = (shot.objectOffTable ?? []).includes(8);

  // ── 8-я на разбое (забита ИЛИ вылетела) — НЕ поражение (WPA 4.9):
  //    выбор «переигровка / выставить на точку» за БЬЮЩИМ; при скрэтче
  //    на разбое — за входящим (соперником) ──
  if ((eightPocketed || eightOff) && isBreak) {
    const scratch = shot.cuePocketed || shot.cueOffTable;
    s.pending = { type: 'break-eight', scratch };
    s.currentPlayer = scratch ? opp : me;
    return { state: s, result };
  }

  // ── 8-я вылетела не на разбое — поражение бьющего ──
  if (eightOff) {
    s.over = { winner: opp, reason: 'eight-off-table' };
    s.phase = 'over';
    result.loss = true;
    result.winner = opp;
    return { state: s, result };
  }

  if (foul) {
    s.foulCount++;
    result.foul = true;
    result.foulReason = foul;
  }

  // ── 8-я не на разбое ──
  if (eightPocketed) {
    const wasOnEight = isOnEight(state, me);
    let lossReason = null;
    if (!wasOnEight) lossReason = 'eight-too-early';
    else if (foul) lossReason = 'foul-on-eight';
    else if (shot.called && !scoredBalls(shot).includes(8)) lossReason = 'eight-wrong-pocket';

    if (lossReason) {
      s.over = { winner: opp, reason: lossReason };
      s.phase = 'over';
      result.loss = true;
      result.winner = opp;
      return { state: s, result };
    }
    s.over = { winner: me, reason: 'eight-pocketed' };
    s.phase = 'over';
    result.win = true;
    result.legalPot = true;
    result.winner = me;
    return { state: s, result };
  }

  // ── фол без восьмёрки: ball in hand у СОПЕРНИКА, ход переходит ──
  if (foul) {
    s.currentPlayer = opp;
    s.ballInHand = isBreak ? 'kitchen' : 'anywhere';
    if (isBreak && foul === 'illegal-break') {
      // WPA: неправильный разбой — соперник принимает позицию или
      // возвращает переигровку разбоя
      s.pending = { type: 'break-foul' };
    }
    return { state: s, result };
  }

  // ── легальный удар без 8-й ──
  const scored = scoredBalls(shot);
  result.legalPot = scored.length > 0;

  if (isBreak) {
    // разбой не назначает группы (WPA): стол остаётся открытым
    s.phase = 'open';
    result.continues = shot.pocketed.length > 0;
    if (!result.continues) s.currentPlayer = opp;
    return { state: s, result };
  }

  if (state.phase === 'open') {
    if (scored.length > 0) {
      const groups = new Set(scored.map((n) => (isSolids(n) ? GROUPS.SOLIDS : GROUPS.STRIPES)));
      if (groups.size === 2) {
        // забиты шары обеих групп — выбор группы (WPA), решает бьющий
        s.pending = { type: 'group-choice' };
        return { state: s, result };
      }
      s.groups[me] = [...groups][0];
      // WPA: назначение группы взаимно — соперник получает дополнение
      s.groups[opp] = otherGroup(s.groups[me]);
      s.phase = 'play';
      result.continues = true;
      return { state: s, result };
    }
    s.currentPlayer = opp; // ничего своего не забито — ход переходит
    return { state: s, result };
  }

  // группы назначены: продолжение — если засчитан шар СВОЕЙ группы.
  // Состав «своих» берём из состояния ДО удара: засчитанный шар уже
  // удалён из s.remaining (см. выше), но он и есть причина продолжения.
  const myGroup = groupOf(state, me);
  const mine = myGroup ? state.remaining[myGroup] : [];
  result.continues = scored.some((n) => mine.includes(n));
  if (!result.continues) s.currentPlayer = opp;
  return { state: s, result };
}

// ────────────────────────── решения игрока ──────────────────────────

/**
 * «8-я на разбое» (WPA 4.9): без скрэтча решение за БЬЮЩИМ, со скрэтчем —
 * за входящим игроком. 'respot' — выставить на точку; 'rerack' — новая
 * партия (расстановку пересоздаёт интеграция — мир и матч целиком).
 */
export function resolveBreakEight(state, action) {
  if (!state.pending || state.pending.type !== 'break-eight') {
    return { state: clone(state), ok: false, reason: 'нет ожидания решения' };
  }
  if (action === 'rerack') return { state: createMatch(), ok: true, reason: null };
  if (action !== 'respot') return { state: clone(state), ok: false, reason: 'неизвестное действие' };
  const s = clone(state);
  s.pending = null;
  s.eightSpotted = true;
  s.eightSpottedAt = null; // позицию вернёт spotEight() в интеграции
  s.phase = 'open';
  if (state.pending.scratch) {
    // скрэтч на разбое: решение принимал входящий игрок — после
    // выставления восьмёрки он и играет, с битком в руке в доме
    s.currentPlayer = 1 - s.breaker;
    s.ballInHand = 'kitchen';
  } else {
    s.currentPlayer = s.breaker; // стол продолжает разбивавший
  }
  return { state: s, ok: true, reason: null };
}

/**
 * Фол разбоя (решение текущего игрока — соперника): 'accept' — играть
 * с позиции (ball in hand за линией дома), 'rerack' — переиграть разбой.
 */
export function resolveBreakFoul(state, action) {
  if (!state.pending || state.pending.type !== 'break-foul') {
    return { state: clone(state), ok: false, reason: 'нет ожидания решения' };
  }
  if (action === 'rerack') return { state: createMatch(), ok: true, reason: null };
  if (action !== 'accept') return { state: clone(state), ok: false, reason: 'неизвестное действие' };
  const s = clone(state);
  s.pending = null;
  s.phase = 'open';
  s.ballInHand = 'kitchen'; // у текущего игрока (соперника разбившего)
  return { state: s, ok: true, reason: null };
}

/** Выбор группы, когда при открытом столе засчитаны шары обеих групп. */
export function chooseGroup(state, group) {
  if (!state.pending || state.pending.type !== 'group-choice') {
    return { state: clone(state), ok: false, reason: 'выбор группы не требуется' };
  }
  if (group !== GROUPS.SOLIDS && group !== GROUPS.STRIPES) {
    return { state: clone(state), ok: false, reason: 'неизвестная группа' };
  }
  const s = clone(state);
  s.pending = null;
  s.groups[s.currentPlayer] = group;
  // WPA: назначение группы взаимно — соперник получает дополнение
  s.groups[1 - s.currentPlayer] = otherGroup(group);
  s.phase = 'play';
  return { state: s, ok: true, reason: null };
}

/** Краткая сводка для HUD (с точки зрения текущего игрока). */
export function summary(state) {
  return {
    phase: state.phase,
    currentPlayer: state.currentPlayer,
    groups: [...state.groups],
    solidsLeft: state.remaining.solids.length,
    stripesLeft: state.remaining.stripes.length,
    onEight: isOnEight(state),
    ballInHand: state.ballInHand,
    openTable: state.phase === 'open' || state.phase === 'break',
    pending: state.pending?.type ?? null,
    over: state.over,
    shotCount: state.shotCount,
    foulCount: state.foulCount,
  };
}
