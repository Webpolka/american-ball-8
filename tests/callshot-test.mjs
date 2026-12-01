/**
 * tests/callshot-test.mjs — добровольный Call Shot прямо на столе:
 *   CS1  обычный удар без объявления НЕ блокируется;
 *   CS2  выбор шара: только легальные цели, повторный клик снимает выбор;
 *   CS3  выбор лузы завершает объявление (manualCall), прицел не блокируется;
 *   CS4  выбор другого шара заменяет объявление; после удара — сброс;
 *   CS5  движок правил: шар в объявленную лузу засчитан, в другую — нет;
 *   CS6  очевидный удар — autoCall (без ручного объявления);
 *   CS7  мышиный путь (beginCharge) и touch-путь (pointerdown canvas);
 *   CS8  разбой — выбор отклонён; ход бота — выбор запрещён;
 *   CS9  Practice: free — запрещён, rules — разрешён;
 *   CS10 панель Call Shot удалена из UI и index.html.
 *   CS12 десктоп: короткий клик выбирает шар/лузу, drag начинает заряд
 *        (от шара, другого шара и пустого места), порог клик/drag,
 *        завершённое объявление переживает drag-удар.
 *
 * Запуск: node tests/callshot-test.mjs
 */

import { EightBallGame } from '../js/eightball/game.js';
import { PracticeGame } from '../js/practice.js';
import { RulesPracticeGame } from '../js/practice-rules.js';
import * as fsMod from 'node:fs';

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
}

const DT = 1 / 60;

function settle(g, maxFrames = 1300) {
  for (let i = 0; i < maxFrames; i++) {
    g.update(DT, null);
    if (!g.shotInProgress) return true;
  }
  return false;
}

function stage(g, positions) {
  for (const b of g.world.balls) {
    if (!b.isCue) b.active = false;
  }
  const cue = g.world.balls[0];
  cue.active = true; cue.sinking = null; cue.vx = 0; cue.vy = 0;
  cue.x = positions.cue.x; cue.y = positions.cue.y;
  for (const [num, x, y] of positions.balls) {
    const b = g.world.balls[num];
    b.active = true; b.sinking = null; b.vx = 0; b.vy = 0;
    b.x = x; b.y = y;
  }
  g.world.sleeping = false;
}

/** Открытый стол (после разбоя): любые объектные шары легальны. */
function openTable(g) {
  g.match.phase = 'open';
  g.match.ballInHand = null;
  g.placing && g.confirmCue();
  g.match.ballInHand = null;
}

const P3 = { x: 1028, y: 548 }; // нижняя правая луза
const P4 = { x: 640, y: 552 };  // нижняя средняя луза

// ---------- CS1. Обычный удар без объявления не блокируется ----------
console.log('CS1. Удар без объявления разрешён');
{
  const g = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g.startMatch(42);
  openTable(g);
  stage(g, { cue: { x: 300, y: 300 }, balls: [[12, 500, 350]] });
  g.aim.angle = Math.atan2(50, 200); // неочевидный удар, объявления нет
  check('удар выполняется без какого-либо объявления', (() => {
    g.shoot(0.5);
    return g.shotInProgress;
  })());
  settle(g);
  check('незавершённый выбор шара не мешает удару', g.callPick === null || g.manualCall === null);
}

// ---------- CS2–CS4. Выбор шара и лузы на столе ----------
console.log('CS2–4. Выбор шара и лузы');
const g = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
g.startMatch(42);
openTable(g);
stage(g, { cue: { x: 300, y: 300 }, balls: [[12, 500, 350]] });

check('CS2: мимо шара — выбор не состоялся', g.callSelectBall(100, 100) === false
  && g.callPick === null);
check('CS2: клик по шару 12 выбирает его', (() => {
  g.callSelectBall(500, 350);
  return g.callPick?.ball === 12;
})());
check('CS2: выбор шара не блокирует прицел и удар', g.isAiming === true);
check('CS2: повторный клик по тому же шару снимает выбор',
  g.callSelectBall(500, 350) === true && g.callPick === null);

check('CS3: шар выбран — луза ещё нет', (() => {
  g.callSelectBall(500, 350);
  return g.callPick?.ball === 12 && g.manualCall === null;
})());
check('CS3: клик мимо лузы не завершает объявление',
  g.callSelectPocket(400, 200) === false && g.manualCall === null);
check('CS3: клик у нижней правой лузы завершает объявление',
  g.callSelectPocket(P3.x, P3.y) === true && g.manualCall?.ball === 12
  && g.manualCall?.pocketIndex === 3 && g.callPick === null);
check('CS3: после завершения объявления удар разрешён', g.isAiming === true);

check('CS4: клик по другому шару заменяет объявление', (() => {
  stage(g, { cue: { x: 300, y: 300 }, balls: [[12, 500, 350], [10, 640, 260]] });
  g.callSelectBall(640, 260);
  return g.callPick?.ball === 10 && g.manualCall === null;
})());
check('CS4: новое объявление завершается выбором лузы заново',
  g.callSelectPocket(P4.x, P4.y) === true
  && g.manualCall?.ball === 10 && g.manualCall?.pocketIndex === 4);

// ---------- CS5. Объявление и движок правил ----------
console.log('CS5. Проверка объявлений движком правил');
{
  // объявлен шар 10 в нижнюю среднюю (4), а забьём в нижнюю правую (3)
  stage(g, { cue: { x: 300, y: 300 }, balls: [[10, 441.99, 348.37]] });
  g.callSelectBall(441.99, 348.37);
  g.callSelectPocket(P4.x, P4.y);
  g.aim.angle = Math.atan2(248, 728); // упадёт в лузу 3
  g.shoot(0.6);
  settle(g);
  check('CS5: шар упал не в объявленную лузу — не засчитан, ход перешёл',
    g.world.balls[10].active === false && g.match.currentPlayer === 1);
  check('CS5: фола нет (забитие не в объявленную лузу — не фол)',
    g.match.foulCount === 0);
  check('CS5: объявление сброшено после удара', g.manualCall === null && g.callPick === null);

  // теперь объявим правильную лузу — засчитается
  const g2 = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g2.startMatch(42);
  openTable(g2);
  stage(g2, { cue: { x: 300, y: 300 }, balls: [[10, 441.99, 348.37]] });
  g2.callSelectBall(441.99, 348.37);
  g2.callSelectPocket(P3.x, P3.y);
  g2.aim.angle = Math.atan2(248, 728);
  g2.shoot(0.6);
  settle(g2);
  check('CS5: забитие в объявленную лузу засчитано (ход остался)',
    g2.world.balls[10].active === false && g2.match.currentPlayer === 0
    && g2.match.foulCount === 0);
}

// ---------- CS6. Очевидный удар ----------
console.log('CS6. Очевидный удар без ручного объявления');
{
  const g3 = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g3.startMatch(42);
  openTable(g3);
  stage(g3, { cue: { x: 300, y: 300 }, balls: [[5, 441.99, 348.37]] });
  g3.aim.angle = Math.atan2(248, 728);
  check('очевидный удар: autoCall по геометрии, ручного объявления нет',
    g3.computeCall() !== null && g3.manualCall === null);
  g3.shoot(0.6);
  settle(g3);
  check('очевидный удар засчитан без ручного объявления',
    g3.world.balls[5].active === false && g3.match.foulCount === 0
    && g3.match.currentPlayer === 0);
}

// ---------- CS7. Мышь и сенсор ----------
console.log('CS7. Пути ввода: мышь и сенсор');
{
  // десктопный путь (main.js): короткий клик — beginPress + callClick,
  // drag — beginDragCharge. beginCharge — только тач-джойстик силы и
  // объявление НЕ выбирает (защита от «фантомного» выбора по устаревшим
  // координатам Input.mouse на таче).
  const g4 = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g4.startMatch(42);
  openTable(g4);
  stage(g4, { cue: { x: 300, y: 300 }, balls: [[7, 500, 350]] });
  g4.beginPress(500, 350);
  g4.callClick(500, 350);
  check('CS7: клик мыши по шару выбирает его',
    g4.callPick?.ball === 7 && g4.charging === false);
  g4.callClick(P3.x, P3.y);
  check('CS7: клик мыши у лузы завершает объявление',
    g4.manualCall?.ball === 7 && g4.manualCall?.pocketIndex === 3);
  // клик мимо шаров и луз — обычное натяжение
  g4.clearManualCall();
  g4.beginPress(400, 300);
  g4.beginDragCharge();
  check('CS7: клик мимо шаров — обычное начало натяжения',
    g4.charging === true && g4.callPick === null);
  g4.cancelCharge();
  // тач-джойстик силы (beginCharge) не выбирает шар по координатам
  g4.beginCharge(500, 350);
  check('CS7: тач-заряд не выбирает шар (нет фантомного объявления)',
    g4.callPick === null && g4.charging === true);
  g4.cancelCharge();

  // touch-путь: pointerdown по канвасу
  const listeners = {};
  const touchCanvas = { addEventListener(type, fn) { (listeners[type] ??= []).push(fn); } };
  const g5 = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g5.startMatch(42);
  openTable(g5);
  stage(g5, { cue: { x: 300, y: 300 }, balls: [[7, 500, 350]] });
  g5.init(touchCanvas, { designFromClient: (x, y) => ({ x, y }) });
  for (const fn of listeners.pointerdown ?? []) {
    fn({ pointerType: 'touch', clientX: 500, clientY: 350 });
  }
  check('CS7: касание выбрало шар', g5.callPick?.ball === 7);
  for (const fn of listeners.pointerdown ?? []) {
    fn({ pointerType: 'touch', clientX: P3.x, clientY: P3.y });
  }
  check('CS7: касание выбрало лузу',
    g5.manualCall?.ball === 7 && g5.manualCall?.pocketIndex === 3 && g5.callPick === null);
}

// ---------- CS8. Ограничения: разбой и ход бота ----------
console.log('CS8. Разбой и ход бота');
{
  const g6 = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g6.startMatch(42);
  g6.confirmCue();
  check('CS8: на разбое выбор шара отклонён', g6.callSelectBall(300, 300) === false);

  const g7 = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g7.startMatch(42);
  openTable(g7);
  stage(g7, { cue: { x: 300, y: 300 }, balls: [[12, 500, 350]] });
  g7.match.currentPlayer = 1; // ход бота
  check('CS8: на ходу бота выбор запрещён', g7.canCall() === false
    && g7.callSelectBall(500, 350) === false);
}

// ---------- CS9. Practice-режимы ----------
console.log('CS9. Practice: free без выбора, rules с выбором');
{
  const pf = new PracticeGame();
  pf.startMatch(42);
  check('CS9: Free Practice — Call Shot выключен', pf.callShotEnabled === false
    && pf.canCall() === false);

  const pr = new RulesPracticeGame();
  pr.startMatch(42);
  pr.confirmCue();
  pr.match.phase = 'open'; // как после разбоя
  pr.match.ballInHand = null;
  stage(pr, { cue: { x: 300, y: 300 }, balls: [[12, 500, 350]] });
  pr.callSelectBall(500, 350);
  pr.callSelectPocket(P3.x, P3.y);
  check('CS9: Rules Practice — выбор шара и лузы работает',
    pr.manualCall?.ball === 12 && pr.manualCall?.pocketIndex === 3);
  // и объявление доходит до отчёта движка
  pr.aim.angle = 0;
  pr.shoot(0.4);
  settle(pr);
  check('CS9: объявление передаётся в отчёт удара (и сбрасывается)',
    pr.manualCall === null && pr.callPick === null);
}

// ---------- CS10. Панель Call Shot удалена ----------
console.log('CS10. Старая панель удалена');
{
  const html = fsMod.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  check('CS10: index.html не содержит панель eb-call', !html.includes('eb-call'));
  const ui = fsMod.readFileSync(new URL('../js/ui.js', import.meta.url), 'utf8');
  check('CS10: ui.js не ссылается на панель', !ui.includes('ebCall')
    && !ui.includes('updateCallPanel') && !ui.includes('renderPocketButtons'));
  const css = fsMod.readFileSync(new URL('../css/style.css', import.meta.url), 'utf8');
  check('CS10: css без стилей панели', !css.includes('.eb-call'));
}

// ---------- CS11. Незавершённое объявление и удар ----------
console.log('CS11. Удар с незавершённым/завершённым объявлением');
{
  // выбран только шар: удар разрешён, незавершённый выбор сброшен ударом
  const g9 = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g9.startMatch(42);
  openTable(g9);
  stage(g9, { cue: { x: 300, y: 300 }, balls: [[12, 500, 350]] });
  g9.callSelectBall(500, 350);
  g9.aim.angle = Math.atan2(50, 200);
  g9.shoot(0.5);
  check('удар с выбранным только шаром выполняется', g9.shotInProgress === true);
  check('незавершённый Call Shot сброшен в момент удара',
    g9.callPick === null && g9.manualCall === null);
  settle(g9);
  check('удар обработан как обычный (неочевидное забитие не засчитано)',
    g9.match.shotCount === 1 && g9.match.currentPlayer === 1);

  // завершённое объявление не срывается кликом по объявленному шару —
  // это обычное начало натяжения
  const g10 = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g10.startMatch(42);
  openTable(g10);
  stage(g10, { cue: { x: 300, y: 300 }, balls: [[12, 500, 350]] });
  g10.callSelectBall(500, 350);
  g10.callSelectPocket(P3.x, P3.y);
  g10.beginCharge(505, 352); // клик по объявленному шару
  check('клик по объявленному шару начинает заряд',
    g10.charging === true && g10.callPick === null);
  check('объявление сохранено (шар и луза)', (() => {
    g10.cancelCharge();
    return g10.manualCall?.ball === 12 && g10.manualCall?.pocketIndex === 3;
  })());
  // замена объявления кликом по другому шару
  stage(g10, { cue: { x: 300, y: 300 }, balls: [[12, 500, 350], [10, 640, 260]] });
  g10.callSelectBall(640, 260);
  check('клик по другому шару заменяет объявление',
    g10.manualCall === null && g10.callPick?.ball === 10);
  // ничего не выбрано — обычный удар
  g10.callSelectBall(500, 350); // снятие выбора (повторный клик)
  g10.aim.angle = Math.atan2(50, 200);
  g10.shoot(0.5);
  check('обычный удар без какого-либо выбора работает', g10.shotInProgress === true);
}

// ---------- CS12. Десктопная мышь: клик vs drag (через реальный Input) ----------
console.log('CS12. Десктопная мышь: короткий клик — выбор, drag — заряд');
{
  // Заглушки DOM (как в touch-test.mjs) ДО импорта input.js.
  const noop = () => {};
  const listeners = {};
  const mouseCanvas = {
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
  };
  const winListeners = {};
  globalThis.window = {
    addEventListener(type, fn) { (winListeners[type] ??= []).push(fn); },
  };
  globalThis.document = { documentElement: null };
  const { Input } = await import('../js/input.js');

  const fire = (type, ev) => { (listeners[type] ?? []).forEach((fn) => fn(ev)); };
  const winFire = (type, ev) => { (winListeners[type] ?? []).forEach((fn) => fn(ev)); };

  const g12 = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g12.startMatch(42);
  openTable(g12);
  stage(g12, { cue: { x: 300, y: 300 }, balls: [[7, 500, 350], [10, 700, 250]] });

  // те же обработчики, что в main.js (cur — активная игра сценария)
  let cur = g12;
  Input.init(mouseCanvas, {
    chargeStart: () => cur.beginCharge(Input.mouse.x, Input.mouse.y), // тач
    chargeEnd: () => cur.releaseCharge(),
    chargeCancel: () => cur.cancelCharge(),
    pressStart: () => cur.beginPress(Input.mouse.x, Input.mouse.y),
    pressDrag: () => cur.beginDragCharge(),
    chargeClick: () => cur.callClick(Input.mouse.x, Input.mouse.y),
    setPower: (p) => cur.setPower(p),
    aimAt: (x, y) => cur.aimAt(x, y),
    shoot: () => cur.shoot(cur.aim.power),
    restart: noop, onPause: noop,
  });
  Input.view = null; // запасной путь координат: scale = 1, порог 6 design px

  // 1. Короткий клик по шару выбирает его
  fire('mousedown', { button: 0, clientX: 500, clientY: 350 });
  winFire('mousemove', { clientX: 502, clientY: 352 }); // 2.8px < порога
  winFire('mouseup', { button: 0 });
  check('CS12: короткий клик по шару выбирает шар', g12.callPick?.ball === 7);
  check('CS12: клик не начал заряд', g12.charging === false && Input.charging === false);

  // 2. Короткий клик у лузы завершает объявление
  fire('mousedown', { button: 0, clientX: P3.x, clientY: P3.y });
  winFire('mouseup', { button: 0 });
  check('CS12: клик у лузы завершает объявление',
    g12.manualCall?.ball === 7 && g12.manualCall?.pocketIndex === 3);

  // 3. Клик по объявленному шару не отменяет объявление
  fire('mousedown', { button: 0, clientX: 500, clientY: 350 });
  winFire('mouseup', { button: 0 });
  check('CS12: клик по объявленному шару сохраняет объявление',
    g12.manualCall?.ball === 7 && g12.manualCall?.pocketIndex === 3
    && g12.callPick === null);

  // 4. Drag от выбранного шара начинает заряд, не сбрасывая объявление
  fire('mousedown', { button: 0, clientX: 500, clientY: 350 });
  winFire('mousemove', { clientX: 500, clientY: 400 }); // 50px > порога
  check('CS12: drag от объявленного шара начинает заряд',
    Input.charging === true && g12.charging === true);
  check('CS12: drag не изменил объявление',
    g12.manualCall?.ball === 7 && g12.manualCall?.pocketIndex === 3);
  check('CS12: drag не выбрал шар повторно', g12.callPick === null);
  winFire('mousemove', { clientX: 460, clientY: 460 }); // натяжка назад
  g12.update(DT, Input); // игровой кадр: updateAim считает силу натяжки
  check('CS12: натяжка наращивает силу', g12.aim.power > 0);
  winFire('mouseup', { button: 0 });
  check('CS12: отпускание drag выполняет удар', g12.shotInProgress === true);
  check('CS12: объявление проверяется после объявленного удара',
    g12.manualCall?.ball === 7 && g12.manualCall?.pocketIndex === 3);
  settle(g12);
  check('CS12: удар обработан, ход передан', g12.match.shotCount === 1);

  // 5. Drag от другого шара — заряд без выбора
  const g13 = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g13.startMatch(42);
  openTable(g13);
  stage(g13, { cue: { x: 300, y: 300 }, balls: [[7, 500, 350], [10, 700, 250]] });
  cur = g13;
  fire('mousedown', { button: 0, clientX: 700, clientY: 250 });
  winFire('mousemove', { clientX: 640, clientY: 250 }); // тяга влево (против angle=0)
  check('CS12: drag от другого шара начинает заряд',
    g13.charging === true && g13.callPick === null);
  g13.update(DT, Input);
  check('CS12: натяжка от другого шара наращивает силу', g13.aim.power > 0);
  winFire('mouseup', { button: 0 });
  check('CS12: drag-удар от другого шара выполнен', g13.shotInProgress === true);
  settle(g13);

  // 6. Drag с пустого места — заряд без выбора
  const g14 = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g14.startMatch(42);
  openTable(g14);
  stage(g14, { cue: { x: 300, y: 300 }, balls: [[7, 500, 350]] });
  cur = g14;
  fire('mousedown', { button: 0, clientX: 900, clientY: 400 });
  winFire('mousemove', { clientX: 840, clientY: 400 }); // тяга влево (против angle=0)
  check('CS12: drag с пустого места начинает заряд',
    g14.charging === true && g14.callPick === null);
  g14.update(DT, Input);
  check('CS12: натяжка с пустого места наращивает силу', g14.aim.power > 0);
  winFire('mouseup', { button: 0 });
  check('CS12: drag-удар с пустого места выполнен', g14.shotInProgress === true);
  settle(g14);

  // 7. Порог: перемещение меньше 6px остаётся кликом
  const g15 = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g15.startMatch(42);
  openTable(g15);
  stage(g15, { cue: { x: 300, y: 300 }, balls: [[7, 500, 350]] });
  cur = g15;
  fire('mousedown', { button: 0, clientX: 500, clientY: 350 });
  winFire('mousemove', { clientX: 504, clientY: 350 }); // 4px < порога
  check('CS12: микро-сдвиг не начинает заряд', g15.charging === false);
  winFire('mouseup', { button: 0 });
  check('CS12: микро-сдвиг завершился кликом-выбором', g15.callPick?.ball === 7);

  // 8. Подтверждение битка коротким кликом сохранено
  const g16 = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g16.startMatch(42);
  cur = g16;
  fire('mousedown', { button: 0, clientX: 300, clientY: 300 });
  winFire('mouseup', { button: 0 });
  check('CS12: клик при размещении битка подтверждает его (без drag)',
    g16.placing === false && g16.charging === false && Input.charging === false);
}

console.log(failures === 0
  ? '\nВсе тесты Call Shot пройдены.'
  : `\nПровалено проверок: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
