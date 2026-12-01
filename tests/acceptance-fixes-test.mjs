/**
 * tests/acceptance-fixes-test.mjs — целевые тесты исправлений финальной
 * приёмки American 8-Ball v2.
 *
 * Сценарии:
 *   F1  canPlaceCue: биток нельзя поставить в зону захвата лузы
 *       (мгновенный скретч), на границе зоны — можно
 *   F2  called фиксируется в момент удара: авто-объявление вычисляется
 *       ДО удара, ручное объявление приоритетно (фантомный autoCall)
 *   F3  удар с нулевой/микроскопической силой не выполняется (Space)
 *   F4  события 'pocket' не теряются при переполнении буфера событий
 *   F5  онлайн: валидация входящих (shot/cue:placed/match:over),
 *       peer:left замораживает партию, match:restart пересоздаёт партию,
 *       решение в PLAYING не применяется локально
 *   F6  клиент: reject при закрытии до открытия, чистка очереди,
 *       устойчивость send
 *   F7  storage: валидация перечислимых настроек
 *
 * Запуск: node tests/acceptance-fixes-test.mjs
 */

import { EightBallGame } from '../js/eightball/game.js';
import { canPlaceCue, createMatch } from '../js/eightball/rules.js';
import { createWorld, updateWorld } from '../js/physics.js';
import { makeLevel, mulberry32, EIGHTBALL_TABLE } from '../js/eightball/table.js';
import { NetClient } from '../js/net/client.js';
import { OnlineGame, ONLINE_STATUS } from '../js/net/online.js';
import { MSG, ERR, encodeFrame } from '../js/net/protocol.js';
import { Storage } from '../js/storage.js';

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
}

const DT = 1 / 60;
const POCKETS = EIGHTBALL_TABLE.pockets;

function settle(g, maxFrames = 1300) {
  for (let i = 0; i < maxFrames; i++) {
    g.update(DT, null);
    if (!g.shotInProgress) return true;
  }
  return false;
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

/** Игра-шпион: сохраняет отчёт об ударе для проверки. */
class SpyGame extends EightBallGame {
  finishShot() {
    if (this.shotInProgress) this._lastReport = this._buildReport();
    super.finishShot();
  }
}

function openTable(g) {
  g.match.phase = 'open';
  g.match.ballInHand = null;
  if (g.placing) g.confirmCue();
  g.match.ballInHand = null;
}

// ---------- F1. canPlaceCue: зона захвата луз ----------
console.log('F1. Ball in hand: зона захвата луз');
{
  const s = createMatch();
  s.ballInHand = 'anywhere';
  const capture = 26 * 0.75; // pocket.r * POCKET_CAPTURE (согласовано с physics)
  for (let i = 0; i < POCKETS.length; i++) {
    const p = POCKETS[i];
    const inside = { x: p.x + capture - 2, y: p.y };
    check(`луза ${i}: внутри зоны захвата отклонено`, !canPlaceCue(s, inside.x, inside.y, []).ok);
    const justOutside = { x: p.x + capture + 2, y: p.y };
    // точка снаружи зоны может быть вне стола (луз у борта) — проверяем
    // только причину: не «в зоне лузы»
    const v = canPlaceCue(s, justOutside.x, justOutside.y, []);
    check(`луза ${i}: за зоной захвата не «в зоне лузы»`, v.reason !== 'в зоне лузы');
  }
  // центр поля — допустимо
  check('центр стола допустим', canPlaceCue(s, 640, 360, []).ok);
}

// ---------- F2. called фиксируется в момент удара ----------
console.log('F2. Call shot: объявление фиксируется до удара');
{
  // геометрия: биток (500,300), шар 7 на линии в правую верхнюю лузу
  const P2 = POCKETS[2]; // (1028, 172)
  const cuePos = { x: 500, y: 300 };
  const dx = P2.x - cuePos.x, dy = P2.y - cuePos.y;
  const len = Math.hypot(dx, dy);
  const ball7 = { x: cuePos.x + dx * 0.45, y: cuePos.y + dy * 0.45 };
  const angle = Math.atan2(dy, dx);

  // 2а: ручное объявление приоритетнее авто-геометрии
  const g1 = new SpyGame({ callShot: true, players: ['human', 'bot'] });
  g1.startMatch(42);
  openTable(g1);
  stage(g1, { cue: cuePos, balls: [[7, ball7.x, ball7.y]] });
  g1.manualCall = { ball: 7, pocketIndex: 0 }; // объявлено ДРУГОЙ лузы
  g1.aim.angle = angle;
  g1.shoot(0.9);
  settle(g1);
  check('ручное объявление не подменено авто-геометрией',
    g1._lastReport.called?.ball === 7 && g1._lastReport.called?.pocketIndex === 0,
    JSON.stringify(g1._lastReport.called));

  // 2б: авто-объявление вычислено ДО удара: шар 7 упал в объявленную
  // лузу, но после удара он неактивен — пост-ударный computeCall
  // вернул бы null (старый баг даёт called: null → «необъявленная 8-ка» и
  // ложные фолы на обычных шарах)
  const g2 = new SpyGame({ callShot: true, players: ['human', 'bot'] });
  g2.startMatch(42);
  openTable(g2);
  stage(g2, { cue: cuePos, balls: [[7, ball7.x, ball7.y]] });
  g2.aim.angle = angle;
  const preCall = g2.computeCall();
  check('пред-ударная геометрия: очевидный удар определён',
    preCall?.ball === 7 && preCall?.pocketIndex === 2,
    JSON.stringify(preCall));
  g2.shoot(0.9);
  settle(g2);
  const seven = g2.world.balls[7];
  check('шар 7 реально забит (сценарий валиден)', seven && !seven.active);
  check('called сохранён из момента удара (не пост-геометрия)',
    g2._lastReport.called?.ball === 7 && g2._lastReport.called?.pocketIndex === 2,
    JSON.stringify(g2._lastReport.called));
}

// ---------- F3. Удар с нулевой силой ----------
console.log('F3. Нулевая сила — не удар');
{
  const g = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g.startMatch(42);
  openTable(g);
  stage(g, { cue: { x: 300, y: 300 }, balls: [[7, 500, 300]] });
  const x0 = g.world.balls[0].x;
  g.aim.angle = 0;
  g.shoot(0);         // Space при нулевой силе
  check('shoot(0) не начал удар', g.shotInProgress === false);
  g.shoot(0.01);      // ниже MIN_POWER
  check('shoot(0.01) не начал удар', g.shotInProgress === false);
  g.shoot(0.5);
  check('shoot(0.5) удар начал', g.shotInProgress === true);
  settle(g);
  check('биток сместился только от реального удара', g.world.balls[0].x !== x0);
  // executeShot: защита уже была — не регрессируем
  const g2 = new EightBallGame({ callShot: true, players: ['human', 'bot'] });
  g2.startMatch(42);
  openTable(g2);
  check('executeShot(0.01) отклонён', g2.executeShot(0, 0.01, null) === false);
}

// ---------- F4. pocket-события не теряются при переполнении ----------
console.log('F4. События луз при переполнении буфера');
{
  const level = makeLevel(mulberry32(7));
  const world = createWorld(level);
  // переполняем буфер шумовыми событиями
  for (let i = 0; i < 100; i++) world.events.push({ type: 'hit-ball', x: 0, y: 0, strength: 1 });
  // медленный шар над лузой — гарантированное падение
  const cue = world.balls[0];
  const p = POCKETS[3]; // правая нижняя
  cue.x = p.x; cue.y = p.y - 10; // центр в 10px от центра лузы (внутри 0.9r)
  cue.vx = 0; cue.vy = 20;       // медленно вниз, к лузе
  world.sleeping = false;
  let sawPocket = false;
  for (let i = 0; i < 200; i++) {
    updateWorld(world, DT);
    if (world.events.some((e) => e.type === 'pocket' && e.num === 0)) { sawPocket = true; break; }
  }
  check('pocket-событие дошло до потребителей при полном буфере', sawPocket);
  check('буфер не превысил лимит', world.events.length <= 100);
}

// ---------- Mock WS для онлайн-сценариев ----------
function makeMockWS() {
  const listeners = {};
  return {
    sent: [],
    open: false,
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    send(text) { this.sent.push(JSON.parse(text)); },
    close() { this.open = false; (listeners.close ?? []).forEach((f) => f({})); },
    _fire(type, ev = {}) { (listeners[type] ??= []).forEach((f) => f(ev)); },
    _open() { this.open = true; this._fire('open', {}); },
    _message(msg) { this._fire('message', { data: encodeFrame(msg) }); },
  };
}

async function onlineFixture(seed = 42) {
  let ws = null;
  const c = new NetClient({ url: 'wss://mock', wsFactory: () => (ws = makeMockWS()) });
  const g = new OnlineGame({ client: c, playerName: 'Я' });
  const p = c.connect();
  ws._open();
  await p;
  ws._message({ type: MSG.HELLO_OK, playerId: 'P1' });
  ws._message({
    type: MSG.MATCH_START, seed,
    players: [{ id: 'P1', name: 'Я', index: 0 }, { id: 'P2', name: 'С', index: 1 }],
  });
  return { g, ws, client: c };
}

// ---------- F5. Онлайн: валидация и жизненный цикл ----------
console.log('F5. Онлайн: валидация входящих и жизненный цикл');
{
  const { g, ws } = await onlineFixture();

  // валидация shot: NaN-угол и мусор отбрасываются
  const before = { x: g.world.balls[0].x, y: g.world.balls[0].y };
  ws._message({ type: MSG.SHOT, angle: NaN, power: 0.8, call: null });
  check('shot с NaN-углом игнорирован',
    g.shotInProgress === false && g.world.balls[0].x === before.x);
  ws._message({ type: MSG.SHOT, angle: 0, power: -1, call: null });
  check('shot с отрицательной силой игнорирован', g.shotInProgress === false);
  ws._message({ type: MSG.SHOT, angle: 0, power: 0.8, call: { ball: 'x' } });
  check('shot с мусорным call игнорирован', g.shotInProgress === false);

  // валидация cue:placed
  ws._message({ type: MSG.CUE_PLACED, x: NaN, y: 300 });
  check('cue:placed с NaN игнорирован', g.world.balls[0].x === before.x);

  // валидация match:over
  ws._message({ type: MSG.MATCH_OVER, winner: 5, reason: 'hack' });
  check('match:over с неверным winner игнорирован', g.state !== 'match-over');

  // решение в PLAYING: локально НЕ применяется, уходит серверу
  g.match.pending = { type: 'break-foul' };
  const ok = g.resolveDecision('accept');
  check('решение в PLAYING отправлено серверу',
    ok === true && ws.sent.some((m) => m.type === MSG.DECISION && m.action === 'accept'));
  check('решение в PLAYING не применено локально (сервер авторитетен)',
    g.match.pending !== null);

  // match:restart: полная новая расстановка
  const oldWorld = g.world;
  ws._message({ type: MSG.MATCH_RESTART, seed: 999 });
  check('match:restart пересоздал партию',
    g.match.phase === 'break' && g.strokes === 0 && g.world !== oldWorld);
  check('match:restart: все 16 шаров активны', g.world.balls.every((b) => b.active));

  // peer:left: заморозка партии + уведомление и авто-возврат в меню онлайн
  ws._message({ type: MSG.PEER_LEFT });
  check('peer:left: статус offline', g.net.status === ONLINE_STATUS.OFFLINE);
  check('peer:left: ввод заблокирован (canAct=false)', g.canAct() === false);
  check('peer:left: партия заморожена, авто-возврат запланирован',
    g.state === 'play' && g._peerLeftTimer !== null);

  // после заморозки удар соперника не выполняется
  ws._message({ type: MSG.SHOT, angle: 0, power: 0.8, call: null });
  check('после peer:left shot не выполняется', g.shotInProgress === false);
}

// ---------- F6. Клиент: надёжность соединения ----------
console.log('F6. NetClient: отказы и очередь');
{
  // close до открытия → reject
  let ws = null;
  const c1 = new NetClient({ url: 'wss://mock', wsFactory: () => (ws = makeMockWS()) });
  const p1 = c1.connect();
  c1.send({ type: MSG.HELLO, name: 'X' });
  ws._fire('close', {});
  let rejected = null;
  await p1.catch((e) => { rejected = e; });
  check('close до открытия → reject', rejected?.code === ERR.UNAVAILABLE);
  check('очередь очищена при отказе', c1._queue.length === 0);

  // send при мёртвом ws не роняет игру
  const c2 = new NetClient({ url: 'wss://mock', wsFactory: () => makeMockWS() });
  const p2 = c2.connect();
  const badWs = { addEventListener() {}, send() { throw new Error('boom'); } };
  c2.ws = badWs;
  c2._setStatus('open');
  let threw = false;
  try { c2.send({ type: MSG.HELLO, name: 'X' }); } catch { threw = true; }
  check('send при упавшем транспорте не бросает исключение', threw === false);
  await p2.catch(() => {});
}

// ---------- F7. Storage: валидация настроек ----------
console.log('F7. Storage: перечислимые настройки');
{
  Storage.init();
  Storage.settings.quality = 'uber-graphics';
  Storage.settings.aimHelp = 42;
  Storage.migrateSettings();
  check('quality нормализован', Storage.settings.quality === 'high');
  check('aimHelp нормализован', Storage.settings.aimHelp === 'full');
  Storage.settings.quality = 'low';
  Storage.settings.aimHelp = 'off';
  Storage.migrateSettings();
  check('валидные значения сохранены',
    Storage.settings.quality === 'low' && Storage.settings.aimHelp === 'off');
}

console.log(failures === 0
  ? '\nВсе тесты исправлений приёмки пройдены.'
  : `\nПровалено проверок: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
