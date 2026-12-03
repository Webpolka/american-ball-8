/**
 * ui.js — экраны, меню, HUD. Все тексты — через i18n (locales/*.json).
 * V2: самостоятельная игра American 8-Ball; главное меню — три режима
 * (Practice / Vs Computer / Online). Упоминаний Lunar Ball и кампании нет.
 */

import { STATE, MODES } from './states.js';
import { ballStyle8, Renderer } from './renderer.js';
import { isOnEight } from './eightball/rules.js';
import * as I18n from './i18n.js';
const t = I18n.t;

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
      setVolume: document.getElementById('set-volume'),
      setMute: document.getElementById('set-mute'),
      setSfx: document.getElementById('set-sfx'),
      setSfxVolume: document.getElementById('set-sfx-volume'),
      setMusic: document.getElementById('set-music'),
      setMusicVolume: document.getElementById('set-music-volume'),
      setQuality: document.getElementById('set-quality'),
      setAim: document.getElementById('set-aim'),
      setPlayerName: document.getElementById('set-playername'),
      // одноразовое окно имени (первый запуск)
      namePrompt: document.getElementById('name-prompt'),
      namePromptInput: document.getElementById('name-prompt-input'),
      // 8-Ball HUD: плашки игроков + круговой таймер хода
      hudPanel: document.getElementById('hud-panel'),
      hudEbStatus: document.getElementById('hud-eb-status'),
      hudEbBalls: document.getElementById('hud-eb-balls'),
      hudPrBalls: document.getElementById('hud-pr-balls'),
      hudEbP0: document.getElementById('hud-eb-p0'),
      hudEbP1: document.getElementById('hud-eb-p1'),
      plateAvatar0: document.getElementById('plate-avatar-0'),
      plateAvatar1: document.getElementById('plate-avatar-1'),
      plateName0: document.getElementById('plate-name-0'),
      plateName1: document.getElementById('plate-name-1'),
      plateBalls0: document.getElementById('plate-balls-0'),
      plateBalls1: document.getElementById('plate-balls-1'),
      turnTimer: document.getElementById('turn-timer'),
      turnTimerNum: document.getElementById('turn-timer-num'),
      toast: document.getElementById('game-toast'),
      roomBadge: document.getElementById('room-badge'),
      roomBadgeCode: document.getElementById('room-badge-code'),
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
      // серия (экран завершения) и реванш
      moSeries: document.getElementById('mo-series'),
      rematchBtn: document.getElementById('btn-rematch'),
      rematchStatus: document.getElementById('rematch-status'),
      rematchOffer: document.getElementById('rematch-offer'),
      rematchOfferText: document.getElementById('rematch-offer-text'),
      rematchOfferScore: document.getElementById('rematch-offer-score'),
    };

    this.bindActions();
    game.onStateChange = (s) => this.onState(s);
    // бейдж номера комнаты: клик — копировать код (мультиплеер)
    this.els.roomBadge?.addEventListener('click', () => this.copyRoomCode());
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

    // мгновенное обновление интерфейса при смене языка: статические
    // data-i18n элементы + перерендер активного экрана и HUD. Партия,
    // таймер и соединение не затрагиваются.
    I18n.onChange(() => this.onLanguageChange());
    this.renderLanguageSwitch();
    this.bindLanguageSwitch();

    // Одноразовое окно имени: показывается, только пока НЕ существует ключ
    // american8_player_name (первый запуск). Любой исход создаёт ключ —
    // окно больше не появляется автоматически. Защита от цикла при
    // недоступном localStorage — флаг текущей сессии в ui.
    if (!this._namePromptDone && !this.storage.hasPlayerNameKey?.()) {
      setTimeout(() => this.maybeShowNamePrompt(), 400);
    }
  },

  /**
   * Одноразовое окно «Как вас называть?»: показать в меню, только пока
   * ключ имени не существует. Начальное значение — сохранённое имя или
   * локализованное «Игрок». Не блокирует ничего: закрывается кнопками.
   */
  maybeShowNamePrompt() {
    const box = this.els.namePrompt;
    if (!box || this._namePromptDone || this.storage.hasPlayerNameKey?.()) return;
    if (this.currentState != null && this.currentState !== STATE.MENU) return;
    const input = this.els.namePromptInput;
    if (input && !input.value) {
      input.value = this.storage.getPlayerName?.() ?? t('practice.playerName');
    }
    box.classList.remove('hidden');
  },

  /**
   * Закрыть окно имени. Оба исхода создают ключ american8_player_name
   * («Позже» пишет значение по умолчанию) — окно не повторится ни после
   * перезагрузки, ни при недоступном localStorage (флаг сессии).
   */
  _closeNamePrompt(chooseDefault) {
    if (chooseDefault) {
      // «Позже»/отказ: безопасное значение по умолчанию в ключ
      this.storage.setPlayerName?.(t('practice.playerName'));
    }
    this._namePromptDone = true;
    this.els.namePrompt?.classList.add('hidden');
  },

  /** Смена языка: перевести статические элементы и перерисовать экран. */
  onLanguageChange() {
    I18n.applyDOM(document);
    this.renderLanguageSwitch();
    const state = this.currentState;
    if (state == null) return;
    if (state === STATE.PLAY) this.updateHUD();
    else if (state === STATE.PAUSE) this.updateHUD();
    else if (state === STATE.MATCH_OVER) this.showMatchOver();
    else if (state === STATE.ONLINE) {
      this.updateOnlineScreen();
      if (this._lastLobby) this.renderLobby(this._lastLobby);
    }
  },

  /**
   * Переключатель языка в главном меню: компактная циклическая кнопка
   * (флаг + код языка, без выпадающего списка). JS обновляет её содержимое
   * и aria-label из реестра I18n.LANGUAGES — новый язык появляется сам,
   * без правок UI.
   */
  renderLanguageSwitch() {
    const btn = document.getElementById('lang-btn');
    const code = document.getElementById('lang-btn-code');
    const flag = document.getElementById('lang-btn-flag');
    if (!btn && !code && !flag) return;
    const active = I18n.getLang();
    const meta = I18n.LANGUAGES.find((l) => l.code === active) ?? I18n.LANGUAGES[0];
    if (code) code.textContent = meta?.name ?? String(active ?? '').toUpperCase();
    if (flag) flag.textContent = meta?.flag ?? '';
    // доступное название для screen reader: язык, в который переключим
    if (btn && typeof btn.setAttribute === 'function') {
      const next = this.nextLanguage();
      btn.setAttribute('aria-label', next ? `Language: ${next.native}` : 'Language');
    }
  },

  /** Следующий язык реестра (циклический переключатель RU ⇄ EN). */
  nextLanguage() {
    const langs = I18n.LANGUAGES;
    if (!langs.length) return null;
    const idx = langs.findIndex((l) => l.code === I18n.getLang());
    return langs[(idx + 1) % langs.length] ?? langs[0];
  },

  /** Клик по кнопке: циклическое переключение языка (мгновенно, без
   *  перезагрузки; выбор сохраняется в localStorage внутри I18n.setLang). */
  bindLanguageSwitch() {
    const btn = document.getElementById('lang-btn');
    if (!btn) return;
    btn.addEventListener('click', () => {
      this.audio?.click();
      const next = this.nextLanguage();
      if (next) I18n.setLang(next.code);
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
      case 'settings':
        // запомнить, откуда открыты настройки: из партии — «НАЗАД» вернёт
        // в паузу, из меню — в главное меню
        this._settingsReturn = this.currentState ?? null;
        g.setState(STATE.SETTINGS); this.loadSettingsForm(); break;
      case 'settings-back':
        if (this._settingsReturn === STATE.PLAY || this._settingsReturn === STATE.PAUSE) {
          g.setState(STATE.PAUSE); // матч не бросаем, таймер хода на паузе
        } else {
          this.onModeSwitch?.(null);
        }
        break;
      case 'about':         g.setState(STATE.ABOUT); break;
      case 'back-to-menu':  this.onModeSwitch?.(null); break; // null → главное меню
      // одноразовое окно имени: «Сохранить» пишет имя (пустое → значение
      // по умолчанию), «Позже» — сразу значение по умолчанию. В обоих
      // случаях ключ american8_player_name создаётся: окно больше не
      // появляется автоматически ни в этом сеансе, ни после перезагрузки.
      case 'name-save': {
        const input = this.els.namePromptInput;
        const name = this.storage.setPlayerName?.(input?.value ?? '') ?? '';
        if (input) input.value = name; // нормализованное имя в поле
        this._closeNamePrompt(false);
        break;
      }
      case 'name-later':
        this._closeNamePrompt(true); // имя остаётся «Игрок»/«Player»
        break;
      case 'pause':         g.pause(); break;
      // «Продолжить» — через pause(): в соло это тоггл в 'play'; в мультиплеере
      // намерение уходит серверу, и единое снятие паузы приходит ОБОИМ
      // (прямое setState здесь оставляло сервер в паузе: чужое окно висело,
      // а таймер нажавшего тикал до 0 и зависал без state:sync)
      case 'resume':        g.pause(); break;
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
    this.currentState = state; // для возврата из настроек в правильный экран
    document.querySelectorAll('.screen').forEach((el) => el.classList.add('hidden'));
    const id = SCREEN_BY_STATE[state];
    if (id) document.getElementById(id)?.classList.remove('hidden');
    if (id === 'hud') {
      // панель HUD стала видимой — пересчитать вид (резерв места под панелью)
      window.dispatchEvent(new Event('resize'));
    }
    if (state === STATE.PLAY) this.updateHUD();
    else {
      this._hideToast(); // устаревшие сообщения не переживают смену экрана
      // пауза/конец партии: такт таймера и пульс цифр полностью сброшены
      this._timerSec = null;
      this.els.turnTimer?.classList.remove('pulse');
    }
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
    // музыка: приглушение в паузе, плавный возврат при продолжении
    this.audio?.setPaused?.(state === STATE.PAUSE);
    // бейдж номера комнаты: только в живой мультиплеерной партии
    this.updateRoomBadge();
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

    // тренировочные режимы: результат тренировки без второго игрока
    if (g.mode === 'practice' || g.mode === 'practice-rules') {
      const won = (over?.winner ?? 0) === 0;
      this.els.moTitle.textContent = won ? t('results.practiceComplete') : t('results.practiceFailed');
      this.els.moWinner?.classList.add('hidden');
      this.els.moLoser?.classList.add('hidden');
      // код причины → ключ перевода (codes стабильны, текст — в словаре)
      const PRACTICE_FAIL = {
        'eight-too-early': 'results.failEightTooEarly',
        'foul-on-eight': 'results.failFoulOnEight',
        'eight-off-table': 'results.failEightOffTable',
        'eight-wrong-pocket': 'results.failEightWrongPocket',
      };
      if (!won && reason && PRACTICE_FAIL[reason]) {
        this.els.moReason?.classList.remove('hidden');
        this.els.moReason.textContent = t(PRACTICE_FAIL[reason]);
      } else {
        this.els.moReason?.classList.add('hidden');
      }
      this.els.moStats.textContent = g.mode === 'practice'
        ? t('results.freeDone', { n: g.strokes })
        : t('results.rulesDone', { n: g.strokes });
      if (!this._moSoundDone) {
        if (won) this.audio?.win();
        this._moSoundDone = true;
      }
      return;
    }

    const winnerName = g.playerName?.(winner) ?? t('computer.playerNamed', { n: winner + 1 });
    const loserName = g.playerName?.(1 - winner) ?? t('computer.playerNamed', { n: 2 - winner });
    const me = g.net?.myIndex ?? 0; // локальный игрок (online), иначе человек — игрок 0
    const iWon = winner === me;

    // причина формулируется по факту: чей именно удар/нарушение привели
    // к результату — победитель забил ИЛИ проигравший нарушил
    const REASONS = {
      'eight-pocketed': t('results.reasonEightPocketed', { name: winnerName }),
      'eight-too-early': t('results.reasonEightTooEarly', { name: loserName }),
      'foul-on-eight': t('results.reasonFoulOnEight', { name: loserName }),
      'eight-wrong-pocket': t('results.reasonEightWrongPocket', { name: loserName }),
      'eight-off-table': t('results.reasonEightOffTable', { name: loserName }),
    };

    this.els.moTitle.textContent = iWon ? t('results.victory') : t('results.defeat');
    // победитель, проигравший и причина — отдельные читаемые строки
    this.els.moWinner?.classList.remove('hidden');
    this.els.moLoser?.classList.remove('hidden');
    this.els.moWinner.textContent = t('results.winnerIs', { name: winnerName });
    this.els.moLoser.textContent = t('results.loserIs', { name: loserName });
    if (REASONS[reason]) {
      this.els.moReason?.classList.remove('hidden');
      this.els.moReason.textContent = REASONS[reason];
    } else {
      this.els.moReason?.classList.add('hidden');
    }
    this.els.moStats.textContent = t('results.stats', { n: g.strokes });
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
   * Счёт серии (Online): ТОЛЬКО текстовый элемент экрана завершения
   * партии (в верхней панели счёта серии больше нет).
   */
  updateSeriesScore(visible, textEl = null) {
    const g = this.game;
    if (!visible || !g?.net || !Array.isArray(g?.series) || !textEl) return;
    const me = g.net.myIndex ?? 0;
    const my = g.series.find((s) => s.index === me)?.score ?? 0;
    const op = g.series.find((s) => s.index !== me)?.score ?? 0;
    this._setText(textEl, t('results.series', { my, op }));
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
      this._setText(status, t('results.waitingRematch'));
      status.classList.remove('hidden');
    } else {
      status.classList.add('hidden');
      this._setText(this.els.rematchOfferText, t('results.opponentOffers'));
      const s = offer.series;
      if (Array.isArray(s)) {
        const me = g.net?.myIndex ?? 0;
        const my = s.find((x) => x.index === me)?.score ?? 0;
        const op = s.find((x) => x.index !== me)?.score ?? 0;
        this._setText(this.els.rematchOfferScore, t('results.series', { my, op }));
      }
      box.classList.remove('hidden');
    }
  },

  updateHUD() {
    const g = this.game;
    if (!g.world) return;

    if (g.mode === 'practice') { this.updateHUDPractice(); return; }
    if (g.mode === 'practice-rules') { this.updateHUDRulesPractice(); return; }
    this.els.hudPanel?.classList.toggle('hud--eb', true);
    this.els.hudPanel?.classList.remove('hud--prb');
    this.updateHUD8Ball();
    this.updateTurnTimer();
  },

  /** Круговой таймер хода: число + прогресс-линия + цветовые пороги. */
  updateTurnTimer() {
    const t = this.game?.turnTime;
    const wrap = this.els.turnTimer;
    if (!wrap) return;
    const remaining = Math.max(0, t?.armed ? t.remainingMs : 0);
    const sec = Math.ceil(remaining / 1000);
    const num = this.els.turnTimerNum;
    if (num && num.textContent !== String(sec)) num.textContent = String(sec);
    // прогресс: полный круг = 60 c (2πr ≈ 106.8 при r=17)
    const C = 106.8;
    const svgDot = wrap.querySelector?.('.tt-progress');
    if (svgDot && svgDot.style) svgDot.style.strokeDashoffset = String(C * (1 - Math.min(1, remaining / 60000)));
    wrap.classList.toggle('warn', t?.armed && remaining <= 15_000 && remaining > 5_000);
    wrap.classList.toggle('danger', t?.armed && remaining <= 5_000);
    // Предупреждение на последних 15 секундах: ровно один такт в секунду.
    // Триггер — изменение целой секунды ОСТАВШЕГОСЯ серверного времени
    // (remainingMs синхронизируется state:sync) → у обоих игроков онлайн
    // сигнал и пульс совпадают по серверному времени. Один такт за смену
    // секунды (this._timerSec) — параллельные циклы исключены.
    // Гейт по state === 'play': в паузе/конце партии ни звука, ни пульса.
    const warning = this.game.state === 'play'
      && t?.armed && remaining <= 15_000 && remaining > 0;
    if (warning) {
      if (sec !== this._timerSec) {
        this._timerSec = sec;
        this.audio?.tickWarning?.();            // мягкий «пик» — раз в секунду
        wrap.classList.remove('pulse');          // рестарт анимации: такт пульса
        void wrap.offsetWidth;                   // совпадает со звуком
        wrap.classList.add('pulse');
      }
    } else if (this._timerSec != null) {
      // пауза / конец времени / смена игрока / конец партии — полный сброс
      this._timerSec = null;
      wrap.classList.remove('pulse');
    }
  },

  /**
   * Фон мини-шара: ТОЧНЫЙ спрайт настольного рендера (Renderer.getBallSprite)
   * — та же раскраска, полоса, блики и пропорции, что у шаров на столе
   * (раньше полосатые рисались CSS-градиентом с широкими белыми полосами
   * сверху/снизу, которых на столе нет). Спрайт: шар R=14 + паддинг 6 →
   * 40px, шар занимает 70% спрайта. В Node-тестах canvas недоступен —
   * фолбэк на прежний градиент с той же палитрой. Кэш dataURL — отрисовка
   * спрайта детерминирована, данные URL остаются корректными и после
   * ballSprites.clear() (перегенерация даёт то же изображение).
   */
  _miniBallUrls: null,

  _applyMiniBall(dot, n, st) {
    try {
      const sprite = Renderer.getBallSprite(n, false, 'eb');
      if (sprite?.img?.toDataURL) {
        this._miniBallUrls ??= new Map();
        let url = this._miniBallUrls.get(n);
        if (!url) {
          url = sprite.img.toDataURL();
          this._miniBallUrls.set(n, url);
        }
        dot.style.backgroundImage = `url("${url}")`;
        dot.style.backgroundSize = `${Math.round((sprite.size / (sprite.R * 2)) * 10000) / 100}%`;
        dot.style.backgroundPosition = 'center';
        dot.style.backgroundRepeat = 'no-repeat';
        return;
      }
    } catch { /* Node/заглушки DOM — фолбэк ниже */ }
    dot.style.background = st.type === 'stripe'
      ? `linear-gradient(180deg, #f3f5fa 0 20%, ${st.base} 20% 80%, #f3f5fa 80% 100%)`
      : st.base;
  },

  /**
   * Ряд мини-шаров в HUD-строке (общий для тренировочных режимов):
   * цвет и номер у каждого шара; `potted` — номера забитых (затемняются,
   * места в ряду сохраняются). Восьмёрка — отдельный финальный шар.
   */
  _renderHudBallRow(box, nums, remainingSet, { eight = false, eightReady = false } = {}) {
    if (!box) return;
    box.innerHTML = '';
    for (const n of nums) {
      const st = ballStyle8(n);
      const dot = document.createElement('span');
      dot.className = 'mini-ball ' + (st.type === 'stripe' ? 'stripe' : 'solid');
      if (remainingSet && !remainingSet.has(n)) dot.classList.add('potted');
      dot.dataset.num = String(n);
      dot.title = String(n);
      this._applyMiniBall(dot, n, st);
      box.appendChild(dot);
    }
    if (eight) {
      const el = document.createElement('span');
      el.className = 'mini-ball eight' + (eightReady ? ' ready' : '');
      el.dataset.num = '8';
      el.title = t('practice.finalEight');
      el.style.marginLeft = '8px'; // визуально отделена от группы
      box.appendChild(el);
    }
  },

  updateHUDPractice() {
    const g = this.game;
    this._setText(this.els.hudLevel, t('hud.freeTitle'));
    this._setText(this.els.hudStrokes, t('hud.strokes', { n: g.strokes }));
    this._setText(this.els.hudBalls, t('hud.balls', { n: g.ballsRemaining?.() ?? 0 }));
    // ряд группы/открытого стола — только в Rules Practice (в HTML элементы
    // созданы с классом hidden: показываем только здесь)
    this.els.hudEbStatus?.classList.add('hidden');
    this.els.hudEbBalls?.classList.add('hidden');
    this.els.hudPrBalls?.classList.remove('hidden');
    // одна компактная линия из всех 15 шаров: свой цвет и номер у каждого,
    // забитые затемняются, индикаторы всегда на своих местах
    const row = this.els.hudPrBalls;
    if (row) {
      const potted = [];
      for (let n = 1; n <= 15; n++) {
        const b = g.world?.balls[n];
        if (b && !b.active) potted.push(n);
      }
      const key = `fp|${potted.join(',')}`;
      if (key !== row.dataset.rowKey) {
        row.dataset.rowKey = key;
        this._renderHudBallRow(row, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
          new Set(potted));
      }
    }
    this.els.hudPanel?.classList.remove('hud--eb', 'hud--prb');
    this.els.ebDecision?.classList.add('hidden');
  },

  /** HUD Rules Practice: одиночная партия по правилам (без смены игрока). */
  updateHUDRulesPractice() {
    const g = this.game;
    const s = g.match;
    this._setText(this.els.hudLevel, t('hud.rulesTitle'));
    this._setText(this.els.hudStrokes, t('hud.strokes', { n: g.strokes }));
    this._setText(this.els.hudBalls, t('hud.balls', { n: g.ballsRemaining?.() ?? 0 }));
    this.els.hudPrBalls?.classList.add('hidden'); // ряд 15 шаров — только Free Practice
    // панель группы видима только в Rules Practice (в HTML — class="hidden")
    this.els.hudEbStatus?.classList.remove('hidden');
    this.els.hudEbBalls?.classList.remove('hidden');
    this.els.hudPanel?.classList.remove('hud--eb');
    this.els.hudPanel?.classList.toggle('hud--prb', true);

    // одна компактная панель игрока: до назначения группы — открытый стол
    // (все оставшиеся шары); после — семь шаров своей группы (забитые
    // затемнены); восьмёрка — отдельно, как финальная цель
    const grp = s?.groups?.[0] ?? null;
    const onEight = g.isOnEight?.() ?? false;
    this._setText(this.els.hudEbStatus,
      onEight ? t('practice.eight')
        : grp === 'solids' ? t('practice.solids')
          : grp === 'stripes' ? t('practice.stripes')
            : t('practice.tableOpen'));

    const nums = grp
      ? (grp === 'solids' ? [1, 2, 3, 4, 5, 6, 7] : [9, 10, 11, 12, 13, 14, 15])
      : (s ? [...s.remaining.solids, ...s.remaining.stripes] : []);
    const remainingSet = grp ? new Set(s.remaining[grp]) : null;
    const groupCleared = grp ? nums.every((n) => !remainingSet.has(n)) : false;
    const key = `rp|${grp}|${nums.join(',')}|${remainingSet ? [...remainingSet].join(',') : ''}|${onEight}`;
    if (key !== this._ebBallsKey) {
      this._ebBallsKey = key;
      // восьмёрка видна всегда (она на столе и при открытом столе): после
      // назначения группы — отдельно как финальная цель, подсвечена, когда
      // группа расчистена и осталась только она
      this._renderHudBallRow(this.els.hudEbBalls, nums, remainingSet,
        { eight: true, eightReady: groupCleared && onEight });
    }

    // сообщения: фол + статус тренировки (тост поверх игры, не в HUD)
    const foul = this.foulText(g.lastFoul);
    const msg = [foul, g.statusText()].filter(Boolean).join(' · ');
    if (msg !== this._ebToastMsg) {
      this._ebToastMsg = msg;
      if (msg) this.showToast(msg);
    }

    this.els.ebDecision?.classList.add('hidden'); // решений (ходов) нет
  },

  /** Локализованный текст причины фола (коды — из rules.js checkFoul). */
  foulText(code) {
    const KEYS = {
      'scratch': 'rules.foulScratch',
      'no-contact': 'rules.foulNoContact',
      'wrong-first-contact': 'rules.foulWrongFirstContact',
      'no-rail-after-contact': 'rules.foulNoRail',
      'cue-off-table': 'rules.foulCueOffTable',
      'ball-off-table': 'rules.foulBallOffTable',
      'illegal-break': 'rules.foulIllegalBreak',
    };
    return (code && KEYS[code]) ? t(KEYS[code]) : null;
  },

  /**
   * HUD 8-Ball (Vs Computer / Online). Все данные — из состояния правил,
   * без собственного подсчёта. Обновление DOM — только при изменении.
   */
  /**
   * HUD 8-Ball (Vs Computer / Online): две одинаковые плашки (аватар + имя
   * + 7 шаров группы) и круговой таймер хода. Активный игрок — изумрудная
   * рамка (без текстовых бейджей). Все данные — из состояния правил,
   * без собственного подсчёта.
   */
  /**
   * Ряд шаров группы в плашке игрока: solid 1–7 / stripe 9–15 в правильной
   * последовательности; забитые приглушены, место в ряду сохраняют. До
   * назначения групп — 7 нейтральных точек. Когда группа расчищена, в её
   * конце появляется восьмёрка (подсвечена, когда этому игроку можно бить).
   */
  _renderPlateBalls(idx, grp, s) {
    const box = idx === 0 ? this.els.plateBalls0 : this.els.plateBalls1;
    if (!box) return;
    const numbers = grp
      ? (grp === 'solids' ? [1, 2, 3, 4, 5, 6, 7] : [9, 10, 11, 12, 13, 14, 15])
      : [];
    const remainingSet = grp ? new Set(s.remaining[grp]) : null;
    const onEight = grp ? isOnEight(s, idx) : false;
    // подсветка восьмёрки — только когда она доступна И очередь этого игрока
    const eightReady = onEight && s.currentPlayer === idx;
    const key = `${grp}|${remainingSet ? [...remainingSet].join(',') : ''}|${onEight}|${eightReady}`;
    if (key === box.dataset.plateKey) return;
    box.dataset.plateKey = key;
    box.innerHTML = '';
    if (!grp) {
      // нейтральное состояние: группы ещё не назначены после разбоя
      for (let i = 0; i < 7; i++) {
        const dot = document.createElement('span');
        dot.className = 'mini-ball neutral';
        box.appendChild(dot);
      }
      return;
    }
    for (const n of numbers) {
      const st = ballStyle8(n);
      const dot = document.createElement('span');
      dot.className = 'mini-ball ' + (st.type === 'stripe' ? 'stripe' : 'solid');
      if (!remainingSet.has(n)) dot.classList.add('potted');
      dot.dataset.num = String(n);
      dot.title = String(n);
      this._applyMiniBall(dot, n, st);
      box.appendChild(dot);
    }
    if (numbers.every((n) => !remainingSet.has(n))) {
      const eight = document.createElement('span');
      eight.className = 'mini-ball eight' + (eightReady ? ' ready' : '');
      eight.dataset.num = '8';
      eight.title = t('practice.eight');
      box.appendChild(eight);
    }
  },

  updateHUD8Ball() {
    const g = this.game;
    const s = g.match;
    if (!s) return;
    // тренировочные элементы HUD в матчевых режимах скрыты
    this.els.hudEbStatus?.classList.add('hidden');
    this.els.hudEbBalls?.classList.add('hidden');
    this.els.hudPrBalls?.classList.add('hidden');
    if (s !== this._ebToastMatch) { this._ebToastMatch = s; this._ebToastMsg = null; }

    // ── плашки игроков: группа каждого — на своей стороне и НЕ меняется
    // при смене хода; подсвечена только активная. Распределение групп
    // приходит из авторитетного состояния (rules.js → state:sync) ──
    for (let idx = 0; idx < 2; idx++) {
      const plate = idx === 0 ? this.els.hudEbP0 : this.els.hudEbP1;
      if (!plate) continue;
      const grp = s.groups?.[idx] ?? null;
      const name = g.playerName?.(idx) ?? t('computer.playerNamed', { n: idx + 1 });
      this._setText(idx === 0 ? this.els.plateName0 : this.els.plateName1, name);
      // иконка аватара: монитор для бота, человек для живого игрока
      const avatar = idx === 0 ? this.els.plateAvatar0 : this.els.plateAvatar1;
      avatar?.classList.toggle('is-bot', (g.players?.[idx] ?? 'human') === 'bot');
      plate.classList.toggle('active', s.currentPlayer === idx && !s.over);
      this._renderPlateBalls(idx, grp, s);
    }

    // ── сообщения: только пока актуальны; выводятся тостом поверх игры ──
    let msg = null;
    if (s.ballInHand != null && !s.pending && !s.over) {
      const foul = this.foulText(g.lastFoul);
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

  /**
   * Бейдж номера комнаты (мультиплеер): виден только в живой партии
   * (play/pause/match-over при net.status 'playing' и известном коде).
   * HUD, стол и компоновку не затрагивает — отдельный fixed-элемент.
   */
  updateRoomBadge() {
    const el = this.els.roomBadge;
    if (!el) return;
    const g = this.game;
    const inMatch = !!g?.net?.roomId
      && g.net?.status === 'playing'
      && ['play', 'pause', 'match-over'].includes(g.state);
    el.classList.toggle('hidden', !inMatch);
    if (inMatch && this.els.roomBadgeCode) {
      this.els.roomBadgeCode.textContent = String(g.net.roomId);
    }
  },

  /** Клик по бейджу: скопировать полный код комнаты в буфер обмена. */
  copyRoomCode() {
    const code = this.game?.net?.roomId;
    if (!code) return;
    const done = () => this.showToast(t('multiplayer.roomCopied', { code }), 2200);
    try {
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(String(code)).then(done, () => this._copyRoomFallback(code, done));
        return;
      }
    } catch { /* недоступен Clipboard API — фолбэк ниже */ }
    this._copyRoomFallback(code, done);
  },

  /** Фолбэк копирования (старые WebView): скрытая textarea + execCommand. */
  _copyRoomFallback(code, done) {
    try {
      const ta = document.createElement('textarea');
      ta.value = String(code);
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      done();
    } catch {
      // копирование недоступно — хотя бы показываем код тостом
      this.showToast(t('multiplayer.roomBadge') + ` ${code}`, 2200);
    }
  },

  /** Экран онлайн-режима: статус, честное сообщение о недоступности. */
  updateOnlineScreen() {
    const g = this.game;
    const st = g.net?.status ?? 'offline';
    const el = this.els.onStatus;
    if (!el) return;
    const messages = {
      offline: g.connectionAvailable
        ? t('connection.statusLobby')
        : t('connection.serverNotConfigured'),
      connecting: t('connection.connecting'),
      lobby: g.net.roomId
        ? t('connection.statusWaiting', { code: g.net.roomId })
        : t('connection.statusLobby'),
      playing: t('connection.statusPlaying'),
      error: g.net.error?.message ?? t('connection.statusError'),
    };
    // имена участников комнаты (когда соперник известен из roster сервера):
    // и своё, и чужое имя — обычный текст через textContent (без innerHTML)
    if ((st === 'lobby' && g.net.roomId) || st === 'playing') {
      const peer = g.net.peerName;
      if (peer) {
        const me = this.storage.getPlayerName?.() ?? t('practice.playerName');
        messages[st] += ` · ${me} / ${peer}`;
      }
    }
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
    this._lastLobby = lobby; // снимок для перерендера при смене языка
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
        ? t('multiplayer.roomNotFound', { code: lobby.query })
        : t('multiplayer.noRooms');
      container.appendChild(empty);
      this._setText(this.els.lobbyPage, `${lobby?.page ?? 1} / ${lobby?.totalPages ?? 1}`);
      this._setLobbyNav(lobby);
      return;
    }
    // статусы комнат: коды с сервера стабильны, текст — локализуется на клиенте
    const statusText = {
      waiting: t('multiplayer.statusWaiting'),
      playing: t('multiplayer.statusPlaying'),
      finished: t('multiplayer.statusFinished'),
    };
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
        you.textContent = t('multiplayer.youInRoom');
        row.appendChild(you);
        const exit = document.createElement('button');
        exit.className = 'btn small lobby-leave-btn';
        exit.textContent = t('multiplayer.exit');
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
        join.textContent = t('multiplayer.join');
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
    if (this.els.setPlayerName) {
      // ключ единственный источник истины; до первого запуска — дефолт
      this.els.setPlayerName.value = this.storage.getPlayerName?.() ?? t('practice.playerName');
    }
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
    // имя: сохраняем на change (нормализация и лимит 16 — в Storage;
    // maxlength держит и сам input). Пустое поле → значение по умолчанию
    // (ключ всегда остаётся существующим — окно первого запуска не вернётся).
    // Новая комната/подключение возьмёт имя из хранилища; имя в ОТКРЫТОЙ
    // комнате не обновляется (см. ограничения).
    if (this.els.setPlayerName) {
      const save = () => {
        this.els.setPlayerName.value = this.storage.setPlayerName?.(this.els.setPlayerName.value) ?? '';
        // имя плашек берётся из playerName(idx) при перерендере, но ряды
        // шаров кэшируются по plateKey — сбрасываем, чтобы новое имя
        // появилось в верхней панели сразу, без ожидания смены состояния
        for (const box of [this.els.plateBalls0, this.els.plateBalls1]) {
          if (box?.dataset) delete box.dataset.plateKey;
        }
      };
      this.els.setPlayerName.onchange = save;
    }
  },
};
