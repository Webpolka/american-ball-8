/**
 * tests/lobby-test.mjs — серверная основа публичного лобби:
 *
 *   L1  создание комнаты регистрирует её в реестре (waiting, создатель —
 *       первый игрок);
 *   L2  повторный room:create от того же клиента не создаёт вторую комнату;
 *   L3  получение списка (lobby:list) с пагинацией;
 *   L4  точный поиск по коду без учёта регистра (lobby:lookup),
 *       неизвестный код → room: null;
 *   L5  вход второго игрока: статус → playing; третий игрок → room:full;
 *       вход в несуществующую → room-not-found; вход в завершённую/занятую
 *       → room:full;
 *   L6  lobby:update о создании/входе/завершении/удалении приходит
 *         подписанным клиентам; снапшоты актуальны;
 *   L7  завершение матча (markFinished) + отклонение входа в finished;
 *   L8  удаление просроченной завершённой комнаты фоновой уборкой;
 *   L9  удаление пустой комнаты при отключении создателя.
 *
 * Запуск: node tests/lobby-test.mjs
 */

import { startServer } from '../server/main.js';
import { NetClient } from '../js/net/client.js';
import { MSG } from '../js/net/protocol.js';

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = await startServer({ port: 0 });
const manager = server.manager;
const port = server.port;
console.log(`Сервер поднят на :${port}`);

function waitFor(client, type, timeoutMs = 4000) {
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

async function hello(name) {
  const c = new NetClient({ url: `ws://127.0.0.1:${port}/ws` });
  await c.connect();
  const ok = waitFor(c, MSG.HELLO_OK);
  c.send({ type: MSG.HELLO, name });
  await ok;
  return c;
}

async function createRoom(client) {
  const created = waitFor(client, MSG.ROOM_CREATED);
  client.send({ type: MSG.ROOM_CREATE });
  return (await created).roomId;
}

// ---------- L1. Создание и регистрация ----------
console.log('L1. Создание комнаты регистрируется в реестре');
{
  const a = await hello('Ола');
  const code = await createRoom(a);
  const list = waitFor(a, MSG.LOBBY_ROOMS);
  a.send({ type: MSG.LOBBY_LIST });
  const res = await list;
  check('L1: комната в списке лобби', res.rooms.some((r) => r.roomId === code),
    JSON.stringify(res.rooms));
  const room = res.rooms.find((r) => r.roomId === code);
  check('L1: статус waiting, создатель — первый игрок',
    room.status === 'waiting' && room.host === 'Ола' && room.players === 1,
    JSON.stringify(room));
  check('L1: createdAt проставлен', typeof room.createdAt === 'number');
  a.close();
  await sleep(100);
}

// ---------- L2. Повторное создание не плодит комнаты ----------
console.log('L2. Повторный room:create от одного клиента');
{
  const a = await hello('Боря');
  const code = await createRoom(a);
  const err = waitFor(a, MSG.ERROR);
  a.send({ type: MSG.ROOM_CREATE });
  const errMsg = await err;
  check('L2: повторное создание отклонено (уже в комнате)',
    errMsg.code === 'protocol' && /комнат/.test(errMsg.message),
    JSON.stringify(errMsg));
  check('L2: комната одна',
    [...manager.rooms.values()].filter((r) => r.hostName === 'Боря').length === 1);
  a.close();
  await sleep(100);
}

// ---------- L3. Список с пагинацией ----------
console.log('L3. Список с пагинацией');
{
  // white-box: 25 waiting-комнат без игроков (реестр, не соединения)
  const base = Date.now();
  for (let i = 0; i < 25; i++) {
    manager.rooms.set(`TST${i}`, {
      code: `TST${i}`, players: [], session: null, status: 'waiting',
      hostName: `Хост${i}`, createdAt: base + i, finishedAt: null,
    });
  }
  const a = await hello('Пагинатор');
  const page1 = waitFor(a, MSG.LOBBY_ROOMS);
  a.send({ type: MSG.LOBBY_LIST, page: 1, pageSize: 20 });
  const r1 = await page1;
  check('L3: страница 1 — 20 комнат, total 25, 2 страницы',
    r1.rooms.length === 20 && r1.total === 25 && r1.totalPages === 2,
    JSON.stringify({ len: r1.rooms.length, total: r1.total, tp: r1.totalPages }));
  const page2 = waitFor(a, MSG.LOBBY_ROOMS);
  a.send({ type: MSG.LOBBY_LIST, page: 2, pageSize: 20 });
  const r2 = await page2;
  check('L3: страница 2 — оставшиеся 5, без пересечений',
    r2.rooms.length === 5
    && !r2.rooms.some((x) => r1.rooms.some((y) => y.roomId === x.roomId)));
  // по умолчанию — только waiting: добавим playing/finished, они не входят
  manager.rooms.get('TST0').status = 'playing';
  manager.rooms.get('TST1').status = 'finished';
  const onlyWaiting = waitFor(a, MSG.LOBBY_ROOMS);
  a.send({ type: MSG.LOBBY_LIST, page: 1, pageSize: 50 });
  const rw = await onlyWaiting;
  check('L3: по умолчанию выдаются только waiting (23)',
    rw.total === 23 && rw.rooms.every((r) => r.status === 'waiting'),
    String(rw.total));
  const all = waitFor(a, MSG.LOBBY_ROOMS);
  a.send({ type: MSG.LOBBY_LIST, page: 1, pageSize: 50, all: true });
  const ra = await all;
  check('L3: all:true — все статусы (25)',
    ra.total === 25 && ra.rooms.some((r) => r.status === 'playing')
      && ra.rooms.some((r) => r.status === 'finished'));
  for (let i = 0; i < 25; i++) manager.rooms.delete(`TST${i}`);
  a.close();
  await sleep(100);
}

// ---------- L4. Точный поиск по коду ----------
console.log('L4. Поиск по точному коду');
{
  const a = await hello('Искатель');
  const code = await createRoom(a);
  const found = waitFor(a, MSG.LOBBY_FOUND);
  a.send({ type: MSG.LOBBY_LOOKUP, roomId: code.toLowerCase() }); // нижний регистр
  const fr = await found;
  check('L4: код найден без учёта регистра',
    fr.room && fr.room.roomId === code && fr.room.status === 'waiting',
    JSON.stringify(fr));
  const none = waitFor(a, MSG.LOBBY_FOUND);
  a.send({ type: MSG.LOBBY_LOOKUP, roomId: 'ZZZZ' });
  const nr = await none;
  check('L4: неизвестный код → room: null', nr.room === null, JSON.stringify(nr));
  a.close();
  await sleep(100);
}

// ---------- L5/L6/L7. Вход, отказы, обновления, завершение ----------
console.log('L5-L7. Вход, отказы, lobby:update, завершение');
{
  const observer = await hello('Наблюдатель'); // подписчик обновлений
  await sleep(100);

  const a = await hello('Ола');
  const created = waitFor(observer, MSG.LOBBY_UPDATE);
  const code = await createRoom(a);
  const evCreated = await created;
  check('L6: observer получил update created',
    evCreated.event === 'created' && evCreated.room.roomId === code
    && evCreated.room.status === 'waiting', JSON.stringify(evCreated));

  const b = await hello('Боря');
  const started = waitFor(observer, MSG.LOBBY_UPDATE);
  const joinedA = waitFor(a, MSG.ROOM_JOINED);
  b.send({ type: MSG.ROOM_JOIN, roomId: code });
  await Promise.all([started, joinedA]);
  check('L5: после входа второго комната playing',
    manager.rooms.get(code).status === 'playing'
    && manager.rooms.get(code).players.length === 2);

  // третий игрок — отказ
  const c = await hello('Третий');
  const full = waitFor(c, MSG.ROOM_FULL);
  c.send({ type: MSG.ROOM_JOIN, roomId: code });
  const fullMsg = await full;
  check('L5: третий получил room:full со статусом playing',
    fullMsg.type === MSG.ROOM_FULL && fullMsg.roomId === code
    && fullMsg.status === 'playing', JSON.stringify(fullMsg));

  // несуществующая комната
  const nf = waitFor(c, MSG.ERROR);
  c.send({ type: MSG.ROOM_JOIN, roomId: 'QQQQ' });
  const nfMsg = await nf;
  check('L5: несуществующая комната → room-not-found',
    nfMsg.type === MSG.ERROR && nfMsg.code === 'room-not-found');

  // завершение матча → статус finished + update; вход в finished отклонён
  const finishedEv = waitFor(observer, MSG.LOBBY_UPDATE);
  manager.markFinished(manager.rooms.get(code));
  const fev = await finishedEv;
  check('L6: observer получил update finished',
    fev.event === 'finished' && fev.room.status === 'finished', JSON.stringify(fev));
  const full2 = waitFor(c, MSG.ROOM_FULL);
  c.send({ type: MSG.ROOM_JOIN, roomId: code });
  const full2Msg = await full2;
  check('L5: вход в завершённую комнату отклонён (room:full, status finished)',
    full2Msg.type === MSG.ROOM_FULL && full2Msg.status === 'finished',
    JSON.stringify(full2Msg));

  // L8: просроченная завершённая комната выметается уборкой
  const removedEv = waitFor(observer, MSG.LOBBY_UPDATE);
  const room = manager.rooms.get(code);
  room.finishedAt = Date.now() - manager.finishedTtlMs - 1; // просрочена
  manager._sweepFinished();
  const rev = await removedEv;
  check('L8: просроченная finished-комната удалена из реестра',
    !manager.rooms.has(code), String(manager.rooms.has(code)));
  check('L6: observer получил update removed',
    rev.event === 'removed' && rev.room.roomId === code, JSON.stringify(rev));

  a.close(); b.close(); c.close(); observer.close();
  await sleep(150);
}

// ---------- L9. Удаление пустой комнаты при отключении ----------
console.log('L9. Пустая комната удаляется при отключении создателя');
{
  const observer = await hello('Наблюдатель2');
  await sleep(100);
  const a = await hello('Одинокий');
  const code = await createRoom(a);
  await sleep(150); // lobby:update 'created' доезжает до наблюдателя
  check('L9: комната в реестре', manager.rooms.has(code));
  const removed = waitFor(observer, MSG.LOBBY_UPDATE);
  a.close(); // создатель отключился → комната пустая → удаляется
  const rev = await removed;
  check('L9: после отключения комнаты нет в реестре',
    !manager.rooms.has(code));
  check('L9: observer получил update removed',
    rev.event === 'removed' && rev.room.roomId === code, JSON.stringify(rev));
  observer.close();
  await sleep(150);
}

const stats = manager.stats();
check('сервер чист: нет игроков и комнат',
  stats.players === 0 && stats.rooms === 0, JSON.stringify(stats));
manager.dispose();
server.httpServer.close();

if (failures) {
  console.error(`\nПровалено проверок: ${failures}`);
  process.exit(1);
}
console.log('\nВсе тесты лобби пройдены.');
