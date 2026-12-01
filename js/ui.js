/**
 * ui.js — экраны, меню, HUD. Все тексты — на русском.
 * V2: самостоятельная игра American 8-Ball; главное меню — три режима
 * (Practice / Vs Computer / Online). Упоминаний Lunar Ball и кампании нет.
 */

import { STATE, MODES } from './states.js';
import { ballStyle8 } from './renderer.js';

const SCREEN_BY_STATE = {
  [STATE.MENU]: 'screen-menu',
  [STATE.PRACTICE_SELECT]: 'screen-practice',
  [STATE.DIFFICULTY]: 'screen-difficulty',
  [STATE.ONLINE]: 'screen-online',
  [STATE.SETTINGS]: 'screen-settings',
  [STATE.ABOUT]: 'screen-about',
  [STATE.PLAY]: 'hud',
  [STATE.PAUSE]: 'screen-pause',
  [STATE.MATCH_OVER]: 'screen-match-over',
};

export const UI = {
  game: null,
  storage: null,
  els: {},
  onModeSwitch: null, // обратный вызов main.js: выбор режима из главного меню

  init(game, storage, audio) {
    this.game = game;
    this.storage = storage;
    this.audio = audio;

    this.els = {
      hud: document.getElementById('hud'),
      hudLevel: document.getElementById('hud-level'),
      hudStrokes: document.getElementById('hud-strokes'),
      hudBalls: document.getElementById('hud-balls'),
      powerFill: document.getElementById('power-fill'),
      powerLabel: document.getElementById('power-label'),
      setVolume: document.getElementById('set-volume'),
      setMute: document.getElementById('set-mute'),
      setSfx: document.getElementById('set-sfx'),
      setSfxVolume: document.getElementById('set-sfx-volume'),
      setMusic: document.getElementById('set-music'),
      setMusicVolume: document.getElementById('set-music-volume'),
      setQuality: document.getElementById('set-quality'),
      setAim: document.getElementById('set-aim'),
      // 8-Ball HUD
      hudPanel: document.getElementById('hud-panel'),
      hudEbStatus: document.getElementById('hud-eb-status'),
      hudEbBalls: document.getElementById('hud-eb-balls'),
      hudEbEight: document.getElementById('hud-eb-eight'),
      hudEbP0: document.getElementById('hud-eb-p0'),
      hudEbP1: document.getElementById('hud-eb-p1'),
      toast: document.getElementById('game-toast'),
      ebDecision: document.getElementById('eb-decision'),
      ebDecisionTitle: document.getElementById('eb-decision-title'),
      ebDecisionButtons: document.getElementById('eb-decision-buttons'),
      moTitle: document.getElementById('mo-title'),
      moWinner: document.getElementById('mo-winner'),
      moLoser: document.getElementById('mo-loser'),
      moReason: document.getElementById('mo-reason'),
      moStats: document.getElementById('mo-stats'),
      // онлайн
      onStatus: document.getElementById('online-status'),
      onSearch: document.getElementById('online-search'),
      onRooms: document.getElementById('online-rooms'),
      lobbyPage: document.getElementById('lobby-page'),
      // серия и реванш
      seriesScore: document.getElementById('series-score'),
      seriesMe: document.getElementById('series-me'),
      seriesOp: document.getElementById('series-op'),
      moSeries: document.getElementById('mo-series'),
      rematchBtn: document.getElementById('btn-rematch'),
      rematchStatus: document.getElementById('rematch-status'),
      rematchOffer: document.getElementById('rematch-offer'),
      rematchOfferText: document.getElementById('rematch-offer-text'),
      rematchOfferScore: document.getElementById('rematch-offer-score'),
    };

    this.bindActions();
    game.onStateChange = (s) => this.onState(s);
    // реактивный поиск по коду комнаты (без кнопки)
    this._searchTimer = null;
    this.els.onSearch?.addEventListener('input', () => {
      if (this._searchTimer) clearTimeout(this._searchTimer);
      const value = this.els.onSearch.value;
      this._searchTimer = setTimeout(() => {
        this._searchTimer = null;
        this.game?.searchRooms?.(value);
      }, 200);
    });
  },

  /** Полноэкранный режим (кнопка ⛶ в HUD). Вход сопровождаем локом
   *  landscape — на Android это убирает адресную строку и не даёт игре
   *  свернуться в портрет; на iOS lock не поддерживается — там остаётся
   *  подсказка «поверните устройство». */
  async toggleFullscreen() {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        return;
      }
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    } catch { /* жест не подошёл или API нет — молча */ }
    try {
      if (screen.orientation && typeof screen.orientation.lock === 'function') {
        await screen.orientation.lock('landscape');
      }
    } catch { /* iOS и некоторые браузеры: лок не поддерживается */ }
  },

  /** Все кнопки размечены data-action в index.html. */
  bindActions() {
    document.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.audio?.click();
        this.handleAction(btn.dataset.action, btn);
      });
    });
  },

  handleAction(action, btn) {
    const g = this.game;
    switch (action) {
      case 'mode-practice': this.onModeSwitch?.(MODES.PRACTICE); break;
      case 'practice-free':  this.onModeSwitch?.(MODES.PRACTICE_FREE); break;
      case 'practice-rules': this.onModeSwitch?.(MODES.PRACTICE_RULES); break;
      case 'mode-vs':       this.onModeSwitch?.(MODES.VS); break;
      case 'mode-online':   this.onModeSwitch?.(MODES.ONLINE); break;
      case 'diff-easy':     this.onDifficultySelect?.('easy'); break;
      case 'diff-medium':   this.onDifficultySelect?.('medium'); break;
      case 'diff-hard':     this.onDifficultySelect?.('hard'); break;
      case 'settings':      g.setState(STATE.SETTINGS); this.loadSettingsForm(); break;
      case 'about':         g.setState(STATE.ABOUT); break;
      case 'back-to-menu':  this.onModeSwitch?.(null); break; // null → главное меню
      case 'pause':         g.pause(); break;
      case 'resume':        g.setState(STATE.PLAY); break;
      case 'restart':       g.restartLevel(); break;
      case 'fullscreen':    this.toggleFullscreen(); break;
      // онлайн
      case 'online-create':
        if (g.net?.roomId) break; // уже в комнате — создание заблокировано
        // блокируем кнопку сразу: двойной клик не отправит второй запрос
        if (btn) btn.disabled = true;
        g.createRoom?.();
        break;
      case 'lobby-join':
        if (g.net?.roomId) break; // вход в другую комнату заблокирован
        if (btn) btn.disabled = true;
        g.joinRoom?.(btn?.dataset?.room);
        break;
      case 'lobby-prev':
        g.requestLobbyRooms?.(Math.max(1, (g.lobby?.page ?? 1) - 1));
        break;
      case 'lobby-next':
        g.requestLobbyRooms?.((g.lobby?.page ?? 1) + 1);
        break;
      case 'online-leave':
        // выход из комнаты: при живом соединении остаёмся в лобби на том же
        // WebSocket (leaveRoom); иначе — полный разрыв и экран онлайн
        if (g.client?.status === 'open') {
          g.leaveRoom?.();
        } else {
          g.leave?.();
          g.setState?.(STATE.ONLINE);
        }
        break;
      case 'rematch-offer':
        if (btn) btn.disabled = true; // защита от повторных нажатий
        g.requestRematch?.();
        break;
      case 'rematch-accept':
        g.acceptRematch?.();
        break;
      case 'rematch-decline':
        g.declineRematch?.();
        break;
      default: break;
    }
  },

  onState(state) {
    document.querySelectorAll('.screen').forEach((el) => el.classList.add('hidden'));
    const id = SCREEN_BY_STATE[state];
    if (id) document.getElementById(id)?.classList.remove('hidden');
    if (id === 'hud') {
      // панель HUD стала видимой — пересчитать вид (резерв места под панелью)
      window.dispatchEvent(new Event('resize'));
    }
    if (state === STATE.PLAY) this.updateHUD();
    else this._hideToast(); // устаревшие сообщения не переживают смену экрана
    if (state === STATE.PAUSE) {
      // кнопка выхода из комнаты — только в онлайн-режиме (у игры есть net);
      // «НОВАЯ РАССТАНОВКА» в онлайне скрыта: расстановку задаёт сервер
      const online = !!this.game?.net;
      document.getElementById('btn-leave-room')?.classList.toggle('hidden', !online);
      document.querySelector('#screen-pause [data-action="restart"]')
        ?.classList.toggle('hidden', online);
    }
    if (state === STATE.MATCH_OVER) this.showMatchOver();
    else this._moSoundDone = false; // новый матч — звук победы снова доступен
    if (state === STATE.ONLINE) this.updateOnlineScreen();
    // счёт серии виден только в игровых состояниях
    if (state !== STATE.PLAY && state !== STATE.PAUSE && state !== STATE.MATCH_OVER) {
      this.els.seriesScore?.classList.add('hidden');
    }
    // музыка: приглушение в паузе, плавный возврат при продолжении
    this.audio?.setPaused?.(state === STATE.PAUSE);
  },

  /**
   * Завершение партии (Vs Computer / Online) или тренировки.
   * Победитель берётся ТОЛЬКО из matchResult.winner (идентификатор из
   * движка правил); на экране явно названы и победитель, и проигравший.
   */
  showMatchOver() {
    const g = this.game;
    const over = g.matchResult;
    const winner = over?.winner ?? 0;
    const reason = over?.reason ?? null;

    // тренировочные режимы: нет победы/поражения — есть результат тренировки
    if (g.mode === 'practice' || g.mode === 'practice-rules') {
      this.els.moTitle.textContent = 'ТРЕНИРОВКА ЗАВЕРШЕНА';
      this.els.moWinner?.classList.add('hidden');
      this.els.moLoser?.classList.add('hidden');
      this.els.moReason?.classList.add('hidden');
      this.els.moStats.textContent =
        `Все шары и восьмёрка забиты · Удары: ${g.strokes}`;
      this.audio?.win();
      return;
    }

    const winnerName = g.playerName?.(winner) ?? `Игрок ${winner + 1}`;
    const loserName = g.playerName?.(1 - winner) ?? `Игрок ${2 - winner}`;
    const me = g.net?.myIndex ?? 0; // локальный игрок (online), иначе человек — игрок 0
    const iWon = winner === me;

    // причина формулируется по факту: чей именно удар/нарушение привели
    // к результату — победитель забил ИЛИ проигравший нарушил
    const REASONS = {
      'eight-pocketed': `${winnerName} забил восьмёрку по правилам`,
      'eight-too-early': `${loserName} забил восьмёрку раньше времени`,
      'foul-on-eight': `${loserName} нарушил правила при забитии восьмёрки`,
      'eight-wrong-pocket': `${loserName} забил восьмёрку не в объявленную лузу`,
      'eight-off-table': `${loserName} выбил восьмёрку за пределы стола`,
    };

    this.els.moTitle.textContent = iWon ? 'ПОБЕДА' : 'ПОРАЖЕНИЕ';
    // победитель, проигравший и причина — отдельные читаемые строки
    this.els.moWinner?.classList.remove('hidden');
    this.els.moLoser?.classList.remove('hidden');
    this.els.moWinner.textContent = `Победил: ${winnerName}`;
    this.els.moLoser.textContent = `Проиграл: ${loserName}`;
    if (REASONS[reason]) {
      this.els.moReason?.classList.remove('hidden');
      this.els.moReason.textContent = REASONS[reason];
    } else {
      this.els.moReason?.classList.add('hidden');
    }
    this.els.moStats.textContent = `Удары: ${g.strokes}`;
    // звук победы — один раз на партию: модалка может перерисовываться
    // (повторный match:over/state:sync обновляют счёт серии на экране)
    if (iWon && !this._moSoundDone) {
      this.audio?.win();
      this._moSoundDone = true;
    }

    // ── Online: счёт серии, реванш; локальные действия скрыты (сервер
    // управляет новой партией; выход — только через лобби) ──
    const isOnline = !!g.net;
    this.els.moSeries?.classList.toggle('hidden', !isOnline);
    this.els.rematchBtn?.classList.toggle('hidden', !isOnline);
    document.getElementById('btn-mo-leave')?.classList.toggle('hidden', !isOnline);
    document.getElementById('btn-mo-menu')?.classList.toggle('hidden', isOnline);
    // ВАЖНО: data-action="restart" есть в ДВУХ экранах (пауза — «НОВАЯ
    // РАССТАНОВКА» и завершение — «НОВАЯ ПАРТИЯ»); селектор обязан быть
    // ограничен конкретным экраном, иначе скрывается первая попавшаяся
    // кнопка и «НОВАЯ ПАРТИЯ» остаётся видимой в онлайне.
    document.querySelector('#screen-match-over [data-action="restart"]')
      ?.classList.toggle('hidden', isOnline);
    // класс-гарантия: в онлайн-модалке локальные кнопки не показываются
    // ни в одном состоянии (включая окно предложения реванша)
    document.getElementById('screen-match-over')?.classList.toggle('mo-online', isOnline);
    if (isOnline) {
      this.updateSeriesScore(true, this.els.moSeries); // крупно на экране
      this.renderRematch(g.rematchOffer ?? null);
    }
  },

  /**
   * Счёт серии (Online): элемент панели HUD (между сторонами игроков) +
   * при needText — запись в текстовый элемент (экран завершения).
   * Принадлежность чисел — подписи имён сторон.
   */
  updateSeriesScore(visible, textEl = null) {
    const g = this.game;
    const show = !!visible && !!g?.net && Array.isArray(g?.series);
    this.els.seriesScore?.classList.toggle('hidden', !show);
    if (!show) return;
    const me = g.net.myIndex ?? 0;
    const my = g.series.find((s) => s.index === me)?.score ?? 0;
    const op = g.series.find((s) => s.index !== me)?.score ?? 0;
    this._setText(this.els.seriesMe, `${g.playerName?.(me) ?? 'ВЫ'} ${my}`);
    this._setText(this.els.seriesOp, `${op} ${g.playerName?.(1 - me) ?? 'СОПЕРНИК'}`);
    if (textEl) {
      this._setText(textEl, `СЧЁТ СЕРИИ  ${my} : ${op}`);
    }
  },

  /**
   * Блок реванша на экране завершения: offer от сервера
   * ({ by, fromMe, series }) или null (отмена/новая партия).
   */
  renderRematch(offer) {
    const g = this.game;
    const box = this.els.rematchOffer;
    const status = this.els.rematchStatus;
    const btn = this.els.rematchBtn;
    if (!box || !status || !btn) return;
    if (!offer) {
      box.classList.add('hidden');
      this.els.rematchOfferText && (this.els.rematchOfferText.textContent = '');
      this.els.rematchOfferScore && (this.els.rematchOfferScore.textContent = '');
      this._setText(status, '');
      status.classList.add('hidden');
      btn.disabled = false; // снова можно предложить
      return;
    }
    if (offer.fromMe) {
      box.classList.add('hidden');
      this._setText(status, 'Ждём согласия соперника…');
      status.classList.remove('hidden');
    } else {
      status.classList.add('hidden');
      this._setText(this.els.rematchOfferText, 'СОПЕРНИК ПРЕДЛАГАЕТ РЕВАНШ');
      const s = offer.series;
      if (Array.isArray(s)) {
        const me = g.net?.myIndex ?? 0;
        const my = s.find((x) => x.index === me)?.score ?? 0;
        const op = s.find((x) => x.index !== me)?.score ?? 0;
        this._setText(this.els.rematchOfferScore, `СЧЁТ СЕРИИ  ${my} : ${op}`);
      }
      box.classList.remove('hidden');
    }
  },

  updateHUD() {
    const g = this.game;
    if (!g.world) return;
    // счёт серии (только Online): постоянная строка под HUD
    if (g.net) this.updateSeriesScore(true);
    // индикатор силы удара: полоса + точное значение в процентах (общий)
    const p = g.aim ? g.aim.power : 0;
    this.els.powerFill.style.width = `${Math.round(p * 100)}%`;
    if (this.els.powerLabel) {
      this.els.powerLabel.textContent = `${Math.round(p * 100)}%`;
    }

    if (g.mode === 'practice') { this.updateHUDPractice(); return; }
    if (g.mode === 'practice-rules') { this.updateHUDRulesPractice(); return; }
    this.els.hudPanel?.classList.toggle('hud--eb', true);
    this.updateHUD8Ball();
  },

  /** Показать/скрыть 8-Ball-элементы HUD (HTML прячет их по умолчанию). */
  _setEbVisible(visible, { eight = true, players = true } = {}) {
    const els = ['hudEbStatus', 'hudEbBalls'];
    if (eight) els.push('hudEbEight');
    if (players) els.push('hudEbP0', 'hudEbP1');
    for (const k of els) this.els[k]?.classList.toggle('hidden', !visible);
  },

  updateHUDPractice() {
    const g = this.game;
    this._setText(this.els.hudLevel, 'СВОБОДНАЯ ТРЕНИРОВКА');
    this._setText(this.els.hudStrokes, `Удары: ${g.strokes}`);
    this._setText(this.els.hudBalls, `Шары: ${g.ballsRemaining?.() ?? 0}`);
    this.els.hudPanel?.classList.remove('hud--eb');
    this._setEbVisible(false);
    this.els.ebDecision?.classList.add('hidden');
  },

  /** HUD Rules Practice: одиночная тренировка по правилам (без ходов). */
  updateHUDRulesPractice() {
    const g = this.game;
    this._setText(this.els.hudLevel, 'ТРЕНИРОВКА ПО ПРАВИЛАМ');
    this._setText(this.els.hudStrokes, `Удары: ${g.strokes}`);
    this._setText(this.els.hudBalls, `Шары: ${g.ballsRemaining?.() ?? 0}`);
    this.els.hudPanel?.classList.toggle('hud--eb', true);
    this._setEbVisible(true, { players: false }); // игрок один — без сторон

    const s = g.match;
    const open = !s || (s.remaining.solids.length + s.remaining.stripes.length) > 0;
    this._setText(this.els.hudEbStatus, open ? 'ЗАБЕЙТЕ ВСЕ ШАРЫ' : 'ВОСЬМЁРКА');

    // мини-шары остатка (все объектные, без групп)
    const nums = s ? [...s.remaining.solids, ...s.remaining.stripes] : [];
    const key = `rp|${nums.join(',')}`;
    if (key !== this._ebBallsKey) {
      this._ebBallsKey = key;
      this.els.hudEbBalls.innerHTML = '';
      for (const n of nums) {
        const st = ballStyle8(n);
        const dot = document.createElement('span');
        dot.className = 'mini-ball ' + (st.type === 'stripe' ? 'stripe' : 'solid');
        dot.dataset.num = String(n);
        dot.title = String(n);
        dot.style.background = st.type === 'stripe'
          ? `linear-gradient(180deg, #f3f5fa 0 20%, ${st.base} 20% 80%, #f3f5fa 80% 100%)`
          : st.base;
        this.els.hudEbBalls.appendChild(dot);
      }
    }

    // сообщения: фол + статус тренировки (тост поверх игры, не в HUD)
    const foul = this.FOUL_TEXT[g.lastFoul] ?? null;
    const msg = [foul, g.statusText()].filter(Boolean).join(' · ');
    if (msg !== this._ebToastMsg) {
      this._ebToastMsg = msg;
      if (msg) this.showToast(msg);
    }

    this.els.ebDecision?.classList.add('hidden'); // решений (ходов) нет
  },

  /** Русский текст причины фола (коды — из rules.js checkFoul). */
  FOUL_TEXT: {
    'scratch': 'Биток в лузе — фол',
    'no-contact': 'Промах — фол',
    'wrong-first-contact': 'Фол: первым задет чужой шар',
    'no-rail-after-contact': 'Фол: нет касания борта',
    'cue-off-table': 'Фол: биток за столом',
    'ball-off-table': 'Фол: шар за столом',
    'illegal-break': 'Фол: неправильный разбой',
  },

  /**
   * HUD 8-Ball (Vs Computer / Online). Все данные — из состояния правил,
   * без собственного подсчёта. Обновление DOM — только при изменении.
   */
  updateHUD8Ball() {
    const g = this.game;
    this._setText(this.els.hudLevel, 'АМЕРИКАНСКАЯ 8-КА');
    this._setText(this.els.hudStrokes, `Удары: ${g.strokes}`);

    const s = g.match;
    if (!s) return;
    if (s !== this._ebToastMatch) { this._ebToastMatch = s; this._ebToastMsg = null; }
    this._setEbVisible(true);

    // ── чей ход ──
    const turn = g.playerName?.(s.currentPlayer) ?? `Игрок ${s.currentPlayer + 1}`;
    this._setText(this.els.hudBalls, `Ход: ${turn}`);

    // ── постоянные стороны игроков: группа каждого — на своей стороне HUD
    // (позиция чипа привязана к индексу игрока и НЕ меняется при смене
    // хода; подсвечен только активный). Распределение групп приходит из
    // авторитетного состояния (rules.js → state:sync) — у обоих клиентов
    // оно одинаковое ──
    const GROUP_TEXT = { solids: 'СПЛОШНЫЕ', stripes: 'ПОЛОСАТЫЕ' };
    const chipText = (idx) => {
      const grp = s.groups?.[idx] ?? null;
      const name = g.playerName?.(idx) ?? `Игрок ${idx + 1}`;
      return `${name} · ${grp ? GROUP_TEXT[grp] : '—'}`;
    };
    const p0 = this.els.hudEbP0, p1 = this.els.hudEbP1;
    const t0 = chipText(0), t1 = chipText(1);
    if (p0 && p0.textContent !== t0) p0.textContent = t0;
    if (p1 && p1.textContent !== t1) p1.textContent = t1;
    p0?.classList.toggle('active', s.currentPlayer === 0);
    p1?.classList.toggle('active', s.currentPlayer === 1);

    // ── статус стола ──
    const myGroup = s.groups?.[s.currentPlayer] ?? null;
    const open = s.phase === 'break' || s.phase === 'open';
    const status = open
      ? 'ОТКРЫТ СТОЛ'
      : (myGroup === 'solids' ? 'СПЛОШНЫЕ' : 'ПОЛОСАТЫЕ');
    this._setText(this.els.hudEbStatus, status);

    // ── мини-шары остатка ──
    const nums = open
      ? [...s.remaining.solids, ...s.remaining.stripes]
      : myGroup ? [...s.remaining[myGroup]] : [];
    const key = `${s.phase}|${myGroup}|${nums.join(',')}`;
    if (key !== this._ebBallsKey) {
      this._ebBallsKey = key;
      this.els.hudEbBalls.innerHTML = '';
      for (const n of nums) {
        const st = ballStyle8(n);
        const dot = document.createElement('span');
        dot.className = 'mini-ball ' + (st.type === 'stripe' ? 'stripe' : 'solid');
        dot.dataset.num = String(n);
        dot.title = String(n);
        dot.style.background = st.type === 'stripe'
          ? `linear-gradient(180deg, #f3f5fa 0 20%, ${st.base} 20% 80%, #f3f5fa 80% 100%)`
          : st.base;
        this.els.hudEbBalls.appendChild(dot);
      }
    }

    // ── восьмёрка: готова после расчистки группы текущего игрока ──
    const onEight = g.isOnEight?.() ?? false;
    const eightEl = this.els.hudEbEight;
    eightEl.classList.toggle('ready', onEight);
    eightEl.title = onEight ? 'Восьмёрка: можно забивать' : 'Восьмёрка: после расчистки группы';

    // ── сообщения: только пока актуальны; выводятся тостом поверх игры ──
    let msg = null;
    if (s.ballInHand != null && !s.pending && !s.over) {
      const foul = this.FOUL_TEXT[g.lastFoul] ?? null;
      msg = [foul, g.statusText()].filter(Boolean).join(' · ');
    }
    if (msg !== this._ebToastMsg) {
      this._ebToastMsg = msg;
      if (msg) this.showToast(msg);
    }

    // ── панель решения (8-я на разбое, фол разбоя, выбор группы) — только
    // когда решение принадлежит локальному игроку ──
    const dec = g.getDecision?.() ?? null;
    const mine = dec && (g.canAct?.() ?? true);
    const decKey = mine ? dec.title : null;
    if (decKey !== this._ebDecisionKey) {
      this._ebDecisionKey = decKey;
      const box = this.els.ebDecisionButtons;
      box.innerHTML = '';
      if (dec && mine) {
        this.els.ebDecisionTitle.textContent = dec.title;
        for (const opt of dec.options) {
          const btn = document.createElement('button');
          btn.className = 'btn menu-btn small';
          btn.textContent = opt.label;
          btn.addEventListener('click', () => {
            this.audio?.click();
            g.resolveDecision(opt.action);
          });
          box.appendChild(btn);
        }
      }
    }
    this.els.ebDecision?.classList.toggle('hidden', !mine);
  },

  /** Экран онлайн-режима: статус, честное сообщение о недоступности. */
  updateOnlineScreen() {
    const g = this.game;
    const st = g.net?.status ?? 'offline';
    const el = this.els.onStatus;
    if (!el) return;
    const messages = {
      offline: g.connectionAvailable
        ? 'Лобби: выберите комнату или создайте новую.'
        : 'Онлайн-сервер ещё не реализован — подключение пока недоступно. '
          + 'Архитектура готова: комнаты, ходы и синхронизация описаны в '
          + 'js/net/protocol.js.',
      connecting: 'Подключение…',
      lobby: g.net.roomId
        ? `Комната ${g.net.roomId}. Ожидание соперника…`
        : 'Лобби: выберите комнату или создайте новую.',
      playing: 'Партия идёт.',
      error: g.net.error?.message ?? 'Ошибка подключения.',
    };
    this._setText(el, messages[st] ?? messages.offline);
    el.dataset.status = st;
    const busy = st === 'connecting' || st === 'playing';
    const inRoom = !!g.net?.roomId;
    document.getElementById('btn-online-create')?.toggleAttribute?.('disabled',
      busy || inRoom || !g.connectionAvailable);
    // лобби открывает сам OnlineGame при входе на экран (setState);
    // здесь только перерисовка актуального снапшота
    this.renderLobby(g.lobby ?? { rooms: [], page: 1, totalPages: 1, query: '' });
  },

  /**
   * Список публичных комнат лобби. Рисуется только когда экран онлайн
   * видим; вызывается по onLobbyChange и при открытии экрана.
   */
  renderLobby(lobby) {
    const container = this.els.onRooms;
    if (!container) return;
    // экран скрыт — не тратим время на перерисовку
    if (document.getElementById('screen-online')?.classList.contains('hidden')) return;
    const rooms = Array.isArray(lobby?.rooms) ? lobby.rooms : [];
    container.innerHTML = '';
    if (!rooms.length) {
      const empty = document.createElement('div');
      empty.className = 'lobby-empty';
      empty.textContent = lobby?.query
        ? `Комната ${lobby.query} не найдена.`
        : 'Пока нет открытых комнат — создайте первую.';
      container.appendChild(empty);
      this._setText(this.els.lobbyPage, `${lobby?.page ?? 1} / ${lobby?.totalPages ?? 1}`);
      this._setLobbyNav(lobby);
      return;
    }
    const statusText = { waiting: 'ОЖИДАНИЕ', playing: 'ИГРА ИДЁТ', finished: 'ЗАВЕРШЕНА' };
    // находимся ли игрок в комнате: своя строка подсвечена, у неё —
    // зелёная «ВЫЙТИ», у остальных кнопок входа нет; создание блокировано
    const myRoom = this.game?.net?.roomId ?? null;
    for (const room of rooms) {
      // снапшот сервера: { roomId, host, players, status }
      const code = room.roomId ?? room.code ?? '';
      const mine = code === myRoom;
      const row = document.createElement('div');
      row.className = mine ? 'lobby-row mine' : 'lobby-row';
      const codeEl = document.createElement('span');
      codeEl.className = 'lobby-code';
      codeEl.textContent = code;
      const host = document.createElement('span');
      host.className = 'lobby-host';
      host.textContent = room.hostName ?? room.host ?? '';
      const players = document.createElement('span');
      players.className = 'lobby-players';
      players.textContent = `${room.players}/2`;
      const status = document.createElement('span');
      status.className = `lobby-status st-${room.status}`;
      status.textContent = statusText[room.status] ?? room.status;
      row.appendChild(codeEl);
      row.appendChild(host);
      row.appendChild(players);
      row.appendChild(status);
      if (mine) {
        // обозначение «ВЫ В КОМНАТЕ» внутри своей строки
        const you = document.createElement('span');
        you.className = 'lobby-you';
        you.textContent = 'ВЫ В КОМНАТЕ';
        row.appendChild(you);
        const exit = document.createElement('button');
        exit.className = 'btn small lobby-leave-btn';
        exit.textContent = 'ВЫЙТИ';
        exit.dataset.room = code;
        exit.addEventListener('click', () => {
          exit.disabled = true;
          this.handleAction('online-leave', exit);
        });
        row.appendChild(exit);
      } else if (room.status === 'waiting' && !myRoom) {
        // вход только в ожидающую комнату и только когда мы не в своей
        const join = document.createElement('button');
        join.className = 'btn small';
        join.textContent = 'ВОЙТИ';
        join.dataset.room = code;
        join.addEventListener('click', () => {
          join.disabled = true;
          this.handleAction('lobby-join', join);
        });
        row.appendChild(join);
      }
      container.appendChild(row);
    }
    this._setText(this.els.lobbyPage, `${lobby?.page ?? 1} / ${lobby?.totalPages ?? 1}`);
    this._setLobbyNav(lobby);
  },

  /** Доступность кнопок пагинации лобби. */
  _setLobbyNav(lobby) {
    const page = lobby?.page ?? 1;
    const total = lobby?.totalPages ?? 1;
    const prev = document.getElementById('btn-lobby-prev');
    const next = document.getElementById('btn-lobby-next');
    prev?.toggleAttribute?.('disabled', page <= 1);
    next?.toggleAttribute?.('disabled', page >= total);
  },

  /** Запись в текстовый элемент только при изменении (вызов из кадра). */
  _setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  },

  /**
   * Временное сообщение поверх игры (фол, шар в руке, ушедший соперник).
   * Не влияет на компоновку HUD; новое сообщение заменяет предыдущее;
   * исчезает само примерно через ms (по умолчанию 3 с).
   */
  showToast(text, ms = 3000) {
    const t = this.els.toast;
    if (!t || !text) return;
    if (this._toastTimer) clearTimeout(this._toastTimer); // замена предыдущего
    t.textContent = text;
    t.classList.remove('hidden');
    this._toastUntil = Date.now() + ms; // живёт свой срок вопреки сменам экранов
    this._toastTimer = setTimeout(() => {
      this._toastTimer = null;
      this._toastUntil = 0;
      t.classList.add('hidden');
    }, ms);
  },

  /**
   * Скрыть тост, ТОЛЬКО если его срок вышел: смена экрана/HUD не гасит
   * активное уведомление раньше времени (например, «СОПЕРНИК ПОКИНУЛ
   * КОМНАТУ» при авто-возврате в лобби).
   */
  _hideToast() {
    if (this._toastTimer && Date.now() < (this._toastUntil ?? 0)) return;
    if (this._toastTimer) {
      clearTimeout(this._toastTimer);
      this._toastTimer = null;
      this._toastUntil = 0;
    }
    this.els.toast?.classList.add('hidden');
  },

  loadSettingsForm() {
    const s = this.storage.settings;
    this.els.setVolume.value = Math.round(s.volume * 100);
    this.els.setMute.checked = !s.muted;
    this.els.setSfx.checked = s.sfx !== false;
    this.els.setSfxVolume.value = Math.round((s.sfxVolume ?? 0.8) * 100);
    this.els.setMusic.checked = s.music !== false;
    this.els.setMusicVolume.value = Math.round((s.musicVolume ?? 0.2) * 100);
    this.els.setQuality.value = s.quality;
    this.els.setAim.value = s.aimHelp;
    this.bindSettingsEvents();
  },

  bindSettingsEvents() {
    const s = this.storage.settings;
    const apply = () => { this.storage.saveSettings(); this.audio?.applySettings(); };
    this.els.setVolume.oninput = () => { s.volume = this.els.setVolume.value / 100; apply(); };
    this.els.setMute.onchange = () => { s.muted = !this.els.setMute.checked; apply(); };
    this.els.setSfx.onchange = () => { s.sfx = this.els.setSfx.checked; apply(); };
    this.els.setSfxVolume.oninput = () => { s.sfxVolume = this.els.setSfxVolume.value / 100; apply(); };
    this.els.setMusic.onchange = () => { s.music = this.els.setMusic.checked; apply(); };
    this.els.setMusicVolume.oninput = () => { s.musicVolume = this.els.setMusicVolume.value / 100; apply(); };
    this.els.setQuality.onchange = () => { s.quality = this.els.setQuality.value; this.storage.saveSettings(); };
    this.els.setAim.onchange = () => { s.aimHelp = this.els.setAim.value; this.storage.saveSettings(); };
  },
};
