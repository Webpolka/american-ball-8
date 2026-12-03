import './helpers/i18n.mjs'; // словари локализации для Node (до UI-проверок)
/**
 * tests/eightball-game-test.mjs — интеграционные тесты этапа 3:
 * EightBallGame + реальная физика + движок правил WPA.
 *
 * Сценарии выполняются на настоящем физическом движке (createWorld/
 * updateWorld) с реальными ударами — не синтетическими отчётами:
 *   G1  старт партии и стартовое размещение битка (ball in hand в доме)
 *   G2  размещение битка: предпросмотр и подтверждение
 *   G3  разбой полным ударом → стол открыт
 *   G4  прямое забивание при открытом столе → назначение группы
 *   G5  скрэтч → фол, ball in hand, реактивация битка
 *   G6  промах по всем шарам → фол
 *   G7  первым задет чужой шар → фол
 *   G8  восьмёрка в объявленную лузу после расчистки группы → победа
 *   G9  преждевременная восьмёрка → поражение
 *   G10 восьмёрка на разбое: решение respot → физическое выставление
 *   G11 пауза/продолжение/рестарт партии
 *   G12 прицеливание блокируется во время удара
 *   G13 регрессия: Practice (свободная игра) работает без изменений
 *
 * Запуск: node tests/eightball-game-test.mjs
 */

import { EightBallGame } from '../js/eightball/game.js';
import { PracticeGame } from '../js/practice.js';
import { createMatch, applyShot } from '../js/eightball/rules.js';

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}`); failures++; }
}

const DT = 1 / 60;

/** Прокатить физику до полной остановки (макс. ~20 с игрового времени). */
function settle(g, maxFrames = 1300) {
  for (let i = 0; i < maxFrames; i++) {
    g.update(DT, null);
    if (!g.shotInProgress) return true;
  }
  return false;
}

/** Удар с заданным углом и силой + ожидание остановки. */
function shootAndSettle(g, angle, power) {
  g.aim.angle = angle;
  g.shoot(power);
  return settle(g);
}

/** Тестовая расстановка: активны только биток и перечисленные шары. */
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

// ---------- G1. Старт партии ----------
console.log('G1. Старт партии');
{
  const g = new EightBallGame();
  g.startMatch(42);
  check('состояние play, партия создана', g.state === 'play' && g.match !== null);
  check('16 шаров: биток + 15 объектных', g.world.balls.length === 16);
  check('balls[0] — биток (инвариант физики)', g.world.balls[0].isCue === true);
  check('фаза разбоя', g.match.phase === 'break');
  check('ball in hand за линией дома на старте', g.match.ballInHand === 'kitchen');
  check('режим размещения активен', g.placing === true);
  check('удар заблокирован до размещения', g.isAiming === false);
  check('биток за линией дома', g.world.balls[0].x <= 440);
  check('все 15 объектных на столе',
    g.world.balls.filter((b) => !b.isCue && b.active).length === 15);
}

// ---------- G2. Размещение битка ----------
console.log('G2. Ball in hand: размещение');
{
  const g = new EightBallGame();
  g.startMatch(7);
  // предпросмотр в допустимой точке дома
  const moved = g.previewCue(380, 300);
  check('предпросмотр в доме работает', moved && Math.hypot(g.world.balls[0].x - 380, g.world.balls[0].y - 300) < 0.01);
  // вне дома — отклонено
  const rejected = g.previewCue(700, 360);
  check('точка перед линией дома отклонена', !rejected);
  // подтверждение
  const ok = g.confirmCue();
  check('подтверждение снимает ball in hand', ok && g.match.ballInHand === null);
  check('режим размещения выключен', g.placing === false);
  check('удар разрешён после размещения', g.isAiming === true);
}

// ---------- G3. Разбой ----------
console.log('G3. Разбой полным ударом');
{
  const g = new EightBallGame();
  g.startMatch(42);
  g.confirmCue();
  // прицел на апекс (биток в центре дома, апекс на той же высоте)
  g.aim.angle = 0;
  g.shoot(1);
  const settled = settle(g);
  check('разбой завершается', settled && !g.shotInProgress);
  check('стол открыт после разбоя (группы не назначены)',
    g.match.phase === 'open' && g.match.groups[0] === null && g.match.groups[1] === null);
  check('фола разбоя нет', g.match.foulCount === 0);
  check('счётчик ударов = 1', g.strokes === 1);
  check('трассировщик физики очищен после удара', g.world.trace === null);
  check('ожидаемых решений нет', g.match.pending === null);
}

// ---------- G4. Прямое забивание → группа ----------
console.log('G4. Прямое забивание, назначение группы');
{
  const g = new EightBallGame();
  g.startMatch(42);
  g.confirmCue();
  g.match.phase = 'open'; // стол открыт (после разбоя)
  // биток (300,300) → нижняя правая луза (1028,548); шар 3 на линии
  const angle = Math.atan2(248, 728);
  stage(g, { cue: { x: 300, y: 300 }, balls: [[3, 441.99, 348.37]] });
  shootAndSettle(g, angle, 0.65);
  const b3 = g.world.balls[3];
  check('шар 3 забит (реальная физика)', !b3.active);
  check('группа solids назначена игроку 0', g.match.phase === 'play' && g.match.groups[0] === 'solids');
  check('сплошных осталось 6', g.match.remaining.solids.length === 6);
  check('биток не упал', g.world.balls[0].active);
  check('шар в руке не активирован', g.match.ballInHand === null && !g.placing);
}

// ---------- G5. Скрэтч ----------
console.log('G5. Скрэтч → ball in hand');
{
  const g = new EightBallGame();
  g.startMatch(42);
  g.confirmCue();
  g.match.phase = 'open';
  stage(g, { cue: { x: 300, y: 300 }, balls: [] });
  shootAndSettle(g, Math.atan2(248, 728), 0.5); // прямо в нижнюю правую лузу
  check('биток упал в лузу', !g.world.balls[0].active || g.world.cueRespawnPending === false);
  check('фол: скрэтч', g.match.foulCount === 1);
  check('ball in hand в любой точке', g.match.ballInHand === 'anywhere');
  check('режим размещения активен', g.placing === true);
  check('биток реактивирован для размещения', g.world.balls[0].active);
  check('удар заблокирован до размещения', g.isAiming === false);
  // размещение и продолжение
  g.previewCue(400, 200);
  g.confirmCue();
  check('после размещения удар разрешён', g.isAiming === true && g.match.ballInHand === null);
}

// ---------- G6. Промах по всем шарам ----------
console.log('G6. Нет контакта — фол');
{
  const g = new EightBallGame();
  g.startMatch(42);
  g.confirmCue();
  g.match.phase = 'open';
  stage(g, { cue: { x: 300, y: 300 }, balls: [] });
  shootAndSettle(g, -Math.PI / 2, 0.4); // вверх в пустой борт
  check('фол: нет контакта', g.match.foulCount === 1);
  check('ball in hand выдан', g.match.ballInHand === 'anywhere');
}

// ---------- G7. Чужой шар первым контактом ----------
console.log('G7. Первым задет чужой шар');
{
  const g = new EightBallGame();
  g.startMatch(42);
  g.confirmCue();
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  stage(g, { cue: { x: 300, y: 300 }, balls: [[9, 441.99, 348.37]] });
  shootAndSettle(g, Math.atan2(248, 728), 0.4);
  check('фол: первым задет полосатый', g.match.foulCount === 1 && g.match.ballInHand === 'anywhere');
  check('режим размещения активен', g.placing === true);
}

// ---------- G8. Легальная восьмёрка → победа ----------
console.log('G8. Восьмёрка: легальная победа');
{
  const g = new EightBallGame();
  g.startMatch(42);
  g.confirmCue();
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  g.match.remaining.solids = []; // группа расчистена
  // восьмёрка на линии биток → нижняя правая луза
  stage(g, { cue: { x: 300, y: 300 }, balls: [[8, 441.99, 348.37]] });
  g.aim.angle = Math.atan2(248, 728);
  const call = g.computeCall();
  check('объявление распознано по линии прицела',
    call && call.ball === 8 && call.pocketIndex === 3);
  shootAndSettle(g, Math.atan2(248, 728), 0.6);
  check('партия завершена победой игрока 0', g.match.over?.winner === 0);
  check('состояние match-over', g.state === 'match-over');
  check('результат для UI передан', g.matchResult?.winner === 0);
}

// ---------- G9. Преждевременная восьмёрка ----------
console.log('G9. Восьмёрка раньше времени → поражение');
{
  const g = new EightBallGame();
  g.startMatch(42);
  g.confirmCue();
  g.match.phase = 'play';
  g.match.groups = ['solids', 'stripes'];
  g.match.remaining.solids = [3]; // группа НЕ расчистена
  stage(g, { cue: { x: 300, y: 300 }, balls: [[8, 441.99, 348.37]] });
  shootAndSettle(g, Math.atan2(248, 728), 0.6);
  check('поражение: восьмёрка раньше времени', g.match.over?.winner === 1 && g.match.over?.reason === 'eight-too-early');
  check('состояние match-over', g.state === 'match-over');
}

// ---------- G10. Восьмёрка на разбое: решение + физическое выставление ----------
console.log('G10. Восьмёрка на разбое: respot');
{
  const g = new EightBallGame();
  g.startMatch(42);
  g.confirmCue();
  // синтетический отчёт разбоя с забитой 8-й (логика покрыта правилами, R3);
  // здесь проверяется связка решения с физикой
  g.match = applyShot(createMatch(), {
    firstContact: 1, pocketed: [8], pocketedIn: { 8: 1 }, cuePocketed: false,
    cueOffTable: false, objectOffTable: [], railsAfterContact: { cue: 1, object: 5 },
    called: null,
  }).state;
  const dec = g.getDecision();
  // WPA 4.9: без скрэтча решение за бьющим (player 0)
  check('решение предложено (бьющему)', dec?.title.includes('ваш выбор')
    && dec.options.length === 2 && g.match.currentPlayer === 0);
  check('удар заблокирован до решения', g.isAiming === false);
  const ok = g.resolveDecision('respot');
  check('решение принято, pending снят', ok && g.match.pending === null);
  const eight = g.world.balls[8];
  check('восьмёрка физически выставлена на стол', eight.active === true);
  check('восьмёрка на длинной линии (y = 360)', Math.abs(eight.y - 360) < 0.5);
  check('восьмёрка за точкой (место занято апексом)', eight.x > 840);
  check('удар снова разрешён', g.isAiming === true);
  // rerack даёт полную новую партию: и матч, и МИР пересозданы
  // (регрессия К1: забитые при разбое шары снова на столе)
  g.match = applyShot(createMatch(), {
    firstContact: 1, pocketed: [8], pocketedIn: { 8: 1 }, cuePocketed: false,
    cueOffTable: false, objectOffTable: [], railsAfterContact: { cue: 1, object: 5 },
    called: null,
  }).state;
  g.resolveDecision('rerack');
  check('переигрывание разбоя: свежая партия', g.match.phase === 'break' && g.strokes === 0);
  check('переигрывание разбоя: мир пересоздан (все 16 активны)',
    g.world.balls.length === 16 && g.world.balls.every((b) => b.active));
}

// ---------- G11. Пауза / рестарт ----------
console.log('G11. Пауза, рестарт');
{
  const g = new EightBallGame();
  g.startMatch(42);
  // пауза/продолжение во время размещения: ball in hand сохраняется
  g.pause();
  check('пауза', g.state === 'pause');
  g.pause();
  check('продолжение', g.state === 'play');
  check('ball in hand сохраняется через паузу (прицел остаётся скрыт)',
    g.placing === true && g.match.ballInHand === 'kitchen');
  g.confirmCue();
  check('после подтверждения размещения прицел восстанавливается',
    g.placing === false && g.isAiming === true);
  g.strokes = 5;
  g.restartLevel();
  check('рестарт = новая партия', g.match.phase === 'break' && g.strokes === 0);
  check('все шары восстановлены', g.world.balls.filter((b) => b.active).length === 16);
  check('размещение битка снова активно', g.placing === true);
}

// ---------- G12. Блокировка прицеливания ----------
console.log('G12. Прицеливание во время удара');
{
  const g = new EightBallGame();
  g.startMatch(42);
  g.confirmCue();
  g.aim.angle = 0;
  g.shoot(1);
  const during = g.aim.angle;
  g.aimAt(500, 100); // попытка сменить направление в полёте
  check('направление во время удара не меняется', g.aim.angle === during);
  check('повторный удар во время удара игнорируется', (() => { g.shoot(1); return g.strokes <= 1; })());
}

// ---------- G14. Цикл натяжения: нажатие → движение → выстрел ----------
console.log('G14. Полный цикл натяжения');
{
  const g = new EightBallGame();
  g.startMatch(42);
  g.confirmCue();
  stage(g, { cue: { x: 300, y: 300 }, balls: [] });
  // наведение вправо
  const inp = { charging: false, keys: new Set(),
    mouse: { x: 450, y: 300, inside: true, moved: true } };
  g.updateAim(1 / 60, inp);
  check('наведение задаёт направление', Math.abs(g.aim.angle) < 1e-6);
  // нажатие ЛКМ: начало подготовки (direction fixed)
  g.beginCharge(450, 300);
  check('подготовка начата, pullOrigin задан', g.charging && g.pullOrigin !== null);
  // оттягивание назад на 100px
  g.updateAim(1 / 60, { charging: true, keys: new Set(),
    mouse: { x: 350, y: 300, inside: true, moved: true } });
  check('сила по проекции оттягивания ≈ 0.34',
    Math.abs(g.aim.power - (100 - 12) / 260) < 1e-9, `power=${g.aim.power.toFixed(3)}`);
  // перпендикулярное движение силу не добавляет
  g.updateAim(1 / 60, { charging: true, keys: new Set(),
    mouse: { x: 350, y: 400, inside: true, moved: true } });
  check('перпендикулярное движение не меняет силу',
    Math.abs(g.aim.power - (100 - 12) / 260) < 1e-9);
  // отпускание = удар
  g.releaseCharge();
  check('отпускание выполняет удар', g.shotInProgress && g.strokes === 1);
  check('после удара pullOrigin сброшен', g.pullOrigin === null);
  check('повторное отпускание без заряда — нет второго удара',
    (() => { g.releaseCharge(); return g.strokes === 1; })());
}

// ---------- G15. Регрессия: ЛКМ при размещении битка ----------
console.log('G15. ЛКМ при размещении битка (регрессия TypeError)');
{
  const g = new EightBallGame();
  g.startMatch(42);
  // ЛКМ зажата (Input.charging = true), но подготовка ещё не начата:
  // beginCharge подтверждает размещение и выходит рано — updateAim
  // обязан не упасть и не начать натяжение
  g.update(1 / 60, null); // кадр в режиме размещения
  g.beginCharge(380, 300); // подтверждение размещения (Input.charging=true)
  check('размещение подтверждено, внутренней подготовки нет',
    !g.placing && !g.charging && g.pullOrigin === null);
  // палец/кнопка ещё зажаты: updateAim с input.charging=true не падает
  let ok = true;
  try {
    g.updateAim(1 / 60, { charging: true, keys: new Set(),
      mouse: { x: 450, y: 300, inside: true, moved: true } });
  } catch (e) { ok = false; }
  check('updateAim без pullOrigin не падает', ok);
  check('натяжение не начато, сила 0', !g.charging && g.aim.power === 0);
  // отпускание зажатой кнопки не создаёт удар
  g.releaseCharge();
  check('отпускание после подтверждения — без удара', g.strokes === 0 && !g.shotInProgress);
  // после отпускания обычный цикл работает
  g.aim.angle = 0;
  g.beginCharge(450, 300);
  g.updateAim(1 / 60, { charging: true, keys: new Set(),
    mouse: { x: 350, y: 300, inside: true, moved: true } });
  g.releaseCharge();
  check('повторное нажатие запускает обычный цикл удара', g.shotInProgress && g.strokes === 1);
}

// ---------- G16. ЛКМ во время хода шаров ----------
console.log('G16. ЛКМ во время хода — без падения и без зависания');
{
  const g = new EightBallGame();
  g.startMatch(42);
  g.confirmCue();
  stage(g, { cue: { x: 300, y: 300 }, balls: [] });
  g.shoot(0.8);
  // зажатие ЛКМ во время хода: beginCharge выходит рано (isAiming=false)
  g.beginCharge(450, 300);
  check('подготовка во время хода не начинается', !g.charging && g.pullOrigin === null);
  let ok = true;
  try {
    g.updateAim(1 / 60, { charging: true, keys: new Set(),
      mouse: { x: 450, y: 300, inside: true, moved: true } });
  } catch (e) { ok = false; }
  check('updateAim во время хода с зажатой ЛКМ не падает', ok);
  settle(g);
  check('фол без контакта распознан (нужен ball in hand)',
    g.match.foulCount === 1 && g.placing === true);
  g.confirmCue();
  check('после размещения битка удар снова доступен', g.isAiming);
  // отмена/завершение без pullOrigin не падают
  g.cancelCharge();
  g.releaseCharge();
  check('отмена и отпускание без pullOrigin безопасны', !g.charging && g.aim.power === 0);
}

// ---------- G13. Регрессия Practice ----------
console.log('G13. Practice: свободная игра без строгих правил');
{
  const g = new PracticeGame();
  g.startMatch(42);
  check('practice стартует без ball in hand', g.state === 'play' && g.placing === false);
  check('режим practice', g.mode === 'practice' && g.match === null);
  check('удар разрешён сразу', g.isAiming === true);
  check('все 15 шаров на столе', g.ballsRemaining() === 15);
  // удар мимо всех шаров — НЕ фол в свободной игре (на столе есть шар —
  // пустой стол означал бы завершение тренировки)
  stage(g, { cue: { x: 300, y: 300 }, balls: [[9, 700, 200]] });
  shootAndSettle(g, -Math.PI / 2, 0.4);
  check('промах не считается фолом', g.lastFoul === null);
  check('партия не завершается', g.state === 'play' && g.matchResult === null);
  // забитие шаров: последний (единственный на столе) шар завершает тренировку
  stage(g, { cue: { x: 300, y: 300 }, balls: [[1, 441.99, 348.37]] });
  shootAndSettle(g, Math.atan2(248, 728), 0.65);
  check('шар 1 забит без правил', g.world.balls[1].active === false);
  check('последний шар завершает тренировку автоматически', g.state === 'match-over'
    && g.matchResult?.winner === 0 && g.matchResult?.reason === 'practice-complete');
  check('остаток шаров для HUD (в stage-сценарии забит единственный шар)', g.ballsRemaining() === 0);
  g.restartLevel();
  // скрэтч: биток возвращается на стол
  stage(g, { cue: { x: 300, y: 300 }, balls: [[9, 700, 200]] });
  shootAndSettle(g, Math.atan2(248, 728), 0.5);
  check('биток реактивирован после скрэтча', g.world.balls[0].active === true);
  check('биток за линией дома (центр дома)', g.world.balls[0].x <= 440);
  // новая расстановка
  g.startMatch(43);
  check('новая расстановка: 16 шаров', g.world.balls.filter((b) => b.active).length === 16);
}

console.log(failures === 0
  ? '\nВсе интеграционные тесты American 8-Ball пройдены.'
  : `\nИнтеграционные тесты провалены: ${failures}.`);
process.exit(failures === 0 ? 0 : 1);
