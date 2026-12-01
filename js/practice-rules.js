/**
 * practice-rules.js — Rules Practice: одиночная тренировка ПО ПРАВИЛАМ.
 *
 * ВАЖНО: это ТРЕНИРОВОЧНЫЙ вариант, а не официальный матч WPA.
 * Официальная двухсторонняя партия — EightBallGame + rules.js без изменений
 * (Vs Computer, Online). Здесь тот же движок проверки фолов (checkFoul из
 * rules.js — определения фолов едины), но поток одиночный:
 *
 *  - один игрок, смены ходов и соперника нет;
 *  - стол всегда «открыт»: первым контактом может быть любой объектный шар;
 *  - Call Shot не требуется, но доступен добровольно (как в матче):
 *    выбор шара и лузы прямо на столе; объявление проверяется движком;
 *  - фол (скрэтч, промах, чужой первый контакт, нет борта после контакта)
 *    → шар в руке (после разбоя — за линией дома);
 *  - задача: забить ВСЕ объектные шары, затем восьмёрку;
 *  - восьмёрка раньше времени / с фолом / со скрэтчем → выставляется на
 *    точку, шар в руке (поражения в тренировке нет);
 *  - восьмёрка после расчистки стола → «Тренировка завершена».
 */

import { EightBallGame } from './eightball/game.js';
import { applyShot } from './eightball/rules.js';
import { respawnCue } from './physics.js';

export class RulesPracticeGame extends EightBallGame {
  constructor() {
    super({ callShot: true, players: ['human', 'human'] });
    this.mode = 'practice-rules';
  }

  /** Новая расстановка (полный перезапуск стола). */
  startMatch(seed = (Date.now() & 0xffffffff)) {
    super.startMatch(seed); // создаёт свежий match: phase 'break', биток в доме
    this.lastFoul = null;
  }

  /** Завершение удара: одиночные правила тренировки. */
  finishShot() {
    this.shotInProgress = false;
    const report = this._buildReport();
    // Объявление добровольное: если игрок объявил — движок проверит
    // соответствие, иначе удар обрабатывается как обычный.
    this.manualCall = null;
    this.callPick = null;
    this.world.trace = null;

    const prev = this.match;
    const clearedBefore = prev.remaining.solids.length === 0
      && prev.remaining.stripes.length === 0;
    // Когда все объектные шары забиты, восьмёрка — легальная цель. Движок
    // правил считает 8-ю легальной, когда группа игрока расчищена, поэтому
    // передаём ему состояние «игроку остался только 8-й шар». Определения
    // фолов при этом те же (тот же checkFoul внутри applyShot).
    const forRules = clearedBefore
      ? { ...prev, phase: 'play', groups: ['solids', 'stripes'] }
      : prev;

    const { state: next, result } = applyShot(forRules, report);
    const s = next;

    const cleared = () =>
      s.remaining.solids.length === 0 && s.remaining.stripes.length === 0;

    // ── восьмёрка: тренировочная логика (без поражений) ──
    const eightGone = report.pocketed.includes(8)
      || (report.objectOffTable ?? []).includes(8);
    if (eightGone) {
      const legalEight = cleared() && !result.foul && !report.cuePocketed;
      if (legalEight) {
        s.over = { winner: 0, reason: 'training-complete' };
        s.phase = 'over';
        this.match = s;
        this.strokes = s.shotCount;
        this.matchResult = { winner: 0, reason: 'training-complete' };
        this.lastFoul = null;
        this.setState('match-over');
        return;
      }
      // раньше времени / фол / скрэтч — выставить на точку, шар в руке
      s.over = null;
      s.pending = null;
      s.phase = 'open';
      s.currentPlayer = 0;
      s.groups = [null, null];
      s.ballInHand = 'anywhere';
      this.match = s;
      this.strokes = s.shotCount;
      this.lastFoul = report.cuePocketed ? 'scratch' : result.foulReason;
      this._respotEight();
      if (!this.world.balls[0].active) this._reviveCueForPlacement();
      return;
    }

    // ── обычный удар: без смены игрока, без групп, стол всегда открыт ──
    s.currentPlayer = 0;
    s.pending = null;          // решения (выбор группы и пр.) в тренировке нет
    s.groups = [null, null];
    s.phase = 'open';
    if (result.foul) {
      // движок уже назначил ball in hand ('kitchen' на разбое, иначе anywhere)
      this.lastFoul = result.foulReason;
      s.ballInHand = s.ballInHand ?? 'anywhere';
    } else {
      this.lastFoul = null;
      s.ballInHand = null;
    }
    this.match = s;
    this.strokes = s.shotCount;

    if (s.ballInHand != null) {
      if (!this.world.balls[0].active) this._reviveCueForPlacement();
    } else if (!this.world.balls[0].active) {
      respawnCue(this.world); // страховка (не должна происходить: скрэтч → фол)
    }
  }

  /** Свободный от правил контроль: игрок всегда может действовать. */
  get isAiming() {
    return this.state === 'play' && this.world != null && !this.shotInProgress
      && !this.placing;
  }

  /** Осталось объектных шаров на столе (для HUD). */
  ballsRemaining() {
    return this.world
      ? this.world.balls.filter((b) => !b.isCue && b.active && !b.sinking).length
      : 0;
  }

  /** Восьмёрка легальна, когда все объектные шары забиты. */
  isOnEight() {
    if (!this.match) return false;
    return this.match.remaining.solids.length === 0
      && this.match.remaining.stripes.length === 0;
  }

  /** Статус для HUD. */
  statusText() {
    if (!this.world) return '';
    if (this.match?.over) return 'Тренировка завершена!';
    if (this.match?.ballInHand != null) {
      return this.match.ballInHand === 'kitchen'
        ? 'Шар в руке: поставьте биток за линией дома'
        : 'Шар в руке: поставьте биток в любую точку';
    }
    return this.isOnEight()
      ? 'Осталась восьмёрка — забейте её!'
      : 'Забейте все шары, затем восьмёрку';
  }

  /** Имя игрока: тренировка одиночная. */
  playerName() { return 'Игрок'; }
}
