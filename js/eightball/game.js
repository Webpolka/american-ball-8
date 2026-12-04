/**
 * eightball/game.js — игровая слой American 8-Ball (v2: матч-сессия).
 *
 * EightBallGame — единая сессия партии для всех режимов с правилами:
 * Vs Computer, Online (и hot-seat в тестах). Связывает физику с чистым
 * движком правил rules.js. Интерфейс совместим с renderer.js и input.js
 * (state, world, aim, shotInProgress, beginCharge/releaseCharge/setPower/
 * cancelCharge, aimAt, shoot, pause, restartLevel).
 *
 * Игроки: this.players — массив дескрипторов ('human' | 'bot' | 'remote').
 * Локальный ввод разрешён только на ходу игрока-человека (isAiming);
 * бот и удалённый игрок выполняют удары через executeShot()/методы
 * соответствующих режимов.
 *
 * Связка физики с правилами:
 *  - перед ударом создаётся world.trace — аддитивный накопитель физики
 *    (первый контакт битка, борта после контакта);
 *  - забитые шары определяются диффом активных шаров до/после удара;
 *  - pocketedIn — из событий 'pocket' (несут номер шара);
 *  - вылеты за стол физически невозможны — поля отчёта всегда ложны.
 *
 * Call shot (WPA):
 *  - очевидный удар (линия прицельного шара ведёт в зону захвата лузы)
 *    объявления не требует — called выводится автоматически по геометрии;
 *  - объявление добровольное и делается прямо на столе: клик/касание по
 *    объектному шару выбирает его (callSelectBall → callPick), затем клик/
 *    касание у лузы завершает объявление (callSelectPocket → manualCall).
 *    Без кнопок, панелей и блокировки удара; повторный клик по другому
 *    шару заменяет выбор, по выбранному — отменяет. После удара
 *    объявление сбрасывается (finishShot).
 *  - на разбое объявление не требуется.
 *
 * Ball in hand: биток перетаскивается (мышь/палец) только в разрешённой
 * зоне (canPlaceCue), подтверждение — ЛКМ / отпускание пальца.
 */

import { createWorld, updateWorld, MAX_SPEED } from '../physics.js';
import { computeAimPath, firstHit } from '../aim.js';
import { makeLevel, mulberry32 } from './table.js';
import {
  createMatch, applyShot, applyTurnTimeout, placeCue, canPlaceCue, spotEight,
  resolveBreakEight, resolveBreakFoul, chooseGroup, isOnEight, legalObjectBalls,
  GROUPS,
} from './rules.js';
import { STICK_DEAD, STICK_ROT_SPEED, STICK_GAMMA } from '../input.js';
import { t } from '../i18n.js';
import { Storage } from '../storage.js';

const PULL_DEADZONE = 12;   // те же калибровки, что прежде
const PULL_MAX = 260;
const MIN_POWER = 0.02;

/** Лимит времени на удар (HUD-таймер; сервер в online — авторитет). */
export const TURN_TIME_MS = 60_000;

export class EightBallGame {
  /**
   * @param {object} opts
   * @param {boolean} opts.callShot   — требовать объявление неочевидных ударов
   * @param {string[]} opts.players   — ['human'|'bot'|'remote', ...]
   */
  constructor({ callShot = true, players = ['human', 'human'] } = {}) {
    this.mode = 'eightball';
    this.callShotEnabled = callShot;
    this.players = players;
    this.state = 'menu'; // menu | play | pause | match-over
    this.world = null;
    this.match = null;
    this._level = null;
    this.strokes = 0;
    this.shotInProgress = false;
    this.charging = false;
    this.pullOrigin = null;    // точка нажатия ЛКМ (натяжение)
    this.powerSource = 'pull';
    this.aim = { angle: 0, power: 0 };
    this.matchResult = null;   // { winner, reason } после завершения партии
    this.lastFoul = null;      // причина последнего фола (для HUD)
    this.manualCall = null;    // { ball, pocketIndex } — завершённое объявление
    this.callPick = null;      // { ball } — выбранный шар, луза ещё не выбрана
    this._shotCall = null;     // call, зафиксированный в момент удара (для отчёта)
    this.onStateChange = null;
    this.onNotice = null;      // тосты уровня партии (таймер хода и т.п.)
    // Таймер хода: remainingMs тикает только в state 'play' (пауза
    // останавливает, возобновление продолжает). В online (this.net) локальный
    // таймер — ТОЛЬКО отображение: переход хода по таймауту делает сервер.
    this.turnTime = { remainingMs: TURN_TIME_MS, armed: false };
  }

  setState(state) {
    this.state = state;
    this.onStateChange?.(state);
  }

  /** Дескриптор уровня — совместим с renderer.ensureCaches(level). */
  get level() { return this._level; }

  /** Локальный человек может действовать на этом ходу? */
  canAct() {
    const p = this.match?.currentPlayer ?? 0;
    return this.players[p] === 'human';
  }

  /** Удар возможен, когда всё стоит, партия ждёт удара и не идёт выбор объявления. */
  get isAiming() {
    return this.state === 'play' && this.world && !this.shotInProgress
      && !this.placing && !this.match?.pending && !this.match?.over
      && this.canAct();
  }

  /** Режим размещения битка (ball in hand) активен? */
  get placing() {
    if (!this.match || this.match.over || this.match.pending) return false;
    if (!this.canAct()) return false;
    return this.match.ballInHand != null;
  }

  /** Восьмёрка доступна для забития текущему игроку. */
  isOnEight() {
    return this.match ? isOnEight(this.match) : false;
  }

  // ------------------------- жизненный цикл партии -------------------------

  /**
   * Новая партия (разбой). seed — для детерминированных тестов.
   */
  startMatch(seed = (Date.now() & 0xffffffff)) {
    this._level = makeLevel(mulberry32(seed));
    this.world = createWorld(this._level);
    this.match = createMatch();
    this.strokes = 0;
    this.shotInProgress = false;
    this.charging = false;
    this.pullOrigin = null;
    this.powerSource = 'pull';
    this.aim = { angle: 0, power: 0 };
    this.matchResult = null;
    this.lastFoul = null;
    this.manualCall = null;
    this.callPick = null;
    this._shotCall = null;
    // новый ход (разбой) — полный лимит времени
    this.turnTime = { remainingMs: TURN_TIME_MS, armed: true };
    // стартовое направление — на апекс пирамиды
    const cue = this.world.balls[0];
    const apex = this.world.balls[1];
    if (apex) this.aim.angle = Math.atan2(apex.y - cue.y, apex.x - cue.x);
    this.setState('play');
  }

  /** Переиграть текущую партию (новая расстановка). */
  restartLevel() { this.startMatch(); }

  pause() {
    if (this.state === 'play') { this.charging = false; this.setState('pause'); }
    else if (this.state === 'pause') this.setState('play');
  }

  // ------------------------- ball in hand -------------------------

  /** Объектные шары на столе (для проверки размещения). */
  _objectBalls() {
    return this.world.balls.filter((b) => !b.isCue && b.active && !b.sinking);
  }

  /**
   * Предпросмотр размещения: подвинуть биток к (x, y), если точка допустима.
   * Биток просто «прилипает» к последней допустимой позиции.
   */
  previewCue(x, y) {
    if (!this.placing || !this.world) return false;
    const v = canPlaceCue(this.match, x, y, this._objectBalls());
    if (!v.ok) return false;
    const cue = this.world.balls[0];
    cue.x = x; cue.y = y;
    return true;
  }

  /** Подтвердить размещение битка (ЛКМ / отпускание пальца). */
  confirmCue() {
    if (!this.placing || !this.world) return false;
    const cue = this.world.balls[0];
    const res = placeCue(this.match, cue.x, cue.y, this._objectBalls());
    if (!res.ok) return false;
    this.match = res.state;
    return true;
  }

  /**
   * Подготовить биток к размещению после погружения: реактивировать в
   * разрешённой зоне.
   */
  _reviveCueForPlacement() {
    const cue = this.world.balls[0];
    cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0; cue._lip = false;
    this.world.cueRespawnPending = false;
    const kitchen = this.match.ballInHand === 'kitchen';
    const X1 = this.world.table.points[0].x, Y1 = this.world.table.points[0].y;
    const X2 = this.world.table.points[2].x, Y2 = this.world.table.points[2].y;
    const cands = kitchen
      ? [{ x: (X1 + this._headStringX()) / 2, y: (Y1 + Y2) / 2 }]
      : [{ x: (X1 + X2) / 2, y: (Y1 + Y2) / 2 }];
    cands.push({ x: X1 + 60, y: (Y1 + Y2) / 2 }, { x: X1 + 40, y: Y1 + 60 });
    for (const c of cands) {
      if (canPlaceCue(this.match, c.x, c.y, this._objectBalls()).ok) {
        cue.x = c.x; cue.y = c.y;
        return;
      }
    }
  }

  _headStringX() {
    const p = this.world.table.points;
    return p[0].x + (p[2].x - p[0].x) / 4;
  }

  // ------------------------- прицеливание и удар -------------------------

  /**
   * Десктоп, нажатие ЛКМ (ещё неизвестно, клик это или drag).
   * Возвращает true, если нажатие «потреблено» (drag-натяжка не начнётся):
   * подтверждение битка, не-игровой момент. Иначе фиксирует точку,
   * от которой при drag начнётся натяжка (direction уточняется мышью,
   * пока drag не превысил порог).
   */
  beginPress(x, y) {
    if (this.state !== 'play' || !this.world) return true;
    if (this.placing) { this.confirmCue(); return true; } // клик подтверждает биток
    if (!this.isAiming) return true;
    this.pullOrigin = { x, y };
    this.aim.power = 0;
    this.powerSource = 'pull';
    return false; // ждём: короткий клик (Call Shot) или drag (натяжка)
  }

  /**
   * Десктоп, порог перетаскивания превышен: начинается натяжка силы.
   * Ничего не выбирает и не сбрасывает — завершённое объявление
   * (manualCall) сохраняется до удара.
   */
  beginDragCharge() {
    if (this.state !== 'play' || !this.world || this.charging) return;
    if (!this.pullOrigin || !this.isAiming) { this.pullOrigin = null; return; }
    this.charging = true; // мощность посчитает updateAim по pullOrigin
  }

  /**
   * Десктоп, короткий клик (отпущено без drag): выбор шара Call Shot,
   * затем — завершение объявления у лузы. Во время натяжки не вызывается.
   */
  callClick(x, y) {
    if (this.state !== 'play' || !this.world || this.charging || this.placing) return false;
    if (this.callSelectBall(x, y)) return true;
    return this.callSelectPocket(x, y);
  }

  beginCharge(x, y) {
    if (this.state !== 'play' || !this.world) return;
    if (this.placing) { this.confirmCue(); return; } // ЛКМ подтверждает биток
    // Выбор шара/лузы для объявления здесь НЕ выполняется: этот путь —
    // тач-джойстик силы (координаты Input.mouse на таче устаревшие и дают
    // «фантомный» выбор шара у центра стола). Тач-тапы обрабатываются
    // в init() по реальным координатам, десктоп — через callClick().
    if (!this.isAiming) return;
    this.pullOrigin = { x, y };
    this.aim.power = 0;
    this.powerSource = 'pull';
    this.charging = true;
  }

  setPower(p) {
    if (!this.charging) return;
    this.powerSource = 'slider';
    this.aim.power = Math.max(0, Math.min(1, p));
  }

  cancelCharge() {
    this.charging = false;
    this.pullOrigin = null;
    this.aim.power = 0;
  }

  aimAt(x, y) {
    if (!this.isAiming || !this.world) return;
    const cue = this.world.balls[0];
    const dx = x - cue.x, dy = y - cue.y;
    if (Math.hypot(dx, dy) > 1) this.aim.angle = Math.atan2(dy, dx);
  }

  releaseCharge() {
    if (!this.charging) return;
    this.charging = false;
    this.pullOrigin = null;
    if (this.aim.power > MIN_POWER) this.shoot(this.aim.power);
    this.aim.power = 0;
  }

  /**
   * Шар на линии прицела (первый объектный на пути битка): номер или null.
   */
  aimedBall() {
    if (!this.world) return null;
    const cue = this.world.balls[0];
    const dx = Math.cos(this.aim.angle), dy = Math.sin(this.aim.angle);
    const hit = firstHit(this.world, cue.x, cue.y, dx, dy, cue);
    return hit?.kind === 'ball' ? hit.ball.num : null;
  }

  /**
   * Call shot по геометрии прицела: если линия прицельного шара ведёт
   * в зону захвата лузы — удар очевиден ({ ball, pocketIndex }), иначе null.
   */
  computeCall() {
    if (!this.world) return null;
    const cue = this.world.balls[0];
    const dx = Math.cos(this.aim.angle), dy = Math.sin(this.aim.angle);
    const path = computeAimPath(cue, { x: dx, y: dy }, this.world);
    if (path.kind !== 'ball' || !path.objectRay) return null;
    const or = path.objectRay;
    const target = this.world.balls.find(
      (b) => !b.isCue && b.active && Math.hypot(b.x - or.from.x, b.y - or.from.y) < 1,
    );
    if (!target) return null;
    const hit = firstHit(this.world, or.from.x, or.from.y, or.dir.x, or.dir.y, target);
    if (!hit || hit.kind !== 'pocket') return null;
    const pocketIndex = this.world.table.pockets.indexOf(hit.pocket);
    return pocketIndex >= 0 ? { ball: target.num, pocketIndex } : null;
  }

  /** Ручное объявление (legacy-путь UI): прицельный шар — в выбранную лузу. */
  setManualCall(pocketIndex) {
    const ball = this.aimedBall();
    if (ball == null || pocketIndex == null
        || pocketIndex < 0 || pocketIndex >= this.world.table.pockets.length) {
      return false;
    }
    this.manualCall = { ball, pocketIndex };
    return true;
  }

  // ───────────── Call Shot: выбор шара и лузы прямо на столе ─────────────
  //
  // Добровольное объявление без кнопок и панелей: клик/касание по объектному
  // шару выбирает его (callPick), затем клик/касание у лузы завершает
  // объявление (manualCall). Объявленным удар считается только после
  // выбора И шара, И лузы. Управление не блокируется никогда:
  //  - выбран только шар — можно целиться, заряжать и бить; удар сбрасывает
  //    незавершённый выбор и обрабатывается как обычный;
  //  - выбраны шар и луза — объявление живёт до удара и проверяется
  //    движком правил; клик по объявленному шару — обычное натяжение,
  //    клик по другому шару заменяет объявление;
  //  - ничего не выбрано — обычный удар.
  // После удара объявление сбрасывается (finishShot).

  /** Можно ли сейчас выбирать шар/лузу для объявления (локальный игрок). */
  canCall() {
    return this.callShotEnabled && this.state === 'play' && !!this.world
      && !this.shotInProgress && !this.placing
      && !this.match?.pending && !this.match?.over && this.canAct();
  }

  /** Шары, доступные для объявления: легальные цели текущего игрока. */
  callableBalls() {
    if (!this.world) return [];
    const legal = new Set(legalObjectBalls(this.match ?? createMatch()));
    return this.world.balls.filter(
      (b) => !b.isCue && b.active && !b.sinking && legal.has(b.num),
    );
  }

  /** Выбрать объектный шар кликом/касанием (повторный клик — снять выбор). */
  callSelectBall(x, y) {
    if (!this.canCall() || this.match?.phase === 'break') return false;
    let best = null;
    for (const b of this.callableBalls()) {
      const d = Math.hypot(b.x - x, b.y - y);
      if (d <= b.r * 1.6 && (!best || d < best.d)) best = { b, d };
    }
    if (!best) return false;
    // Завершённое объявление не срывается кликом по объявленному шару:
    // это обычное начало натяжения (проверка объявления сохраняется).
    // Заменить объявление можно кликом по другому шару.
    if (this.manualCall?.ball === best.b.num) return false;
    if (this.callPick?.ball === best.b.num) {
      this.callPick = null;        // повторный клик по тому же шару — отмена
      return true;
    }
    this.callPick = { ball: best.b.num };
    this.manualCall = null;        // новое объявление заменяет предыдущее
    return true;
  }

  /** Завершить объявление: клик/касание у лузы при выбранном шаре. */
  callSelectPocket(x, y) {
    if (!this.canCall() || this.callPick?.ball == null) return false;
    const pockets = this.world.table.pockets;
    let best = null;
    pockets.forEach((p, i) => {
      const d = Math.hypot(p.x - x, p.y - y);
      const reach = (p.r ?? 24) * 1.8;
      if (d <= reach && (!best || d < best.d)) best = { i, d };
    });
    if (!best) return false;
    this.manualCall = { ball: this.callPick.ball, pocketIndex: best.i };
    this.callPick = null;
    return true;
  }

  clearManualCall() { this.manualCall = null; }

  shoot(power) {
    if (!this.isAiming || !this.world) return;
    // Нулевая сила (Space/отпускание ползунка на нуле) — не удар: иначе
    // выполняется микро-толчок, тратящий ход и способный создать фол.
    if (!(power > MIN_POWER)) return;
    // незавершённое объявление (выбран только шар) сбрасывается ударом:
    // удар обрабатывается как обычный, без проверки объявленной лузы.
    // Завершённое объявление (manualCall) сохраняется до finishShot.
    this.callPick = null;
    // call фиксируется В МОМЕНТ удара (по геометрии прицела до удара):
    // пересчёт после удара даёт «фантомное» объявление по пост-ударной
    // геометрии. Ручное объявление приоритетно (WPA: объявление доживает
    // до удара, включая комбинации).
    this._shotCall = this.match?.phase === 'break'
      ? null
      : (this.manualCall ?? this.computeCall());
    const p = Math.max(MIN_POWER, Math.min(1, power));
    const cue = this.world.balls[0];
    cue.vx = Math.cos(this.aim.angle) * MAX_SPEED * p;
    cue.vy = Math.sin(this.aim.angle) * MAX_SPEED * p;
    this.world.sleeping = false;
    this.shotInProgress = true;
    this.strokes++; // HUD показывает удар сразу (завершение подтвердит shotCount)
    // аддитивный трассировщик правил
    this.world.trace = { firstContact: null, cueRails: 0, objectRailBalls: new Set() };
    this._preActive = new Set(
      this.world.balls.filter((b) => !b.isCue && b.active).map((b) => b.num),
    );
    this._pocketedIn = {};
    if (this.world.events.length < 64) {
      this.world.events.push({ type: 'strike', x: cue.x, y: cue.y, strength: p });
    }
  }

  /**
   * Выполнить удар от имени не-локального игрока (бот/удалённый игрок).
   * Минуя ограничение isAiming по текущему игроку, но с той же валидацией
   * состояния. call — { ball, pocketIndex } | null (ручное объявление).
   */
  executeShot(angle, power, call = null) {
    if (this.state !== 'play' || !this.world || this.shotInProgress) return false;
    if (this.match?.pending || this.match?.over) return false;
    if (this.placing) return false; // биток должен быть размещён заранее
    if (power <= MIN_POWER) return false;
    this.aim.angle = angle;
    this.manualCall = call;
    // call фиксируется в момент удара (см. shoot): manual приоритетен,
    // иначе — очевидный удар по геометрии прицела до удара.
    this._shotCall = this.match?.phase === 'break'
      ? null
      : (call ?? this.computeCall());
    const p = Math.max(MIN_POWER, Math.min(1, power));
    const cue = this.world.balls[0];
    cue.vx = Math.cos(angle) * MAX_SPEED * p;
    cue.vy = Math.sin(angle) * MAX_SPEED * p;
    this.world.sleeping = false;
    this.shotInProgress = true;
    this.strokes++;
    this.world.trace = { firstContact: null, cueRails: 0, objectRailBalls: new Set() };
    this._preActive = new Set(
      this.world.balls.filter((b) => !b.isCue && b.active).map((b) => b.num),
    );
    this._pocketedIn = {};
    if (this.world.events.length < 64) {
      this.world.events.push({ type: 'strike', x: cue.x, y: cue.y, strength: p });
    }
    return true;
  }

  /** Логика прицеливания — та же калибровка, что прежде. */
  updateAim(frameDt, input) {
    const cue = this.world.balls[0];

    if (input.charging) {
      // Подготовка не начата (ЛКМ зажата, но beginCharge вышел рано —
      // подтверждение размещения битка или удар ещё невозможен):
      // натяжение не считаем, pullOrigin может отсутствовать.
      if (!this.charging || !this.pullOrigin) return;
      if (this.powerSource === 'slider') return; // сила ползунка установлена
      const fx = Math.cos(this.aim.angle), fy = Math.sin(this.aim.angle);
      const px = input.mouse.x - this.pullOrigin.x;
      const py = input.mouse.y - this.pullOrigin.y;
      const pull = -(px * fx + py * fy);
      this.aim.power = Math.max(0, Math.min(1, (pull - PULL_DEADZONE) / PULL_MAX));
      return;
    }

    // На таче мышь не должна перебивать вращение джойстиком: если
    // активен сенсорный регулятор, мышиный ввод игнорируется.
    const aimLocked = this.pullOrigin !== null;
    const touchSteering = !!(input?.stick?.left?.id != null
      || input?.stick?.right?.id != null || input?.charging);
    if (input.mouse.moved && input.mouse.inside && !touchSteering && !aimLocked) {
      const dx = input.mouse.x - cue.x, dy = input.mouse.y - cue.y;
      if (Math.hypot(dx, dy) > 1) this.aim.angle = Math.atan2(dy, dx);
      input.mouse.moved = false;
    }

    const ls = input.stick?.left;
    if (!aimLocked && ls && ls.id !== null) {
      const mag = Math.min(1, Math.hypot(ls.dx, ls.dy) / (ls.r ?? 60));
      if (mag > STICK_DEAD) {
        const desired = Math.atan2(ls.dy, ls.dx);
        let diff = desired - this.aim.angle;
        diff = Math.atan2(Math.sin(diff), Math.cos(diff));
        const sp = STICK_ROT_SPEED * Math.pow(mag, STICK_GAMMA);
        const maxStep = sp * frameDt;
        this.aim.angle += Math.max(-maxStep, Math.min(maxStep, diff));
      }
    }

    const keys = input.keys;
    const rot = (keys.has('ShiftLeft') || keys.has('ShiftRight')) ? 0.4 : 2.2;
    if (!aimLocked) {
      if (keys.has('ArrowLeft')) this.aim.angle -= rot * frameDt;
      if (keys.has('ArrowRight')) this.aim.angle += rot * frameDt;
    }
    if (keys.has('ArrowUp')) this.aim.power = Math.min(1, this.aim.power + 0.7 * frameDt);
    if (keys.has('ArrowDown')) this.aim.power = Math.max(0, this.aim.power - 0.7 * frameDt);
  }

  // ------------------------------ цикл ------------------------------

  update(frameDt, input) {
    if (this.state !== 'play' || !this.world) return;

    // ── таймер хода: 60 c на удар ─────────────────────────────────────
    // Тикает только в 'play' (пауза/решения/завершение — стоп). Один
    // истёкший лимит → ровно один переход хода (armed снимается до
    // применения, затем ход соперника получает новый полный лимит).
    // В online локально только отображение: авторитет — сервер (state:sync).
    const tt = this.turnTime;
    if (tt.armed && this.match && !this.match.pending && !this.match.over) {
      tt.remainingMs -= frameDt * 1000;
      if (tt.remainingMs <= 0) {
        if (this.net) {
          tt.remainingMs = 0; // ждём авторитетный state:sync от сервера
        } else {
          tt.armed = false;   // one-shot: без повторной обработки истечения
          const res = applyTurnTimeout(this.match);
          if (res.ok) {
            this.match = res.state;
            tt.remainingMs = TURN_TIME_MS;
            tt.armed = true;
            this.onNotice?.(t('rules.noticeTurnTimeout'));
          }
        }
      }
    }

    // размещение битка: предпросмотр мышью (палец — через canvas-события init)
    if (this.placing) {
      const touchSteering = !!(input?.stick?.left?.id != null
        || input?.stick?.right?.id != null || input?.charging);
      if (input?.mouse?.moved && input.mouse.inside && !touchSteering) {
        this.previewCue(input.mouse.x, input.mouse.y);
      }
      if (input?.mouse?.moved) input.mouse.moved = false;
      return; // физика стоит, удар недоступен до подтверждения
    }

    if (input && this.isAiming) this.updateAim(frameDt, input);

    // Объявление (manualCall) сохраняется до удара — по WPA оно обязано
    // «дожить» до выполненного удара, включая комбинации (прицельный шар
    // может отличаться от объявленного). Изменить/отменить его можно
    // прямо на столе: клик по другому шару заменяет, повторный по
    // выбранному — снимает выбор.

    const settled = updateWorld(this.world, frameDt);

    // события 'pocket' → pocketedIn (main.js разберёт те же события для звука).
    // Защитная инициализация: в онлайн-режиме базовый shoot() не вызывается
    // (удар — намерение серверу), а карманные события из локального реплея
    // могут обрабатываться здесь после отката/таймаута.
    this._pocketedIn ??= {};
    for (const ev of this.world.events) {
      if (ev.type === 'pocket' && ev.num != null) {
        const idx = this.world.table.pockets.findIndex(
          (p) => p.x === ev.x && p.y === ev.y,
        );
        if (idx >= 0) this._pocketedIn[ev.num] = idx;
      }
    }

    if (settled && this.shotInProgress) this.finishShot();
  }

  /** Сформировать ShotReport из данных физики (используется всеми режимами). */
  _buildReport() {
    const trace = this.world.trace ?? { firstContact: null, cueRails: 0, objectRailBalls: new Set() };
    const pocketed = [...this._preActive]
      .filter((n) => {
        const b = this.world.balls[n]; // balls[n] — шар с номером n (индекс = номер)
        return b && !b.active;
      });
    const cuePocketed = !this.world.balls[0].active;
    // called: зафиксирован в момент удара (shoot/executeShot) — ручное
    // объявление или очевидный удар по ДО-ударной геометрии прицела.
    return {
      firstContact: trace.firstContact,
      pocketed,
      pocketedIn: { ...this._pocketedIn },
      cuePocketed,
      cueOffTable: false,  // борта непроницаемы — вылет исключён физикой
      objectOffTable: [],
      railsAfterContact: { cue: trace.cueRails, object: trace.objectRailBalls.size },
      called: this._shotCall ?? null,
    };
  }

  /** Сформировать отчёт и передать движку правил (матчевые режимы). */
  finishShot() {
    this.shotInProgress = false;
    const report = this._buildReport();
    this.manualCall = null;
    this._shotCall = null;
    this.callPick = null;
    this.world.trace = null;

    const { state: next, result } = applyShot(this.match, report);
    this.match = next;
    this.strokes = next.shotCount;
    // причина фола — для HUD; сбрасывается следующим ударом без фола
    this.lastFoul = result.foul ? result.foulReason : null;

    // физические последствия решений движка правил
    if (next.eightSpotted) this._respotEight();
    if (next.over) {
      this.matchResult = { ...next.over };
      this.setState('match-over');
      return;
    }
    // новый ход у (возможно, того же) игрока — полный лимит времени;
    // pending (решение) замораживает таймер до разрешения
    this.turnTime = { remainingMs: TURN_TIME_MS, armed: !next.pending };
    if (next.ballInHand != null && !next.pending) this._reviveCueForPlacement();
  }

  /** Физически выставить восьмёрку на точку (после respot на разбое). */
  _respotEight() {
    const eight = this.world.balls[8]; // balls[i] — шар номер i+1
    const others = this.world.balls.filter((b) => b !== eight && b.active && !b.sinking);
    const pos = spotEight(others);
    eight.active = true; eight.sinking = null; eight.vx = 0; eight.vy = 0; eight._lip = false;
    eight.x = pos.x; eight.y = pos.y;
    this.world.sleeping = false;
  }

  // ------------------------- решения игрока -------------------------

  /**
   * Ожидаемое решение (для UI): { title, options: [{ label, action }] } | null.
   * Решение принимает ТЕКУЩИЙ игрок (см. rules.js: при 8-й на разбое —
   * бьющий, а со скрэтчем — соперник; при фоле разбоя — соперник;
   * при выборе группы — бьющий).
   */
  getDecision() {
    const p = this.match?.pending;
    if (!p) return null;
    if (p.type === 'break-eight') {
      return {
        title: p.scratch
          ? t('rules.decisionBreakEightScratch')
          : t('rules.decisionBreakEight'),
        options: [
          { label: t('rules.decisionRespot'), action: 'respot' },
          { label: t('rules.decisionRerack'), action: 'rerack' },
        ],
      };
    }
    if (p.type === 'break-foul') {
      return {
        title: t('rules.decisionBreakFoul'),
        options: [
          { label: t('rules.decisionAccept'), action: 'accept' },
          { label: t('rules.decisionRerack'), action: 'rerack' },
        ],
      };
    }
    if (p.type === 'group-choice') {
      return {
        title: t('rules.decisionGroupChoice'),
        options: [
          { label: t('rules.decisionSolids'), action: GROUPS.SOLIDS },
          { label: t('rules.decisionStripes'), action: GROUPS.STRIPES },
        ],
      };
    }
    return null;
  }

  /** Применить решение текущего игрока (кнопки панели решения). */
  resolveDecision(action) {
    const p = this.match?.pending;
    if (!p) return false;
    // «Переиграть разбой» — полная новая расстановка: пересоздаётся и
    // матч, и МИР (иначе партия играется на «мёртвом» столе, где забитые
    // при разбое шары остаются неактивными).
    if (action === 'rerack' && (p.type === 'break-eight' || p.type === 'break-foul')) {
      this.startMatch();
      return true;
    }
    let res;
    if (p.type === 'break-eight') res = resolveBreakEight(this.match, action);
    else if (p.type === 'break-foul') res = resolveBreakFoul(this.match, action);
    else if (p.type === 'group-choice') res = chooseGroup(this.match, action);
    else return false;
    if (!res.ok) return false;
    this.match = res.state;
    if (this.match.eightSpotted) this._respotEight();
    if (!this.match.pending && !this.match.over) {
      // решение принято — новый ход с полным лимитом времени
      this.turnTime = { remainingMs: TURN_TIME_MS, armed: true };
    }
    if (this.match.ballInHand != null && !this.match.pending && !this.match.over) {
      this._reviveCueForPlacement();
    }
    return true;
  }

  /**
   * Имя игрока для HUD (переопределяется режимами). Человек — сохранённое
   * имя (american8_player_name), иначе «Игрок»; бот — «Компьютер».
   */
  playerName(idx) {
    const p = this.players[idx] ?? 'human';
    if (p === 'bot') return t('computer.playerName');
    if (p === 'remote') return t('computer.remoteName');
    return Storage.getPlayerName?.() ?? t('practice.playerName');
  }

  /** Текст статуса для HUD (с точки зрения ЛОКАЛЬНОГО игрока). */
  statusText() {
    if (!this.match) return '';
    if (this.match.over) {
      // перспектива: локальный игрок (online — net.myIndex), иначе человек — игрок 0
      const me = this.net?.myIndex ?? 0;
      return this.match.over.winner === me ? t('rules.statusVictory') : t('rules.statusDefeat');
    }
    if (this.match.pending) return this.getDecision()?.title ?? '';
    if (this.placing) {
      return this.match.ballInHand === 'kitchen'
        ? t('rules.statusBallInHandKitchen')
        : t('rules.statusBallInHandAnywhere');
    }
    if (isOnEight(this.match)) return t('rules.statusOnEight');
    if (this.match.phase === 'break') return t('rules.statusBreak');
    if (this.match.phase === 'open') return t('rules.statusOpen');
    return this.match.groups[this.match.currentPlayer] === GROUPS.SOLIDS
      ? t('rules.statusSolids') : t('rules.statusStripes');
  }

  // ------------------------- интеграция с main.js -------------------------

  /**
   * Подключение canvas-событий размещения битка для касаний
   * (десктопное размещение идёт через мышь: preview в update, ЛКМ — confirm).
   * canvas может отсутствовать (тесты) — тогда метод ничего не делает.
   */
  init(canvas, input) {
    if (!canvas || !input) return;
    this._input = input;
    const move = (e) => {
      if (e.pointerType !== 'touch' || !this.placing) return;
      const p = input.designFromClient(e.clientX, e.clientY);
      this.previewCue(p.x, p.y);
      // Позиция пальца для канвас-руки Ball-in-Hand: CSS-курсор на сенсоре
      // не виден, рука рисуется в render() (renderer.cueHandHint).
      this._cueTouch = { x: p.x, y: p.y };
    };
    canvas.addEventListener('pointerdown', move);
    canvas.addEventListener('pointermove', move);
    const end = (e) => {
      if (e.pointerType !== 'touch') return;
      if (this.placing) this.confirmCue();
      this._cueTouch = null; // палец убрали — рука снова открытая (у битка)
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    // Call Shot на сенсорном экране: касание шара выбирает его, касание
    // лузы (при выбранном шаре) завершает объявление; остальной стол —
    // обычное управление
    const tap = (e) => {
      if (e.pointerType !== 'touch' || !this.canCall()) return;
      const p = input.designFromClient(e.clientX, e.clientY);
      if (this.callSelectBall(p.x, p.y)) return;
      this.callSelectPocket(p.x, p.y);
    };
    canvas.addEventListener('pointerdown', tap);
  }
}

// Конец модуля (все импорты — в начале файла).
