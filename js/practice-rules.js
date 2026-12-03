/**
 * practice-rules.js — Rules Practice: одиночная партия ПО ПРАВИЛАМ
 * American 8-Ball (WPA). Тот же чистый движок правил, что в матчевых
 * режимах (EightBallGame + rules.js: applyShot/checkFoul), но поток
 * одиночный — ход НИКОГДА не переходит другому игроку:
 *
 *  - обычный начальный разбой (биток в доме);
 *  - после разбоя стол открыт; группа solids/stripes назначается движком
 *    по первому результативному легальному удару; при забитии шаров обеих
 *    групп выбор решается автоматически по первому забитому шару
 *    (выбирать некому — соперника в тренировке нет);
 *  - фолы (скрэтч, промах, чужой первый контакт, нет борта) → шар в руке
 *    у того же игрока (после разбоя — за линией дома);
 *  - после очистки своей группы восьмёрка — финальная обязательная цель;
 *  - восьмёрка раньше времени / с фолом / скрэтчем / за пределами стола —
 *    поражение по обычным правилам; легальная восьмёрка — победа;
 *  - восьмёрка на разбое (WPA 4.9) — не поражение: выставляется на точку;
 *  - фиктивного соперника нет, смена хода не отображается.
 */

import { EightBallGame, TURN_TIME_MS } from './eightball/game.js';
import {
  applyShot, resolveBreakEight, resolveBreakFoul, chooseGroup, GROUPS,
} from './eightball/rules.js';
import { isSolids } from './eightball/table.js';
import { respawnCue } from './physics.js';
import { t } from './i18n.js';

export class RulesPracticeGame extends EightBallGame {
  constructor() {
    super({ callShot: true, players: ['human', 'human'] });
    this.mode = 'practice-rules';
  }

  /** Новая расстановка (полный перезапуск стола). */
  startMatch(seed = (Date.now() & 0xffffffff)) {
    super.startMatch(seed); // создаёт свежий match: phase 'break', биток в доме
    this.lastFoul = null;
    // соревновательный таймер хода в тренировке не используется
    this.turnTime = { remainingMs: TURN_TIME_MS, armed: false };
  }

  /** Завершение удара: одиночный поток правил (ход не переходит). */
  finishShot() {
    this.shotInProgress = false;
    const report = this._buildReport();
    this.manualCall = null;
    this.callPick = null;
    this.world.trace = null;

    let { state: s, result } = applyShot(this.match, report);

    // ── восьмёрка на разбое (WPA 4.9): не поражение — тренировочное
  //    решение без соперника: выставить на точку и продолжить ──
    if (s.pending?.type === 'break-eight') {
      const scratch = s.pending.scratch;
      s = resolveBreakEight(s, 'respot').state;
      this._respotEight();
      s.currentPlayer = 0;
      if (scratch) {
        s.ballInHand = 'kitchen';
        this._reviveCueForPlacement();
      }
      this.match = s;
      this.strokes = s.shotCount;
      this.lastFoul = null;
      return;
    }

    // ── фол разбоя: решение «соперника» принимает сам игрок — играть
    //    с позиции (шар в руке за линией дома); переигровка не нужна ──
    if (s.pending?.type === 'break-foul') {
      s = resolveBreakFoul(s, 'accept').state;
    }

    // ── выбор группы: забиты шары обеих групп — в одиночной тренировке
    //    группа назначается по ПЕРВОМУ забитому шару ──
    if (s.pending?.type === 'group-choice') {
      const first = report.pocketed.find((n) => n !== 8) ?? 1;
      s = chooseGroup(s, isSolids(first) ? GROUPS.SOLIDS : GROUPS.STRIPES).state;
    }

    // ── победа и поражение — по обычным правилам восьмёрки ──
    if (s.over) {
      this.match = s;
      this.strokes = s.shotCount;
      this.matchResult = { ...s.over };
      this.lastFoul = null;
      this.setState('match-over');
      return;
    }

    // ── одиночный поток: движок двухигроковой, но «соперник» существует
    //    только внутри состояния правил. Ход всегда возвращается игроку;
    //    ball in hand после фола остаётся у этого же игрока. ──
    s.currentPlayer = 0;
    this.match = s;
    this.strokes = s.shotCount;
    this.lastFoul = result.foul ? result.foulReason : null;

    if (s.ballInHand != null) {
      if (!this.world.balls[0].active) this._reviveCueForPlacement();
    } else if (!this.world.balls[0].active) {
      respawnCue(this.world); // страховка (скрэтч всегда даёт фол и ball in hand)
    }
  }

  /** Осталось объектных шаров на столе (для HUD). */
  ballsRemaining() {
    return this.world
      ? this.world.balls.filter((b) => !b.isCue && b.active && !b.sinking).length
      : 0;
  }

  /** Имя игрока: тренировка одиночная. */
  playerName() { return t('practice.playerName'); }
}
