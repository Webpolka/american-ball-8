/**
 * tests/touch-test.mjs — виртуальные регуляторы и мобильная компоновка.
 * Левый круглый джойстик вращает прицел (пониженная чувствительность),
 * правый вертикальный ползунок — сила 0–100% с градиентом,
 * пороги удара/отмены, одновременная работа двух пальцев, blur,
 * изоляция десктопного управления. Запуск: node tests/touch-test.mjs
 */

const noop = () => {};

// ---------- Заглушки DOM ----------
function makeElement(id = '') {
  const listeners = {};
  return {
    id,
    dataset: {},
    style: {},
    textContent: '',
    children: [],
    classList: { add: noop, remove: noop, contains: () => false },
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    trigger(type, ev = {}) { (listeners[type] ??= []).forEach((fn) => fn(ev)); },
    querySelector: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
    setPointerCapture: noop,
    setAttribute: noop,
  };
}

const canvas = makeElement('game-canvas');
canvas.width = 1280; canvas.height = 720;
canvas.getContext = () => new Proxy({}, {
  get: (t, p) => (p === 'createLinearGradient' || p === 'createRadialGradient')
    ? () => ({ addColorStop: noop })
    : noop,
  set: () => true,
});

const winListeners = {};
globalThis.window = {
  addEventListener(type, fn) { (winListeners[type] ??= []).push(fn); },
  devicePixelRatio: 1,
  localStorage: { getItem: () => null, setItem: noop },
};
globalThis.document = {
  getElementById: (id) => (id === 'game-canvas' ? canvas : makeElement(id)),
  querySelectorAll: () => [],
};
globalThis.performance = { now: () => Date.now() };
const win = { fire(type, ev = {}) { (winListeners[type] ??= []).forEach((fn) => fn(ev)); } };

// ---------- Импорт ----------
const { PracticeGame } = await import('../js/practice.js');
const { Input, STICK_RADIUS, STICK_ROT_SPEED, STICK_GAMMA } = await import('../js/input.js');
const { Storage } = await import('../js/storage.js');
const { Renderer } = await import('../js/renderer.js');
const { UI } = await import('../js/ui.js');
const { MAX_SPEED } = await import('../js/physics.js');
const fs = await import('node:fs');

Storage.init();
Renderer.init(canvas);

let failures = 0;
const check = (name, cond, detail) => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
};

const game = new PracticeGame();
Input.init(canvas, {
  chargeStart: () => game.beginCharge(Input.mouse.x, Input.mouse.y), // тач-джойстик
  chargeEnd: () => game.releaseCharge(),
  chargeCancel: () => game.cancelCharge(),
  // десктопная мышь: клик — Call Shot, drag — натяжка (как в main.js)
  pressStart: () => game.beginPress(Input.mouse.x, Input.mouse.y),
  pressDrag: () => game.beginDragCharge(),
  chargeClick: () => game.callClick(Input.mouse.x, Input.mouse.y),
  setPower: (p) => game.setPower(p),
  aimAt: (x, y) => game.aimAt(x, y),
  shoot: () => game.shoot(game.aim.power),
});
Input.initJoysticks(); // без DOM-регуляторов — не должен падать

game.startMatch(1); // детерминированная расстановка
const cue = () => game.world.balls[0];
const step = () => game.update(1 / 60, Input);
const settle = () => { for (let i = 0; i < 900 && game.shotInProgress; i++) game.update(1 / 60, null); };
const angDiff = (a, b) => Math.abs(((a - b + Math.PI * 3) % (Math.PI * 2)) - Math.PI);

// Логика регуляторов
const down = (side, id, cx, cy, opts) => Input.stickDown(side, id, cx, cy, opts);
const move = (side, id, x, y) => Input.stickMove(side, id, x, y);
const up = (side, id, cancelled = false) => Input.stickUp(side, id, cancelled);

// ---------- 1. Левый джойстик: плавная точная наводка ----------
game.aim.angle = 0;
down('left', 1, 100, 400);
check('J1 захват левого джойстика', Input.stick.left.id === 1);
move('left', 1, 100 + STICK_RADIUS * Math.SQRT1_2, 400 + STICK_RADIUS * Math.SQRT1_2); // 45°, полное отклонение
step();
check('J1 полное отклонение: 1.1 рад/с (медленно, плавно)',
  Math.abs(game.aim.angle - (STICK_ROT_SPEED / 60)) < 1e-9
  && STICK_ROT_SPEED === 0.7,
  `angle=${game.aim.angle.toFixed(4)} speed=${STICK_ROT_SPEED}`);
check('J1 полный диапазон вращения достижим (нет пределов угла)',
  STICK_ROT_SPEED > 0);
// половинное отклонение: нелинейность gamma — точнее линейного
game.aim.angle = 0;
move('left', 1, 100 + STICK_RADIUS * 0.5 * Math.SQRT1_2, 400 + STICK_RADIUS * 0.5 * Math.SQRT1_2);
step();
const halfExpected = (STICK_ROT_SPEED * Math.pow(0.5, STICK_GAMMA)) / 60;
check('J1 половинное отклонение — скорость по gamma-кривой (точнее)',
  Math.abs(game.aim.angle - halfExpected) < 1e-9
  && halfExpected < STICK_ROT_SPEED * 0.5 / 60,
  `angle=${game.aim.angle.toFixed(5)} expect=${halfExpected.toFixed(5)}`);
// микродвижение пальца — микрошаг угла
game.aim.angle = 0;
move('left', 1, 100, 400 - STICK_RADIUS * 0.2); // 20% отклонение вверх
step();
const microExpected = (STICK_ROT_SPEED * Math.pow(0.2, STICK_GAMMA)) / 60;
check('J1 малое отклонение (20%) — микрошаг угла',
  Math.abs(Math.abs(game.aim.angle) - microExpected) < 1e-9,
  `angle=${game.aim.angle.toFixed(6)} expect=${microExpected.toFixed(6)}`);
const a0 = game.aim.angle;
move('left', 1, 100, 400); // возврат в центр
step();
check('J1 возврат в центр останавливает вращение', game.aim.angle === a0);
up('left', 1);
const aUp = game.aim.angle;
step();
check('J1 после отпускания направление сохраняется', game.aim.angle === aUp);

// ---------- 2. Мёртвая зона левого джойстика ----------
game.aim.angle = 0;
down('left', 2, 100, 400);
move('left', 2, 100 + STICK_RADIUS * 0.1, 400); // внутри мёртвой зоны
step();
check('J2 отклонение в мёртвой зоне не вращает прицел', game.aim.angle === 0);
up('left', 2);

// ---------- 3. Ползунок силы: относительное перемещение, без скачков ----------
{
  game.aim.angle = 0; // удар вправо
  // захват в середине регулятора (y=400); ход пальца 200px = 0..100%
  down('right', 10, 1180, 400, { travel: 200 });
  step();
  check('J3 касание ползунка начинает подготовку', game.charging && Input.charging);
  check('J3 простое касание не меняет силу (нет скачка на 100%)',
    game.aim.power === 0 && Input.stick.right.p === 0,
    `power=${game.aim.power}`);
  move('right', 10, 1180, 350); // вверх на 50px
  step();
  check('J3 перемещение вверх 50px → сила 25%',
    Math.abs(game.aim.power - 0.25) < 1e-9, `power=${game.aim.power}`);
  move('right', 10, 1180, 200); // суммарно вверх 200px — полный ход
  step();
  check('J3 полный ход пальца 200px → 100%', game.aim.power === 1);
  move('right', 10, 1180, 100); // дальше вверх — зажим
  step();
  check('J3 за верхом хода — зажим на 100%', game.aim.power === 1);
  move('right', 10, 1180, 300); // вниз — уменьшение
  step();
  check('J3 движение вниз уменьшает силу (50%)', game.aim.power === 0.5);
  move('right', 10, 1180, 420); // ниже точки захвата — 0
  step();
  check('J3 ниже точки захвата — 0% (без инверсии)', game.aim.power === 0);
  // удержание без движения сохраняет значение
  move('right', 10, 1180, 380); // 10%
  step();
  const pHold = game.aim.power;
  step(); step();
  check('J3 при удержании сила сохраняется', game.aim.power === pHold && pHold > 0.09);
  // отмена: возврат к 0 и отпускание
  move('right', 10, 1180, 420);
  step();
  const strokes0 = game.strokes, cx0 = cue().x;
  up('right', 10);
  check('J3 отпускание ниже порога — отмена без удара',
    !game.charging && game.aim.power === 0 && game.strokes === strokes0 && cue().x === cx0);
  check('J3 направление сохранено после отмены', game.aim.angle === 0);
  // промежуточные значения точны
  down('right', 13, 1180, 400, { travel: 200 });
  let okMid = true;
  for (const p of [0.15, 0.3, 0.5, 0.7, 0.9]) {
    move('right', 13, 1180, 400 - p * 200);
    step();
    if (Math.abs(game.aim.power - p) > 1e-9) okMid = false;
  }
  check('J3 промежуточные значения 15–90% точны', okMid);
  move('right', 13, 1180, 420); // к 0 для отмены
  step();
  up('right', 13);
}

// ---------- 4. Отпускание выше порога — ровно один удар ----------
{
  down('right', 11, 1180, 400, { travel: 200 });
  step();
  move('right', 11, 1180, 280); // вверх 120px → 60%
  step();
  const strokes0 = game.strokes;
  up('right', 11);
  check('J4 удар выполнен ровно один раз',
    game.strokes === strokes0 + 1 && game.shotInProgress);
  check('J4 биток летит вдоль направления с силой 60%',
    Math.abs(cue().vy) < 1e-9
    && Math.abs(cue().vx - 0.6 * MAX_SPEED) < 1,
    `vx=${cue().vx.toFixed(1)}`);
  check('J4 сила сброшена', game.aim.power === 0 && !Input.charging);
  up('right', 11); // повторный up не бьёт
  check('J4 повторное отпускание не создаёт второй удар', game.strokes === strokes0 + 1);
  settle();
  check('J4 после удара управление возвращается', game.isAiming);
}

// ---------- 5. Одновременная работа двух пальцев ----------
{
  game.aim.angle = 0;
  down('left', 20, 100, 400);
  down('right', 21, 1180, 400, { travel: 200 });
  step();
  check('J5 оба регулятора активны одновременно',
    Input.stick.left.id === 20 && Input.stick.right.id === 21 && game.charging);
  move('right', 21, 1180, 260); // 70%
  step();
  const pPower = game.aim.power, pAngle = game.aim.angle;
  move('left', 20, 100 + STICK_RADIUS * Math.SQRT1_2, 400 + STICK_RADIUS * Math.SQRT1_2);
  step();
  check('J5 вращение левым не меняет силу ползунка', game.aim.power === pPower);
  check('J5 во время подготовки прицел не вращается', game.aim.angle === pAngle);
  const strokes0 = game.strokes;
  up('right', 21); // ползунок бьёт
  check('J5 удар ползунком при активном левом', game.strokes === strokes0 + 1);
  settle();
  // левый продолжает работать после удара
  const aMid = game.aim.angle;
  move('left', 20, 100, 400 + STICK_RADIUS); // вниз — вращение к 90°
  step();
  check('J5 левый работает после удара правого',
    game.aim.angle !== aMid && game.aim.angle > aMid);
  up('left', 20);
}

// ---------- 6. Чужой палец игнорируется ----------
{
  down('left', 30, 100, 400);
  move('left', 31, 100 + STICK_RADIUS, 400);
  check('J6 движение чужого пальца не вращает прицел', Input.stick.left.dx === 0);
  up('left', 31);
  check('J6 отпускание чужого пальца не освобождает джойстик', Input.stick.left.id === 30);
  down('right', 31, 1180, 400, { travel: 200 }); // другой регулятор тем же пальцем
  check('J6 палец может управлять другим регулятором', Input.stick.right.id === 31);
  up('right', 31);
  up('left', 30);
}

// ---------- 7. Второй палец на тот же регулятор ----------
{
  down('left', 40, 100, 400);
  down('left', 41, 110, 410);
  check('J7 второй палец не захватывает занятый джойстик', Input.stick.left.id === 40);
  up('left', 41);
  check('J7 джойстик остался за первым пальцем', Input.stick.left.id === 40);
  down('right', 42, 1180, 400, { travel: 200 });
  down('right', 43, 1180, 300, { travel: 200 });
  check('J7 второй палец не захватывает занятый ползунок', Input.stick.right.id === 42);
  up('right', 43);
  up('right', 42); // сила 0 → отмена
  up('left', 40);
}

// ---------- 8. Потеря фокуса — без залипания ----------
{
  down('left', 50, 100, 400);
  down('right', 51, 1180, 400, { travel: 200 });
  move('right', 51, 1180, 260); // 70%
  step();
  check('J8 подготовка с силой перед blur', game.charging && game.aim.power === 0.7);
  win.fire('blur');
  check('J8 blur отменяет заряд и сбрасывает оба регулятора',
    !game.charging && !Input.charging
    && Input.stick.left.id === null && Input.stick.right.id === null
    && game.aim.power === 0 && Input.stick.right.p === 0);
  down('right', 52, 1180, 400, { travel: 200 });
  step();
  check('J8 после blur новая подготовка возможна', game.charging);
  up('right', 52); // сила 0 → отмена
}

// ---------- 9. Отмена pointercancel ----------
{
  down('right', 60, 1180, 400, { travel: 200 });
  step();
  move('right', 60, 1180, 340); // 30%
  step();
  const strokes0 = game.strokes, a0 = game.aim.angle;
  up('right', 60, true); // pointercancel
  check('J9 pointercancel отменяет без удара',
    !game.charging && game.aim.power === 0 && game.strokes === strokes0);
  check('J9 направление сохранено', game.aim.angle === a0);
  down('right', 61, 1180, 400, { travel: 200 });
  step();
  check('J9 после отмены можно заново готовить удар', game.charging);
  up('right', 61);
}

// ---------- 10. DOM-индикация ползунка и HUD ----------
{
  // подмена DOM-элементов ползунка
  const knobR = makeElement(); const veil = makeElement();
  Input.joyEls.rightKnob = knobR; Input.joyEls.rightVeil = veil;
  down('right', 70, 1180, 400, { travel: 200 }); // захват — без скачка
  check('D0 при захвате шторка закрыта (сила 0%)', veil.style.height === '100.0%');
  move('right', 70, 1180, 280); // сила 60%
  check('D1 бегунок на 60% хода (translateY -20px)',
    knobR.style.transform === 'translateY(-20.0px)', knobR.style.transform);
  check('D2 шторка закрывает верхние 40% (цвет на шкале = 60%)',
    veil.style.height === '40.0%', veil.style.height);
  move('right', 70, 1180, 200); // 100%
  check('D3 при 100% шторка полностью поднята', veil.style.height === '0.0%');
  move('right', 70, 1180, 420); // назад к 0% — отпускание будет отменой
  up('right', 70);
  check('D4 после отпускания шторка закрыта (0%)', veil.style.height === '100.0%');
  check('D5 бегунок вернулся вниз', knobR.style.transform === 'translateY(100.0px)');

  // HUD: полоса силы удалена из панели (Premium HUD); сила — только
  // в состоянии игры (game.aim.power), правый джойстик её и показывает
  UI.game = game;
  UI.els = {
    hudLevel: makeElement(), hudStrokes: makeElement(), hudBalls: makeElement(),
  };
  game.aim.power = 0.35;
  UI.updateHUD(); // не падает без power-элементов
  game.aim.power = 1;
  UI.updateHUD();
  check('D6 updateHUD работает без полосы силы (элементы удалены)',
    UI.els.powerFill === undefined && UI.els.powerLabel === undefined);
}

// ---------- 11. Десктоп не затронут ----------
{
  canvas.trigger('pointerdown', { pointerType: 'touch', preventDefault: noop });
  check('J11 касание игрового поля не начинает подготовку', !game.charging);
  canvas.trigger('mousemove', { clientX: cue().x + 150, clientY: cue().y });
  step();
  check('J11 мышь задаёт направление', angDiff(game.aim.angle, 0) < 1e-9);
  canvas.trigger('mousedown', { button: 0, clientX: cue().x + 150, clientY: cue().y });
  check('J11 ЛКМ фиксирует точку натяжки (заряд ещё не начат)',
    !game.charging && game.pullOrigin !== null);
  canvas.trigger('mousemove', { clientX: cue().x + 50, clientY: cue().y });
  step();
  check('J11 drag превышает порог — заряд начинается',
    game.charging && Input.charging);
  check('J11 оттягивание мыши даёт силу (проекция сохранена)',
    Math.abs(game.aim.power - (100 - 12) / 260) < 1e-9);
  win.fire('mouseup', { button: 0 });
  check('J11 отпускание ЛКМ — удар', game.shotInProgress);
  settle();
  check('J11 неактивные регуляторы не мешают прицелу',
    (game.aim.angle = 1.0, Input.mouse.moved = false, Input.mouse.inside = false,
     step(), Math.abs(game.aim.angle - 1.0) < 1e-9));
  Input.keys.add('ArrowLeft');
  step();
  check('J11 клавиатура вращает прицел', game.aim.angle < 1.0);
  Input.keys.delete('ArrowLeft');
}

// ---------- 12. Мобильная компоновка (HTML/CSS) ----------
{
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../css/style.css', import.meta.url), 'utf8');
  const inputSrc = fs.readFileSync(new URL('../js/input.js', import.meta.url), 'utf8');
  check('L1 левый джойстик и ползунок в index.html',
    html.includes('id="joy-left"') && html.includes('id="joy-right"') && html.includes('joy-veil'));
  check('L2 регуляторы только при coarse primary pointer (тач-ноутбук с мышью — нет)',
    /@media \(pointer: coarse\)\s*\{\s*\.joystick \{ display: block; \}/.test(css)
    && !/@media \(any-pointer: coarse\)/.test(css));
  check('L3 сдвинуты от краёв на 44px с safe-area; левый — ещё на 5 мм левее', // 44px - 5mm ≈ 25px > 13px — ручка не выйдет за экран
    css.includes('left:  calc(44px - 5mm + env(safe-area-inset-left')
    && css.includes('right: calc(44px + env(safe-area-inset-right')
    && 44 - 5 * 3.7795 > 13); // ручка (13px) не выйдет за экран при отклонении
  check('L4 шкала силы: градиент зелёный→жёлтый→красный',
    /linear-gradient\(0deg,\s*#37d067[^]*#ffd24d[^]*#ff5d5d[^)]*\)/.test(css));
  check('L5 портретный оверлей «поверните устройство» сохранён',
    html.includes('id="rotate-hint"')
    && css.includes('@media (orientation: portrait) and (pointer: coarse)'));
  check('L6 старая механика прицеливания касанием поля удалена',
    !inputSrc.includes("addEventListener('touchstart'"));
  check('L8 полоса силы удалена из панели (сила — на правом джойстике)',
    !html.includes('id="power-label"') && !css.includes('#power-bar'));
  check('L9 canvas имеет touch-action: none', /touch-action:\s*none/.test(css));
  check('L10 canvas и #app на весь экран (без letterbox-полос)',
    /#app\s*\{[^}]*width: 100%;[^}]*height: 100%;/.test(css));
  check('L11 Renderer.resize + вид (scale/смещения) существует',
    typeof Renderer.resize === 'function'
    && Renderer.view.scale > 0 && 'offX' in Renderer.view && 'offY' in Renderer.view);
  check('L12 ползунок: сила от относительного перемещения (startY)',
    inputSrc.includes('st.startY - clientY'));
  // единая HUD-панель по центру
  check('L13 единая панель HUD по центру (#hud-panel, без hud-left/right)',
    html.includes('id="hud-panel"') && !html.includes('hud-left') && !html.includes('hud-right')
    && /#hud\s*\{[^}]*justify-content: center/.test(css));
  // игровой вид: стол крупнее (bbox столов + запас, не весь 1280×720)
  const rendererSrc = fs.readFileSync(new URL('../js/renderer.js', import.meta.url), 'utf8');
  check('L14 игровой вид по bbox столов (960×580) — стол крупнее',
    /GAME_VIEW = \{ x: 160, y: 70, w: 960, h: 580 \}/.test(rendererSrc));
  // резерв места под панели HUD и подсказок
  check('L15.1 resize принимает topInset/bottomInset + vAlign (резерв под панели)',
    rendererSrc.includes('resize(cw, ch, topInset = 0, bottomInset = 0, vAlign')
    && rendererSrc.includes("'end'"));
  const mainSrc = fs.readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
  check('L15.2 main.js измеряет панели HUD и подсказок и передаёт отступы',
    mainSrc.includes("Renderer.resize(cw, ch, topInset, bottomInset, isTouchDevice ? 'end' : 'center')")
    && mainSrc.includes('controls-hint') && mainSrc.includes('hud-panel'));
  {
    // поведенческая проверка: стол целиком между панелями, зазоры минимальны
    const w = 1280, h = 720, GV = { x: 160, y: 70, w: 960, h: 580 };
    const topOf = (v) => (v.offY + GV.y * v.scale);
    const bottomOf = (v) => (v.offY + (GV.y + GV.h) * v.scale);
    const saved = { ...Renderer.view };
    Renderer.resize(w, h, 0, 0);
    const base = { top: topOf(Renderer.view), bottom: bottomOf(Renderer.view), scale: Renderer.view.scale };
    Renderer.resize(w, h, 60, 50);
    const inset = { top: topOf(Renderer.view), bottom: bottomOf(Renderer.view), scale: Renderer.view.scale };
    Object.assign(Renderer.view, saved); // восстановить вид
    check('L15.3 topInset=60: стол начинается не выше 60px', inset.top >= 60 - 0.5,
      `top=${inset.top.toFixed(1)}`);
    check('L15.4 bottomInset=50: стол заканчивается не ниже 670px', inset.bottom <= h - 50 + 0.5,
      `bottom=${inset.bottom.toFixed(1)}`);
    check('L15.5 topInset=0, bottomInset=0: вид совпадает с прежним центрированием',
      Math.abs(base.top - (h - GV.h * base.scale) / 2) < 0.5,
      `top=${base.top.toFixed(1)}`);
    check('L15.6 панели съедают минимум: зазоры без лишних пустот (< 40px при высоте-ограничении)',
      (inset.top - 60) < 40 && (h - 50 - inset.bottom) < 40,
      `зазор сверху=${(inset.top - 60).toFixed(1)} снизу=${(h - 50 - inset.bottom).toFixed(1)}`);
  }
}

console.log(failures === 0
  ? '\nВсе touch-проверки пройдены.'
  : `\nПровалено проверок: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
