/**
 * practice.js — Free Practice: свободная тренировка American 8-Ball.
 *
 * Один игрок на стандартном столе 8-Ball: свободное разбивание, отработка
 * ударов и комбинаций. Строгие правила партии НЕ применяются:
 *  - нет фолов, назначения групп, Call Shot и счёта партий;
 *  - можно забивать любые шары в любые лузы;
 *  - при скрэтче биток возвращается на исходную точку (центр дома);
 *  - забитые шары остаются в лузах;
 *  - «Новая расстановка» — перезапуск стола одной кнопкой.
 *
 * Тренировка по правилам — отдельный режим: js/practice-rules.js.
 * Физика и управление — те же модули, что и в матчевых режимах.
 */

import { EightBallGame, TURN_TIME_MS } from './eightball/game.js';
import { respawnCue } from './physics.js';
import { t } from './i18n.js';

export class PracticeGame extends EightBallGame {
  constructor() {
    super({ callShot: false, players: ['human', 'human'] });
    this.mode = 'practice';
    this.match = null; // правила партии в свободной игре не используются
  }

  /** Новая расстановка (полный перезапуск стола). */
  startMatch(seed = (Date.now() & 0xffffffff)) {
    super.startMatch(seed);
    this.match = null; // строгие правила не применяются
    // соревновательный таймер хода в тренировке не используется
    this.turnTime = { remainingMs: TURN_TIME_MS, armed: false };
  }

  /** Удар возможен всегда, когда всё стоит (нет матчевых ограничений). */
  get isAiming() {
    return this.state === 'play' && this.world != null && !this.shotInProgress;
  }

  /**
   * Завершение удара: без правил, только возврат битка при скрэтче.
   * Когда забиты ВСЕ 15 прицельных шаров — тренировка завершается
   * автоматически (state 'match-over' блокирует дальнейшие удары до
   * новой расстановки; экран завершения предлагает «Новая партия»/меню).
   */
  finishShot() {
    this.shotInProgress = false;
    this.world.trace = null;
    this.manualCall = null;
    if (!this.world.balls[0].active) {
      respawnCue(this.world); // центр дома; свободные точки ищет физика
    }
    if (this.ballsRemaining() === 0) {
      this.matchResult = { winner: 0, reason: 'practice-complete' };
      this.setState('match-over');
    }
  }

  /** Статус для HUD. */
  statusText() {
    if (!this.world) return '';
    const left = this.world.balls.filter((b) => !b.isCue && b.active).length;
    return left === 0 ? t('practice.statusClean') : t('practice.statusFree');
  }

  /** Осталось шаров на столе (для HUD). */
  ballsRemaining() {
    return this.world ? this.world.balls.filter((b) => !b.isCue && b.active).length : 0;
  }
}
