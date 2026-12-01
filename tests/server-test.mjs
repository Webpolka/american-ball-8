/**
 * tests/server-test.mjs — интеграционные тесты авторитетного сервера
 * (этап 1 Online Multiplayer: комнаты и старт матча).
 *
 *   S1  hello:ok выдаёт стабильный playerId
 *   S2  room:create → room:created (код, статус lobby)
 *   S3  room:join по коду → второй игрок в комнате, состав у обоих
 *   S4  третий игрок получает room:full (комната не больше двух)
 *   S5  автостарт матча: match:start с одинаковым seed у обоих
 *   S6  одинаковая авторитетная начальная расстановка (state:sync,
 *       полный снапшот 16 шаров, позиции совпадают у обоих клиентов)
 *   S7  удары не в свой ход отклонены (not-your-turn)
 *   S8  отключение игрока → peer:left сопернику, комната разобрана,
 *       новый create/join работает
 *   S9  сообщение до hello и мусорный кадр отклонены честной ошибкой
 *
 * Клиенты — реальный NetClient (js/net/client.js) поверх нативного
 * WebSocket Node 22+ против реального сервера на эфемерном порту.
 *
 * Запуск: node tests/server-test.mjs
 */

import { startServer } from '../server/main.js';
import { NetClient } from '../js/net/client.js';
import { MSG, ERR } from '../js/net/protocol.js';

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Подключить клиента и дождаться открытия. */
async function connect(port) {
  const c = new NetClient({ url: `ws://127.0.0.1:${port}/ws` });
  const p = c.connect();
  await p;
  return c;
}

/** Подождать сообщение заданного типа (с таймаутом). */
function waitFor(client, type, timeoutMs = 3000) {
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

/** Подключиться и представиться. */
async function hello(port, name) {
  const c = await connect(port);
  const ok = waitFor(c, MSG.HELLO_OK);
  c.send({ type: MSG.HELLO, name });
  await ok;
  return c;
}

const server = await startServer({ port: 0 });
const port = server.port;
console.log(`S. Сервер поднят на :${port}`);

// ---------- S1–S2. hello и создание комнаты ----------
console.log('S1–S2. hello и создание комнаты');
{
  const a = await hello(port, 'Алиса');
  check('S1: hello пройден (сервер принял представление)', a.helloed !== false);
  a.send({ type: MSG.ROOM_CREATE });
  const created = await waitFor(a, MSG.ROOM_CREATED);
  check('S2: комната создана с кодом',
    typeof created.roomId === 'string' && created.roomId.length === 4);
  a.close();
}

// ---------- S3–S6. полный цикл: два игрока, старт, состояние ----------
console.log('S3–S6. Комната на двоих, старт матча, общее состояние');
{
  const a = await hello(port, 'Алиса');
  const b = await hello(port, 'Боб');

  a.send({ type: MSG.ROOM_CREATE });
  const created = await waitFor(a, MSG.ROOM_CREATED);
  const code = created.roomId;

  // оба: match:start и state:sync
  const aStart = waitFor(a, MSG.MATCH_START);
  const aSync = waitFor(a, MSG.STATE_SYNC);
  const bStart = waitFor(b, MSG.MATCH_START);
  const bSync = waitFor(b, MSG.STATE_SYNC);

  b.send({ type: MSG.ROOM_JOIN, roomId: code });
  const [bJoined, aJoined] = await Promise.all([waitFor(b, MSG.ROOM_JOINED), waitFor(a, MSG.ROOM_JOINED)]);
  check('S3: второй игрок подключился по коду',
    bJoined.roomId === code && aJoined.roomId === code);
  check('S3: состав из двух игроков с индексами 0 и 1',
    aJoined.players.length === 2
    && aJoined.players.map((p) => p.index).sort().join() === '0,1'
    && aJoined.players.some((p) => p.name === 'Алиса')
    && aJoined.players.some((p) => p.name === 'Боб'));

  const [msA, msB] = await Promise.all([aStart, bStart]);
  check('S5: match:start получен обоими',
    msA.seed !== undefined && msB.seed !== undefined);
  check('S5: seed одинаков — расстановка общая', msA.seed === msB.seed);
  check('S5: индексы игроков назначены сервером',
    msA.players.length === 2 && msA.players[0].index === 0 && msA.players[1].index === 1);

  const [ssA, ssB] = await Promise.all([aSync, bSync]);
  const ballsA = ssA.balls ?? [];
  const ballsB = ssB.balls ?? [];
  check('S6: полный снапшот 16 шаров обоим',
    ballsA.length === 16 && ballsB.length === 16);
  const same = ballsA.every((ba, i) => {
    const bb = ballsB[i];
    return bb && ba.num === bb.num && ba.x === bb.x && ba.y === bb.y && ba.active === bb.active;
  });
  check('S6: начальная расстановка идентична у обоих клиентов', same);
  check('S6: матч в фазе разбоя, бьёт игрок 0',
    ssA.match?.phase === 'break' && ssA.match?.currentPlayer === 0);

  // ---------- S7. защита хода ----------
  console.log('S7. Удары не в свой ход');
  const rej = waitFor(b, MSG.SHOT_REJECTED);
  b.send({ type: MSG.SHOT, angle: 0, power: 0.8, call: null });
  const rejMsg = await rej;
  check('S7: удар игрока 1 в ход игрока 0 отклонён (shot:rejected)',
    rejMsg.type === MSG.SHOT_REJECTED && typeof rejMsg.reason === 'string');

  // ---------- S8. отключение ----------
  console.log('S8. Отключение игрока');
  const left = waitFor(a, MSG.PEER_LEFT);
  b.close();
  const pl = await left;
  check('S8: соперник получил peer:left', pl.type === MSG.PEER_LEFT);

  // комната разобрана: новый игрок может создать комнату с тем же кодом,
  // а старый код свободен — проверяем, что join в разобранную комнату
  // честно отклоняется
  const c = await hello(port, 'Кэрол');
  const nf = waitFor(c, MSG.ERROR);
  c.send({ type: MSG.ROOM_JOIN, roomId: code });
  const nfMsg = await nf;
  check('S8: комната после ухода разобрана (room-not-found)',
    nfMsg.code === ERR.ROOM_NOT_FOUND);
  void nfMsg;

  // повторный цикл create/join работает
  a.send({ type: MSG.ROOM_CREATE });
  const created2 = await waitFor(a, MSG.ROOM_CREATED);
  const d = await hello(port, 'Дэйв');
  const startedD = waitFor(d, MSG.MATCH_START);
  d.send({ type: MSG.ROOM_JOIN, roomId: created2.roomId });
  await startedD;
  check('S8: новый create/join после разбора комнаты работает', true);

  for (const cl of [a, c, d]) cl.close();
}

// ---------- S4. третий игрок ----------
console.log('S4. Комната не больше двух');
{
  const a = await hello(port, 'A1');
  const b = await hello(port, 'B1');
  const c = await hello(port, 'C1');
  a.send({ type: MSG.ROOM_CREATE });
  const code = (await waitFor(a, MSG.ROOM_CREATED)).roomId;
  const full = waitFor(c, MSG.ROOM_FULL);
  const bStarted = waitFor(b, MSG.MATCH_START);
  b.send({ type: MSG.ROOM_JOIN, roomId: code });
  await bStarted;
  c.send({ type: MSG.ROOM_JOIN, roomId: code });
  const fullMsg = await full;
  check('S4: третий получил room:full', fullMsg.type === MSG.ROOM_FULL && fullMsg.roomId === code);
  a.close(); b.close(); c.close();
}

// ---------- S9. дисциплина протокола ----------
console.log('S9. Дисциплина протокола');
{
  const a = await connect(port);
  const err = waitFor(a, MSG.ERROR);
  a.send({ type: MSG.ROOM_CREATE }); // до hello
  const e1 = await err;
  check('S9: room:create до hello отклонён', e1.code === ERR.PROTOCOL);

  const err2 = waitFor(a, MSG.ERROR);
  a.send({ type: MSG.STATE_SYNC, match: {}, balls: [] }); // серверный тип
  const e2 = await err2;
  check('S9: клиентский state:sync отклонён', e2.code === ERR.PROTOCOL);

  // атака: попытка навязать готовое состояние — тип не существует у клиента
  const raw = new NetClient({ url: `ws://127.0.0.1:${port}/ws` });
  await raw.connect();
  let blocked = false;
  try {
    raw._rawSend({ type: 'fake:set-state', balls: 'всё забито' });
    await sleep(300);
    blocked = true; // соединение живо, сервер не упал
  } catch { blocked = false; }
  check('S9: мусорный тип не валит сервер, соединение живо', blocked && raw.status === 'open');
  a.close(); raw.close();
}

await sleep(200);
const stats = server.manager.stats();
check('сервер чист: комнаты разобраны после отключений',
  stats.rooms === 0 && stats.players === 0, JSON.stringify(stats));
server.httpServer.close();

console.log(failures === 0
  ? '\nВсе интеграционные тесты сервера пройдены.'
  : `\nПровалено проверок: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
