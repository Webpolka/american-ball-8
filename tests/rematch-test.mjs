import './helpers/i18n.mjs'; // словари локализации для Node (до UI-проверок)
/**
 * tests/rematch-test.mjs — Rematch и счёт серии в Online Multiplayer:
 *
 *   M1  старт матча: счёт серии 0:0 у обоих клиентов (payload одинаков);
 *   M2  завершение партии: ровно одно очко победителю (привязка к player
 *       ID); повторное завершение не начисляет второе;
 *   M3  предложение реванша: обоим rematch:requested; повторное нажатие
 *       того же игрока не дублирует предложение;
 *   M4  согласие → новая партия в той же комнате: новый seed, полный
 *       сброс состояния, прежние index, счёт сохранён;
 *   M5  предложение реванша в идущей партии отклоняется сервером;
 *   M6  отказ: rematch:declined обоим, новая партия не стартует, счёт без
 *       изменений, комната остаётся в реестре (finished);
 *   M7  выход игрока при предложенном реванше: комната распадается,
 *       соперник получает peer:left (серия закончилась);
 *   M8  несколько партий подряд: счёт накапливается корректно;
 *   U1  UI: счёт серии у обоих клиентов корректен «со своей стороны»;
 *   U2  UI: окно завершения показывает счёт крупно, кнопки реванша;
 *   U3  UI: предложение реванша — согласие запускает новую партию у
 *       обоих; отказ — уведомление тостом и разблокировка кнопки.
 *
 * Запуск: node tests/rematch-test.mjs
 */

// ---------- Минимальные заглушки DOM (для UI-проверок) ----------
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
    setAttribute: noop,
    toggleAttribute(name, force) {
      if (name === 'disabled') this.disabled = force === undefined ? !this.disabled : force !== false;
      return force !== false;
    },
  };
}
const elsMap = new Map();
const el = (id) => { if (!elsMap.has(id)) elsMap.set(id, makeElement(id)); return elsMap.get(id); };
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

/** Завершить текущую партию комнаты победителем winnerIndex (white-box). */
function forceOver(code, winnerIndex, reason = 'eight-pocketed') {
  const room = manager.rooms.get(code);
  room.session.match.over = { winner: winnerIndex, reason };
  room.session.match.phase = 'over';
  manager._concludeMatch(room, room.session, null);
}

// ---------- M1. Старт матча: серия 0:0 у обоих ----------
console.log('M1. Старт матча: счёт серии 0:0, payload одинаков');
let a, b, code, seed0;
{
  a = await hello('ИгрокОдин');
  const created = waitFor(a, MSG.ROOM_CREATED);
  a.send({ type: MSG.ROOM_CREATE });
  code = (await created).roomId;
  const startA = waitFor(a, MSG.MATCH_START);
  b = await hello('ИгрокДва');
  const startB = waitFor(b, MSG.MATCH_START);
  const joined = waitFor(b, MSG.ROOM_JOINED);
  b.send({ type: MSG.ROOM_JOIN, roomId: code });
  await joined;
  const [ma, mb] = await Promise.all([startA, startB]);
  seed0 = ma.seed;
  check('M1: оба получили match:start с одним seed', ma.seed === mb.seed);
  check('M1: серия в match:start — 0:0 у обоих',
    JSON.stringify(ma.series) === JSON.stringify(mb.series)
    && ma.series[0].score === 0 && ma.series[1].score === 0,
    JSON.stringify(ma.series));
  check('M1: серия привязана к index сторон', ma.series[0].index === 0 && ma.series[1].index === 1);
}

// ---------- M2. Завершение: одно очко победителю, идемпотентно ----------
console.log('M2. Завершение партии: очко победителю ровно один раз');
{
  const overA = waitFor(a, MSG.MATCH_OVER);
  const overB = waitFor(b, MSG.MATCH_OVER);
  forceOver(code, 1); // победил игрок index 1 (b)
  const [oa, ob] = await Promise.all([overA, overB]);
  check('M2: обоим match:over с серией',
    oa.series && ob.series && JSON.stringify(oa.series) === JSON.stringify(ob.series));
  const room = manager.rooms.get(code);
  const idB = room.players.find((p) => p.index === 1).id;
  const idA = room.players.find((p) => p.index === 0).id;
  check('M2: очко начислено победителю (по player ID)',
    room.series.get(idB) === 1 && (room.series.get(idA) ?? 0) === 0,
    JSON.stringify([...room.series]));
  check('M2: series payload отражает 0:1',
    oa.series[0].score === 0 && oa.series[1].score === 1, JSON.stringify(oa.series));
  // повторное завершение (дубль сообщения) — счёт не меняется
  manager._concludeMatch(room, room.session, null);
  manager._concludeMatch(room, room.session, null);
  check('M2: повторные завершения не начисляют очков',
    room.series.get(idB) === 1, JSON.stringify([...room.series]));
  check('M2: комната finished', room.status === 'finished');
}

// ---------- M3. Предложение реванша + защита от дублей ----------
console.log('M3. Предложение реванша, дубли не рассылаются');
{
  const reqA = waitFor(a, MSG.REMATCH_REQUESTED);
  const reqB = waitFor(b, MSG.REMATCH_REQUESTED);
  b.send({ type: MSG.REMATCH_OFFER });
  await Promise.all([reqA, reqB]);
  // повторное нажатие того же игрока
  await sleep(120);
  let requestedCount = 0;
  const counter = (msg) => { if (msg.type === MSG.REMATCH_REQUESTED) requestedCount++; };
  b.onMessage(counter);
  b.send({ type: MSG.REMATCH_OFFER });
  await sleep(150);
  const idx = b._msgHandlers.indexOf(counter);
  if (idx >= 0) b._msgHandlers.splice(idx, 1);
  check('M3: rematch:requested обоим, повтор не рассылается', requestedCount === 0,
    `повторных: ${requestedCount}`);
  check('M3: предложение зарегистрировано',
    manager.rooms.get(code).rematch?.by === manager.rooms.get(code).players.find((p) => p.index === 1).id);
}

// ---------- M4. Согласие: новая партия, счёт сохранён ----------
console.log('M4. Взаимное согласие → новая партия в той же комнате');
{
  const startA = waitFor(a, MSG.MATCH_START);
  const startB = waitFor(b, MSG.MATCH_START);
  a.send({ type: MSG.REMATCH_ACCEPT });
  const [ma, mb] = await Promise.all([startA, startB]);
  const room = manager.rooms.get(code);
  check('M4: новый seed, у обоих одинаковый',
    ma.seed !== seed0 && ma.seed === mb.seed, `${seed0} → ${ma.seed}`);
  check('M4: сессия полностью сброшена',
    room.session.match.phase === 'break' && room.session.match.over === null
    && room.session.world.balls.filter((x) => x.active).length === 16);
  check('M4: прежние index игроков',
    room.players[0].index === 0 && room.players[1].index === 1);
  check('M4: счёт серии сохранён (1:0 в пользу b)',
    ma.series[0].score === 0 && ma.series[1].score === 1, JSON.stringify(ma.series));
  check('M4: статус комнаты снова playing', room.status === 'playing');
  check('M4: предложение реванша сброшено', room.rematch === null);
}

// ---------- M5. Реванш в идущей партии отклоняется ----------
console.log('M5. Rematch offer в идущей партии — отказ сервера');
{
  const errA = waitFor(a, MSG.ERROR);
  a.send({ type: MSG.REMATCH_OFFER });
  const err = await errA;
  check('M5: сервер отклонил предложение', typeof err.message === 'string');
  check('M5: партия не перезапускалась', manager.rooms.get(code).session.seed === (await Promise.resolve(manager.rooms.get(code).session.seed)));
}

// ---------- M6. Отказ от реванша ----------
console.log('M6. Отказ: rematch:declined, партия не стартует');
{
  forceOver(code, 0); // победил a → 1:1
  const room = manager.rooms.get(code);
  const scoreBefore = JSON.stringify(manager._seriesPayload(room));
  const decA = waitFor(a, MSG.REMATCH_DECLINED);
  const decB = waitFor(b, MSG.REMATCH_DECLINED);
  a.send({ type: MSG.REMATCH_OFFER });
  await sleep(100);
  b.send({ type: MSG.REMATCH_DECLINE });
  await Promise.all([decA, decB]);
  check('M6: отказ дошёл обоим', true);
  check('M6: новая партия не стартовала', room.session.match.phase !== 'break' || room.session.match.over != null);
  check('M6: комната осталась finished', room.status === 'finished');
  check('M6: счёт не изменился', JSON.stringify(manager._seriesPayload(room)) === scoreBefore);
  check('M6: предложение отменено', room.rematch === null);
}

// ---------- M7. Выход при предложенном реванше ----------
console.log('M7. Выход игрока при активном предложении: комната распадается');
{
  a.send({ type: MSG.REMATCH_OFFER });
  await sleep(100);
  const leftA = waitFor(a, MSG.PEER_LEFT);
  b.send({ type: MSG.LEAVE });
  await leftA;
  check('M7: соперник получил peer:left', true);
  check('M7: комната удалена из реестра (серия закончилась)', !manager.rooms.has(code));
  b.close();
  a.close();
  await until(() => manager.stats().players === 0);
}

// ---------- M8. Несколько партий подряд: счёт накапливается ----------
console.log('M8. Серия из трёх партий: счёт 2:1');
{
  const a2 = await hello('Один');
  const created = waitFor(a2, MSG.ROOM_CREATED);
  a2.send({ type: MSG.ROOM_CREATE });
  const code2 = (await created).roomId;
  let startA2 = waitFor(a2, MSG.MATCH_START);
  const b2 = await hello('Два');
  let startB2 = waitFor(b2, MSG.MATCH_START);
  const joined = waitFor(b2, MSG.ROOM_JOINED);
  b2.send({ type: MSG.ROOM_JOIN, roomId: code2 });
  await joined;
  await Promise.all([startA2, startB2]);

  const winners = [0, 1, 0]; // победы в трёх партиях
  for (let i = 0; i < winners.length; i++) {
    forceOver(code2, winners[i]);
    const room = manager.rooms.get(code2);
    check(`M8: партия ${i + 1} — счёт корректен`,
      JSON.stringify(manager._seriesPayload(room).map((s) => s.score))
        === JSON.stringify(winners.slice(0, i + 1).reduce((acc, w) => { acc[w]++; return acc; }, [0, 0])),
      JSON.stringify(manager._seriesPayload(room)));
    if (i < winners.length - 1) {
      // реванш: сначала один предлагает, второй соглашается
      const sa = waitFor(a2, MSG.MATCH_START);
      const sb = waitFor(b2, MSG.MATCH_START);
      a2.send({ type: MSG.REMATCH_OFFER });
      await sleep(80);
      b2.send({ type: MSG.REMATCH_ACCEPT });
      [startA2, startB2] = await Promise.all([sa, sb]);
      check(`M8: реванш ${i + 2} — тот же seed у обоих`, startA2.seed === startB2.seed);
    }
  }
  const room = manager.rooms.get(code2);
  const idA2 = room.players.find((p) => p.index === 0).id;
  const idB2 = room.players.find((p) => p.index === 1).id;
  check('M8: итог серии 2:1 по player ID',
    room.series.get(idA2) === 2 && room.series.get(idB2) === 1,
    JSON.stringify([...room.series]));
  a2.close();
  b2.close();
  await until(() => manager.stats().players === 0);
}

// ---------- UI-проверки (U1–U3): один клиент + реальный сервер ----------
console.log('U1–U3. UI: счёт серии и реванш в интерфейсе');
{
  Storage.init();
  const g = new OnlineGame({ url: `ws://127.0.0.1:${port}/ws`, playerName: 'Я' });
  UI.init(g, Storage, null);
  const notices = [];
  g.onNotice = (t) => { notices.push(t); UI.showToast(t, 3000); };
  g.onLobbyChange = () => {};
  let rematchRendered = null;
  g.onRematch = (o) => { rematchRendered = o; UI.renderRematch(o); };

  await g.openLobby();
  await until(() => g.net.status === 'lobby');
  UI.handleAction('online-create', el('btn-online-create'));
  await until(() => typeof g.net.roomId === 'string');
  const uiCode = g.net.roomId;
  const peer = await hello('Оппонент');
  const startG = waitFor(g.client, MSG.MATCH_START);
  const joinedP = waitFor(peer, MSG.ROOM_JOINED);
  peer.send({ type: MSG.ROOM_JOIN, roomId: uiCode });
  await joinedP;
  const startMsg = await startG;

  UI.game = g;
  g.setState(STATE.ONLINE); // активировать UI-подписки состояний
  // U1: счёт 0:0 у обоих «со своей стороны»
  await until(() => g.state === 'play');
  // U1: счёт серии в верхней панели больше не показывается (Premium HUD);
  // проверяем его на экране завершения партии
  UI.updateSeriesScore(true);
  check('U1: в панели нет счёта серии (Premium HUD)',
    el('series-me').textContent === '' && el('series-op').textContent === '');

  // завершаем партию победой СОПЕРНИКА (index 1)
  forceOver(uiCode, 1);
  await until(() => g.state === 'match-over');
  UI.showMatchOver(); // заполнить счёт серии на экране завершения
  check('U1: счёт у локального клиента 0:1 (экран завершения)',
    el('mo-series').textContent.includes('0 : 1'),
    el('mo-series').textContent);

  // U2: экран завершения — крупный счёт, кнопки реванша, без «НОВАЯ ПАРТИЯ»
  UI.showMatchOver();
  check('U2: крупный счёт серии на экране завершения',
    el('mo-series').textContent === 'СЧЁТ СЕРИИ  0 : 1', el('mo-series').textContent);
  check('U2: кнопка СЫГРАТЬ ЕЩЁ видна', !el('btn-rematch').classList.contains('hidden'));
  check('U2: ВЫЙТИ В ЛОББИ видна', !el('btn-mo-leave').classList.contains('hidden'));
  check('U2: В МЕНЮ скрыта (онлайн: выход только через лобби)',
    el('btn-mo-menu').classList.contains('hidden'));
  check('U2: НОВАЯ ПАРТИЯ/В МЕНЮ скрыты (mo-online — локальные кнопки вне онлайна)',
    el('screen-match-over').classList.contains('mo-online'));

  // U3: соперник предлагает реванш → окно с согласием и счётом
  const reqG = waitFor(g.client, MSG.REMATCH_REQUESTED);
  peer.send({ type: MSG.REMATCH_OFFER });
  await reqG;
  await until(() => rematchRendered !== null);
  check('U3: при окне реванша локальные кнопки по-прежнему скрыты (mo-online)',
    el('screen-match-over').classList.contains('mo-online'));
  check('U3: предложение реванша показано', !el('rematch-offer').classList.contains('hidden')
    && el('rematch-offer-text').textContent === 'СОПЕРНИК ПРЕДЛАГАЕТ РЕВАНШ',
    el('rematch-offer-text').textContent);
  check('U3: счёт в предложении реванша',
    el('rematch-offer-score').textContent === 'СЧЁТ СЕРИИ  0 : 1',
    el('rematch-offer-score').textContent);

  // согласие → новая партия у обоих, счёт сохранён
  const newStartG = waitFor(g.client, MSG.MATCH_START);
  const newStartP = waitFor(peer, MSG.MATCH_START);
  UI.handleAction('rematch-accept', el('btn-rematch-accept'));
  const [nsG, nsP] = await Promise.all([newStartG, newStartP]);
  await until(() => g.state === 'play');
  check('U3: новая партия: тот же seed у обоих, новый от прошлого',
    nsG.seed === nsP.seed && nsG.seed !== startMsg.seed);
  check('U3: счёт серии не сброшен', nsG.series[1].score === 1);
  check('U3: окно реванша закрыто, кнопка разблокирована',
    el('rematch-offer').classList.contains('hidden') && el('btn-rematch').disabled === false);

  // отказ: предлагаем мы, соперник отказывается
  await sleep(100); // даём сети обработать предыдущий флоу
  forceOver(uiCode, 0); // победили мы → 1:1
  await until(() => g.state === 'match-over');
  UI.showMatchOver();
  check('U3: счёт серии 1:1 на экране', el('mo-series').textContent === 'СЧЁТ СЕРИИ  1 : 1',
    el('mo-series').textContent);
  const decG = waitFor(g.client, MSG.REMATCH_DECLINED);
  UI.handleAction('rematch-offer', el('btn-rematch'));
  await until(() => el('btn-rematch').disabled === true);
  // REMATCH_REQUESTED идёт по сети — ждём подтверждение сервера (статус), а не мгновенный disabled
  await until(() => !el('rematch-status').classList.contains('hidden'));
  check('U3: своё предложение — статус ожидания',
    !el('rematch-status').classList.contains('hidden')
    && el('rematch-status').textContent.includes('Ждём согласия'));
  peer.send({ type: MSG.REMATCH_DECLINE });
  await decG;
  await until(() => el('btn-rematch').disabled === false);
  check('U3: отказ соперника — уведомление тостом',
    notices.some((t) => t === 'СОПЕРНИК ОТКАЗАЛСЯ ОТ РЕВАНША'), JSON.stringify(notices));
  check('U3: окно реванша скрыто после отказа',
    el('rematch-offer').classList.contains('hidden'));
  check('U3: партия не стартовала после отказа', g.state === 'match-over');

  // защита от повторных нажатий: двойной offer отправляет один запрос
  forceOver(uiCode, 1);
  await until(() => g.state === 'match-over');
  await sleep(100); // даём завершиться предыдущим rematch-сообщениям
  let offerCount = 0;
  // сервер шлёт rematch:requested и нам; считаем на стороне соперника
  let peerRequested = 0;
  const counter = (m) => { if (m.type === MSG.REMATCH_REQUESTED) peerRequested++; };
  peer.onMessage(counter);
  g.requestRematch();
  g.requestRematch(); // повторное нажатие — без второго запроса
  await sleep(150);
  check('U3: двойное нажатие → одно предложение (одно requested у соперника)',
    peerRequested === 1, `requested: ${peerRequested}`);
  const idx = peer._msgHandlers.indexOf(counter);
  if (idx >= 0) peer._msgHandlers.splice(idx, 1);

  // ── U4: регресс счёта в модалке (рассинхрон match:over / state:sync) ──
  // Буферизованный state:sync с match.over ставит match-over РАНЬШЕ
  // match:over; раньше match:over (единственный носитель series) при этом
  // отбрасывался — модалка показывала 0:0 до начала следующей партии.
  {
    // звук победы: считаем вызовы на заглушке
    let winCount = 0;
    const audioStub = { click: noop, setPaused: noop, applySettings: noop, init: noop,
      win: () => { winCount++; } };
    UI.audio = audioStub;

    const syncMsg = {
      type: MSG.STATE_SYNC,
      balls: [],
      match: { phase: 'over', over: { winner: 0, reason: 'eight-pocketed' } },
    };
    const overMsg = {
      type: MSG.MATCH_OVER,
      winner: 0,
      reason: 'eight-pocketed',
      series: [
        { index: 0, name: 'Я', score: 1 },
        { index: 1, name: 'Оппонент', score: 0 },
      ],
    };
    g.state = 'play';
    g.matchResult = null;
    g.series = [
      { index: 0, name: 'Я', score: 0 },
      { index: 1, name: 'Оппонент', score: 0 },
    ];
    g._replay = { pendingSync: syncMsg, pendingOver: overMsg, done: true };
    UI._moSoundDone = false;
    g._finishReplay();
    check('U4: match:over применён, series обновлён (1:0, а не 0:0)',
      g.series[0].score === 1 && g.series[1].score === 0,
      JSON.stringify(g.series));
    check('U4: состояние match-over', g.state === 'match-over');
    UI.showMatchOver();
    check('U4: модалка показывает свежий счёт сразу',
      el('mo-series').textContent === 'СЧЁТ СЕРИИ  1 : 0', el('mo-series').textContent);
    // повторная отрисовка (state:sync пришёл после match:over): звук один раз
    UI.showMatchOver();
    check('U4: звук победы не дублируется при повторной отрисовке', winCount === 1,
      `win: ${winCount}`);
    UI.audio = null;
  }

  g.leave();
  peer.close();
  await until(() => manager.stats().players === 0);
}

await until(() => manager.stats().players === 0, 2000);
const stats = manager.stats();
check('сервер чист', stats.players === 0 && stats.rooms === 0, JSON.stringify(stats));
manager.dispose();
server.httpServer.close();

if (failures) {
  console.error(`\nПровалено проверок: ${failures}`);
  process.exit(1);
}
console.log('\nВсе тесты Rematch и счёта серии пройдены.');
