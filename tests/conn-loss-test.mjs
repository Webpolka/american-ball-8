import './helpers/i18n.mjs'; // словари локализации для Node (до UI-проверок)
/**
 * tests/conn-loss-test.mjs — устойчивость Online Multiplayer к потере
 * соединения (по итогам read-only аудита):
 *
 *   H1  сервер: живой клиент (авто-pong) переживает несколько heartbeat-
 *       интервалов — ping не рвёт рабочие соединения;
 *   H2  сервер: молчащее соединение (нет pong/кадров) закрывается по
 *       heartbeat-таймауту, комната распускается штатным механизмом;
 *   H3  сервер: отключение соперника ВО ВРЕМЯ симуляции удара —
 *       запоздалый результат распущенной комнаты не рассылается
 *       (ни state:sync, ни match:over после peer:left);
 *   H4  клиент: потеря СВОЕГО соединения во время реплея — немедленный
 *       тост «СОЕДИНЕНИЕ ПОТЕРЯНО», сброс _replay/_awaitingShot,
 *       авто-возврат в онлайн-лобби, без локального вердикта правил;
 *   H5  клиент: соперник отключается ВО ВРЕМЯ реплея — тост сразу,
 *       реплей ДОИГРЫВАЕТ локально (без переключения на базовый update),
 *       правила локально не применяются, затем авто-возврат в лобби;
 *   H6  клиент: запоздалые state:sync / match:over после выхода из
 *       партии не меняют состояние клиента.
 *
 * Запуск: node tests/conn-loss-test.mjs
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { startServer } from '../server/main.js';
import { RoomManager } from '../server/rooms.js';
import { NetClient } from '../js/net/client.js';
import { MSG } from '../js/net/protocol.js';
import { OnlineGame } from '../js/net/online.js';
import { EIGHTBALL_TABLE } from '../js/eightball/table.js';

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const POCKETS = EIGHTBALL_TABLE.pockets;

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

/** Сборщик сообщений (для проверки ОТРИЦАНИЯ — «ничего не пришло»). */
function collector(client) {
  const got = [];
  const fn = (msg) => got.push(msg.type);
  client.onMessage(fn);
  return {
    got,
    stop() {
      const idx = client._msgHandlers.indexOf(fn);
      if (idx >= 0) client._msgHandlers.splice(idx, 1);
    },
  };
}

async function hello(name, port) {
  const c = new NetClient({ url: `ws://127.0.0.1:${port}/ws` });
  await c.connect();
  const ok = waitFor(c, MSG.HELLO_OK);
  c.send({ type: MSG.HELLO, name });
  await ok;
  return c;
}

// ── raw WebSocket-клиент для сценария «молчаливая потеря» (H2): умеет
//    представиться и создать комнату, но принципиально не отвечает на ping.
function rawConnect(port) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: '127.0.0.1', port, path: '/ws',
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': 13,
      },
    });
    req.on('upgrade', (_res, socket) => resolve(socket));
    req.on('error', reject);
    req.end();
  });
}

function rawSend(socket, text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) header = Buffer.from([0x81, 0x80 | payload.length]);
  else {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  }
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
  socket.write(Buffer.concat([header, mask, masked]));
}

/** Минимальный разбор серверных кадров (текст, короткие и 16-битные длины). */
function rawReader(socket, onText) {
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      if (buf.length < 2) break;
      const opcode = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) break;
        len = buf.readUInt16BE(2); off = 4;
      } else if (len === 127) break; // для теста не нужно
      if (buf.length < off + len) break;
      if (opcode === 0x1) onText(buf.subarray(off, off + len).toString('utf8'));
      buf = buf.subarray(off + len);
    }
  });
}

// сервер с быстрым heartbeat (для проверок H1/H2 — реальные интервалы 15/60 с)
const fastManager = new RoomManager({ heartbeatIntervalMs: 40, heartbeatSilenceMs: 300 });
const server = await startServer({ port: 0, manager: fastManager });
const port = server.port;
console.log(`Сервер поднят на :${port} (heartbeat 40мс / тишина 300мс)`);

// ---------- H1. Живой клиент не рвётся heartbeat-ом ----------
console.log('H1. ping не рвёт живое соединение');
{
  const c = await hello('Живой', port);
  await sleep(600); // ~15 heartbeat-интервалов — клиент авто-понгает
  check('H1: клиент остался подключён после многих ping',
    [...fastManager.players.values()].some((p) => p.name === 'Живой'));
  const pong = waitFor(c, MSG.HELLO_OK, 1000).catch(() => null);
  c.send({ type: MSG.HELLO, name: 'Живой' });
  check('H1: соединение работоспособно (hello:ok получен)', (await pong) !== null);
  c.close();
  await sleep(80);
}

// ---------- H2. Молчащее соединение закрывается по таймауту ----------
console.log('H2. Молчаливая потеря соединения обнаруживается heartbeat-ом');
{
  const socket = await rawConnect(port);
  let created = null;
  rawReader(socket, (text) => {
    try {
      const msg = JSON.parse(text);
      if (msg.type === MSG.ROOM_CREATED) created = msg.roomId;
    } catch { /* не текст протокола */ }
  });
  rawSend(socket, JSON.stringify({ type: MSG.HELLO, name: 'Молчун' }));
  rawSend(socket, JSON.stringify({ type: MSG.ROOM_CREATE }));
  for (let i = 0; i < 50 && !created; i++) await sleep(20);
  check('H2: raw-клиент создал комнату', created != null);
  const closed = new Promise((r) => socket.on('close', r));
  const closedInTime = await Promise.race([closed.then(() => true), sleep(3000).then(() => false)]);
  check('H2: молчащее соединение закрыто сервером по таймауту', closedInTime);
  await sleep(50);
  check('H2: комната молчащего игрока удалена из реестра',
    created == null || !fastManager.rooms.has(created));
  check('H2: игрок удалён из реестра игроков',
    ![...fastManager.players.values()].some((p) => p.name === 'Молчун'));
  try { socket.destroy(); } catch { /* уже мёртв */ }
}

// ---------- H3. Запоздалый результат распущенной комнаты не рассылается ----------
const manager = new RoomManager({ heartbeatIntervalMs: 15000, heartbeatSilenceMs: 60000 });
const server2 = await startServer({ port: 0, manager });
const port2 = server2.port;

async function onlinePair(playerA, playerB, portX, delayMs = 3000) {
  const ga = new OnlineGame({ url: `ws://127.0.0.1:${portX}/ws`, playerName: playerA });
  const gb = new OnlineGame({ url: `ws://127.0.0.1:${portX}/ws`, playerName: playerB });
  ga.peerLeftDelayMs = delayMs;
  gb.peerLeftDelayMs = delayMs;
  await ga.createRoom();
  for (let i = 0; i < 60 && !ga.net.roomId; i++) await sleep(50);
  await gb.joinRoom(ga.net.roomId);
  await sleep(400); // match:start + начальный state:sync обоим
  return { ga, gb };
}

/** Расстановка серверного мира для простого забития шара 1 в лузу 2. */
function stageServer(session) {
  const cuePos = { x: 300, y: 360 };
  for (const b of session.world.balls) if (!b.isCue) b.active = false;
  const cb = session.world.balls[0];
  cb.active = true; cb.sinking = null; cb.vx = 0; cb.vy = 0; cb._lip = false;
  cb.x = cuePos.x; cb.y = cuePos.y;
  const t = 0.42;
  const p = POCKETS[2];
  const bx = cuePos.x + (p.x - cuePos.x) * t, by = cuePos.y + (p.y - cuePos.y) * t;
  const b1 = session.world.balls[1];
  b1.active = true; b1.sinking = null; b1.vx = 0; b1.vy = 0; b1._lip = false;
  b1.x = bx; b1.y = by;
  session.world.sleeping = false;
  session.match.currentPlayer = 0;
  session.match.phase = 'open';
  session.match.ballInHand = 'kitchen';
  session.match.pending = null;
  return cuePos;
}

console.log('H3. Отключение соперника во время симуляции удара');
{
  const a = await hello('Стрелок', port2);
  const created = waitFor(a, MSG.ROOM_CREATED);
  a.send({ type: MSG.ROOM_CREATE });
  const code = (await created).roomId;
  const b = await hello('Уходящий', port2);
  const startB = waitFor(b, MSG.MATCH_START);
  const joined = waitFor(b, MSG.ROOM_JOINED);
  b.send({ type: MSG.ROOM_JOIN, roomId: code });
  await joined; await startB;
  await sleep(300);

  const room = manager.rooms.get(code);
  const cuePos = stageServer(room.session);
  // шлюз: удерживаем серверную симуляцию удара, пока соперник не отключится
  // (реальная симуляция быстрее сетевых таймингов)
  const origComplete = room.session.completeShot.bind(room.session);
  let openGate;
  const gate = new Promise((r) => { openGate = r; });
  room.session.completeShot = async () => { await gate; return origComplete(); };

  const peerLeft = waitFor(a, MSG.PEER_LEFT);
  a.send({ type: MSG.SHOT, angle: Math.atan2(POCKETS[2].y - cuePos.y, POCKETS[2].x - cuePos.x), power: 0.9 });
  await sleep(120); // prepareShot выполнен, completeShot стоит на шлюзе
  b.close();
  await peerLeft;
  check('H3: стрелок получил peer:left во время симуляции', true);
  // теперь завершаем симуляцию: комната уже распущена
  const coll = collector(a);
  openGate();
  await sleep(1500); // completeShot гарантированно завершается
  coll.stop();
  check('H3: после peer:left не рассылаются state:sync/match:over прерванной партии',
    !coll.got.includes(MSG.STATE_SYNC) && !coll.got.includes(MSG.MATCH_OVER),
    `получено: ${coll.got.join(',') || 'ничего'}`);
  check('H3: комната удалена из реестра', !manager.rooms.has(code));
  a.close();
  await sleep(80);
}

// ---------- H4. Потеря СВОЕГО соединения во время реплея ----------
console.log('H4. Потеря своего соединения во время реплея');
{
  const { ga, gb } = await onlinePair('Ола', 'Боря', port2, 250);
  const notices = [];
  ga.onNotice = (t) => notices.push(t);
  const room = manager.rooms.get(ga.net.roomId);
  const cuePos = stageServer(room.session);
  ga.world.balls[0].x = cuePos.x; ga.world.balls[0].y = cuePos.y;
  ga.confirmCue(); // шар в руке: подтверждаем размещение (cue:place → sync)
  await sleep(200);
  const matchBefore = JSON.stringify(ga.match);
  ga.aim.angle = Math.atan2(POCKETS[2].y - cuePos.y, POCKETS[2].x - cuePos.x);
  ga.shoot(0.9);
  await sleep(120); // shot:accepted → реплей пошёл
  check('H4: реплей начат', ga._replay != null && ga.net.status === 'playing');

  ga.client.close(); // молчаливая потеря СВОЕГО соединения
  await sleep(50);
  check('H4: тост «СОЕДИНЕНИЕ ПОТЕРЯНО» показан немедленно',
    notices.includes('СОЕДИНЕНИЕ ПОТЕРЯНО'), notices.join('|'));
  check('H4: временные состояния удара сброшены',
    ga._replay === null && ga._awaitingShot === false && ga._inFlightShotId === null);
  check('H4: сетевой статус OFFLINE (ввод заблокирован)', ga.net.status === 'offline');
  await sleep(400); // peerLeftDelayMs = 250 + запас
  check('H4: игрок возвращён в онлайн-лобби', ga.state === 'online', `state=${ga.state}`);
  check('H4: локальные правила не применились (нет вердикта партии)',
    JSON.stringify(ga.match) === matchBefore && !ga.match.over);
  gb.client.close();
  await sleep(80);
}

// ---------- H5. Соперник отключается ВО ВРЕМЯ реплея ----------
console.log('H5. Отключение соперника во время реплея');
{
  const { ga, gb } = await onlinePair('Ола', 'Боря', port2, 300);
  const notices = [];
  ga.onNotice = (t) => notices.push(t);
  const room = manager.rooms.get(ga.net.roomId);
  const cuePos = stageServer(room.session);
  ga.world.balls[0].x = cuePos.x; ga.world.balls[0].y = cuePos.y;
  ga.confirmCue();
  await sleep(200);
  const matchBefore = JSON.stringify(ga.match);
  ga.aim.angle = Math.atan2(POCKETS[2].y - cuePos.y, POCKETS[2].x - cuePos.x);
  ga.shoot(0.9);
  await sleep(120);
  check('H5: реплей начат', ga._replay != null);

  const peerLeft = waitFor(ga.client, MSG.PEER_LEFT);
  gb.client.close(); // соперник пропал посреди реплея
  await peerLeft;
  check('H5: тост об уходе соперника показан немедленно',
    notices.some((t) => t.includes('ПОКИНУЛ КОМНАТУ')), notices.join('|'));
  check('H5: реплей не прерван (не переключён на базовый update)',
    ga._replay != null);
  // реплей доигрывает: шары продолжают двигаться в статусе OFFLINE
  const p0 = { x: ga.world.balls[0].x, y: ga.world.balls[0].y };
  for (let i = 0; i < 30; i++) { ga.update(1 / 60, null); await sleep(1); }
  const moved = Math.hypot(ga.world.balls[0].x - p0.x, ga.world.balls[0].y - p0.y) > 1
    || ga._replay === null; // или уже доиграл
  check('H5: реплей продолжается после peer:left (или завершён штатно)', moved);
  await sleep(2000); // доигрывание реплея + peerLeftDelayMs (300)
  check('H5: авто-возврат в онлайн-лобби', ga.state === 'online', `state=${ga.state}`);
  check('H5: локальные правила не применились к прерванной партии',
    !ga.match.over && JSON.stringify(ga.match) === matchBefore,
    `shotCount ${JSON.parse(matchBefore).shotCount} → ${ga.match.shotCount}`);
  ga.client.close();
  await sleep(80);
}

// ---------- H6. Запоздалые server-сообщения после выхода из партии ----------
console.log('H6. Поздние state:sync / match:over после выхода игнорируются');
{
  const { ga, gb } = await onlinePair('Ола', 'Боря', port2, 300);
  const room = manager.rooms.get(ga.net.roomId);
  const cuePos = stageServer(room.session);
  ga.world.balls[0].x = cuePos.x; ga.world.balls[0].y = cuePos.y;
  ga.confirmCue();
  await sleep(200);
  ga.aim.angle = Math.atan2(POCKETS[2].y - cuePos.y, POCKETS[2].x - cuePos.x);
  ga.shoot(0.9);
  await sleep(400); // удар завершён, sync применён
  ga.leaveRoom();   // игрок вышел из комнаты
  check('H6: после выхода статус не PLAYING', ga.net.status !== 'playing');

  const matchBefore = JSON.stringify(ga.match);
  const ballsBefore = JSON.stringify(ga.world.balls.map((b) => [b.x, b.y, b.active]));
  // поддельный/запоздалый кадр от распущенной комнаты (пришёл бы по живому
  // сокету) — не должен менять состояние вышедшего игрока
  ga._onServerMessage({
    type: MSG.STATE_SYNC, shotId: 999,
    match: { over: { winner: 0, reason: '8-ball' }, currentPlayer: 0 },
    balls: ga.world.balls.map((b) => ({ num: b.num, x: 1, y: 1, active: false, vx: 0, vy: 0 })),
    lastResult: { foul: false },
  });
  ga._onServerMessage({
    type: MSG.MATCH_OVER, shotId: 999, winner: 0, reason: '8-ball',
    series: [{ index: 0, name: 'Ола', score: 5 }],
  });
  check('H6: состояние партии не изменено запоздалым state:sync',
    JSON.stringify(ga.match) === matchBefore
    && JSON.stringify(ga.world.balls.map((b) => [b.x, b.y, b.active])) === ballsBefore);
  check('H6: экран завершения не открыт запоздалым match:over',
    ga.state !== 'match-over');
  check('H6: серия не изменилась', ga.series === null,
    `series=${JSON.stringify(ga.series)}`);
  ga.client.close();
  gb.client.close();
  await sleep(80);
}

manager.dispose();
fastManager.dispose();
server.httpServer.close();
server2.httpServer.close();

if (failures) {
  console.error(`\nПровалено проверок: ${failures}`);
  process.exit(1);
}
console.log('\nВсе проверки потери соединения пройдены.');
process.exit(0);
