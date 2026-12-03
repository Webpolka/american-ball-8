/**
 * audio.js — звук. WebAudio-синтез, без файлов.
 *
 * Микшер: sfxBus и musicBus → masterOut → выход.
 *  - masterOut: settings.volume, гасится settings.muted;
 *  - sfxBus: settings.sfxVolume (плюс легаси-переключатель settings.sfx);
 *  - musicBus: settings.musicVolume (музыка — следующий этап).
 *
 * Защита от перегруза: троттлинг однотипных звуков (30 мс) и бюджет
 * голосов (не более 12 запусков за 100 мс окно).
 * Автоплей-политика: unlock() по первому жесту пользователя.
 */

const THROTTLE_MS = 0.03;   // минимальный интервал между однотипными звуками, с
const VOICE_WINDOW = 0.1;   // окно бюджета голосов, с
const VOICE_BUDGET = 12;    // максимум запусков голосов за окно

// ---- фоновая музыка: готовые композиции (этап C2) ----
export const MUSIC_TRACKS = [
  'assets/ogg/celestial-serenity_95143.ogg',
  'assets/ogg/celestial-sorrow_92621.ogg',
  'assets/ogg/galactic-groove_89591.ogg',
  'assets/ogg/galactic-vibes_91669.ogg',
  'assets/ogg/kosmicheskaya-glubina-17-c6cafb.ogg',
];
const MUSIC_FADE = 2; // длительность кроссфейда/приглушения, с

export const Audio = {
  ctx: null,
  master: null,   // masterOut
  sfxBus: null,
  musicBus: null,
  settings: null,
  _lastPlay: {},      // { тип: время последнего запуска }
  _voiceWindowT: -1,  // начало текущего окна бюджета
  _voiceBudget: 0,
  _noiseBuf: null,    // переиспользуемый буфер белого шума
  // проигрыватель музыки: 2 слота для кроссфейда
  _unlocked: false,   // был ли первый жест пользователя
  _musicPlaying: false,
  _musicSlots: [null, null],
  _musicCur: 0,       // индекс активного слота
  _musicPaused: false,
  _fades: [],         // активные фейды { el, from, target, steps, i, iv, done }

  /** Инициализация по первому жесту пользователя (политика браузеров). */
  init(settings) {
    this.settings = settings;
    if (this.ctx) { this.applySettings(); return; }
    try {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      this.master = this.ctx.createGain();
      this.master.connect(this.ctx.destination);
      this.sfxBus = this.ctx.createGain();
      this.sfxBus.connect(this.master);
      this.musicBus = this.ctx.createGain();
      this.musicDuck = this.ctx.createGain(); // приглушение в паузе (для SFX-графа)
      this.musicBus.connect(this.musicDuck);
      this.musicDuck.connect(this.master);
      this.applySettings();
    } catch (e) {
      console.warn('[audio] WebAudio недоступен:', e.message);
    }
  },

  /** Разблокировка после первого жеста (pointerdown/keydown). */
  unlock() {
    this._unlocked = true;
    if (this.ctx && this.ctx.state === 'suspended' && this.ctx.resume) {
      try { this.ctx.resume(); } catch (e) { void e; }
    }
    this._ensureMusic();
  },

  applySettings() {
    if (!this.master || !this.settings) return;
    this.master.gain.value = this.settings.muted ? 0 : (this.settings.volume ?? 0.8);
    this.sfxBus.gain.value = this.settings.sfx === false ? 0 : (this.settings.sfxVolume ?? 0.8);
    this.musicBus.gain.value = this.settings.musicVolume ?? 0.2;
    this._ensureMusic();
  },

  /** Приглушение музыки в паузе (≈наполовину) и плавный возврат. */
  setPaused(paused) {
    this._musicPaused = paused;
    // duck для медиа-проигрывателя (плавно, через фейд)
    this._ensureMusic();
  },

  // ---------------- фоновая музыка: проигрыватель композиций ----------------

  /** Целевая громкость музыки с учётом мастера, musicVolume, паузы и mute. */
  _musicTarget() {
    const s = this.settings ?? {};
    if (s.muted) return 0;
    const base = (s.volume ?? 0.8) * (s.musicVolume ?? 0.2);
    return Math.min(1, base * (this._musicPaused ? 0.5 : 1));
  },

  /** Разрешена ли музыка (жест + настройки: вкл, не mute, громкость > 0). */
  _musicAllowed() {
    const s = this.settings;
    return !!this._unlocked && !!s && s.music !== false && !s.muted && (s.musicVolume ?? 0) > 0;
  },

  /**
   * Синхронизация состояния проигрывателя с настройками и жестом:
   * запрещена → плавное затухание; разрешена и играет → плавная громкость;
   * разрешена и не играет → запуск.
   */
  _ensureMusic() {
    if (!this._musicAllowed()) {
      if (this._musicPlaying) this._musicShutdown();
      else this._stopMusic();
      return;
    }
    if (this._musicPlaying) {
      // плавное применение новой громкости/приглушения к активному слоту
      const cur = this._musicSlots[this._musicCur];
      if (cur) this._fadeEl(cur, this._musicTarget(), MUSIC_FADE);
      return;
    }
    this._musicStart();
  },

  /** Запуск: первый слот, случайный трек, плавное появление. */
  _musicStart() {
    if (this._musicPlaying || !this._musicAllowed()) return;
    this._fadesSettle(); // завершаем возможное затухание прошлой сессии (чистый старт)
    this._musicPlaying = true;
    this._musicSlots = [null, null];
    this._musicCur = 0;
    const el = this._makeEl(this._pickTrack(null));
    this._musicSlots[0] = el;
    this._play(el);
    this._fadeEl(el, this._musicTarget(), MUSIC_FADE);
  },

  /** Плавное затухание (выключение/пауза-кнопка/музыка off) и остановка. */
  _musicShutdown() {
    if (!this._musicPlaying) return;
    this._musicPlaying = false; // ended/error больше не переключают треки
    const slots = this._musicSlots;
    this._musicSlots = [null, null];
    for (const el of slots) {
      if (!el) continue;
      this._fadeEl(el, 0, MUSIC_FADE, () => {
        try { el.pause(); } catch (e) { void e; }
        try { el.src = ''; el.load(); } catch (e) { void e; } // освобождение ресурсов
      });
    }
  },

  /** Полная остановка: фейды, пауза, освобождение ресурсов, чистка ссылок. */
  _stopMusic() {
    this._musicPlaying = false;
    for (const f of this._fades) { clearInterval(f.iv); f.done?.(); }
    this._fades = [];
    for (const el of this._musicSlots) {
      if (!el) continue;
      try { el.pause(); } catch (e) { void e; }
      try { el.src = ''; el.load(); } catch (e) { void e; } // освобождение ресурсов
    }
    this._musicSlots = [null, null];
  },

  /** Создание медиа-элемента с обработчиками конца трека и ошибки. */
  _makeEl(src) {
    const el = new window.Audio(src);
    el.loop = false;
    el.preload = 'auto';
    el.volume = 0;
    el.addEventListener('ended', () => {
      if (this._musicPlaying && this._musicSlots[this._musicCur] === el) this._musicNext();
    });
    el.addEventListener('error', () => {
      if (this._musicPlaying && this._musicSlots[this._musicCur] === el) this._musicNext();
    });
    return el;
  },

  /** play() с подавлением отклонений (автоплей-политика, прерывания). */
  _play(el) {
    try {
      const p = el.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) { void e; }
  },

  /** Следующий трек: случайный, не совпадающий с текущим; кроссфейд. */
  _musicNext() {
    if (!this._musicPlaying) return;
    const cur = this._musicSlots[this._musicCur];
    const nextIdx = 1 - this._musicCur;
    let el = this._musicSlots[nextIdx];
    if (el) { try { el.src = this._pickTrack(cur?.src ?? null); } catch (e) { void e; } }
    else { el = this._makeEl(this._pickTrack(cur?.src ?? null)); this._musicSlots[nextIdx] = el; }
    el.volume = 0;
    this._play(el);
    if (cur) this._fadeEl(cur, 0, MUSIC_FADE, () => { try { cur.pause(); } catch (e) { void e; } });
    this._fadeEl(el, this._musicTarget(), MUSIC_FADE);
    this._musicCur = nextIdx;
  },

  /** Случайный трек из списка, исключая только что звучавший. */
  _pickTrack(excludeSrc) {
    const list = MUSIC_TRACKS.filter((t) => t !== excludeSrc);
    const pool = list.length ? list : MUSIC_TRACKS;
    return pool[Math.floor(Math.random() * pool.length)];
  },

  /** Плавный фейд громкости элемента (интервал ~80 мс, реестр для уборки). */
  _fadeEl(el, target, dur, done) {
    if (!el) { done?.(); return; }
    // отменяем активный фейд этого элемента
    const prev = this._fades.find((f) => f.el === el);
    if (prev) { clearInterval(prev.iv); this._fades.splice(this._fades.indexOf(prev), 1); }
    const from = el.volume;
    if (from === target) { el.volume = target; done?.(); return; }
    const steps = Math.max(1, Math.round((dur * 1000) / 80));
    const f = { el, from, target, steps, i: 0, iv: null, done };
    f.iv = setInterval(() => {
      f.i++;
      el.volume = Math.max(0, Math.min(1, from + ((target - from) * f.i) / steps));
      if (f.i >= steps) {
        clearInterval(f.iv);
        const idx = this._fades.indexOf(f);
        if (idx >= 0) this._fades.splice(idx, 1);
        f.done?.();
      }
    }, (dur * 1000) / steps);
    this._fades.push(f);
  },

  /** Немедленное завершение всех активных фейдов (используется тестами/остановкой). */
  _fadesSettle() {
    const list = [...this._fades];
    this._fades = [];
    for (const f of list) {
      clearInterval(f.iv);
      f.el.volume = Math.max(0, Math.min(1, f.target));
      f.done?.();
    }
  },

  /** Доступен ли запуск нового голоса данного типа (троттлинг + бюджет). */
  _canPlay(type, minGap = THROTTLE_MS) {
    if (!this.ctx || this.ctx.state === 'closed') return false;
    const t = this.ctx.currentTime;
    if (t - (this._lastPlay[type] ?? -1) < minGap) return false;
    // бюджет голосов на окно
    if (t - this._voiceWindowT > VOICE_WINDOW) { this._voiceWindowT = t; this._voiceBudget = VOICE_BUDGET; }
    if (this._voiceBudget <= 0) return false;
    this._lastPlay[type] = t;
    this._voiceBudget--;
    return true;
  },

  _norm(v, lo, hi) { // 0..1, безопасно к NaN
    if (!Number.isFinite(v)) return 0;
    return Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
  },

  /** Огибающая: мгновенная атака, экспоненциальный спад до 0.001. */
  _env(peak, dur) {
    const g = this.ctx.createGain();
    const t = this.ctx.currentTime;
    g.gain.setValueAtTime(Math.max(0.002, peak), t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    return g;
  },

  /** Тоновый голос: осциллятор с опциональным скольжением частоты. */
  _tone({ type = 'sine', from, to = null, dur, peak, delay = 0 }) {
    const t = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(from, t);
    if (to != null) osc.frequency.exponentialRampToValueAtTime(Math.max(1, to), t + dur);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(Math.max(0.002, peak), t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    osc.connect(g).connect(this.sfxBus);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  },

  /** Шумовой голос через фильтр (createBuffer может отсутствовать в заглушках). */
  _noise({ filterFreq = 1000, type = 'lowpass', dur, peak, delay = 0 }) {
    if (!this.ctx.createBuffer || !this.ctx.createBufferSource) return;
    try {
      if (!this._noiseBuf) {
        const len = Math.floor(this.ctx.sampleRate * 0.3);
        this._noiseBuf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
        const data = this._noiseBuf.getChannelData(0);
        for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
      }
      const t = this.ctx.currentTime + delay;
      const src = this.ctx.createBufferSource();
      src.buffer = this._noiseBuf;
      const f = this.ctx.createBiquadFilter();
      f.type = type;
      f.frequency.value = filterFreq;
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(Math.max(0.002, peak), t);
      g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      src.connect(f).connect(g).connect(this.sfxBus);
      src.start(t);
      src.stop(t + dur + 0.02);
    } catch (e) { void e; }
  },

  /** Короткий клик для UI-кнопок. */
  click() {
    if (!this.settings || this.settings.sfx === false || !this._canPlay('ui', 0.04)) return;
    this._tone({ type: 'sine', from: 620, dur: 0.08, peak: 0.11 });
  },

  /**
   * Предупреждение таймера хода: мягкий, приглушённый «пик».
   * Одинаковая громкость и длительность всегда; minGap 0.5 c страхует
   * от двойного срабатывания (вызывается раз в секунду из ui.js).
   */
  tickWarning() {
    if (!this.settings || this.settings.sfx === false || !this._canPlay('tick', 0.5)) return;
    this._tone({ type: 'sine', from: 880, to: 640, dur: 0.09, peak: 0.07 });
  },

  /** Удар кия: отчётливый «тук» — резкая атака, яркий щелчок, телесный низ. */
  strike(power = 0) {
    if (!this._canPlay('strike')) return;
    const p = this._norm(power, 0.02, 1);
    // щелчок кия о шар: короткий яркий транзиент
    this._tone({ type: 'square', from: 2200, to: 1400, dur: 0.014, peak: 0.10 + 0.14 * p });
    this._tone({ type: 'triangle', from: 950, to: 500, dur: 0.03, peak: 0.12 + 0.16 * p });
    // тело удара: низ с падением питча
    this._tone({ type: 'triangle', from: 220 - 70 * p, to: 65, dur: 0.1 + 0.03 * p, peak: 0.16 + 0.34 * p });
    this._noise({ filterFreq: 2200, type: 'highpass', dur: 0.025, peak: 0.06 + 0.14 * p });
  },

  /** Столкновение шаров: сухой бильярдный «клак» — резкий, короткий, щёлкающий. */
  hitBall(strength = 0) {
    if (!this._canPlay('ball')) return;
    const s = this._norm(strength, 25, 2200);
    // первый слой: очень короткий высокий «тик» (характер слоновой кости)
    this._tone({ type: 'sine', from: 2400 + 900 * s, to: 1700 + 500 * s, dur: 0.012 + 0.008 * s, peak: 0.12 + 0.3 * s });
    // второй слой: короткое тело удара
    this._tone({ type: 'triangle', from: 950 + 500 * s, to: 600 + 250 * s, dur: 0.025 + 0.02 * s, peak: 0.1 + 0.32 * s });
    // щелчок-шум: узкая короткая вспышка, убирает синтетичность
    this._noise({ filterFreq: 3200, type: 'highpass', dur: 0.015, peak: 0.1 + 0.26 * s });
  },

  /** Отскок от борта: низкий глухой «ток» (столкновение с сукном/деревом). */
  hitWall(strength = 0) {
    if (!this._canPlay('wall')) return;
    const s = this._norm(strength, 60, 2200);
    this._tone({ type: 'sine', from: 175 - 35 * s, to: 80, dur: 0.1 + 0.05 * s, peak: 0.08 + 0.36 * s });
    this._tone({ type: 'triangle', from: 320, to: 150, dur: 0.05, peak: 0.05 + 0.12 * s });
    this._noise({ filterFreq: 600, dur: 0.06, peak: 0.05 + 0.2 * s });
  },

  /** Касание губы лузы: мягче, выше и короче борта — хорошо различим. */
  hitLip(strength = 0) {
    if (!this._canPlay('lip')) return;
    const s = this._norm(strength, 20, 700);
    this._tone({ type: 'sine', from: 300 + 80 * s, to: 160, dur: 0.07, peak: 0.06 + 0.18 * s });
    this._noise({ filterFreq: 500, dur: 0.04, peak: 0.04 + 0.1 * s });
  },

  /** Попадание в лузу: нисходящий «всасывающий» свип + глухой удар на дне. */
  pocket() {
    if (!this._canPlay('pocket', 0.06)) return;
    this._tone({ type: 'sine', from: 560, to: 120, dur: 0.24, peak: 0.3 });
    this._tone({ type: 'sine', from: 120, to: 55, dur: 0.14, peak: 0.26, delay: 0.18 });
    this._noise({ filterFreq: 320, dur: 0.16, peak: 0.1, delay: 0.16 });
  },

  /** Завершение уровня: короткая восходящая фанфара (4 ноты). */
  win() {
    if (!this._canPlay('win', 1)) return;
    const notes = [523.25, 659.25, 783.99, 1046.5]; // C5 E5 G5 C6
    notes.forEach((f, i) => {
      this._tone({ type: 'triangle', from: f, dur: 0.26, peak: 0.2, delay: i * 0.12 });
      this._tone({ type: 'sine', from: f / 2, dur: 0.3, peak: 0.09, delay: i * 0.12 });
    });
  },
};
