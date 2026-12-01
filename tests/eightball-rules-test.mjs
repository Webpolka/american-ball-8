/**
 * tests/eightball-rules-test.mjs — тесты движка правил American 8-Ball
 * (WPA) на ДВУХ игроков (v2: единый движок для человека, компьютера и
 * будущего авторитетного сервера).
 *
 * Сценарии:
 *   R1  createMatch: разбой, биток игрока 0, ball in hand в доме
 *   R2  фолы: скрэтч, промах, чужой первым, нет борта — ball in hand
 *       у СОПЕРНИКА, ход переходит
 *   R3  незаконный разбой → pending break-foul у соперника; accept/rerack
 *   R4  открытый стол: назначение группы забитием, выбор группы при
 *       забитии обеих
 *   R5  смена хода: своё забитие — продолжает, без забития — соперник
 *   R6  call shot: свой шар в объявленную лузу — засчитан; не в ту лузу
 *       — не засчитан (ход переходит, шар остаётся забитым)
 *   R7  восьмёрка: победа после расчистки в объявленную лузу
 *   R8  поражения: ранняя 8-я, фол на 8-й, не та луза, вылет 8-й
 *   R9  8-я на разбое: pending break-eight у соперника; respot/rerack
 *   R10 ball in hand: canPlaceCue/placeCue (зоны, пересечения)
 *   R11 spotEight: задняя точка, обход занятых мест
 *   R12 legalObjectBalls/isOnEight/summary
 *
 * Запуск: node tests/eightball-rules-test.mjs
 */

import {
  GROUPS, createMatch, applyShot, chooseGroup, resolveBreakEight, resolveBreakFoul,
  canPlaceCue, placeCue, spotEight, legalObjectBalls, isOnEight, summary,
} from '../js/eightball/rules.js';
import { FOOT_SPOT, HEAD_STRING_X, EIGHTBALL_TABLE } from '../js/eightball/table.js';

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
}

const X1 = EIGHTBALL_TABLE.points[0].x, Y1 = EIGHTBALL_TABLE.points[0].y;
const X2 = EIGHTBALL_TABLE.points[2].x, Y2 = EIGHTBALL_TABLE.points[2].y;

/** Базовый отчёт: удар без событий. */
const report = (over = {}) => ({
  firstContact: null, pocketed: [], pocketedIn: {}, cuePocketed: false,
  cueOffTable: false, objectOffTable: [], railsAfterContact: { cue: 0, object: 0 },
  called: null, ...over,
});

/** Состояние «группа назначена, группа расчищена, на восьмёрке». */
function onEightState(player = 0, group = 'solids') {
  const s = createMatch();
  s.phase = 'play';
  s.groups[player] = group;
  s.groups[1 - player] = group === 'solids' ? 'stripes' : 'solids';
  s.remaining[group] = [];
  return s;
}

// ---------- R1. Создание партии ----------
console.log('R1. Создание партии');
{
  const s = createMatch();
  check('фаза разбоя', s.phase === 'break');
  check('бьёт игрок 0', s.currentPlayer === 0 && s.breaker === 0);
  check('ball in hand за линией дома', s.ballInHand === 'kitchen');
  check('группы не назначены', s.groups[0] === null && s.groups[1] === null);
  check('по 7 шаров каждой группы', s.remaining.solids.length === 7 && s.remaining.stripes.length === 7);
}

// ---------- R2. Фолы ----------
console.log('R2. Фолы: ball in hand у соперника');
{
  // скрэтч при открытом столе
  let s = createMatch();
  s.phase = 'open';
  let r = applyShot(s, report({ firstContact: 1, cuePocketed: true }));
  check('скрэтч — фол', r.result.foul && r.result.foulReason === 'scratch');
  check('ход перешёл к игроку 1', r.state.currentPlayer === 1);
  check('ball in hand anywhere у соперника', r.state.ballInHand === 'anywhere');

  // промах
  s = createMatch(); s.phase = 'open';
  r = applyShot(s, report({ firstContact: null }));
  check('промах — фол no-contact', r.result.foul && r.result.foulReason === 'no-contact');
  check('ход у игрока 1', r.state.currentPlayer === 1);

  // чужой первым при назначенных группах
  s = createMatch(); s.phase = 'play'; s.groups = ['solids', 'stripes'];
  r = applyShot(s, report({ firstContact: 9, railsAfterContact: { cue: 1, object: 0 } }));
  check('первым задет чужой шар — фол', r.result.foul && r.result.foulReason === 'wrong-first-contact');
  check('ход у игрока 1', r.state.currentPlayer === 1);

  // нет борта после контакта
  s = createMatch(); s.phase = 'play'; s.groups = ['solids', 'stripes'];
  r = applyShot(s, report({ firstContact: 1, railsAfterContact: { cue: 0, object: 0 } }));
  check('нет борта после контакта — фол', r.result.foul && r.result.foulReason === 'no-rail-after-contact');

  // забитие чужого при легальном ударе (первым задет свой) — не фол,
  // шар остаётся забитым, но ход переходит (свой не забит)
  s = createMatch(); s.phase = 'play'; s.groups = ['solids', 'stripes'];
  r = applyShot(s, report({ firstContact: 1, pocketed: [9], railsAfterContact: { cue: 0, object: 1 } }));
  check('забитие чужого — не фол', !r.result.foul);
  check('шар остаётся забитым', r.state.remaining.stripes.length === 6);
  check('свой не забит — ход переходит', r.state.currentPlayer === 1);
}

// ---------- R3. Незаконный разбой ----------
console.log('R3. Незаконный разбой');
{
  const s = createMatch();
  const r = applyShot(s, report({ firstContact: 1, railsAfterContact: { cue: 0, object: 2 } }));
  check('фол illegal-break', r.result.foul && r.result.foulReason === 'illegal-break');
  check('pending break-foul у соперника (игрок 1)',
    r.state.pending?.type === 'break-foul' && r.state.currentPlayer === 1);

  const acc = resolveBreakFoul(r.state, 'accept');
  check('accept: ball in hand в доме у игрока 1',
    acc.ok && acc.state.ballInHand === 'kitchen' && acc.state.currentPlayer === 1
    && acc.state.phase === 'open' && !acc.state.pending);

  const rr = resolveBreakFoul(r.state, 'rerack');
  check('rerack: новая партия, снова разбой игрока 0',
    rr.ok && rr.state.phase === 'break' && rr.state.currentPlayer === 0 && rr.state.shotCount === 0);

  // легальный разбой: ≥4 объектных в борта
  const s2 = createMatch();
  const r2 = applyShot(s2, report({ firstContact: 1, railsAfterContact: { cue: 0, object: 4 } }));
  check('разбой с 4 бортами — легален', !r2.result.foul && r2.state.phase === 'open');
  check('после разбоя без забития — ход переходит', r2.state.currentPlayer === 1);
}

// ---------- R4. Открытый стол и группы ----------
console.log('R4. Открытый стол');
{
  // разбой забил шар — стол остаётся открытым
  let s = createMatch();
  let r = applyShot(s, report({ firstContact: 3, pocketed: [3], railsAfterContact: { cue: 0, object: 1 } }));
  check('разбой с забитием легален, стол открыт', !r.result.foul && r.state.phase === 'open');
  check('группы ещё не назначены', r.state.groups[0] === null);
  check('разбой с забитием — удар продолжается', r.result.continues && r.state.currentPlayer === 0);

  // забитие при открытом столе назначает группу
  r = applyShot(r.state, report({ firstContact: 5, pocketed: [5], railsAfterContact: { cue: 0, object: 1 } }));
  check('забитие сплошного — группа solids игроку 0',
    r.state.groups[0] === GROUPS.SOLIDS && r.state.phase === 'play');
  check('ход продолжается', r.result.continues && r.state.currentPlayer === 0);

  // обе группы — выбор
  s = createMatch(); s.phase = 'open';
  r = applyShot(s, report({ firstContact: 2, pocketed: [2, 11], railsAfterContact: { cue: 0, object: 1 } }));
  check('обе группы — pending group-choice', r.state.pending?.type === 'group-choice');
  const ch = chooseGroup(r.state, GROUPS.STRIPES);
  check('выбор группы назначает текущему игроку', ch.ok && ch.state.groups[0] === 'stripes' && ch.state.phase === 'play');
  const bad = chooseGroup(r.state, GROUPS.SOLIDS);
  check('выбор также допустим для solids', bad.ok && bad.state.groups[0] === 'solids');
}

// ---------- R5. Смена хода ----------
console.log('R5. Смена хода');
{
  const s = createMatch(); s.phase = 'play'; s.groups = ['solids', 'stripes'];
  // свой забит — продолжает
  let r = applyShot(s, report({ firstContact: 1, pocketed: [1], railsAfterContact: { cue: 0, object: 1 } }));
  check('забил свой — продолжает', r.result.continues && r.state.currentPlayer === 0);
  // мимо — переходит
  r = applyShot(s, report({ firstContact: 1, railsAfterContact: { cue: 1, object: 0 } }));
  check('без забития — ход соперника', r.state.currentPlayer === 1 && !r.result.continues);
  check('shotCount растёт', r.state.shotCount === 1);
}

// ---------- R6. Call shot ----------
console.log('R6. Call shot');
{
  const s = createMatch(); s.phase = 'play'; s.groups = ['solids', 'stripes'];
  s.remaining.solids = [1, 2];

  // объявил 1 в лузу 2 — упал в лузу 2: засчитан
  let r = applyShot(s, report({
    firstContact: 1, pocketed: [1], pocketedIn: { 1: 2 }, called: { ball: 1, pocketIndex: 2 },
  }));
  check('шар в объявленную лузу — засчитан, ход продолжается',
    r.result.legalPot && r.result.continues && r.state.currentPlayer === 0);

  // объявил 1 в лузу 0 — упал в лузу 2: не засчитан
  r = applyShot(s, report({
    firstContact: 1, pocketed: [1], pocketedIn: { 1: 2 }, called: { ball: 1, pocketIndex: 0 },
  }));
  check('не в объявленную лузу — не засчитан (не фол)', !r.result.legalPot && !r.result.foul);
  check('шар остаётся забитым', r.state.remaining.solids.length === 1);
  check('ход переходит', r.state.currentPlayer === 1);

  // очевидный удар (called=null) — всё забитое засчитывается
  r = applyShot(s, report({ firstContact: 1, pocketed: [1], pocketedIn: { 1: 3 } }));
  check('очевидный удар: забитое засчитано', r.result.legalPot && r.result.continues);
}

// ---------- R7. Победа ----------
console.log('R7. Победа восьмёркой');
{
  const s = onEightState(0, 'solids');
  const r = applyShot(s, report({
    firstContact: 8, pocketed: [8], pocketedIn: { 8: 3 }, called: { ball: 8, pocketIndex: 3 },
  }));
  check('победа бьющего', r.result.win && r.state.over?.winner === 0);
  check('причина — eight-pocketed', r.state.over?.reason === 'eight-pocketed');
  check('фаза over', r.state.phase === 'over');

  // повторный удар после завершения — ignored
  const r2 = applyShot(r.state, report({ firstContact: 8 }));
  check('удар после over игнорируется', r2.result.ignored === true);
}

// ---------- R8. Поражения ----------
console.log('R8. Поражения');
{
  // ранняя 8-я
  let s = createMatch(); s.phase = 'play'; s.groups = ['solids', 'stripes'];
  let r = applyShot(s, report({ firstContact: 8, pocketed: [8] }));
  check('ранняя 8-я — поражение бьющего',
    r.result.loss && r.state.over?.winner === 1 && r.state.over?.reason === 'eight-too-early');

  // фол на 8-й (скрэтч при забитии 8-й)
  s = onEightState(0, 'solids');
  r = applyShot(s, report({ firstContact: 8, pocketed: [8], cuePocketed: true, pocketedIn: { 8: 0 }, called: { ball: 8, pocketIndex: 0 } }));
  check('фол при забитии 8-й — поражение',
    r.result.loss && r.state.over?.reason === 'foul-on-eight');

  // не та луза
  s = onEightState(0, 'solids');
  r = applyShot(s, report({ firstContact: 8, pocketed: [8], pocketedIn: { 8: 5 }, called: { ball: 8, pocketIndex: 1 } }));
  check('8-я не в объявленную лузу — поражение',
    r.result.loss && r.state.over?.reason === 'eight-wrong-pocket');

  // вылет 8-й
  s = onEightState(0, 'solids');
  r = applyShot(s, report({ firstContact: 8, objectOffTable: [8] }));
  check('8-я за бортом — поражение',
    r.result.loss && r.state.over?.reason === 'eight-off-table');
}

// ---------- R9. 8-я на разбое (WPA 4.9) ----------
console.log('R9. 8-я на разбое');
{
  // без скрэтча: решение (переигровка/выставление) за БЬЮЩИМ
  const s = createMatch();
  const r = applyShot(s, report({ firstContact: 1, pocketed: [8], pocketedIn: { 8: 0 } }));
  check('pending break-eight (не поражение)', r.state.pending?.type === 'break-eight');
  check('решение у бьющего', r.state.currentPlayer === 0 && !r.state.over);

  const rsp = resolveBreakEight(r.state, 'respot');
  check('respot: 8-я выставляется, стол продолжает разбивавший',
    rsp.ok && rsp.state.eightSpotted && rsp.state.phase === 'open' && rsp.state.currentPlayer === 0);

  const rr = resolveBreakEight(r.state, 'rerack');
  check('rerack: новая партия', rr.ok && rr.state.phase === 'break' && rr.state.shotCount === 0);

  // со скрэтчем: решение за входящим (соперником); respot — биток в доме
  // у ВХОДЯЩЕГО игрока, он же и играет
  const s2 = createMatch();
  const r2 = applyShot(s2, report({ firstContact: 1, pocketed: [8], cuePocketed: true }));
  check('скрэтч: решение у соперника', r2.state.currentPlayer === 1 && r2.state.pending?.scratch);
  const rsp2 = resolveBreakEight(r2.state, 'respot');
  check('respot после скрэтча: ball in hand в доме у входящего',
    rsp2.ok && rsp2.state.ballInHand === 'kitchen' && rsp2.state.currentPlayer === 1);
}

// ---------- R10. Ball in hand ----------
console.log('R10. Ball in hand: размещение');
{
  const s = createMatch(); // kitchen
  const mid = { x: 300, y: 360 };
  check('точка в доме допустима', canPlaceCue(s, mid.x, mid.y, []).ok);
  check('точка перед линией дома отклонена', !canPlaceCue(s, HEAD_STRING_X + 10, 360, []).ok);
  check('вне стола отклонено', !canPlaceCue(s, X1 - 40, 360, []).ok);
  check('пересечение с шаром отклонено', !canPlaceCue(s, mid.x, mid.y, [{ x: mid.x, y: mid.y }]).ok);
  const pl = placeCue(s, mid.x, mid.y, []);
  check('placeCue снимает ball in hand', pl.ok && pl.state.ballInHand === null);
  check('партия не мутируется', s.ballInHand === 'kitchen');
}

// ---------- R11. spotEight ----------
console.log('R11. Выставление восьмёрки');
{
  const p = spotEight([]);
  check('свободная задняя точка', Math.abs(p.x - FOOT_SPOT.x) < 0.01 && Math.abs(p.y - FOOT_SPOT.y) < 0.01);
  const p2 = spotEight([{ x: FOOT_SPOT.x, y: FOOT_SPOT.y }]);
  check('занятая точка — смещение к заднему борту', p2.x > FOOT_SPOT.x && p2.y === FOOT_SPOT.y);
}

// ---------- R12. Вспомогательные ----------
console.log('R12. legalObjectBalls / isOnEight / summary');
{
  const s = createMatch();
  check('на разбое: все, кроме 8-й', legalObjectBalls(s).length === 14 && !legalObjectBalls(s).includes(8));
  s.phase = 'play'; s.groups = ['solids', 'stripes'];
  check('группа назначена: только свои', legalObjectBalls(s).every((n) => n >= 1 && n <= 7));
  s.remaining.solids = [];
  check('группа расчищена: только 8-я', legalObjectBalls(s).length === 1 && legalObjectBalls(s)[0] === 8);
  check('isOnEight', isOnEight(s) === true);
  check('isOnEight чужого игрока false', isOnEight(s, 1) === false);
  const sum = summary(s);
  check('summary: поля на месте', sum.phase === 'play' && sum.currentPlayer === 0 && sum.onEight === true);
  check('summary: открытый стол', summary(createMatch()).openTable === true);
}

// ---------- R13. Взаимное назначение групп и вырожденные состояния ----------
console.log('R13. Взаимные группы (WPA) и «открытый стол без шаров»');
{
  // назначение группы одному игроку назначает дополнение сопернику
  let s = createMatch(); s.phase = 'open'; s.currentPlayer = 0;
  let r = applyShot(s, report({ firstContact: 1, pocketed: [3] }));
  check('игрок 0 получил solids', r.state.groups[0] === 'solids');
  check('соперник получил stripes (WPA)', r.state.groups[1] === 'stripes');
  s = createMatch(); s.phase = 'open'; s.currentPlayer = 1;
  r = applyShot(s, report({ firstContact: 9, pocketed: [12] }));
  check('игрок 1 получил stripes', r.state.groups[1] === 'stripes');
  check('соперник получил solids (WPA)', r.state.groups[0] === 'solids');
  // chooseGroup тоже назначает взаимно
  s = createMatch(); s.phase = 'open';
  r = applyShot(s, report({ firstContact: 1, pocketed: [1, 10] }));
  check('забиты обе группы — group-choice', r.state.pending?.type === 'group-choice');
  r = chooseGroup(r.state, 'solids');
  check('chooseGroup: бьющему solids', r.state.groups[0] === 'solids');
  check('chooseGroup: сопернику stripes', r.state.groups[1] === 'stripes');

  // вырожденный случай A: phase='play', группы не назначены, не-восьмёрок нет
  s = createMatch(); s.phase = 'play'; s.groups = [null, null];
  s.remaining.solids = []; s.remaining.stripes = [];
  check('play без групп, шаров нет: легальна только 8-я',
    legalObjectBalls(s).length === 1 && legalObjectBalls(s)[0] === 8);
  check('isOnEight в этом состоянии', isOnEight(s) === true);

  // вырожденный случай B: открытый стол, не-восьмёрки кончились
  s = createMatch(); // phase='break' → переведём в 'open'
  s.phase = 'open'; s.remaining.solids = []; s.remaining.stripes = [];
  check('open без шаров: легальна только 8-я',
    legalObjectBalls(s).length === 1 && legalObjectBalls(s)[0] === 8);
  check('isOnEight на открытом столе без шаров', isOnEight(s) === true);
  // забитие 8-й из этого состояния — победа (с объявлением), не поражение
  r = applyShot(s, report({ firstContact: 8, pocketed: [8], pocketedIn: { 8: 0 }, called: { ball: 8, pocketIndex: 0 } }));
  check('8-я из вырожденного состояния: победа бьющего',
    r.result.win === true && r.result.winner === 0 && r.state.over.reason === 'eight-pocketed');
}

console.log(failures === 0
  ? '\nВсе тесты движка правил American 8-Ball пройдены.'
  : `\nПровалено проверок: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
