/**
 * tests/replay-test.mjs — интеграционные тесты детерминированного
 * локального реплея удара (Р1+Р3: «сервер-рефери + реплей»).
 *
 * Реальный WebSocket-сервер + два OnlineGame-клиента:
 *
 *   R1  оба клиента начинают ОДИН и тот же удар: одинаковый shotId и
 *       одинаковые авторитетные начальные скорости vx0/vy0;
 *   R2  оба воспроизводят движение: траектории клиентов побитово
 *       совпадают в полёте (одинаковые шаги физики от одного состояния);
 *   R3  серверный state:sync применяется ТОЛЬКО после завершения
 *       локального реплея того же shotId;
 *   R4  после синхронизации состояния клиентов совпадают (и с сервером);
 *   R5  искусственное расхождение во время реплея исправляется:
 *       авторитетный снапшот восстанавливает правильную позицию;
 *   R6  дубликат state:sync не применён повторно (защита по shotId);
 *   R7  страховой таймаут: зависшая локальная симуляция не мешает —
 *       буферизованный sync применяется принудительно.
 *
 * Practice и Vs Computer проверяются остальным набором тестов
 * (physics/rules/game/bot/e2e) — online-код в них не участвует.
 *
 * Запуск: node tests/replay-test.mjs
 */

import { startServer } from '../server/main.js';
import { OnlineGame, ONLINE_STATUS } from '../js/net/online.js';
import { EIGHTBALL_TABLE } from '../js/eightball/table.js';
import { MAX_SPEED, PHYSICS_DT } from '../js/physics.js';

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`);
  else { console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failures++; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const POCKETS = EIGHTBALL_TABLE.pockets;

/** Побитовый ключ состояния шаров (сравнение клиентов между собой). */
function ballsKey(g) {
  return g.world.balls
    .map((b) => {
      const f = (v) => (Object.is(v, -0) ? '-0' : String(v));
      return `${b.num}:${b.active ? 1 : 0}:${f(b.x)}:${f(b.y)}:${f(b.vx)}:${f(b.vy)}`;
    })
    .join('|');
}

/** Прогнать n кадров у обоих клиентов (dt одинаков — как 60 Гц rAF). */
async function runFrames(ga, gb, n) {
  for (let i = 0; i < n; i++) {
    ga.update(1 / 60, null);
    gb.update(1 / 60, null);
    await new Promise((r) => setImmediate(r)); // event loop — сервер живёт
  }
}

/** Ждать, пока оба клиента начнут реплей (или таймаут). */
async function waitReplayStarted(ga, gb, timeoutMs = 3000) {
  for (let i = 0; i < timeoutMs / 20; i++) {
    if (ga._replay && gb._replay) return true;
    await sleep(20);
  }
  return false;
}

const server = await startServer({ port: 0 });
const port = server.port;
console.log(`Сервер поднят на :${port}`);

async function twoClients() {
  const ga = new OnlineGame({ url: `ws://127.0.0.1:${port}/ws`, playerName: 'Ола' });
  const gb = new OnlineGame({ url: `ws://127.0.0.1:${port}/ws`, playerName: 'Боря' });
  await ga.createRoom();
  for (let i = 0; i < 50 && !ga.net.roomId; i++) await sleep(50);
  await gb.joinRoom(ga.net.roomId);
  await sleep(400); // match:start + начальный state:sync обоим
  return { ga, gb };
}

/** Расстановка серверного мира (white-box, только для тестов). */
function stageServer(session, { cue, balls, match = {} }) {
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
}

function onLine(cuePos, pocketIdx, t = 0.42) {
  const p = POCKETS[pocketIdx];
  const dx = p.x - cuePos.x, dy = p.y - cuePos.y;
  return { x: cuePos.x + dx * t, y: cuePos.y + dy * t };
}

const cuePos = { x: 300, y: 360 };

/** Один staged удар: шар 1 в лузу 2, продолжает Ола. */
async function stagedShot(ga, gb) {
  const room = server.manager.rooms.get(ga.net.roomId);
  stageServer(room.session, {
    cue: cuePos, balls: [[1, onLine(cuePos, 2).x, onLine(cuePos, 2).y]],
    match: { currentPlayer: 0, phase: 'open', ballInHand: 'kitchen' },
  });
  ga.world.balls[0].x = cuePos.x; ga.world.balls[0].y = cuePos.y;
  ga.confirmCue();
  await sleep(150); // cue:place → cue:placed + sync обоим
  ga.aim.angle = Math.atan2(POCKETS[2].y - cuePos.y, POCKETS[2].x - cuePos.x);
  ga.shoot(0.9);
}

// ---------- R1 + R2. Общий старт, одинаковые траектории ----------
console.log('R1/R2. Один удар, одинаковые старт и траектория у обоих');
{
  const { ga, gb } = await twoClients();
  check('клиенты начали с одинакового состояния',
    ballsKey(ga) === ballsKey(gb), 'начальные миры различаются');
  await stagedShot(ga, gb);
  const started = await waitReplayStarted(ga, gb);
  check('R1: оба клиента начали реплей одного удара',
    started
    && ga._replay?.shotId === gb._replay?.shotId
    && ga._inFlightShotId === gb._inFlightShotId);
  check('R1: начальные скорости — серверные, одинаковые у обоих',
    ga.world.balls[0].vx === gb.world.balls[0].vx
    && ga.world.balls[0].vy === gb.world.balls[0].vy
    && (ga.world.balls[0].vx !== 0 || ga.world.balls[0].vy !== 0));

  // 30 кадров обоих: побитовая идентичность траекторий в полёте
  await runFrames(ga, gb, 30);
  check('R2: оба воспроизводят движение (шары едут)',
    ga.world.balls.some((b) => b.vx !== 0 || b.vy !== 0)
    && gb.world.balls.some((b) => b.vx !== 0 || b.vy !== 0));
  check('R2: траектории клиентов побитово совпадают в полёте',
    ballsKey(ga) === ballsKey(gb));

  // доз replей до конца; sync применяется после остановки
  let sawPending = false;
  for (let i = 0; i < 4000; i++) {
    await runFrames(ga, gb, 1);
    if (ga._replay?.pendingSync && gb._replay?.pendingSync) sawPending = true;
    if (ga._replay == null && gb._replay == null
        && ga._inFlightShotId == null && gb._inFlightShotId == null) break;
  }
  check('R3: state:sync дождался конца реплея (буферизовался, применён после)',
    sawPending && ga.match.shotCount === 1 && ga.world.balls[1].active === false);
  check('R4: после синхронизации состояния клиентов побитово совпадают',
    ballsKey(ga) === ballsKey(gb));
  const room = server.manager.rooms.get(ga.net.roomId);
  const serverKey = room.session.world.balls
    .map((b) => `${b.num}:${b.active ? 1 : 0}:${b.x}:${b.y}`).join('|');
  check('R4: клиенты совпадают с сервером (позиции/активность)',
    ballsKey(ga).split('|').map((s) => s.split(':').slice(0, 4).join(':')).join('|')
      === serverKey);
  ga.leave(); gb.leave();
  await sleep(100);
}

// ---------- R5 + R6. Расхождение и дубликаты ----------
console.log('R5/R6. Коррекция расхождения, защита от дублей');
{
  const { ga, gb } = await twoClients();
  await stagedShot(ga, gb);
  await waitReplayStarted(ga, gb);
  await runFrames(ga, gb, 10);
  // искусственное расхождение: грубо сдвигаем шар у Олы посреди реплея
  ga.world.balls[5].x += 77;
  ga.world.balls[5].y -= 33;
  for (let i = 0; i < 4000; i++) {
    await runFrames(ga, gb, 1);
    if (ga._replay == null && ga._inFlightShotId == null
        && ga.match.shotCount === 1) break;
  }
  const room = server.manager.rooms.get(ga.net.roomId);
  const srv = room.session.world.balls;
  check('R5: авторитетный снапшот исправил расхождение у Олы',
    ga.world.balls[5].x === srv[5].x && ga.world.balls[5].y === srv[5].y);
  check('R5: Боря не затронут расхождением Олы (финалы совпадают)',
    ballsKey(ga) === ballsKey(gb));

  // R6: повторная доставка того же sync не задваивает применение
  const shotCountBefore = ga.match.shotCount;
  const xBefore = ga.world.balls[0].x;
  ga._onServerMessage({
    type: 'state:sync', shotId: ga._appliedShotId,
    match: { ...structuredClone(ga.match), shotCount: 42 },
    balls: ga.world.balls.map((b) => ({ num: b.num, x: 1, y: 1, active: true, vx: 0, vy: 0 })),
  });
  check('R6: дубликат state:sync проигнорирован по shotId',
    ga.match.shotCount === shotCountBefore && ga.world.balls[0].x === xBefore);
  ga.leave(); gb.leave();
  await sleep(100);
}

// ---------- R7. Страховой таймаут зависшего реплея ----------
console.log('R7. Таймаут: зависший реплей принудительно получает sync');
{
  const { ga, gb } = await twoClients();
  ga._syncTimeoutSec = 0.5; // ускоренный таймаут (страховой механизм)
  await stagedShot(ga, gb);
  const started = await waitReplayStarted(ga, gb);
  check('R7: реплей начат', started);
  for (let i = 0; i < 4000; i++) {
    // клин: постоянно подмешиваем скорость — локальная симуляция не осядет
    // (только пока реплей жив; после force-apply физику не трогаем)
    if (ga._replay && !ga._replay.done) ga.world.balls[9].vx = 120;
    ga.update(1 / 60, null);
    gb.update(1 / 60, null);
    await new Promise((r) => setImmediate(r));
    if (ga._replay == null && ga._inFlightShotId == null
        && ga.match.shotCount === 1
        && gb._replay == null && gb._inFlightShotId == null
        && gb.match.shotCount === 1) break;
  }
  check('R7: буферизованный sync применён принудительно по таймауту',
    ga._replay == null && ga.match.shotCount === 1
    && ga.world.balls[1].active === false && ga.world.balls[9].vx === 0);
  check('R7: Боря (без клина) в том же состоянии',
    gb.match.shotCount === 1 && ballsKey(ga) === ballsKey(gb));
  ga.leave(); gb.leave();
  await sleep(100);
}

// сервер чист после всех сценариев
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
console.log('\nВсе тесты реплея пройдены.');
