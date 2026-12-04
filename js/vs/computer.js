/**
 * vs/computer.js — режим «Игра против компьютера» (Vs Computer).
 *
 * Человек (игрок 1) против бота (js/bot/bot.js) по полным правилам WPA.
 * Бот действует на своём ходу: размещает биток при ball in hand, выбирает
 * шар/лузу/силу (chooseShot), выполняет удар через executeShot и разрешает
 * pending-ситуации (choosePendingAction). Пауза перед ходом бота — чтобы
 * ход читался как ход соперника, а не мгновенная реакция.
 *
 * Правила и физика — те же модули, что у человека: бот соблюдает те же
 * ограничения (легальный первый контакт, call shot, ball in hand).
 */

import { EightBallGame } from '../eightball/game.js';
import { chooseShot, chooseCuePlacement, choosePendingAction } from '../bot/bot.js';
import { canPlaceCue, placeCue } from '../eightball/rules.js';
import { t } from '../i18n.js';
import { Storage } from '../storage.js';

export class VsComputerGame extends EightBallGame {
  /**
   * @param {object} opts
   * @param {string} opts.difficulty — 'easy' | 'medium' | 'hard' (js/bot/bot.js)
   */
  constructor({ difficulty = 'medium' } = {}) {
    super({ callShot: true, players: ['human', 'bot'] });
    this.mode = 'vs';
    this.difficulty = difficulty;
    this.botThinkDelay = 0.8; // пауза «раздумий» бота, с
    this._botTimer = 0;
    this._resetLoopTimer = false;
  }

  update(dt, input) {
    super.update(dt, input);
    this.updateBot(dt);
  }

  /** Ход бота: ожидание → решение → размещение битка → удар. */
  updateBot(dt) {
    if (this.state !== 'play' || !this.match || this.match.over) { this._botTimer = 0; return; }
    if (this.players[this.match.currentPlayer] !== 'bot') { this._botTimer = 0; return; }
    if (this.shotInProgress) { this._botTimer = 0; return; }

    // pending-решение (8-я на разбое, фол разбоя, выбор группы)
    if (this.match.pending) {
      this._botTimer += dt;
      if (this._botTimer > 0.6) {
        this._botTimer = 0;
        this.resolveDecision(choosePendingAction(this.match));
      }
      return;
    }

    this._botTimer += dt;
    if (this._botTimer < this.botThinkDelay) return;
    this._botTimer = 0;
    this.performBotMove();
  }

  /** Один шаг хода бота. Вызывается, когда стол в покое и ход бота. */
  performBotMove() {
    const opts = { difficulty: this.difficulty };
    // ball in hand: выбрать позицию и разместить биток
    if (this.match.ballInHand != null) {
      this.botPlaceCue(opts);
    }
    const shot = chooseShot(this.world, this.match, opts);
    if (!shot) return; // легальных шаров нет (не должно происходить по WPA)
    this.executeShot(shot.angle, shot.power, shot.call);
    this._resetLoopTimer = true;
  }

  /** Размещение битка ботом при ball in hand. */
  botPlaceCue(opts = {}) {
    const pos = chooseCuePlacement(this.world, this.match, canPlaceCue, opts);
    if (pos) {
      const res = placeCue(this.match, pos.x, pos.y, this._objectBalls());
      if (res.ok) {
        this.match = res.state;
        this.world.sleeping = false;
        return;
      }
    }
    // крайний случай: ближайшая допустимая точка к центру зоны
    const p = this.world.table.points;
    const kitchen = this.match.ballInHand === 'kitchen';
    const hx = p[0].x + (p[2].x - p[0].x) / 4;
    const cands = kitchen
      ? [{ x: (p[0].x + hx) / 2, y: 360 }, { x: p[0].x + 60, y: 260 }, { x: p[0].x + 60, y: 460 }]
      : [{ x: 640, y: 360 }, { x: 500, y: 260 }, { x: 500, y: 460 }];
    for (const c of cands) {
      const res = placeCue(this.match, c.x, c.y, this._objectBalls());
      if (res.ok) {
        this.world.balls[0].x = c.x;
        this.world.balls[0].y = c.y;
        this.match = res.state;
        this.world.sleeping = false;
        return;
      }
    }
  }

  /** Имя игрока для HUD: человек — сохранённое имя, бот — «Компьютер». */
  playerName(idx) {
    return idx === 0
      ? (Storage.getPlayerName?.() ?? t('practice.playerName'))
      : t('computer.playerName');
  }

  /** Название сложности (для HUD/экранов). */
  difficultyLabel() {
    return {
      easy: t('computer.diffEasy'),
      medium: t('computer.diffMedium'),
      hard: t('computer.diffHard'),
    }[this.difficulty] ?? t('computer.diffMedium');
  }
}
