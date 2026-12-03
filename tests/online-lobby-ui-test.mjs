import './helpers/i18n.mjs'; // словари локализации для Node (до UI-проверок)
/**
 * tests/online-lobby-ui-test.mjs — UI Online Multiplayer подключён к
 * серверному публичному лобби:
 *
 *   U1  открытие лобби: список комнат (все три статуса), Join только у
 *       waiting;
 *   U2  реактивный поиск по коду (без кнопки): совпадение → одна строка;
 *       очистка поля → обычный список;
 *   U3  создание комнаты: двойной клик отправляет ровно один запрос;
 *   U4  вход во waiting-комнату через кнопку Join из списка;
 *   U5  обновление списка другим клиентом: upsert без дублей, смена
 *       статуса убирает Join, удаление комнаты убирает строку.
 *
 * Запуск: node tests/online-lobby-ui-test.mjs
 */

// ---------- Минимальные заглушки DOM (как в eightball-hud-test) ----------
const noop = () => {};

function makeElement(id = '') {
  const listeners = {};
  const el = {
    id,
    dataset: {},
    style: {},
    children: [],
    textContent: '',
    title: '',
    value: '',
    disabled: false,
    className: '',
    classList: {
      _set: new Set(['hidden']),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); },
      toggle(c, force) {
        const has = this._set.has(c);
        const target = force === undefined ? !has : force;
        if (target) this._set.add(c); else this._set.delete(c);
        return target;
      },
    },
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    removeEventListener: noop,
    querySelector: () => null,
    trigger(type, ev = {}) { (listeners[type] ??= []).forEach((fn) => fn(ev)); },
    appendChild(child) { this.children.push(child); return child; },
    set innerHTML(v) { this.children = []; },
    get innerHTML() { return ''; },
    setAttribute: noop,
    toggleAttribute(name, force) {
      // disabled-логика UI: применяем к свойству, чтобы тесты могли читать
      if (name === 'disabled') this.disabled = force === undefined ? !this.disabled : force !== false;
      return force !== false;
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
    click() { (listeners.click ?? []).forEach((fn) => fn()); },
  };
  return el;
}

const elements = new Map();
const el = (id) => {
  if (!elements.has(id)) elements.set(id, makeElement(id));
  return elements.get(id);
};

globalThis.window = { addEventListener: noop, dispatchEvent: noop, devicePixelRatio: 1, localStorage: { getItem: () => null, setItem: () => {} } };
globalThis.document = {
  getElementById: (id) => el(id),
  querySelectorAll: () => [],
  createElement: () => makeElement(),
};
globalThis.performance = { now: () => Date.now() };

// ---------- Импорт приложения ----------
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

/** Ждать, пока cond() станет истинным (поллинг, не busy-loop). */
async function until(cond, ms = 3000, step = 25) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(step);
  }
  return cond();
}

// ---------- Сервер и клиенты ----------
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

// ---------- Каркас UI + OnlineGame ----------
Storage.init();

// «Интерфейсные» элементы экрана онлайн-режима
const roomsEl = el('online-rooms');
const searchEl = el('online-search');
const pageEl = el('lobby-page');

const online = new OnlineGame({ url: `ws://127.0.0.1:${port}/ws`, playerName: 'Лобби' });
UI.init(online, Storage, null);
online.onLobbyChange = (l) => UI.renderLobby(l);

/** Строки списка лобби (после renderLobby). */
const lobbyRows = () => roomsEl.children.filter((c) => c.className?.startsWith('lobby-row'));
const rowCode = (row) => row.children.find((c) => c.className === 'lobby-code')?.textContent;
const rowStatus = (row) => row.children.find((c) => c.className?.startsWith('lobby-status'))?.textContent;
/** Кнопка ВОЙТИ (не зелёная ВЫЙТИ и не пагинация). */
const rowJoin = (row) => row.children.find((c) => c.textContent === 'ВОЙТИ');
const rowExit = (row) => row.children.find((c) => c.textContent === 'ВЫЙТИ');
const rowIsMine = (row) => row.className.includes('mine');
const rowYou = (row) => row.children.some((c) => c.textContent === 'ВЫ В КОМНАТЕ');

// «Играющие» и «завершённая» комнаты — прямым посевом реестра (только
// отображение; реальные клиенты к ним не подключаются)
manager.rooms.set('PLAY', {
  code: 'PLAY', players: [{ name: 'A' }, { name: 'B' }], session: {},
  status: 'playing', hostName: 'Алиса', createdAt: Date.now(), finishedAt: null,
});
manager.rooms.set('DONE', {
  code: 'DONE', players: [{ name: 'A' }], session: null,
  status: 'finished', hostName: 'Борис', createdAt: Date.now(),
  finishedAt: Date.now(),
});

// ---------- U1. Открытие лобби и список статусов ----------
console.log('U1. Открытие лобби: список, статусы, Join только у waiting');
{
  // реальная waiting-комната (создана raw-клиентом до открытия лобби)
  const a = await hello('Создатель');
  const created = waitFor(a, MSG.ROOM_CREATED);
  a.send({ type: MSG.ROOM_CREATE });
  const wCode = (await created).roomId;

  online.setState(STATE.ONLINE); // открывает экран → авто-открытие лобби
  const got = await until(() => lobbyRows().length >= 3);
  check('U1: список из трёх комнат получен', got, `строк: ${lobbyRows().length}`);

  const codes = lobbyRows().map(rowCode);
  check('U1: все коды присутствуют без дублей',
    ['PLAY', 'DONE', wCode].every((c) => codes.includes(c)) && new Set(codes).size === 3,
    JSON.stringify(codes));
  check('U1: статусы отображаются', lobbyRows().every((r) => rowStatus(r)), JSON.stringify(codes));

  const joins = lobbyRows().filter(rowJoin);
  check('U1: Join ровно у waiting-комнаты',
    joins.length === 1 && rowJoin(lobbyRows().find((r) => rowCode(r) === wCode))?.dataset.room === wCode,
    `join-кнопок: ${joins.length}`);
  check('U1: страница 1 / 1', pageEl.textContent === '1 / 1', pageEl.textContent);

  globalThis.__wCode = wCode;
  globalThis.__rawA = a;
}

// ---------- U2. Реактивный поиск по коду ----------
console.log('U2. Реактивный поиск по коду (без кнопки)');
{
  searchEl.value = 'play'; // сервер ищет без учёта регистра
  searchEl.trigger('input');
  const narrowed = await until(() => lobbyRows().length === 1 && rowCode(lobbyRows()[0]) === 'PLAY');
  check('U2: по коду осталась одна строка PLAY', narrowed,
    JSON.stringify(lobbyRows().map(rowCode)));

  searchEl.value = '';
  searchEl.trigger('input');
  const restored = await until(() => lobbyRows().length === 3);
  check('U2: очистка поля возвращает обычный список', restored,
    JSON.stringify(lobbyRows().map(rowCode)));

  searchEl.value = 'ZZZZ';
  searchEl.trigger('input');
  await until(() => lobbyRows().length === 0);
  const emptyEl = roomsEl.children.find((c) => c.className === 'lobby-empty');
  check('U2: неизвестный код — понятное пустое состояние',
    !!emptyEl && /ZZZZ/.test(emptyEl.textContent), emptyEl?.textContent);
  searchEl.value = '';
  searchEl.trigger('input');
  await until(() => lobbyRows().length === 3);
}

// ---------- U3. Создание комнаты, защита двойного клика ----------
console.log('U3. Создание комнаты: двойное нажатие → один запрос');
{
  const online2 = new OnlineGame({ url: `ws://127.0.0.1:${port}/ws`, playerName: 'Тестер' });
  UI.game = online2;
  online2.onStateChange = (s) => UI.onState(s);
  online2.onLobbyChange = (l) => UI.renderLobby(l);
  const btn = el('btn-online-create');
  btn.disabled = false;
  UI.handleAction('online-create', btn);
  UI.handleAction('online-create', btn); // двойной клик
  const ok = await until(() =>
    [...manager.rooms.values()].filter((r) => r.hostName === 'Тестер').length >= 1);
  const mine = [...manager.rooms.values()].filter((r) => r.hostName === 'Тестер');
  check('U3: комната создана', ok);
  check('U3: двойной клик создал ровно одну комнату', mine.length === 1,
    `комнат: ${mine.length}`);
  check('U3: кнопка заблокирована после нажатия', btn.disabled === true);
  check('U3: roomId известен клиенту', typeof online2.net.roomId === 'string');

  // состояние лобби игрока, находящегося в комнате
  el('screen-online').classList.remove('hidden');
  online2.requestLobbyRooms(1); // свежий снапшот (update 'created' уже прошёл)
  await until(() => lobbyRows().some(rowIsMine));
  const myRow = lobbyRows().find(rowIsMine);
  check('U3: своя комната подсвечена (mine)', !!myRow && rowCode(myRow) === online2.net.roomId,
    myRow && rowCode(myRow));
  check('U3: в своей строке зелёная ВЫЙТИ', rowExit(myRow)?.className.includes('lobby-leave-btn'),
    myRow?.children.map((c) => c.textContent));
  check('U3: бейдж «ВЫ В КОМНАТЕ» показан', rowYou(myRow));
  check('U3: у чужих строк нет ВОЙТИ, пока мы в комнате',
    lobbyRows().filter((r) => r !== myRow).every((r) => !rowJoin(r)));
  check('U3: СОЗДАТЬ КОМНАТУ недоступна в комнате', el('btn-online-create').disabled === true);

  globalThis.__online2 = online2;
}

// ---------- U4. Вход во waiting-комнату через Join ----------
console.log('U4. Вход во waiting-комнату кнопкой Join из списка');
{
  const online3 = new OnlineGame({ url: `ws://127.0.0.1:${port}/ws`, playerName: 'Гость' });
  UI.game = online3;
  online3.onStateChange = (s) => UI.onState(s);
  online3.onLobbyChange = (l) => UI.renderLobby(l);
  online3.setState(STATE.ONLINE);
  const wCode = globalThis.__wCode;
  const listed = await until(() => online3.lobby.rooms.some((r) => r.roomId === wCode));
  check('U4: waiting-комната видна в лобби второго клиента', listed);

  const row = lobbyRows().find((r) => rowCode(r) === wCode);
  const joinBtn = rowJoin(row);
  check('U4: у waiting-комнаты есть кнопка Join', !!joinBtn);
  joinBtn.click(); // join.disabled = true + handleAction('lobby-join', btn)
  const playing = await until(() => online3.net.status === 'playing');
  check('U4: вход выполнен — статус playing (матч стартовал)', playing,
    `статус: ${online3.net.status}`);
  check('U4: код комнаты совпадает', online3.net.roomId === wCode,
    online3.net.roomId);
  check('U4: вошедший — второй игрок (index 1)', online3.net.myIndex === 1,
    String(online3.net.myIndex));

  // выделение выбранной комнаты у вошедшего
  el('screen-online').classList.remove('hidden');
  UI.renderLobby(online3.lobby);
  const myRow3 = lobbyRows().find(rowIsMine);
  check('U4: выделена именно выбранная комната',
    !!myRow3 && rowCode(myRow3) === wCode, myRow3 && rowCode(myRow3));
  check('U4: у вошедшего в своей строке ВЫЙТИ и бейдж',
    rowExit(myRow3) && rowYou(myRow3));
  check('U4: чужие строки без ВОЙТИ',
    lobbyRows().filter((r) => r !== myRow3).every((r) => !rowJoin(r)));

  globalThis.__online3 = online3;
}

// ---------- U5. Обновления списка от других клиентов ----------
console.log('U5. lobby:update: upsert, смена статуса, удаление');
{
  // вернуть экран онлайн видимым и подписать его на лобби первого клиента
  el('screen-online').classList.remove('hidden');
  UI.game = online;

  const c = await hello('ВторойСоздатель');
  const created = waitFor(c, MSG.ROOM_CREATED);
  c.send({ type: MSG.ROOM_CREATE });
  const w2 = (await created).roomId;

  const appeared = await until(() => lobbyRows().some((r) => rowCode(r) === w2));
  check('U5: новая комната появилась без перезагрузки экрана', appeared);

  const count = () => lobbyRows().filter((r) => rowCode(r) === w2).length;
  check('U5: дубликатов нет', count() === 1, `строк с ${w2}: ${count()}`);

  // второй клиент входит → статус меняется, Join исчезает
  const d = await hello('Гость2');
  const joined = waitFor(d, MSG.ROOM_JOINED);
  d.send({ type: MSG.ROOM_JOIN, roomId: w2 });
  await joined;
  const updated = await until(() => {
    const row = lobbyRows().find((r) => rowCode(r) === w2);
    return row && rowStatus(row) === 'ИГРА ИДЁТ' && !rowJoin(row);
  });
  check('U5: статус playing, Join исчез, дубликатов нет',
    updated && count() === 1, `строк с ${w2}: ${count()}`);

  // оба игрока отключаются → комната удаляется из списка
  c.close();
  d.close();
  const removed = await until(() => !lobbyRows().some((r) => rowCode(r) === w2));
  check('U5: удалённая комната исчезла из списка', removed,
    JSON.stringify(lobbyRows().map(rowCode)));
}

// ---------- U6. Выход из своей комнаты через зелёную ВЫЙТИ ----------
console.log('U6. Выход: снятие выделения, обычный список, соединение живо');
{
  const online2 = globalThis.__online2;
  el('screen-online').classList.remove('hidden');
  UI.game = online2;
  UI.renderLobby(online2.lobby);
  const myRow = lobbyRows().find(rowIsMine);
  const exitBtn = myRow && rowExit(myRow);
  check('U6: в своей строке есть ВЫЙТИ', !!exitBtn);
  const code2 = online2.net.roomId;
  const playersBefore = manager.stats().players;
  exitBtn.click(); // exit.disabled + handleAction('online-leave', btn)

  const back = await until(() =>
    online2.net.roomId === null && online2.net.status === 'lobby');
  check('U6: выход подтверждён — снова в лобби, без roomId', back,
    `roomId=${online2.net.roomId} status=${online2.net.status}`);
  const fresh = await until(() => !lobbyRows().some(rowIsMine));
  check('U6: выделение снято, список обычный', fresh,
    JSON.stringify(lobbyRows().map(rowCode)));
  check('U6: соединение НЕ разрывалось (нет нового WebSocket)',
    online2.client.status === 'open' && manager.stats().players === playersBefore);
  const gone = await until(() => !manager.rooms.has(code2)); // LEAVE обрабатывается сервером асинхронно
  check('U6: комната удалена из реестра', gone);
  check('U6: СОЗДАТЬ КОМНАТУ снова доступна', el('btn-online-create').disabled === false);
  // после выхода создание и вход снова доступны: создаём waiting-комнату
  // raw-клиентом и ждём её в списке с кнопкой ВОЙТИ
  const e = await hello('Позже');
  const createdE = waitFor(e, MSG.ROOM_CREATED);
  e.send({ type: MSG.ROOM_CREATE });
  const w3 = (await createdE).roomId;
  const joinBack = await until(() => {
    const row = lobbyRows().find((r) => rowCode(r) === w3);
    return !!row && !!rowJoin(row);
  });
  check('U6: вход снова разрешён (ВОЙТИ у новой waiting-комнаты)', joinBack);
  e.close();
  await until(() => !lobbyRows().some((r) => rowCode(r) === w3));
}

// ---------- Завершение ----------
globalThis.__rawA?.close();
globalThis.__online2?.leave();
globalThis.__online3?.leave();
online.leave();
await until(() => manager.stats().players === 0, 2000); // закрытие сокетов асинхронно

const stats = manager.stats();
check('сервер чист: нет игроков и комнат',
  stats.players === 0 && stats.rooms === 2, JSON.stringify(stats)); // PLAY и DONE — посев
manager.dispose();
server.httpServer.close();

if (failures) {
  console.error(`\nПровалено проверок: ${failures}`);
  process.exit(1);
}
console.log('\nВсе тесты UI лобби пройдены.');
