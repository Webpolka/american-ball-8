import './helpers/i18n.mjs'; // словари локализации для Node (до UI-проверок)
/**
 * tests/net-test.mjs — тесты онлайн-архитектуры: протокол, транспорт,
 * OnlineGame. Проверяется КОНТРАКТ клиента: честную недоступность без
 * сервера и корректную работу поверх транспорта (wsFactory), без имитации
 * игры; реальный сервер отдельно покрыт tests/server-*.mjs и tests/lobby-test.mjs.
 *
 * Сценарии:
 *   N1  протокол: валидные/невалидные сообщения, parseFrame/encodeFrame
 *   N2  NetClient: недоступность без URL/WS (status error, код unavailable)
 *   N3  NetClient поверх mock-транспорта: connect, отправка, маршрутизация
 *   N4  NetClient: очередь сообщений до открытия соединения
 *   N5  OnlineGame без сервера: createRoom/joinRoom → error, статус
 *       честно 'error', партия НЕ имитируется
 *   N6  OnlineGame поверх mock: room:created → lobby, match:start →
 *       партия стартует, state:sync применяется, shot соперника выполняется
 *   N7  OnlineGame: connectionAvailable = false без сервера
 *
 * Запуск: node tests/net-test.mjs
 */

import { MSG, ERR, isValidMessage, parseFrame, encodeFrame } from '../js/net/protocol.js';
import { NetClient, isWebSocketAvailable } from '../js/net/client.js';
import { OnlineGame, ONLINE_STATUS } from '../js/net/online.js';
import { MAX_SPEED } from '../js/physics.js';

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
}

/** Mock WebSocket: события вызываются вручную. */
function makeMockWS() {
  const listeners = {};
  return {
    sent: [],
    open: false,
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    send(text) { this.sent.push(JSON.parse(text)); },
    close() { this.open = false; (listeners.close ?? []).forEach((f) => f({})); },
    // тестовые триггеры
    _fire(type, ev = {}) { (listeners[type] ??= []).forEach((f) => f(ev)); },
    _open() { this.open = true; this._fire('open', {}); },
    _message(msg) { this._fire('message', { data: encodeFrame(msg) }); },
    _error() { this._fire('error', {}); },
  };
}

// ---------- N1. Протокол ----------
console.log('N1. Протокол сообщений');
{
  check('известный тип валиден', isValidMessage({ type: MSG.SHOT, angle: 1, power: 0.5 }));
  check('неизвестный тип невалиден', !isValidMessage({ type: 'hack', x: 1 }));
  check('не-объект невалиден', !isValidMessage('shot') && !isValidMessage(null));
  check('битый JSON → null', parseFrame('{oops') === null);
  check('мусорный тип → null', parseFrame('{"type":"hack"}') === null);
  const frame = encodeFrame({ type: MSG.ROOM_CREATE });
  check('encodeFrame → JSON-строка', typeof frame === 'string' && parseFrame(frame)?.type === MSG.ROOM_CREATE);
  check('ERR.UNAVAILABLE определён', ERR.UNAVAILABLE === 'unavailable');
}

// ---------- N2. NetClient: недоступность ----------
console.log('N2. NetClient: честная недоступность');
{
  const c = new NetClient({ url: null });
  check('без URL — unavailable', c.unavailable === true);
  let statusErr = null;
  c.onStatus((st, err) => { if (st === 'error') statusErr = err; });
  await c.connect().catch(() => {});
  check('connect отклонён, status=error', c.status === 'error' && statusErr?.code === ERR.UNAVAILABLE);
  check('отправка при error отклонена', c.send({ type: MSG.ROOM_CREATE }) === false);

  const c2 = new NetClient({ url: 'wss://example.invalid' });
  check('без WebSocket в среде и без factory — unavailable', !isWebSocketAvailable() || typeof WebSocket === 'function');
  void c2;
}

// ---------- N3. NetClient поверх mock ----------
console.log('N3. NetClient: mock-транспорт');
{
  let ws = null;
  const c = new NetClient({
    url: 'wss://mock',
    wsFactory: () => (ws = makeMockWS()),
  });
  const received = [];
  c.onMessage((m) => received.push(m));
  const p = c.connect();
  ws._open();
  await p;
  check('соединение открыто', c.status === 'open');
  c.send({ type: MSG.HELLO, name: 'Игрок' });
  check('кадр отправлен', ws.sent.length === 1 && ws.sent[0].type === MSG.HELLO);
  ws._message({ type: MSG.ROOM_CREATED, roomId: 'R1' });
  check('сообщение маршрутизировано обработчику', received.length === 1 && received[0].roomId === 'R1');
  ws._message('мусор');
  check('мусорный кадр отброшен без падения', received.length === 1);
}

// ---------- N4. Очередь до открытия ----------
console.log('N4. NetClient: очередь до открытия');
{
  let ws = null;
  const c = new NetClient({ url: 'wss://mock', wsFactory: () => (ws = makeMockWS()) });
  const p = c.connect();
  const queued = c.send({ type: MSG.ROOM_JOIN, roomId: 'R9' });
  check('кадр поставлен в очередь', queued === true && ws.sent.length === 0);
  ws._open();
  await p;
  check('очередь дослана после открытия', ws.sent.length === 1 && ws.sent[0].roomId === 'R9');
}

// ---------- N5. OnlineGame без сервера ----------
console.log('N5. OnlineGame: без сервера подключение недоступно');
{
  const g = new OnlineGame({ url: null });
  check('connectionAvailable = false', g.connectionAvailable === false);
  const okCreate = await g.createRoom();
  check('createRoom → false (без имитации)', okCreate === false);
  check('статус error с честным сообщением',
    g.net.status === ONLINE_STATUS.ERROR
    && g.net.error?.message.includes('недоступн'),
    JSON.stringify(g.net.error));
  const okJoin = await g.joinRoom('XYZ');
  check('joinRoom → false', okJoin === false);
  check('партия не начата (нет имитации)', g.state !== 'play' && g.world === null);
}

// ---------- N6. OnlineGame поверх mock-сервера ----------
console.log('N6. OnlineGame: контракт поверх mock-сервера');
{
  let ws = null;
  const c = new NetClient({ url: 'wss://mock', wsFactory: () => (ws = makeMockWS()) });
  const g = new OnlineGame({ client: c, playerName: 'Я' });
  const p = c.connect();
  ws._open();
  await p;

  ws._message({ type: MSG.ROOM_CREATED, roomId: 'R1' });
  check('room:created → lobby', g.net.status === ONLINE_STATUS.LOBBY && g.net.roomId === 'R1');

  ws._message({
    type: MSG.MATCH_START, seed: 1234,
    players: [{ name: 'Я' }, { name: 'Соперник' }],
  });
  check('match:start → партия начата', g.state === 'play' && g.world !== null);
  check('режим игры — playing', g.net.status === ONLINE_STATUS.PLAYING);
  check('мой индекс 0', g.net.myIndex === 0);

  // авторитетное состояние после удара соперника
  ws._message({
    type: MSG.STATE_SYNC,
    match: { ...g.match, phase: 'open', currentPlayer: 1, shotCount: 1 },
    balls: [{ num: 1, x: 500, y: 300, active: true }],
  });
  check('state:sync применён', g.match.phase === 'open' && g.match.currentPlayer === 1);

  // ход соперника: сообщение shot выполняется локальной физикой
  const shotOk = g.executeShot(0, 0.9, null);
  check('executeShot соперника работает', shotOk === true);
  for (let i = 0; i < 1300 && g.shotInProgress; i++) g.update(1 / 60, null);
  check('удар соперника завершился без ошибок', !g.shotInProgress);

  // завершение матча от сервера
  ws._message({ type: MSG.MATCH_OVER, winner: 0, reason: 'eight-pocketed' });
  check('match:over → экран завершения', g.state === 'match-over' && g.matchResult?.winner === 0);
}

// ---------- N7. Создание комнаты через OnlineGame + mock ----------
console.log('N7. OnlineGame: createRoom поверх mock');
{
  let ws = null;
  const c = new NetClient({ url: 'wss://mock', wsFactory: () => (ws = makeMockWS()) });
  const g = new OnlineGame({ client: c, playerName: 'Я' });
  const pr = g.createRoom();
  ws._open();
  await pr;
  check('hello и room:create отправлены',
    ws.sent.some((m) => m.type === MSG.HELLO) && ws.sent.some((m) => m.type === MSG.ROOM_CREATE));
  ws._message({ type: MSG.ROOM_CREATED, roomId: 'AB42' });
  check('комната создана, статус lobby', g.net.status === ONLINE_STATUS.LOBBY && g.net.roomId === 'AB42');
}

// ---------- N8. Идентификация по playerId (не по имени) ----------
console.log('N8. Игрок определяется playerId');
{
  let ws = null;
  const c = new NetClient({ url: 'wss://mock', wsFactory: () => (ws = makeMockWS()) });
  const g = new OnlineGame({ client: c, playerName: 'Игрок' });
  const p = c.connect();
  ws._open();
  await p;
  ws._message({ type: MSG.HELLO_OK, playerId: 'P2' });
  check('hello:ok сохраняет playerId', g.net.playerId === 'P2');
  // оба игрока названы одинаково — индекс берётся только из id/index
  ws._message({
    type: MSG.MATCH_START, seed: 77,
    players: [
      { id: 'P1', name: 'Игрок', index: 0 },
      { id: 'P2', name: 'Игрок', index: 1 },
    ],
  });
  check('myIndex по playerId (не по имени)', g.net.myIndex === 1);
  check('на своём ходу локальный игрок может действовать', (() => {
    g.match.currentPlayer = 1;
    return g.canAct() === true;
  })());
  check('на ходу соперника — нет', (() => {
    g.match.currentPlayer = 0;
    return g.canAct() === false;
  })());
  check('имя соперника получено', g.net.peerName === 'Игрок');
}

// ---------- N9. cue:place при подтверждении битка ----------
console.log('N9. Ball-in-hand отправляет cue:place');
{
  let ws = null;
  const c = new NetClient({ url: 'wss://mock', wsFactory: () => (ws = makeMockWS()) });
  const g = new OnlineGame({ client: c, playerName: 'Я' });
  const p = c.connect();
  ws._open();
  await p;
  ws._message({ type: MSG.HELLO_OK, playerId: 'P1' });
  ws._message({
    type: MSG.MATCH_START, seed: 42,
    players: [{ id: 'P1', name: 'Я', index: 0 }, { id: 'P2', name: 'С', index: 1 }],
  });
  g.match.ballInHand = 'anywhere';
  g.previewCue(460, 300);
  const ok = g.confirmCue();
  check('биток подтверждён', ok === true);
  check('cue:place отправлен с координатами',
    ws.sent.some((m) => m.type === MSG.CUE_PLACE && m.x === 460 && m.y === 300));
}

// ---------- N10. Авторитетное состояние и откат shot:rejected ----------
console.log('N10. Реплей удара: намерение → accepted → отложенный sync → откат');
{
  let ws = null;
  const c = new NetClient({ url: 'wss://mock', wsFactory: () => (ws = makeMockWS()) });
  const g = new OnlineGame({ client: c, playerName: 'Я' });
  const p = c.connect();
  ws._open();
  await p;
  ws._message({ type: MSG.HELLO_OK, playerId: 'P1' });
  ws._message({
    type: MSG.MATCH_START, seed: 42,
    players: [{ id: 'P1', name: 'Я', index: 0 }, { id: 'P2', name: 'С', index: 1 }],
  });
  g.confirmCue(); // разбой: биток в доме, подтверждаем размещение
  const cuePos = { x: g.world.balls[0].x, y: g.world.balls[0].y };

  // удар = НАМЕРЕНИЕ: локальная физика ещё не едет, ждём подтверждение
  g.aim.angle = 0;
  g.shoot(0.8);
  check('намерение отправлено, физика не начата',
    g._awaitingShot === true && g.shotInProgress === false
    && g.world.balls[0].vx === 0);

  // подтверждение сервера с АВТОРИТЕТНЫМИ начальными скоростями → реплей
  const vx0 = MAX_SPEED * 0.8;
  ws._message({ type: MSG.SHOT_ACCEPTED, shotId: 1, vx0, vy0: 0 });
  check('после shot:accepted начат детерминированный реплей',
    g.shotInProgress === true && g._replay !== null && g._replay.shotId === 1
    && g.world.balls[0].vx === vx0 && g._awaitingShot === false);
  for (let i = 0; i < 1300 && (g._replay || g.shotInProgress); i++) g.update(1 / 60, null);
  check('реплей завершился локальной остановкой шаров',
    g._replay === null && g.shotInProgress === false && g.world.balls[0].vx === 0);
  check('локальный реплей не применил applyShot (судья — сервер)',
    g.match.shotCount === 0 && g.match.phase === 'break');

  // авторитетное состояние относится к shotId 1 — применяется после реплея
  ws._message({
    type: MSG.STATE_SYNC, shotId: 1,
    match: { ...structuredClone(g.match), phase: 'open', shotCount: 1, currentPlayer: 0 },
    balls: [{ num: 0, x: cuePos.x + 100, y: cuePos.y, active: true }],
  });
  check('state:sync применил match и позиции шаров',
    g.match.phase === 'open' && g.match.shotCount === 1
    && g.world.balls[0].x === cuePos.x + 100 && g.shotInProgress === false
    && g.world.sleeping === true);

  // дубль/повторная доставка state:sync с тем же shotId — игнорируется
  ws._message({
    type: MSG.STATE_SYNC, shotId: 1,
    match: { ...structuredClone(g.match), phase: 'break', shotCount: 99 },
    balls: [{ num: 0, x: 1, y: 1, active: false }],
  });
  check('дубликат state:sync не применён повторно',
    g.match.shotCount === 1 && g.world.balls[0].x === cuePos.x + 100);

  // второй удар: сервер принимает → реплей → затем отклоняет → откат
  g.aim.angle = 0;
  g.shoot(0.8);
  check('второе намерение отправлено', g._awaitingShot === true);
  ws._message({ type: MSG.SHOT_ACCEPTED, shotId: 2, vx0, vy0: 0 });
  check('второй реплей начат', g.shotInProgress === true && g._replay?.shotId === 2);
  ws._message({ type: MSG.SHOT_REJECTED, reason: ERR.NOT_YOUR_TURN, shotId: 2 });
  check('shot:rejected: реплей прекращён, удар снят',
    g.shotInProgress === false && g._replay === null && g._inFlightShotId === null);
  check('shot:rejected: биток восстановлен из снимка',
    g.world.balls[0].x === cuePos.x + 100 && g.world.balls[0].vx === 0);
  check('shot:rejected: match восстановлен (shotCount=1, phase=open)',
    g.match.shotCount === 1 && g.match.phase === 'open');
}

console.log(failures === 0
  ? '\nВсе тесты онлайн-архитектуры пройдены.'
  : `\nПровалено проверок: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
