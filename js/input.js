/**
 * input.js — ввод: мышь, клавиатура, сенсорные джойстики (геймпад — этап 7).
 * Пересчёт координат мыши в координаты canvas 1280×720.
 *
 * Сенсорное управление (мобильные): два виртуальных джойстика.
 *  - Левый  (#joy-left):  отклонение вращает прицельный луч,
 *    скорость вращения пропорциональна отклонению от центра.
 *  - Правый (#joy-right): та же логика силы, что у десктопной мыши —
 *    касание в центре фиксирует направление, оттягивание назад — сила.
 * Пальцы изолированы по pointerId, работают одновременно.
 * События джойстиков идут через те же обработчики, что и мышь
 * (chargeStart/chargeEnd/chargeCancel), поэтому калибровка общая.
 */

export const STICK_RADIUS = 60;   // радиус отклонения левого джойстика, px
export const STICK_DEAD = 0.18;   // мёртвая зона джойстика (доля радиуса)
// Макс. скорость вращения прицела, рад/с + нелинейность (точная наводка
// при малом отклонении, полный диапазон вращения сохраняется)
export const STICK_ROT_SPEED = 0.7;
export const STICK_GAMMA = 1.6;
export const SLIDER_PAD = 8;      // отступ бегунка от краёв ползунка, px

export const Input = {
  canvas: null,
  mouse: { x: 640, y: 360, inside: false, moved: false },
  touchActiveCount: 0,
  lastTouchEndAt: -Infinity,
  TOUCH_GRACE_MS: 400,
  keys: new Set(),
  charging: false,
  handlers: {},
  // Вид (заполняется из main.js): пересчёт координат окна → 1280×720
  view: null,

  // Состояние нажатия ЛКМ (десктоп): различаем короткий клик и drag.
  // pressConsumed — pressStart забрал нажатие (подтверждение битка и т.п.);
  // pressMoved — превышен порог перетаскивания, начата натяжка силы.
  press: null,
  pressMoved: false,
  pressConsumed: false,
  dragThresholdCss: 6, // порог клик/drag в CSS-пикселях

  // Сенсорные регуляторы: активный pointerId и состояние пальца.
  // left — круглый джойстик прицела, right — вертикальный ползунок силы.
  stick: {
    left:  { id: null, cx: 0, cy: 0, dx: 0, dy: 0, r: STICK_RADIUS, p: 0 },
    right: { id: null, cx: 0, cy: 0, dx: 0, dy: 0, r: STICK_RADIUS, p: 0,
             startY: 0, travel: STICK_RADIUS * 2 },
  },
  // DOM-элементы (заполняются в initJoysticks)
  joyEls: { left: null, right: null, leftKnob: null, rightKnob: null, rightVeil: null },

  init(canvas, { onPause, pressStart, pressDrag, chargeClick, chargeStart, chargeEnd, chargeCancel, shoot, restart, aimAt, setPower }) {
    this.canvas = canvas;
    this.charging = false;
    this.press = null;
    this.pressMoved = false;
    this.pressConsumed = false;
    this.stick.left.id = null;
    this.stick.right.id = null;
    this.handlers = { onPause, pressStart, pressDrag, chargeClick, chargeStart, chargeEnd, chargeCancel, shoot, restart, aimAt, setPower };

    // Координаты мыши: canvas-листенер ловит синтетические события без
    // bubbles; оконный — обновляет позицию даже вне canvas (заряд силы
    // продолжается за пределами игрового поля, отпускание не теряется).
    canvas.addEventListener('mousemove', (e) => { if (this.isTouchGuarded()) return; this.updatePointer(e); });
    window.addEventListener('mousemove', (e) => { if (this.isTouchGuarded()) return; this.updatePointer(e); });
    // при заряде прицел не гасим (оттягивание может выйти за canvas);
    // уход за пределы окна обрабатывает handleWindowLeave
    canvas.addEventListener('mouseleave', () => {
      if (this.isTouchGuarded()) return;
      if (!this.charging) this.mouse.inside = false;
    });
    document.documentElement?.addEventListener?.('mouseleave', () => { if (this.isTouchGuarded()) return; this.handleWindowLeave(); });
    // потеря фокуса окна — сброс зависшего заряда и клавиш
    window.addEventListener('blur', () => this.handleBlur());

    // Натяжение: зажать ЛКМ → тянуть назад → отпустить = удар (только мышь).
    // Короткий клик (без превышения порога) уходит в chargeClick — выбор
    // шара/лузы Call Shot; drag в любом месте стола начинает натяжку.
    canvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      if (this.isTouchGuarded()) return;
      this.updatePointer(e);
      this.press = { x: this.mouse.x, y: this.mouse.y };
      this.pressMoved = false;
      this.pressConsumed = this.handlers.pressStart?.() === true;
    });
    window.addEventListener('mouseup', (e) => {
      if (e.button !== 0) return;
      if (this.isTouchGuarded()) return;
      const click = this.press && !this.pressMoved && !this.pressConsumed;
      this.press = null;
      this.pressMoved = false;
      this.pressConsumed = false;
      if (this.charging) {
        this.charging = false;
        this.handlers.chargeEnd?.(); // drag: удар по механике зарядки
      } else if (click) {
        this.handlers.chargeClick?.(); // короткий клик: Call Shot
        this.handlers.chargeCancel?.(); // снять остаток pullOrigin натяжки
      }
    });
    // ПКМ — отмена заряда
    canvas.addEventListener('contextmenu', (e) => {
      if (this.isTouchGuarded()) return;
      e.preventDefault();
      this.press = null;
      this.pressMoved = false;
      this.pressConsumed = false;
      if (this.charging) { this.charging = false; this.handlers.chargeCancel?.(); }
    });

    // Прямые касания игрового поля на сенсорных экранах ничего не делают:
    // подавляем эмуляцию мыши (прицел теперь только через джойстики).
    canvas.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch') {
        this.mouse.inside = false;
        this.mouse.moved = false;
        e.preventDefault();
      }
    });

    // Глобальный учёт активных касаний: эмулированные мышиные события,
    // которые браузер может генерировать поверх touch, не должны менять
    // состояние мыши/прицела на мобильных устройствах.
    window.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch') this.touchActiveCount++;
    }, true);
    const touchEnd = (e) => {
      if (e.pointerType !== 'touch') return;
      this.touchActiveCount = Math.max(0, this.touchActiveCount - 1);
      this.lastTouchEndAt = performance.now();
      this.mouse.inside = false;
      this.mouse.moved = false;
    };
    window.addEventListener('pointerup', touchEnd, true);
    window.addEventListener('pointercancel', touchEnd, true);

    window.addEventListener('keydown', (e) => {
      if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) {
        e.preventDefault(); // запрет прокрутки страницы
      }
      if (e.repeat) return;
      this.keys.add(e.code);
      this.handleKeyDown(e.code);
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
  },

  /**
   * Подключение DOM-джойстиков (Pointer Events). Элементы опциональны:
   * в тестах/на Desktop без разметки метод просто ничего не подключает.
   * setPointerCapture удерживает палец даже при выходе за пределы джойстика.
   */
  initJoysticks() {
    for (const side of ['left', 'right']) {
      const el = document.getElementById(`joy-${side}`);
      if (!el) continue;
      this.joyEls[side] = el;
      this.joyEls[`${side}Knob`] = el.querySelector('.joy-knob') || null;
      this.joyEls[`${side}Veil`] = el.querySelector('.joy-veil') || null;

      el.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        const rect = el.getBoundingClientRect();
        if (side === 'right') {
          // вертикальный ползунок: сила растёт от перемещения пальца вверх,
          // полный ход = высота элемента минус отступы
          this.stickDown(side, e.pointerId, e.clientX, e.clientY, {
            travel: rect.height - SLIDER_PAD * 2,
          });
        } else {
          this.stickDown(side, e.pointerId,
            rect.left + rect.width / 2, rect.top + rect.height / 2);
        }
        el.setPointerCapture?.(e.pointerId);
      });
      el.addEventListener('pointermove', (e) => this.stickMove(side, e.pointerId, e.clientX, e.clientY));
      const up = (e) => this.stickUp(side, e.pointerId, e.type === 'pointercancel');
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
      el.addEventListener('lostpointercapture', up);
    }
  },

  /**
   * Касание регулятора.
   * left: центр — точка касания базы, отклонение 0.
   * right: подготовка удара (направление фиксируется); точка касания —
   * ноль отсчёта, сила растёт ТОЛЬКО от перемещения пальца вверх
   * (простое касание силу не меняет — без скачков).
   */
  stickDown(side, pointerId, cx, cy, opts = {}) {
    const st = this.stick[side];
    if (st.id !== null) return; // палец уже управляет этим регулятором
    st.id = pointerId;
    st.cx = cx; st.cy = cy;
    st.dx = 0; st.dy = 0;
    if (side === 'right') {
      st.startY = cy;
      st.travel = opts.travel ?? STICK_RADIUS * 2;
      this.charging = true;
      this.handlers.chargeStart?.(); // направление удара фиксируется зарядом
      this.setSliderPower(cy); // смещение 0 → сила 0, без скачка
    } else {
      st.p = 0;
    }
    this.updateJoystickDOM(side);
  },

  /** Движение пальца. */
  stickMove(side, pointerId, clientX, clientY) {
    const st = this.stick[side];
    if (st.id !== pointerId) return; // чужой палец игнорируется
    if (side === 'right') {
      this.setSliderPower(clientY);
      this.updateJoystickDOM(side);
      return;
    }
    let dx = clientX - st.cx, dy = clientY - st.cy;
    const d = Math.hypot(dx, dy);
    if (d > STICK_RADIUS) { dx *= STICK_RADIUS / d; dy *= STICK_RADIUS / d; }
    st.dx = dx; st.dy = dy;
    this.updateJoystickDOM(side);
  },

  /** Сила ползунка: относительное смещение пальца вверх от точки захвата. */
  setSliderPower(clientY) {
    const st = this.stick.right;
    const p = (st.startY - clientY) / st.travel; // вверх — больше
    st.p = Math.max(0, Math.min(1, p));
    this.handlers.setPower?.(st.p); // направление не трогается — только сила
  },

  /**
   * Отпускание пальца. Правый ползунок: releaseCharge сам решает —
   * сила выше порога → удар, ниже → отмена (сила 0, направление сохранено).
   */
  stickUp(side, pointerId, cancelled = false) {
    const st = this.stick[side];
    if (st.id !== pointerId) return;
    st.id = null;
    st.dx = 0; st.dy = 0;
    st.p = 0;
    if (side === 'right' && this.charging) {
      this.charging = false;
      if (cancelled) this.handlers.chargeCancel?.();
      else this.handlers.chargeEnd?.();
    }
    this.updateJoystickDOM(side);
  },

  /** Позиция ручки/заполнение в DOM (сброс при отпускании). */
  updateJoystickDOM(side) {
    const st = this.stick[side];
    const knob = this.joyEls[`${side}Knob`];
    if (side === 'left') {
      if (knob) knob.style.transform = `translate(${st.dx.toFixed(1)}px, ${st.dy.toFixed(1)}px)`;
      return;
    }
    // правый: бегунок по вертикали + шторка поверх шкалы (ниже текущей силы
    // виден градиент зелёный→жёлтый→красный, выше — тёмная часть)
    const veil = this.joyEls.rightVeil;
    if (knob && st.travel > 0) {
      const px = (0.5 - st.p) * st.travel; // вниз от центра базы
      knob.style.transform = `translateY(${px.toFixed(1)}px)`;
    }
    if (veil) veil.style.height = `${((1 - st.p) * 100).toFixed(1)}%`;
  },

  /** Пересчёт координат окна в дизайн-пространство 1280×720. */
  designFromClient(clientX, clientY) {
    const rect = this.canvas?.getBoundingClientRect?.()
      ?? { left: 0, top: 0, width: 1280, height: 720 };
    // вид задан main.js (canvas на весь экран, сцена по центру)
    if (this.view && this.view.scale > 0) {
      const v = this.view;
      return {
        x: (clientX - rect.left - v.offX) / v.scale,
        y: (clientY - rect.top - v.offY) / v.scale,
      };
    }
    // запасной путь (тесты): равномерное растяжение
    return {
      x: (clientX - rect.left) * (1280 / rect.width),
      y: (clientY - rect.top) * (720 / rect.height),
    };
  },

  isTouchGuarded() {
    return this.touchActiveCount > 0
      || (performance.now() - this.lastTouchEndAt) < this.TOUCH_GRACE_MS;
  },

  /** Пересчёт координат указателя в дизайн-пространство 1280×720. */
  updatePointer(e) {
    if (this.isTouchGuarded()) return;
    const p = this.designFromClient(e.clientX, e.clientY);
    this.mouse.x = p.x;
    this.mouse.y = p.y;
    this.mouse.inside = true;
    this.mouse.moved = true;
    // Порог клик/drag: 6 CSS px, пересчитанные в дизайн-пиксели
    // (design = css / scale; запасной путь — равномерное растяжение).
    if (this.press && !this.pressMoved && !this.pressConsumed) {
      const rect = this.canvas?.getBoundingClientRect?.()
        ?? { width: 1280, height: 720 };
      const scale = (this.view && this.view.scale > 0)
        ? this.view.scale
        : (rect.width / 1280 || 1);
      const threshold = this.dragThresholdCss / scale;
      const d = Math.hypot(this.mouse.x - this.press.x, this.mouse.y - this.press.y);
      if (d > threshold) {
        this.pressMoved = true;
        this.charging = true; // drag в любом месте стола начинает натяжку
        this.handlers.pressDrag?.();
      }
    }
  },

  /** Потеря фокуса окна: отмена заряда, сброс джойстиков и клавиш. */
  handleBlur() {
    if (this.isTouchGuarded()) return;
    const hadPress = this.press !== null;
    this.press = null;
    this.pressMoved = false;
    this.pressConsumed = false;
    if (this.charging || hadPress) {
      this.charging = false;
      this.handlers.chargeCancel?.();
    }
    for (const side of ['left', 'right']) {
      this.stick[side].id = null;
      this.stick[side].dx = 0;
      this.stick[side].dy = 0;
      this.stick[side].p = 0;
      this.updateJoystickDOM(side);
    }
    this.keys.clear();
  },

  /** Уход мыши за пределы окна: гасим прицел и снимаем заряд. */
  handleWindowLeave() {
    if (this.isTouchGuarded()) return;
    this.mouse.inside = false;
    const hadPress = this.press !== null;
    this.press = null;
    this.pressMoved = false;
    this.pressConsumed = false;
    if (this.charging || hadPress) {
      this.charging = false;
      this.handlers.chargeCancel?.();
    }
  },

  /** Обработка нажатий клавиш (выделено для тестируемости). */
  handleKeyDown(code) {
    if (code === 'Escape') {
      if (this.charging || this.press) {
        // отмена подготовки удара, а не пауза
        this.press = null;
        this.pressMoved = false;
        this.pressConsumed = false;
        this.charging = false;
        this.handlers.chargeCancel?.();
      } else {
        this.handlers.onPause?.();
      }
    } else if (code === 'Space') {
      this.handlers.shoot?.();
    } else if (code === 'KeyR') {
      this.handlers.restart?.();
    }
  },
};
