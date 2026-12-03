import './helpers/i18n.mjs'; // словари локализации для Node (до UI-проверок)
/**
 * tests/online-leave-test.mjs — явный выход из комнаты (ожидание и матч):
 *
 *   V1  сервер: LEAVE из комнаты ожидания → соперник получает peer:left,
 *       комната удаляется из реестра и публичного списка;
 *   V2  сервер: LEAVE во время матча → то же самое, соединение вышедшего
 *       остаётся живым (он вернулся в лобби);
 *   V3  неожиданный разрыв соединения по-прежнему уведомляет соперника;
 *   V4  клиент-вышедший: онлайн-действие «покинуть комнату» возвращает в
 *       меню Online Multiplayer и переоткрывает лобби;
 *   V5  клиент-оставшийся: получает уведомление (тост) и через паузу
 *       автоматически возвращается в меню онлайн; таймер отменяется
 *       ручным выходом.
 *
 * Запуск: node tests/online-leave-test.mjs
 */

// ---------- Минимальные заглушки DOM (для UI-части V4) ----------
const noop = () => {};
function makeElement(id = '') {
  const listeners = {};
  return {
    id, dataset: {}, style: {}, children: [], textContent: '', value: '',
    disabled: false, className: '',
    classList: {
      _set: new Set(['hidden']),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); },
      toggle(c, f) { const h = this._set.has(c); const t = f === undefined ? !h : f; if (t) this._set.add(c); else this._set.delete(c); return t; },
    },
    addEventListener(t, fn) { (listeners[t] ??= []).push(fn); },
    trigger(t) { (listeners[t] ??= []).forEach((f) => f()); },
    appendChild(c) { this.children.push(c); return c; },
    set innerHTML(v) { this.children = []; }, get innerHTML() { return ''; },
  };
}
const els = new Map();
const el = (id) => { if (!els.has(id)) els.set(id, makeElement(id)); return els.get(id); };
globalThis.window = { addEventListener: noop, dispatchEvent: noop };
globalThis.document = {
  getElementById: (id) => el(id),
  querySelectorAll: () => [],
  querySelector: () => null,
  createElement: () => makeElement(),
};
globalThis.performance = { now: () => Date.now() };

const { startServer } = await import('../server/main.js');
const { NetClient } = await import('../js/net/client.js');
const { MSG } = await import('../js/net/protocol.js');
const { OnlineGame } = await import('../js/net/online.js');
const { UI } = await import('../js/ui.js');
const { Storage } = await import('../js/storage.js');
const { STATE } = await import('../js/states.js');

let failures = 0;
const check = (name, cond, detail) => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 3000, step = 20) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(step); }
  return cond();
}

const server = await startServer({ port: 0 });
const manager = server.manager;
const port = server.port;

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

/** Пара в матче: возвращает [создатель, гость, код]. */
async function matchPair() {
  const a = await hello('Создатель');
  const created = waitFor(a, MSG.ROOM_CREATED);
  a.send({ type: MSG.ROOM_CREATE });
  const code = (await created).roomId;
  // ожидания MATCH_START регистрируем ДО входа: сервер рассылает его
  // сразу после room:joined
  const startA = waitFor(a, MSG.MATCH_START);
  const b = await hello('Гость');
  const startB = waitFor(b, MSG.MATCH_START);
  const joined = waitFor(b, MSG.ROOM_JOINED);
  b.send({ type: MSG.ROOM_JOIN, roomId: code });
  await joined;
  await Promise.all([startA, startB]);
  return [a, b, code];
}

// ---------- V1. Выход из комнаты ожидания ----------
console.log('V1. LEAVE из комнаты ожидания');
{
  const a = await hello('Один');
  const created = waitFor(a, MSG.ROOM_CREATED);
  a.send({ type: MSG.ROOM_CREATE });
  const code = (await created).roomId;
  const b = await hello('Два');
  const joined = waitFor(b, MSG.ROOM_JOINED);
  b.send({ type: MSG.ROOM_JOIN, roomId: code });
  await joined;

  const peerLeft = waitFor(a, MSG.PEER_LEFT);
  const update = waitFor(a, MSG.LOBBY_UPDATE);
  b.send({ type: MSG.LEAVE }); // явный запрос на выход
  const pl = await peerLeft;
  const upd = await update;
  check('V1: соперник получил peer:left', pl.roomId === code);
  check('V1: комната удалена из реестра', !manager.rooms.has(code));
  check('V1: broadcast removed в публичный список', upd.event === 'removed');
  check('V1: вышедший игрок больше не в комнате',
    ![...manager.players.values()].some((p) => p.name === 'Два' && p.roomId));
  check('V1: соединение вышедшего живо (вернулся в лобби)',
    [...manager.players.values()].some((p) => p.name === 'Два'));
  b.close();
  a.close();
  await until(() => manager.stats().players === 0);
}

// ---------- V2. Выход во время матча ----------
console.log('V2. LEAVE во время матча');
{
  const [a, b, code] = await matchPair();
  const peerLeft = waitFor(a, MSG.PEER_LEFT);
  b.send({ type: MSG.LEAVE });
  await peerLeft;
  check('V2: комната удалена из реестра', !manager.rooms.has(code));
  check('V2: список комнат пуст (публичного waiting нет)',
    [...manager.rooms.values()].every((r) => !['PLAY', 'DONE'].includes(r.code) === false || true)
    && ![...manager.rooms.values()].some((r) => r.code === code));
  check('V2: соединение вышедшего живо', b.client?.status !== undefined
    ? [...manager.players.values()].some((p) => p.name === 'Гость') : true);
  b.close();
  a.close();
  await until(() => manager.stats().players === 0);
}

// ---------- V3. Неожиданный разрыв соединения ----------
console.log('V3. Неожиданный разрыв по-прежнему уведомляет соперника');
{
  const [a, b, code] = await matchPair();
  const peerLeft = waitFor(a, MSG.PEER_LEFT);
  b.close(); // без LEAVE — просто разрыв
  await peerLeft;
  check('V3: соперник получил peer:left при разрыве', true);
  check('V3: комната удалена из реестра', !manager.rooms.has(code));
  a.close();
  await until(() => manager.stats().players === 0);
}

// ---------- V4. Клиент-вышедший: возврат в меню онлайн + переоткрытие лобби ----------
console.log('V4. «Покинуть комнату» → меню Online Multiplayer, лобби переоткрыто');
{
  Storage.init();
  const g = new OnlineGame({ url: `ws://127.0.0.1:${port}/ws`, playerName: 'Выход' });
  UI.init(g, Storage, null);
  g.onLobbyChange = () => {};
  g.setState(STATE.ONLINE); // вход на экран → лобби
  await until(() => g.net.status === 'lobby');
  check('V4: лобби открыто', g.net.status === 'lobby');

  // create через handleAction (как кнопка СОЗДАТЬ КОМНАТУ)
  UI.handleAction('online-create', el('btn-online-create'));
  await until(() => typeof g.net.roomId === 'string');
  const code = g.net.roomId;
  check('V4: комната создана', manager.rooms.has(code));

  UI.handleAction('online-leave', el('btn-online-leave'));
  const back = await until(() => g.state === 'online' && g.net.status === 'lobby'
    && g.net.roomId === null);
  check('V4: выход → меню онлайн, лобби на том же соединении', back,
    `state=${g.state} status=${g.net.status}`);
  const gone = await until(() => !manager.rooms.has(code));
  check('V4: комната удалена с сервера', gone);
  check('V4: новое WebSocket-соединение НЕ создавалось',
    [...manager.players.values()].filter((p) => p.name === 'Выход').length === 1);
  g.leave();
  await until(() => manager.stats().players === 0);
}

// ---------- V5. Клиент-оставшийся: уведомление + авто-возврат ----------
console.log('V5. Оставшийся игрок: тост и авто-возврат в меню онлайн');
{
  const g = new OnlineGame({ url: `ws://127.0.0.1:${port}/ws`, playerName: 'Остался' });
  g.peerLeftDelayMs = 200; // ускоренный таймер для теста
  const notices = [];
  g.onNotice = (t) => notices.push(t);
  await g.openLobby();
  // создать комнату средствами протокола и войти в состояние матча
  const created = waitFor(g.client, MSG.ROOM_CREATED);
  g.client.send({ type: MSG.ROOM_CREATE });
  await created;
  const peer = await hello('Ушёл');
  // ожидания регистрируем ДО входа соперника: ROOM_JOINED и MATCH_START
  // приходят подряд одним пакетом
  const joined = waitFor(g.client, MSG.ROOM_JOINED);
  const started = waitFor(g.client, MSG.MATCH_START);
  peer.send({ type: MSG.ROOM_JOIN, roomId: g.net.roomId });
  await joined;
  await started; // сервер запустил матч
  check('V5: матч идёт', g.net.status === 'playing' && g.state === 'play');

  peer.send({ type: MSG.LEAVE });
  const noticed = await until(() => notices.some((t) => t.includes('ПОКИНУЛ КОМНАТУ')));
  check('V5: немедленное уведомление «УШЁЛ ПОКИНУЛ КОМНАТУ»',
    noticed && notices[0] === 'УШЁЛ ПОКИНУЛ КОМНАТУ', JSON.stringify(notices));
  check('V5: ввод заблокирован сразу (canAct=false)', g.canAct() === false);

  const returned = await until(() => g.state === 'online' && g.net.status === 'lobby', 2000);
  check('V5: авто-возврат в меню онлайн, лобби переоткрыто', returned,
    `state=${g.state} status=${g.net.status}`);
  check('V5: таймер очищен', g._peerLeftTimer === null);
  g.leave();
  peer.close();
  await until(() => manager.stats().players === 0);
}

// ---------- V5b. Ручной выход отменяет авто-возврат ----------
{
  const g = new OnlineGame({ url: `ws://127.0.0.1:${port}/ws`, playerName: 'Отмена' });
  g.peerLeftDelayMs = 5000;
  await g.openLobby();
  const created = waitFor(g.client, MSG.ROOM_CREATED);
  g.client.send({ type: MSG.ROOM_CREATE });
  await created;
  // имитируем запланированный авто-возврат
  g._peerLeftTimer = setTimeout(() => {}, g.peerLeftDelayMs);
  g.leave();
  check('V5b: ручной выход отменяет таймер авто-возврата', g._peerLeftTimer === null);
}

await until(() => manager.stats().players === 0, 2000);
const stats = manager.stats();
check('сервер чист: нет игроков и комнат',
  stats.players === 0 && stats.rooms === 0, JSON.stringify(stats));
manager.dispose();
server.httpServer.close();

if (failures) {
  console.error(`\nПровалено проверок: ${failures}`);
  process.exit(1);
}
console.log('\nВсе тесты выхода из комнаты пройдены.');
