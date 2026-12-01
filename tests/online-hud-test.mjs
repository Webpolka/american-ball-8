/**
 * tests/online-hud-test.mjs — HUD групп в Online Multiplayer.
 *
 * Реальный сервер + два OnlineGame-клиента + UI (DOM-заглушки):
 *
 *   G1  открытый стол до назначения групп: статус «ОТКРЫТ СТОЛ»,
 *       оба чипа без группы, ряд мини-шаров — все 14 объектных;
 *   G2  назначение Solid/Stripes: группа игрока 1 (забил сплошной шар)
 *       отображается на его постоянной стороне;
 *   G3  одинаковое распределение групп у ОБОИХ клиентов;
 *   G4  смена хода: стороны и группы НЕ меняются местами — меняется
 *       только подсветка активного игрока;
 *   G5  забитые шары исчезают из ряда остатка;
 *   G6  когда группа расчищена — восьмёрка «ready» у владельца группы
 *       и обычная у соперника.
 *
 * Запуск: node tests/online-hud-test.mjs
 */

// ---------- Минимальные заглушки DOM (как в eightball-hud-test) ----------
const noop = () => {};
function makeElement(id = '') {
  const listeners = {};
  const el = {
    id, dataset: {}, style: {}, children: [], textContent: '', title: '',
    classList: {
      _set: new Set(['hidden']),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); },
      toggle(c, force) {
        const has = this._set.has(c);
        const t = force === undefined ? !has : force;
        if (t) this._set.add(c); else this._set.delete(c);
        return t;
      },
    },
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

// ---------- Импорты ----------
const { startServer } = await import('../server/main.js');
const { OnlineGame } = await import('../js/net/online.js');
const { UI } = await import('../js/ui.js');
const { Storage } = await import('../js/storage.js');
const { EIGHTBALL_TABLE } = await import('../js/eightball/table.js');
const POCKETS = EIGHTBALL_TABLE.pockets;

let failures = 0;
const check = (name, cond, detail) => {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
};

const server = await startServer({ port: 0 });
const port = server.port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const setIm = () => new Promise((r) => setImmediate(r));

// ---------- Каркас ----------
Storage.init();
UI.init({ mode: 'online', state: 'menu', world: null }, Storage, null);

const ga = new OnlineGame({ url: `ws://127.0.0.1:${port}/ws`, playerName: 'Ола' });
const gb = new OnlineGame({ url: `ws://127.0.0.1:${port}/ws`, playerName: 'Боря' });
await ga.createRoom();
for (let i = 0; i < 50 && !ga.net.roomId; i++) await sleep(50);
await gb.joinRoom(ga.net.roomId);
await sleep(400); // match:start + начальный state:sync обоим

check('оба клиента в партии',
  ga.net.status === 'playing' && gb.net.status === 'playing'
  && ga.world !== null && gb.world !== null);

const status = el('hud-eb-status');
const ballsRow = el('hud-eb-balls');
const chip0 = el('hud-eb-p0');
const chip1 = el('hud-eb-p1');
const eight = el('hud-eb-eight');

function hudOf(game) {
  UI.game = game;
  UI.updateHUD();
  return {
    status: status.textContent,
    balls: ballsRow.children.map?.((d) => d.dataset.num) ?? [],
    p0: chip0.textContent,
    p1: chip1.textContent,
    active0: chip0.classList.contains('active'),
    active1: chip1.classList.contains('active'),
    eightReady: eight.classList.contains('ready'),
  };
}

/** Дождаться полной тишины после удара (реплей + sync у обоих). */
async function settle(matched) {
  const repose = () => ga._replay == null && ga._inFlightShotId == null
    && gb._replay == null && gb._inFlightShotId == null;
  for (let i = 0; i < 4000; i++) {
    ga.update(1 / 60, null);
    gb.update(1 / 60, null);
    await setIm();
    if (repose() && matched()) return true;
  }
  return false;
}

/** White-box расстановка серверной сессии + синхронизация клиентам. */
function stage(session, { cue, balls, match = {} }) {
  for (const b of session.world.balls) if (!b.isCue) b.active = false;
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
  // клиенты узнают staged-состояние тем же каналом, что и в игре
  server.manager._broadcast(room, session.syncPayload());
}

/** Пауза на доставку broadcast-синхронизации. */
const syncPause = () => sleep(150);

function onLine(cuePos, pocketIdx, t = 0.42) {
  const p = POCKETS[pocketIdx];
  return {
    x: cuePos.x + (p.x - cuePos.x) * t,
    y: cuePos.y + (p.y - cuePos.y) * t,
  };
}

const cuePos = { x: 300, y: 360 };
const room = server.manager.rooms.get(ga.net.roomId);
const session = room.session;

// ---------- G1. Открытый стол до назначения групп ----------
console.log('G1. Открытый стол до назначения групп');
{
  const hudA = hudOf(ga);
  check('G1: статус «ОТКРЫТ СТОЛ» на разбое', hudA.status === 'ОТКРЫТ СТОЛ', hudA.status);
  check('G1: оба чипа без группы («—»)',
    hudA.p0.includes('—') && hudA.p1.includes('—'), `${hudA.p0} | ${hudA.p1}`);
  check('G1: ряд остатка — все 14 объектных шаров', hudA.balls.length === 14,
    String(hudA.balls.length));
  check('G1: активная сторона — бьющий (игрок 0)',
    hudA.active0 === true && hudA.active1 === false);
  const hudB = hudOf(gb);
  check('G1: у Бори то же распределение (группы не назначены)',
    hudB.p0.includes('—') && hudB.p1.includes('—') && hudB.status === 'ОТКРЫТ СТОЛ');
}

// ---------- G2 + G3 + G5. Назначение групп: Боря забивает сплошной 5 ----------
console.log('G2/G3/G5. Назначение Solid/Stripes');
{
  stage(session, {
    cue: cuePos, balls: [[5, onLine(cuePos, 2).x, onLine(cuePos, 2).y]],
    match: { currentPlayer: 1, phase: 'open', ballInHand: 'anywhere' },
  });
  await syncPause(); // staged-состояние доезжает до клиентов
  gb.world.balls[0].x = cuePos.x; gb.world.balls[0].y = cuePos.y;
  check('G2: биток Бори подтверждён (BIH снят)', gb.confirmCue() === true);
  await sleep(150);
  gb.aim.angle = Math.atan2(POCKETS[2].y - cuePos.y, POCKETS[2].x - cuePos.x);
  check('G2: удар отправлен', gb.shoot(0.9) === true);
  const settled = await settle(() => gb.match.shotCount >= 1
    && gb.match.groups?.[0] != null);
  check('G2: группы назначены сервером', settled
    && gb.match.phase === 'play'
    && gb.match.groups[1] === 'solids' && gb.match.groups[0] === 'stripes',
    JSON.stringify(gb.match.groups));

  const hudA = hudOf(ga);
  const hudB = hudOf(gb);
  // стороны привязаны к индексу игрока: p0 — полосатые, p1 — сплошные
  check('G2: игрок 1 (забил сплошной) — СПЛОШНЫЕ на своей стороне',
    hudA.p1.includes('СПЛОШНЫЕ') && hudA.p0.includes('ПОЛОСАТЫЕ'),
    `${hudA.p0} | ${hudA.p1}`);
  check('G3: у Бори то же распределение групп',
    hudB.p1.includes('СПЛОШНЫЕ') && hudB.p0.includes('ПОЛОСАТЫЕ'),
    `${hudB.p0} | ${hudB.p1}`);
  check('G3: группы из state:sync у обоих идентичны',
    JSON.stringify(ga.match.groups) === JSON.stringify(gb.match.groups));

  // G5: забитый шар исчез из ряда остатка (текущий игрок — Боря, сплошные)
  check('G5: забитый шар 5 исчез из ряда остатка',
    !hudA.balls.includes('5') && hudA.balls.length === 6,
    JSON.stringify(hudA.balls));
  check('G5: у Бори тот же остаток',
    !hudB.balls.includes('5') && hudB.balls.length === 6);
}

// ---------- G4. Смена хода: стороны не меняются местами ----------
console.log('G4. Смена хода без перестановки сторон');
{
  const before = hudOf(ga);
  // Ола (игрок 0, полосатые) бьёт мимо — фол, ход переходит Бори
  stage(session, {
    cue: cuePos, balls: [],
    match: { currentPlayer: 0, phase: 'play', ballInHand: null },
  });
  await syncPause(); // staged-состояние доезжает до клиентов
  ga.aim.angle = Math.PI / 2; // вверх, в пустой угол — фол «промах»
  check('G4: удар Олы отправлен', ga.shoot(0.5) === true);
  await settle(() => ga.match.currentPlayer === 1 && ga.match.shotCount === 3);
  const after = hudOf(ga);
  check('G4: группы остались на своих сторонах',
    after.p0 === before.p0 && after.p1 === before.p1,
    `${before.p0}|${before.p1} → ${after.p0}|${after.p1}`);
  check('G4: подсветка перешла к активному игроку (Боря)',
    after.active1 === true && after.active0 === false);
  check('G4: ход отображён',
    el('hud-balls').textContent.includes('Боря'), el('hud-balls').textContent);
}

// ---------- G6. Восьмёрка после расчистки группы ----------
console.log('G6. Отображение восьмёрки');
{
  // сплошные Бори (игрок 1) расчищены: remaining.solids пуст
  session.match.remaining.solids = [];
  server.manager._broadcast(room, session.syncPayload());
  await syncPause();
  // ход у Бори (после G4) — восьмёрка «ready» у ОБОИХ клиентов:
  // индикатор отражает состояние активного игрока
  const hudA = hudOf(ga);
  const hudB = hudOf(gb);
  check('G6: у активного игрока с расчищенной группой восьмёрка «ready» (оба клиента)',
    hudA.eightReady === true && hudB.eightReady === true,
    `${hudA.eightReady}|${hudB.eightReady}`);
  check('G6: группы при этом не переставлены',
    hudB.p1.includes('СПЛОШНЫЕ') && hudA.p1.includes('СПЛОШНЫЕ'));

  // смена хода на Олу (её полосатые не расчищены) — «ready» снимается
  stage(session, {
    cue: cuePos, balls: [],
    match: { currentPlayer: 0, phase: 'play', ballInHand: null },
  });
  await syncPause();
  const hudA2 = hudOf(ga);
  const hudB2 = hudOf(gb);
  check('G6: при ходе Олы (группа не расчищена) восьмёрка не «ready»',
    hudA2.eightReady === false && hudB2.eightReady === false,
    `${hudA2.eightReady}|${hudB2.eightReady}`);
}

ga.leave(); gb.leave();
await sleep(100);
let stats = server.manager.stats();
for (let i = 0; i < 40 && (stats.players > 0 || stats.rooms > 0); i++) {
  await sleep(50);
  stats = server.manager.stats();
}
check('сервер чист после всех сценариев', stats.rooms === 0 && stats.players === 0,
  JSON.stringify(stats));
server.httpServer.close();

if (failures) {
  console.error(`\nПровалено проверок: ${failures}`);
  process.exit(1);
}
console.log('\nВсе тесты HUD групп в онлайн-режиме пройдены.');
