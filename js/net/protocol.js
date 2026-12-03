/**
 * net/protocol.js — протокол сообщений онлайн-режима (контракт).
 *
 * Архитектура v2: «сервер-рефери + детерминированный локальный реплей».
 * Сервер — ЕДИНСТВЕННЫЙ источник истины: клиенты шлют только намерения,
 * сервер сам симулирует физику, применяет правила и рассылает вердикты.
 * Локальная симуляция у клиентов нужна лишь для плавной визуализации и
 * звуков; правила и расклад шаров всегда приходят из state:sync.
 *
 * Ключевой контракт удара (shotId):
 *   каждый удар получает уникальный монотонный shotId (счётчик сервера).
 *   Он связывает shot:accepted, shot (сопернику), state:sync и match:over
 *   в цепочку одного удара: клиент применяет отложенный state:sync только
 *   ПОСЛЕ завершения локального реплея того же shotId; сообщения с
 *   shotId <= уже применённого отбрасываются (защита от дублей и
 *   повторного применения результатов).
 *
 * Формат: { type: string, ...данные } поверх JSON-текста WebSocket.
 *
 * Рукопожатие и комната:
 *   → { type: 'hello', name }                 — представление игрока
 *   ← { type: 'hello:ok', playerId }          — id в сессии сервера
 *   → { type: 'room:create' }
 *   ← { type: 'room:created', roomId }
 *   → { type: 'room:join', roomId }
 *   ← { type: 'room:joined', roomId, players } — 2 игрока, готовность
 *   ← { type: 'room:full', roomId }            — третий не входит
 *
 * Матч:
 *   ← { type: 'match:start', seed, players }  — сервер назначил разбой;
 *         players: [{ id, name, index }] — раскладка по местам. Разбой
 *         выполняет игрок с index 0 (match.currentPlayer у createMatch — 0):
 *         сервер выдаёт ему index 0, клиент определяет себя по id.
 *   → { type: 'cue:place', x, y }             — ball in hand (позиция
 *         проверяется сервером через canPlaceCue)
 *   ← { type: 'cue:placed', x, y }
 *   → { type: 'shot', angle, power, call }    — call: {ball, pocketIndex}|null
 *         НАМЕРЕНИЕ удара (не результат!).
 *   ← { type: 'shot:accepted', shotId, vx0, vy0 }   — стрелку: удар принят,
 *         сервер применил АВТОРИТЕТНЫЕ начальные скорости битка (vx0, vy0);
 *   | { type: 'shot:rejected', reason, shotId? }    — откат к последнему sync;
 *   ← { type: 'shot', shotId, angle, power, call, vx0, vy0 } — сопернику:
 *         параметры + те же авторитетные начальные скорости для реплея.
 *   ← { type: 'state:sync', shotId, match, balls, lastResult } — авторитетное
 *         состояние после удара: match — MatchState (rules.js), balls —
 *         ПОЛНЫЙ снапшот всех 16 шаров [{num,x,y,active,vx,vy}] (num 0 —
 *         биток), а не дельта. Клиент применяет его после окончания
 *         локального реплея этого shotId (или принудительно по таймауту).
 *   → { type: 'decision', action }            — ответ на pending-ситуацию
 *         ('accept'|'respot'|'rerack'|группа). При rerack сервер
 *         пересоздаёт расстановку и рассылает match:restart.
 *   → { type: 'aim', angle, power, active }   — прицеливание игрока на ходу
 *         (throttle ~20 Гц на клиенте): направление луча (угол, радианы),
 *         сила удара 0..1 (0 — не заряжена), active: false — управление
 *         отпущено (луч соперника скрыть). Позиция битка не передаётся —
 *         оба клиента уже имеют одинаковую раскладку (state:sync /
 *         cue:placed). Сервер проверяет: матч идёт, sender — игрок на ходу;
 *         релеится только сопернику, отправителю не возвращается.
 *   ← { type: 'aim', angle, power, active }   — то же, сопернику.
 *   → { type: 'pause', action }               — 'pause' | 'resume': намерение
 *         игрока. Сервер — источник истины: единое состояние паузы для
 *         ОБЕИХ сторон. Повторные/одновременные запросы идемпотентны
 *         (рассылка только при реальной смене состояния). Пауза во время
 *         удара (шары в движении) игнорируется.
 *   ← { type: 'pause', paused, by, turn }     — paused: true|false; by —
 *         index инициатора; turn: { remainingMs } — оставшееся время хода
 *         на момент смены состояния (на паузе время «заморожено» на
 *         сервере, на возобновлении дедлайн сдвигается на длительность
 *         паузы — время хода не теряется).
 *   ← { type: 'match:restart', seed }         — переигранный разбой:
 *         полная новая расстановка по seed (клиент вызывает startMatch).
 *   ← { type: 'match:over', winner, reason, shotId? } — shotId привязывает
 *         победу к удару (клиент показывает экран после реплея).
 *   → { type: 'leave' } | ← { type: 'peer:left' }
 *
 * Публичное лобби (сервер — единственный источник истины о комнатах):
 *   → { type: 'lobby:list', page?, pageSize?, query?, all? } — список комнат;
 *         по умолчанию только waiting (доступные для входа); query — точный
 *         код без учёта регистра; all: true — все статусы; пагинация.
 *   ← { type: 'lobby:rooms', rooms, page, pageSize, total, totalPages }
 *         rooms: [{ roomId, host, players, status, createdAt }] — снапшот
 *         состояния на момент ответа, не подписка.
 *   → { type: 'lobby:lookup', roomId } — точный поиск по коду
 *         (без учёта регистра).
 *   ← { type: 'lobby:found', room } — room: { roomId, host, players,
 *         status, createdAt } или null, если код не найден.
 *   ← { type: 'lobby:update', event, room } — push всем подключённым
 *         hello-клиентам при каждом изменении реестра: event —
 *         'created' | 'started' | 'finished' | 'removed'; room — АКТУАЛЬНЫЙ
 *         снапшот комнаты на момент события (устаревшие состояния не
 *         рассылаются). Статусы комнаты: waiting | playing | finished.
 *
 * Ошибки:
 *   ← { type: 'error', code, message }
 *     коды: 'unavailable' | 'room-not-found' | 'not-your-turn' |
 *           'illegal-shot' | 'protocol'
 */

export const MSG = {
  HELLO: 'hello',
  HELLO_OK: 'hello:ok',
  ROOM_CREATE: 'room:create',
  ROOM_CREATED: 'room:created',
  ROOM_JOIN: 'room:join',
  ROOM_JOINED: 'room:joined',
  ROOM_FULL: 'room:full',
  MATCH_START: 'match:start',
  CUE_PLACE: 'cue:place',
  CUE_PLACED: 'cue:placed',
  CUE_MOVE: 'cue:move',   // перетаскивание битка (ball in hand): релей позиции сопернику
  AIM: 'aim',
  PAUSE: 'pause',
  SHOT: 'shot',
  SHOT_ACCEPTED: 'shot:accepted',
  SHOT_REJECTED: 'shot:rejected',
  STATE_SYNC: 'state:sync',
  DECISION: 'decision',
  MATCH_RESTART: 'match:restart',
  MATCH_OVER: 'match:over',
  // реванш (Rematch) в той же комнате: намерения клиента и события сервера
  REMATCH_OFFER: 'rematch:offer',         // клиент → сервер: хочу реванш
  REMATCH_ACCEPT: 'rematch:accept',       // клиент → сервер: согласен
  REMATCH_DECLINE: 'rematch:decline',     // клиент → сервер: отказываюсь
  REMATCH_REQUESTED: 'rematch:requested', // сервер → оба: соперник предлагает
  REMATCH_DECLINED: 'rematch:declined',   // сервер → оба: соперник отказался
  LEAVE: 'leave',
  PEER_LEFT: 'peer:left',
  LOBBY_LIST: 'lobby:list',
  LOBBY_ROOMS: 'lobby:rooms',
  LOBBY_LOOKUP: 'lobby:lookup',
  LOBBY_FOUND: 'lobby:found',
  LOBBY_UPDATE: 'lobby:update',
  ERROR: 'error',
};

/** Коды ошибок сервера (см. выше). */
export const ERR = {
  UNAVAILABLE: 'unavailable',
  ROOM_NOT_FOUND: 'room-not-found',
  NOT_YOUR_TURN: 'not-your-turn',
  ILLEGAL_SHOT: 'illegal-shot',
  PROTOCOL: 'protocol',
};

const KNOWN_TYPES = new Set(Object.values(MSG));

/** Базовая проверка формы сообщения (защита от мусора из сети). */
export function isValidMessage(msg) {
  return msg != null
    && typeof msg === 'object'
    && typeof msg.type === 'string'
    && KNOWN_TYPES.has(msg.type);
}

/** Разбор входящего текста кадра WebSocket. */
export function parseFrame(text) {
  try {
    const msg = JSON.parse(text);
    return isValidMessage(msg) ? msg : null;
  } catch {
    return null;
  }
}

/** Сериализация исходящего сообщения. */
export function encodeFrame(msg) {
  return JSON.stringify(msg);
}
