import './helpers/i18n.mjs'; // словари локализации для Node (до UI-проверок)
/**
 * tests/turn-timer-test.mjs — серверный авторитетный таймер хода (60 c).
 *
 *   T1  rules.applyTurnTimeout: переход хода, guard-ы pending/over;
 *   T2  RoomSession: дедлайн взведён на разбое, syncPayload.turn содержит
 *       remainingMs; applyTurnTimeout до истечения — отказ;
 *   T3  истечение: ровно один переход хода, повторный вызов сразу после —
 *       отказ (один лимит ≠ два перехода), дедлайн взведён заново;
 *   T4  RoomManager: периодическая проверка рассылает state:sync с
 *       turnTimeout обоим игрокам, ход сменился у обоих клиентов;
 *   T5  клиент (OnlineGame): state:sync.turn задаёт display-таймер;
 *       локальное истечение в online НЕ меняет currentPlayer (ждёт сервер).
 *
 * Запуск: node tests/turn-timer-test.mjs
 */

const noop = () => {};

// ---------- DOM-заглушки (как в eightball-hud-test) ----------
function makeElement(id = '') {
  const listeners = {};
  const classSet = new Set(['hidden']);
  const el = {
    id, dataset: {}, style: {}, children: [], title: '',
    classList: {
      add(c) { classSet.add(c); },
      remove(c) { classSet.delete(c); },
      contains(c) { return classSet.has(c); },
      toggle(c, force) {
        const has = classSet.has(c);
        const t = force === undefined ? !has : force;
        if (t) classSet.add(c); else classSet.delete(c);
        return t;
      },
    },
    get className() { return [...classSet].join(' '); },
    set className(v) { classSet.clear(); for (const c of String(v).split(/\s+/)) if (c) classSet.add(c); },
    get textContent() { return this._text ?? ''; },
    set textContent(v) { this._text = v; },
    addEventListener(t, f) { (listeners[t] ??= []).push(f); },
    removeEventListener: noop,
    querySelector: () => null,
    appendChild(c) { this.children.push(c); return c; },
    set innerHTML(v) { this.children = []; },
    get innerHTML() { return ''; },
    setAttribute: noop,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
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

let failures = 0;
const check = (name, cond, detail) => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
};

// ---------- T1. rules.applyTurnTimeout ----------
{
  const { createMatch, applyTurnTimeout } = await import('../js/eightball/rules.js');
  const m = createMatch();
  const r = applyTurnTimeout(m);
  check('T1: переход хода 0 → 1', r.ok && r.state.currentPlayer === 1);
  const r2 = applyTurnTimeout(r.state);
  check('T1: обратный переход 1 → 0', r2.ok && r2.state.currentPlayer === 0);
  check('T1: исходное состояние не изменено', m.currentPlayer === 0);
  check('T1: guard pending', applyTurnTimeout({ ...m, pending: { type: 'x' } }).ok === false);
  check('T1: guard over', applyTurnTimeout({ ...m, over: { winner: 0, reason: 'x' } }).ok === false);
}

// ---------- T2–T3. RoomSession ----------
{
  const { RoomSession, TURN_LIMIT_MS } = await import('../server/session.js');
  const s = new RoomSession(42);
  check('T2: дедлайн взведён на разбое', s.turnDeadline != null
    && s.turnDeadline > Date.now() && s.turnDeadline <= Date.now() + TURN_LIMIT_MS);
  const payload = s.syncPayload();
  check('T2: syncPayload.turn содержит remainingMs',
    payload.turn != null && payload.turn.remainingMs > 0
    && payload.turn.remainingMs <= TURN_LIMIT_MS,
    JSON.stringify(payload.turn));
  check('T2: до истечения applyTurnTimeout отказ',
    s.applyTurnTimeout(Date.now()).ok === false);

  // T3: истечение — ровно один переход
  const before = s.match.currentPlayer;
  const res = s.applyTurnTimeout(Date.now() + TURN_LIMIT_MS + 1);
  check('T3: истечение применено', res.ok === true);
  check('T3: ход перешёл сопернику', s.match.currentPlayer === 1 - before);
  check('T3: после применения дедлайн взведён заново (новый лимит)',
    s.turnDeadline != null && s.turnDeadline > Date.now());
  // повторная проверка В ТОТ ЖЕ момент реального времени — отказ: один
  // лимит не может вызвать два перехода (новый дедлайн в будущем)
  check('T3: повторный вызов сразу — отказ (один лимит — один переход)',
    s.applyTurnTimeout(Date.now()).ok === false);
  check('T3: currentPlayer не изменился повторно', s.match.currentPlayer === 1 - before);

  // shotInProgress блокирует таймаут
  const s2 = new RoomSession(7);
  const pre = s2.prepareShot(0, 0, 0.5, null);
  check('T3: удар начат', pre.ok === true);
  const r3 = s2.applyTurnTimeout(Date.now() + TURN_LIMIT_MS + 1);
  check('T3: во время удара таймаут не применяется', r3.ok === false
    && s2.match.currentPlayer === 0, r3.reason);
}

// ---------- T4–T5. Сквозной сценарий: сервер + клиент ----------
{
  const { startServer } = await import('../server/main.js');
  const { OnlineGame } = await import('../js/net/online.js');
  const { UI } = await import('../js/ui.js');
  const { Storage } = await import('../js/storage.js');

  Storage.init();
  UI.init({ mode: 'online', state: 'menu', world: null }, Storage, null);
  const server = await startServer({ port: 0 });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const ga = new OnlineGame({ url: `ws://127.0.0.1:${server.port}/ws`, playerName: 'Ола' });
  const gb = new OnlineGame({ url: `ws://127.0.0.1:${server.port}/ws`, playerName: 'Боря' });
  await ga.createRoom();
  for (let i = 0; i < 50 && !ga.net.roomId; i++) await sleep(50);
  await gb.joinRoom(ga.net.roomId);
  await sleep(400);

  check('T4: оба клиента в партии',
    ga.net.status === 'playing' && gb.net.status === 'playing');
  check('T4: syncPayload.turn дошёл до клиентов',
    ga.turnTime?.armed === true && ga.turnTime.remainingMs > 0
    && gb.turnTime?.armed === true,
    JSON.stringify([ga.turnTime, gb.turnTime]));

  // T5: display-only — локальное «истечение» НЕ меняет currentPlayer
  const beforeA = ga.match.currentPlayer;
  ga.turnTime.remainingMs = 0.01;
  ga.update(1 / 60, null);
  ga.update(1 / 60, null);
  check('T5: локальное истечение в online не меняет ход (ждёт сервер)',
    ga.match.currentPlayer === beforeA);

  // T4: серверная проверка таймеров → авторитетный переход у обоих
  const room = server.manager.rooms.get(ga.net.roomId);
  const session = room.session;
  session.turnDeadline = Date.now() - 1; // имитация истёкшего лимита
  server.manager._checkTurnTimeouts();
  await sleep(200);
  const afterA = ga.match.currentPlayer;
  const afterB = gb.match.currentPlayer;
  check('T4: сервер сменил ход у обоих клиентов',
    afterA === 1 - beforeA && afterB === afterA,
    JSON.stringify([beforeA, afterA, afterB]));
  check('T4: новый дедлайн взведён после таймаута', session.turnDeadline > Date.now());
  check('T4: у клиентов снова есть синхронизированное время',
    ga.turnTime.remainingMs > 0 && gb.turnTime.remainingMs > 0);

  ga.leave(); gb.leave();
  await sleep(150);
  server.httpServer.close();
  server.manager.dispose();
}

console.log(failures === 0
  ? '\nВсе тесты таймера хода пройдены.'
  : `\nПровалено проверок: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
