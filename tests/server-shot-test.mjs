/**
 * tests/server-shot-test.mjs — интеграционные тесты авторитетной серверной
 * симуляции ударов (этап 2 Online Multiplayer).
 *
 *   T1  разбой: сервер сам симулирует, оба клиента получают одинаковый
 *       авторитетный снапшот (16 шаров, позиции и скорости)
 *   T2  игрок 2 видит тот же результат и выполняет следующий удар в свой ход
 *   T3  игрок не может ударить дважды подряд (пока идёт симуляция)
 *   T4  поддельные данные: NaN-угол, клиентский state:sync — отклонены,
 *       серверное состояние не портится
 *   T5  Call Shot: объявление передаётся и проверяется (правильная луза —
 *       засчитано; неверная — не засчитано, ход перешёл)
 *   T6  фол → ball-in-hand синхронизирован; неверное размещение битка
 *       отклонено, верное — подтверждено обоим игрокам
 *   T7  победа на восьмёрке завершает матч у ОБОИХ клиентов (match:over)
 *   T8  решения (pending) применяются сервером; rerack даёт новую партию
 *   T9  сквозной сценарий на OnlineGame-клиентах: BIH-размещение, удар,
 *       применение авторитетного состояния на стороне клиента
 *
 * Дeterministic-сценарии через прямую расстановку СЕРВЕРНОЙ сессии
 * (white-box): клиенты при этом работают только по протоколу.
 *
 * Запуск: node tests/server-shot-test.mjs
 */

import { startServer } from '../server/main.js';
import { NetClient } from '../js/net/client.js';
import { OnlineGame, ONLINE_STATUS } from '../js/net/online.js';
import { MSG } from '../js/net/protocol.js';
import { EIGHTBALL_TABLE } from '../js/eightball/table.js';
import { GROUPS } from '../js/eightball/rules.js';

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const POCKETS = EIGHTBALL_TABLE.pockets;

function waitFor(client, type, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const fn = (msg) => {
      if (msg.type === type) {
        clearTimeout(timer);
        const idx = client._msgHandlers.indexOf(fn);
        if (idx >= 0) client._msgHandlers.splice(idx, 1);
        resolve(msg);
      }
    };
    const timer = setTimeout(() => {
      const idx = client._msgHandlers.indexOf(fn);
      if (idx >= 0) client._msgHandlers.splice(idx, 1);
      reject(new Error(`таймаут ожидания ${type}`));
    }, timeoutMs);
    client.onMessage(fn);
  });
}

async function connect(port) {
  const c = new NetClient({ url: `ws://127.0.0.1:${port}/ws` });
  await c.connect();
  return c;
}

async function hello(port, name) {
  const c = await connect(port);
  const ok = waitFor(c, MSG.HELLO_OK);
  c.send({ type: MSG.HELLO, name });
  await ok;
  return c;
}

/** Пара клиентов в одной комнате с запущенным матчем (white-box доступ). */
async function roomOfTwo(port, nameA = 'Игрок1', nameB = 'Игрок2') {
  const a = await hello(port, nameA);
  const b = await hello(port, nameB);
  a.send({ type: MSG.ROOM_CREATE });
  const code = (await waitFor(a, MSG.ROOM_CREATED)).roomId;
  const aStart = waitFor(a, MSG.MATCH_START);
  const bStart = waitFor(b, MSG.MATCH_START);
  const aSync = waitFor(a, MSG.STATE_SYNC);
  const bSync = waitFor(b, MSG.STATE_SYNC);
  b.send({ type: MSG.ROOM_JOIN, roomId: code });
  await Promise.all([aStart, bStart, aSync, bSync]);
  const room = server.manager.rooms.get(code);
  return { a, b, code, room, session: room.session };
}

/** Расстановка серверного мира (white-box, только для тестов). */
function stageServer(session, { cue, balls, match = {} }) {
  for (const b of session.world.balls) {
    if (!b.isCue) b.active = false;
  }
  const cb = session.world.balls[0];
  cb.active = true; cb.sinking = null; cb.vx = 0; cb.vy = 0; cb._lip = false;
  cb.x = cue.x; cb.y = cue.y;
  for (const [num, x, y] of balls) {
    const b = session.world.balls[num];
    b.active = true; b.sinking = null; b.vx = 0; b.vy = 0; b._lip = false;
    b.x = x; b.y = y;
  }
  session.world.sleeping = false;
  Object.assign(session.match, match);
  session.match.ballInHand = match.ballInHand ?? null;
  session.match.pending = match.pending ?? null;
}

/** Шар на линии биток→луза. */
function onLine(cuePos, pocketIdx, t = 0.42) {
  const p = POCKETS[pocketIdx];
  const dx = p.x - cuePos.x, dy = p.y - cuePos.y;
  return { x: cuePos.x + dx * t, y: cuePos.y + dy * t };
}

const server = await startServer({ port: 0 });
const port = server.port;
console.log(`Сервер поднят на :${port}`);

// ---------- T1. Разбой: серверная симуляция ----------
console.log('T1. Разбой симулируется сервером');
{
  const { a, b, session } = await roomOfTwo(port);
  const before = session.world.balls.map((bl) => ({ x: bl.x, y: bl.y }));
  const syncA = waitFor(a, MSG.STATE_SYNC);
  const syncB = waitFor(b, MSG.STATE_SYNC);
  const rejected = waitFor(a, MSG.SHOT_REJECTED, 800).catch(() => null);
  a.send({ type: MSG.SHOT, angle: 0.0, power: 1.0, call: null }); // прямой удар
  void rejected;
  const [sa, sb] = await Promise.all([syncA, syncB]);
  check('T1: снапшоты обоих клиентов идентичны',
    JSON.stringify(sa.balls) === JSON.stringify(sb.balls)
    && JSON.stringify(sa.match) === JSON.stringify(sb.match));
  check('T1: 16 шаров в снапшоте, скорости нулевые (осели)',
    sa.balls.length === 16 && sa.balls.every((bl) => bl.vx === 0 && bl.vy === 0));
  const changed = sa.balls.some((bl, i) => bl.x !== before[i].x || bl.y !== before[i].y);
  check('T1: сервер реально сдвинул шары (позиции авторитетные)', changed);
  check('T1: ход засчитан', sa.match.shotCount === 1);
  a.close(); b.close();
}

// ---------- T2. Следующий удар в свой ход ----------
console.log('T2. Игрок 2 видит результат и бьёт в свой ход');
{
  const { a, b, session } = await roomOfTwo(port);
  // после разбоя передаём ход игроку 1 (детерминированность теста)
  session.match.currentPlayer = 1;
  session.match.phase = 'open';
  const cuePos = { x: 300, y: 360 };
  stageServer(session, {
    cue: cuePos, balls: [[1, onLine(cuePos, 2).x, onLine(cuePos, 2).y]],
    match: { currentPlayer: 1, phase: 'open' },
  });
  const syncA = waitFor(a, MSG.STATE_SYNC);
  const syncB = waitFor(b, MSG.STATE_SYNC);
  // игрок 0 сначала пытается ударить не в свой ход
  const rejA = waitFor(a, MSG.SHOT_REJECTED);
  a.send({ type: MSG.SHOT, angle: 0, power: 0.5 });
  const rejMsg = await rejA;
  check('T2: удар не в свой ход отклонён (shot:rejected)', rejMsg.type === MSG.SHOT_REJECTED);
  b.send({ type: MSG.SHOT, angle: Math.atan2(POCKETS[2].y - cuePos.y, POCKETS[2].x - cuePos.x), power: 0.9 });
  const [sa, sb] = await Promise.all([syncA, syncB]);
  check('T2: удар игрока 1 исполнен сервером (shotCount=1)',
    sa.match.shotCount === 1 && sb.match.shotCount === 1);
  check('T2: результат у обоих одинаков',
    JSON.stringify(sa.balls) === JSON.stringify(sb.balls));
  check('T2: шар 1 забит серверной физикой',
    sa.balls.find((bl) => bl.num === 1)?.active === false);
  a.close(); b.close();
}

// ---------- T3. Двойной удар ----------
console.log('T3. Удар во время симуляции отклонён');
{
  const { a, b, session } = await roomOfTwo(port);
  const cuePos = { x: 300, y: 360 };
  stageServer(session, {
    cue: cuePos, balls: [[1, onLine(cuePos, 2).x, onLine(cuePos, 2).y]],
    match: { currentPlayer: 0, phase: 'open' },
  });
  const sync = waitFor(a, MSG.STATE_SYNC);
  a.send({ type: MSG.SHOT, angle: 0.0, power: 0.9 }); // удар начат
  a.send({ type: MSG.SHOT, angle: Math.PI, power: 0.9 }); // второй подряд — тем же тиком
  const second = waitFor(a, MSG.SHOT_REJECTED, 1500);
  const rej = await second;
  check('T3: второй удар до остановки шаров отклонён',
    rej.type === MSG.SHOT_REJECTED && rej.reason.includes('не завершён'));
  await sync;
  check('T3: после завершения удар принят ровно один раз', session.match.shotCount === 1);
  b.close();
  a.close();
}

// ---------- T4. Поддельные данные ----------
console.log('T4. Поддельные данные отклоняются');
{
  const { a, b, session } = await roomOfTwo(port);
  const cuePos = { x: 300, y: 360 };
  stageServer(session, {
    cue: cuePos, balls: [[1, onLine(cuePos, 2).x, onLine(cuePos, 2).y]],
    match: { currentPlayer: 0, phase: 'open' },
  });
  const rej = waitFor(a, MSG.SHOT_REJECTED);
  a.send({ type: MSG.SHOT, angle: NaN, power: 0.9 });
  const rejMsg = await rej;
  check('T4: NaN-угол отклонён', rejMsg.type === MSG.SHOT_REJECTED);

  const err = waitFor(a, MSG.ERROR);
  a.send({ type: MSG.STATE_SYNC, match: { over: { winner: 0 } }, balls: 'всё забито' });
  const errMsg = await err;
  check('T4: клиентский state:sync отклонён как серверный тип',
    errMsg.code === 'protocol');

  // серверное состояние не тронуто: шар 1 на месте, матч в фазе open
  const ball1 = session.world.balls[1];
  check('T4: серверное состояние не изменилось от поддельных данных',
    ball1.active === true && session.match.phase === 'open'
    && session.match.over === null);
  b.close();
  a.close();
}

// ---------- T5. Call Shot ----------
console.log('T5. Call Shot передаётся и проверяется');
{
  const { a, b, session } = await roomOfTwo(port);
  const cuePos = { x: 300, y: 360 };
  const ballPos = onLine(cuePos, 2);
  stageServer(session, {
    cue: cuePos, balls: [[1, ballPos.x, ballPos.y]],
    match: { currentPlayer: 0, phase: 'open' },
  });
  const sync = waitFor(a, MSG.STATE_SYNC);
  const angle = Math.atan2(POCKETS[2].y - cuePos.y, POCKETS[2].x - cuePos.x);
  a.send({ type: MSG.SHOT, angle, power: 0.9, call: { ball: 1, pocketIndex: 2 } });
  const sa = await sync;
  check('T5: объявленный шар в объявленную лузу засчитан',
    sa.lastResult?.legalPot === true && sa.lastResult.pocketed.includes(1));
  check('T5: группы назначены из забитого сплошного',
    sa.match.groups[0] === GROUPS.SOLIDS);
  check('T5: ход остался у забившего', sa.match.currentPlayer === 0);

  // неверная луза: объявление не подтверждается, ход переходит
  const cuePos2 = { x: 300, y: 360 };
  const ballPos2 = onLine(cuePos2, 2);
  stageServer(session, {
    cue: cuePos2, balls: [[2, ballPos2.x, ballPos2.y]],
    match: { currentPlayer: 0, phase: 'open', groups: [null, null] },
  });
  const sync2 = waitFor(a, MSG.STATE_SYNC);
  a.send({ type: MSG.SHOT, angle, power: 0.9, call: { ball: 2, pocketIndex: 0 } });
  const sa2 = await sync2;
  check('T5: неверная объявленная луза — забитие не засчитано',
    sa2.lastResult?.legalPot === false && sa2.lastResult.pocketed.includes(2));
  check('T5: ход перешёл сопернику', sa2.match.currentPlayer === 1);
  b.close();
  a.close();
}

// ---------- T6. Фол и ball-in-hand ----------
console.log('T6. Фол → ball in hand; проверка размещения');
{
  const { a, b, session } = await roomOfTwo(port);
  stageServer(session, {
    cue: { x: 300, y: 300 }, balls: [[9, 520, 300]],
    match: {
      currentPlayer: 0, phase: 'play', ballInHand: null,
      groups: [GROUPS.SOLIDS, GROUPS.STRIPES],
    },
  });
  const sync = waitFor(a, MSG.STATE_SYNC);
  a.send({ type: MSG.SHOT, angle: 0, power: 0.4 }); // первый контакт — чужой 9
  const sa = await sync;
  check('T6: фол зафиксирован сервером',
    sa.lastResult?.foul === true && sa.lastResult.foulReason != null);
  check('T6: ball in hand у соперника (игрок 1)',
    sa.match.currentPlayer === 1 && sa.match.ballInHand === 'anywhere');
  check('T6: фол синхронизирован обоим',
    (await waitFor(b, MSG.STATE_SYNC)).match.ballInHand === 'anywhere');

  // неверное размещение (в зоне лузы) — отклонено
  const p0 = POCKETS[0];
  const rej = waitFor(b, MSG.SHOT_REJECTED);
  b.send({ type: MSG.CUE_PLACE, x: p0.x + 5, y: p0.y + 5 });
  const rejMsg = await rej;
  check('T6: размещение в зоне лузы отклонено',
    rejMsg.type === MSG.SHOT_REJECTED && rejMsg.reason.includes('луз'));
  check('T6: ball in hand сохранён после отказа',
    session.match.ballInHand === 'anywhere');

  // вне стола — отклонено
  const rej2 = waitFor(b, MSG.SHOT_REJECTED);
  b.send({ type: MSG.CUE_PLACE, x: -500, y: 360 });
  await rej2;
  check('T6: размещение вне стола отклонено', session.match.ballInHand === 'anywhere');

  // верное размещение — подтверждено обоим
  const placedA = waitFor(a, MSG.CUE_PLACED);
  const placedB = waitFor(b, MSG.CUE_PLACED);
  const syncAfter = waitFor(a, MSG.STATE_SYNC);
  b.send({ type: MSG.CUE_PLACE, x: 640, y: 360 });
  const [pa, pb, saAfter] = await Promise.all([placedA, placedB, syncAfter]);
  check('T6: подтверждённая позиция разослана обоим',
    pa.x === 640 && pa.y === 360 && pb.x === 640 && pb.y === 360);
  check('T6: биток сервером выставлен, ball in hand снят',
    session.world.balls[0].x === 640 && saAfter.match.ballInHand === null);
  a.close(); b.close();
}

// ---------- T7. Победа на восьмёрке ----------
console.log('T7. Победа завершает матч у обоих');
{
  const { a, b, session } = await roomOfTwo(port);
  const cuePos = { x: 340, y: 420 };
  const ball8 = onLine(cuePos, 3, 0.45);
  stageServer(session, {
    cue: cuePos, balls: [[8, ball8.x, ball8.y]],
    match: {
      currentPlayer: 0, phase: 'play', ballInHand: null,
      groups: [GROUPS.SOLIDS, GROUPS.STRIPES],
      remaining: { solids: [], stripes: [9] }, // игрок 0 расчищен — на восьмёрке
    },
  });
  const overA = waitFor(a, MSG.MATCH_OVER);
  const overB = waitFor(b, MSG.MATCH_OVER);
  const syncA = waitFor(a, MSG.STATE_SYNC);
  const angle = Math.atan2(POCKETS[3].y - cuePos.y, POCKETS[3].x - cuePos.x);
  a.send({ type: MSG.SHOT, angle, power: 0.9, call: { ball: 8, pocketIndex: 3 } });
  const [oa, ob, sa] = await Promise.all([overA, overB, syncA]);
  check('T7: match:over получен обоими с одинаковым победителем',
    oa.winner === 0 && ob.winner === 0 && oa.reason === 'eight-pocketed');
  check('T7: состояние матча отмечено over',
    sa.match.over?.winner === 0 && sa.match.over?.reason === 'eight-pocketed');
  a.close(); b.close();
}

// ---------- T8. Решения (pending) и rerack ----------
console.log('T8. Решения применяются сервером');
{
  const { a, b, session } = await roomOfTwo(port);
  // выбор группы
  session.match.pending = { type: 'group-choice' };
  const sync = waitFor(a, MSG.STATE_SYNC);
  a.send({ type: MSG.DECISION, action: GROUPS.STRIPES });
  const sa = await sync;
  check('T8: выбор группы применён сервером',
    sa.match.groups[0] === GROUPS.STRIPES && sa.match.pending === null);

  // чужое решение отклонено
  session.match.pending = { type: 'break-foul' };
  const rej = waitFor(b, MSG.SHOT_REJECTED);
  b.send({ type: MSG.DECISION, action: 'accept' });
  const rejMsg = await rej;
  check('T8: решение не в свой ход отклонено', rejMsg.type === MSG.SHOT_REJECTED);

  // rerack: полная новая партия с новым seed
  const oldSeed = session.seed;
  const restartA = waitFor(a, MSG.MATCH_RESTART);
  const restartB = waitFor(b, MSG.MATCH_RESTART);
  const syncA = waitFor(a, MSG.STATE_SYNC);
  a.send({ type: MSG.DECISION, action: 'rerack' });
  const [ra, rb, saAfter] = await Promise.all([restartA, restartB, syncA]);
  check('T8: match:restart обоим с новым seed',
    ra.seed !== oldSeed && ra.seed === rb.seed);
  check('T8: новая партия в фазе разбоя',
    saAfter.match.phase === 'break' && saAfter.match.shotCount === 0);
  check('T8: все 16 шаров активны в новой расстановке',
    saAfter.balls.every((bl) => bl.active === true));
  a.close(); b.close();
}

// ---------- T9. Сквозной сценарий на OnlineGame-клиентах ----------
console.log('T9. OnlineGame-клиенты: BIH, удар, авторитетное состояние');
{
  const ga = new OnlineGame({ url: `ws://127.0.0.1:${port}/ws`, playerName: 'Ола' });
  const gb = new OnlineGame({ url: `ws://127.0.0.1:${port}/ws`, playerName: 'Боря' });
  await ga.createRoom();
  // roomId назначает сервер (room:created приходит асинхронно после
  // createRoom) — ждём его появления
  for (let i = 0; i < 50 && !ga.net.roomId; i++) await sleep(50);
  const code = ga.net.roomId;
  check('T9: код комнаты получен', typeof code === 'string' && code.length === 4);
  await gb.joinRoom(code);
  await sleep(400); // match:start + state:sync обоим
  check('T9: оба клиента в партии (PLAYING, мир создан)',
    ga.net.status === ONLINE_STATUS.PLAYING && gb.net.status === ONLINE_STATUS.PLAYING
    && ga.world !== null && gb.world !== null);

  const room = server.manager.rooms.get(code);
  const session = room.session;
  // расчищенная позиция: игрок 0 (Ола) забивает шар 1 в объявленную лузу.
  // ballInHand 'kitchen' сохранён — разбой начинается с размещения битка
  // (стейджинг не отменяет BIH, иначе cue:place сервер отклонит).
  const cuePos = { x: 300, y: 360 };
  const ballPos = onLine(cuePos, 2);
  stageServer(session, {
    cue: cuePos, balls: [[1, ballPos.x, ballPos.y]],
    match: { currentPlayer: 0, phase: 'open', ballInHand: 'kitchen' },
  });

  // Ола: на разбое ball-in-hand 'kitchen' — выставляет биток в тестовую
  // позицию (как placement-превью) и подтверждает. Затем удар-НАМЕРЕНИЕ:
  // после shot:accepted оба клиента детерминированно воспроизводят удар
  // локальной физикой, а авторитетный state:sync применяется ПОСЛЕ
  // завершения реплея. Тест крутит кадры update() у обоих клиентов.
  ga.world.balls[0].x = cuePos.x;
  ga.world.balls[0].y = cuePos.y;
  check('T9: биток подтверждён в кухне (BIH снят)', ga.confirmCue() === true);
  await sleep(150); // cue:place обрабатывается сервером, sync обоим
  ga.aim.angle = Math.atan2(POCKETS[2].y - cuePos.y, POCKETS[2].x - cuePos.x);
  const sent = ga.shoot(0.9);
  check('T9: удар отправлен как намерение (без локальной физики)',
    sent === true && ga._awaitingShot === true);
  const frame = async () => {
    ga.update(1 / 60, null);
    gb.update(1 / 60, null);
    await new Promise((r) => setImmediate(r)); // event loop: сервер симулирует
  };
  for (let i = 0; i < 4000; i++) {
    await frame();
    if (ga._replay == null && gb._replay == null
        && ga._inFlightShotId == null && gb._inFlightShotId == null
        && ga.match.shotCount === 1 && gb.match.shotCount === 1) break;
  }
  check('T9: shotId получен и применён у Олы', ga._appliedShotId === 1,
    `applied=${ga._appliedShotId}`);
  check('T9: авторитетный результат применён у Олы (шар 1 забит)',
    ga.world.balls[1].active === false && ga.match.shotCount === 1);
  check('T9: у Бори тот же результат без собственного удара',
    gb.world.balls[1].active === false && gb.match.shotCount === 1);
  check('T9: ход вернулся Оле (легальное забитие), она может бить',
    ga.match.currentPlayer === 0 && ga.canAct() === true);
  check('T9: позиции шаров у клиентов совпадают',
    ga.world.balls.every((bl, i) => Math.abs(bl.x - gb.world.balls[i].x) < 0.01
      && Math.abs(bl.y - gb.world.balls[i].y) < 0.01));

  ga.leave(); gb.leave();
}

// close доходит до сервера асинхронно — опрашиваем статистику
let stats = server.manager.stats();
for (let i = 0; i < 40 && (stats.players > 0 || stats.rooms > 0); i++) {
  await sleep(50);
  stats = server.manager.stats();
}
check('сервер чист после всех сценариев', stats.rooms === 0 && stats.players === 0, JSON.stringify(stats));
server.httpServer.close();

console.log(failures === 0
  ? '\nВсе тесты серверной симуляции пройдены.'
  : `\nПровалено проверок: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
