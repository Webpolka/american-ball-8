/**
 * server/session.js — авторитетная игровая сессия одной комнаты.
 *
 * Сессия владеет миром (physics.js) и состоянием матча (rules.js) —
 * единственным источником истины. Клиенты шлют НАМЕРЕНИЯ (shot,
 * cue:place, decision); результаты считаются ТОЛЬКО здесь:
 *
 *   runShot(angle, power, call):
 *     prepareShot → completeShot (см. ниже).
 *
 *   prepareShot(playerIndex, angle, power, call) — СИНХРОННАЯ фаза:
 *     все проверки → присвоение уникального shotId → фиксация preActive
 *     + trace → применение скорости битку. Возвращает { shotId, vx0, vy0 } —
 *     ровно те начальные скорости, по которым оба клиента детерминированно
 *     воспроизводят удар локально (визуализация и звуки).
 *
 *   completeShot() — АСИНХРОННАЯ фаза:
 *     симуляция фиксированным шагом до полной остановки → ShotReport
 *     из данных физики → applyShot(rules.js) → { match, result }.
 *
 * Отчёт собирается только из серверной симуляции — клиентские отчёты
 * о столкновениях/забитых шарах не принимаются в принципе.
 *
 * Использует те же модули, что клиент: js/physics.js, js/eightball/
 * table.js, js/eightball/rules.js, js/aim.js (computeCall — та же
 * логика, что в game.js, без импорта браузерного game.js).
 */

import {
  createWorld, updateWorld, isSettled, MAX_SPEED, PHYSICS_DT,
} from '../js/physics.js';
import { computeAimPath, firstHit } from '../js/aim.js';
import { makeLevel, mulberry32 } from '../js/eightball/table.js';
import {
  createMatch, applyShot, applyTurnTimeout, canPlaceCue, placeCue, spotEight,
  resolveBreakEight, resolveBreakFoul, chooseGroup, legalObjectBalls,
} from '../js/eightball/rules.js';

const MAX_STEPS = 60 * 60 * 2; // предохранитель: 2 минуты игрового времени
/** Лимит времени на удар — единый с клиентским HUD (js/eightball/game.js). */
export const TURN_LIMIT_MS = 60_000;

/** Очевидный удар по геометрии прицела ДО удара (та же логика, что в game.js). */
function computeCall(world, angle) {
  const cue = world.balls[0];
  const dx = Math.cos(angle), dy = Math.sin(angle);
  const path = computeAimPath(cue, { x: dx, y: dy }, world);
  if (path.kind !== 'ball' || !path.objectRay) return null;
  const or = path.objectRay;
  const target = world.balls.find(
    (b) => !b.isCue && b.active && Math.hypot(b.x - or.from.x, b.y - or.from.y) < 1,
  );
  if (!target) return null;
  const hit = firstHit(world, or.from.x, or.from.y, or.dir.x, or.dir.y, target);
  if (!hit || hit.kind !== 'pocket') return null;
  const pocketIndex = world.table.pockets.indexOf(hit.pocket);
  return pocketIndex >= 0 ? { ball: target.num, pocketIndex } : null;
}

/** Полный снапшот шаров для state:sync (контракт protocol.js: 16 шаров). */
function fullSnapshot(world) {
  return world.balls.map((b) => ({
    num: b.num, x: b.x, y: b.y, active: b.active,
    vx: b.vx, vy: b.vy, // осевшие шары — нули; поля для контракта синхронизации
  }));
}

export class RoomSession {
  /**
   * @param {number} seed — общий seed расстановки (клиент воспроизводит).
   */
  constructor(seed) {
    this.seed = seed;
    this.world = createWorld(makeLevel(mulberry32(seed)));
    this.match = createMatch();
    this.shotInProgress = false;
    this.shotSeq = 0; // уникальный shotId каждого удара (растёт монотонно)
    // Авторитетный таймер хода: сервер — единственный источник истины по
    // времени. Дедлайн взводится на каждый ход (разбой/после удара/после
    // решения); истечение → applyTurnTimeout() (ровно один переход хода).
    this.turnDeadline = Date.now() + TURN_LIMIT_MS;
  }

  /** Взвести дедлайн хода заново (полный лимит для текущего игрока). */
  armTurnTimer() {
    this.turnDeadline = Date.now() + TURN_LIMIT_MS;
  }

  /**
   * Проверка и применение истечения лимита хода. Вызывается периодически
   * менеджером комнат. Защита от повторной обработки: после применения
   * дедлайн снят и взводится заново ТОЛЬКО на новый ход — один лимит не
   * может вызвать два перехода.
   * @returns {{ ok: boolean, reason?: string }}
   */
  applyTurnTimeout(now = Date.now()) {
    if (this.turnDeadline == null) {
      return { ok: false, reason: 'таймер хода не активен' };
    }
    if (now < this.turnDeadline) {
      return { ok: false, reason: 'лимит времени не истёк' };
    }
    this.turnDeadline = null; // one-shot: снят до любых последующих проверок
    if (this.shotInProgress) return { ok: false, reason: 'идёт удар' };
    if (this.match.pending || this.match.over) {
      return { ok: false, reason: 'таймер не применим (решение/матч завершён)' };
    }
    const res = applyTurnTimeout(this.match);
    if (!res.ok) return res;
    this.match = res.state;
    this.armTurnTimer(); // ход соперника — новый полный лимит
    return { ok: true };
  }

  /** Объектные шары для проверок размещения (как game.js _objectBalls). */
  _objectBalls() {
    return this.world.balls.filter((b) => !b.isCue && b.active && !b.sinking);
  }

  /**
   * Синхронная фаза удара: проверки + присвоение shotId + применение
   * скорости битку. Возвращает null с причиной или { ok, shotId, vx0, vy0 }.
   */
  prepareShot(playerIndex, angle, power, call = null) {
    if (this.shotInProgress) {
      return { ok: false, reason: 'предыдущий удар ещё не завершён' };
    }
    if (this.match.pending) {
      return { ok: false, reason: 'матч ждёт решения игрока' };
    }
    if (this.match.over) {
      return { ok: false, reason: 'матч завершён' };
    }
    if (this.match.currentPlayer !== playerIndex) {
      return { ok: false, reason: 'not-your-turn' };
    }
    if (typeof angle !== 'number' || !Number.isFinite(angle)) {
      return { ok: false, reason: 'некорректный угол' };
    }
    if (typeof power !== 'number' || !Number.isFinite(power) || power <= 0 || power > 1) {
      return { ok: false, reason: 'некорректная сила' };
    }
    // Call Shot: необязателен; если передан — проверяется форма
    let manualCall = null;
    if (call != null) {
      if (typeof call !== 'object'
          || !Number.isInteger(call.ball) || call.ball < 1 || call.ball > 15
          || !Number.isInteger(call.pocketIndex) || call.pocketIndex < 0
          || call.pocketIndex >= this.world.table.pockets.length) {
        return { ok: false, reason: 'некорректное объявление' };
      }
      manualCall = { ball: call.ball, pocketIndex: call.pocketIndex };
    }
    if (this.world.balls[0].sinking || !this.world.balls[0].active) {
      return { ok: false, reason: 'биток недоступен' };
    }

    // ── старт удара: фиксируем до-ударное состояние ──
    this.shotInProgress = true;
    this._preActive = new Set(
      this.world.balls.filter((b) => !b.isCue && b.active).map((b) => b.num),
    );
    const called = this.match.phase === 'break'
      ? null
      : (manualCall ?? computeCall(this.world, angle));
    this._currentCalled = called; // попадёт в отчёт completeShot
    const cue = this.world.balls[0];
    const p = Math.max(0.02, Math.min(1, power));
    const vx0 = Math.cos(angle) * MAX_SPEED * p;
    const vy0 = Math.sin(angle) * MAX_SPEED * p;
    cue.vx = vx0;
    cue.vy = vy0;
    this.world.sleeping = false;
    this.world.trace = { firstContact: null, cueRails: 0, objectRailBalls: new Set() };
    const shotId = ++this.shotSeq;
    this._currentShotId = shotId;
    return { ok: true, shotId, vx0, vy0 };
  }

  /**
   * Асинхронная фаза удара: симуляция до полной остановки, отчёт,
   * применение правил. Вызывать только после успешного prepareShot().
   * @returns {Promise<{ ok: true, shotId, result, report } | { ok: false, reason }>}
   */
  async completeShot() {
    if (!this.shotInProgress || this._preActive == null) {
      return { ok: false, reason: 'удар не начат' };
    }
    const shotId = this._currentShotId;

    // ── симуляция до полной остановки (фиксированный шаг, без блокировки
    //    event loop — порции по 10 шагов) ──
    let steps = 0;
    while (!isSettled(this.world) && steps < MAX_STEPS) {
      for (let i = 0; i < 10 && !isSettled(this.world); i++) {
        updateWorld(this.world, PHYSICS_DT);
        steps++;
      }
      await new Promise((r) => setImmediate(r));
    }
    for (const b of this.world.balls) { b.vx = 0; b.vy = 0; } // страховка

    // ── отчёт ТОЛЬКО из серверной физики ──
    const trace = this.world.trace ?? { firstContact: null, cueRails: 0, objectRailBalls: new Set() };
    const pocketed = [...this._preActive].filter((n) => {
      const b = this.world.balls[n];
      return b && !b.active;
    });
    const pocketedIn = {};
    for (const ev of this.world.events) {
      if (ev.type === 'pocket' && ev.num != null) {
        const idx = this.world.table.pockets.findIndex(
          (pt) => pt.x === ev.x && pt.y === ev.y,
        );
        if (idx >= 0) pocketedIn[ev.num] = idx;
      }
    }
    this.world.events.length = 0;
    const report = {
      firstContact: trace.firstContact,
      pocketed,
      pocketedIn,
      cuePocketed: !this.world.balls[0].active,
      cueOffTable: false, // борта непроницаемы — вылет исключён физикой
      objectOffTable: [],
      railsAfterContact: { cue: trace.cueRails, object: trace.objectRailBalls.size },
      called: this._currentCalled,
    };
    this.world.trace = null;
    this.shotInProgress = false;
    this._preActive = null;

    // ── авторитетное применение правил ──
    const { state, result } = applyShot(this.match, report);
    this.match = state;
    this.strokes = (this.strokes ?? 0) + 1;
    if (this.match.eightSpotted) this._respotEight();
    // новый ход (у того же или соперника) — новый полный лимит времени;
    // pending (решение) и завершённый матч таймер не взводят
    if (!this.match.pending && !this.match.over) this.armTurnTimer();
    return { ok: true, shotId, result, report };
  }

  /** Обёртка для совместимости: prepareShot → completeShot. */
  async runShot(playerIndex, angle, power, call = null) {
    const pre = this.prepareShot(playerIndex, angle, power, call);
    if (!pre.ok) return pre;
    return this.completeShot();
  }

  /** Физически выставить восьмёрку (аналог game.js _respotEight). */
  _respotEight() {
    const eight = this.world.balls[8];
    const others = this.world.balls.filter((b) => b !== eight && b.active && !b.sinking);
    const pos = spotEight(others);
    eight.active = true; eight.sinking = null; eight.vx = 0; eight.vy = 0; eight._lip = false;
    eight.x = pos.x; eight.y = pos.y;
    this.world.sleeping = false;
  }

  /**
   * Ball in hand: проверка и применение размещения битка.
   * Неверное размещение (границы, шары, зоны луз) отклоняется.
   */
  placeCue(playerIndex, x, y) {
    if (this.match.over) return { ok: false, reason: 'матч завершён' };
    if (this.match.pending) return { ok: false, reason: 'матч ждёт решения' };
    if (this.match.currentPlayer !== playerIndex) {
      return { ok: false, reason: 'not-your-turn' };
    }
    if (this.shotInProgress) return { ok: false, reason: 'идёт удар' };
    if (typeof x !== 'number' || !Number.isFinite(x)
        || typeof y !== 'number' || !Number.isFinite(y)) {
      return { ok: false, reason: 'некорректные координаты' };
    }
    const v = canPlaceCue(this.match, x, y, this._objectBalls());
    if (!v.ok) return { ok: false, reason: v.reason };
    const res = placeCue(this.match, x, y, this._objectBalls());
    if (!res.ok) return { ok: false, reason: res.reason };
    this.match = res.state;
    const cue = this.world.balls[0];
    cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0; cue._lip = false;
    cue.x = x; cue.y = y;
    this.world.sleeping = false;
    updateWorld(this.world, 0); // уложить мир, если он уже в покое
    return { ok: true };
  }

  /**
   * Решение игрока (pending-ситуации: 8-я на разбое, фол разбоя, группа).
   * 'rerack' — НОВАЯ партия: новый seed и расстановка (мир пересоздаётся).
   */
  resolveDecision(playerIndex, action) {
    if (!this.match.pending) return { ok: false, reason: 'нет ожидания решения' };
    if (this.match.currentPlayer !== playerIndex) {
      return { ok: false, reason: 'not-your-turn' };
    }
    if (action === 'rerack') {
      // полная новая расстановка; сигналит менеджеру комнат пересоздать сессию
      return { ok: true, rerack: true };
    }
    let res;
    if (this.match.pending.type === 'break-eight') res = resolveBreakEight(this.match, action);
    else if (this.match.pending.type === 'break-foul') res = resolveBreakFoul(this.match, action);
    else if (this.match.pending.type === 'group-choice') res = chooseGroup(this.match, action);
    else return { ok: false, reason: 'неизвестная ситуация' };
    if (!res.ok) return { ok: false, reason: res.reason ?? 'решение отклонено' };
    this.match = res.state;
    if (this.match.eightSpotted) this._respotEight();
    if (!this.match.pending && !this.match.over) this.armTurnTimer();
    return { ok: true };
  }

  /**
   * Синхронизационное сообщение для клиентов (единое для всех).
   * @param {number|null} shotId — относится к конкретному удару; клиенты
   *   применяют его ПОСЛЕ завершения локального реплея этого shotId.
   */
  syncPayload(shotId = null, lastResult = null) {
    // синхронизированное оставшееся время хода: клиенты показывают его
    // и дорасчитывают локально; решение об истечении — ТОЛЬКО сервер
    const turn = (this.turnDeadline != null && !this.match.pending && !this.match.over)
      ? { remainingMs: Math.max(0, this.turnDeadline - Date.now()) }
      : null;
    return {
      type: 'state:sync',
      shotId,
      match: structuredClone(this.match),
      balls: fullSnapshot(this.world),
      lastResult,
      turn,
    };
  }
}

export { fullSnapshot };
