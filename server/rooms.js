/**
 * server/rooms.js — менеджер комнат авторитетного сервера American 8-Ball.
 *
 * Принцип: сервер — единственный источник истины. Клиент шлёт НАМЕРЕНИЯ
 * (hello, room:create, room:join, shot, cue:place, decision); сервер сам
 * создаёт расстановку, сам симулирует удары (server/session.js на базе
 * js/physics.js) и сам применяет правила (js/eightball/rules.js). От
 * клиента НЕ принимаются координаты шаров, отчёты о столкновениях и
 * готовое состояние матча.
 *
 * Транспорт-агностик: игрок — { send(text), close() }; адаптация кадров
 * протокола здесь (parseFrame/encodeFrame из js/net/protocol.js).
 *
 * Реестр публичного лобби: каждая комната имеет статус
 * waiting | playing | finished (ROOM_STATUS), создателя и время создания.
 * Клиенты запрашивают список (lobby:list, пагинация) и точный код
 * (lobby:lookup); об изменениях реестра все hello-клиенты получают
 * lobby:update (created/started/finished/removed). Пустые комнаты
 * удаляются немедленно, завершённые хранятся finishedTtlMs и выметаются
 * фоновой уборкой (_sweepFinished) — комнаты не остаются в памяти навсегда.
 */

import { randomUUID, randomInt } from 'node:crypto';
import {
  MSG, ERR, parseFrame, encodeFrame, isValidMessage,
} from '../js/net/protocol.js';
import { RoomSession } from './session.js';

// код комнаты: 4 символа без похожих (I, O, 0, 1)
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 4;
const MAX_NAME = 16; // клиент шлёт имена ≤16 символов — сервер зеркалит лимит

// статусы публичной комнаты (реестр лобби)
export const ROOM_STATUS = {
  WAITING: 'waiting',   // ждёт второго игрока — доступна для входа
  PLAYING: 'playing',   // матч идёт
  FINISHED: 'finished', // матч завершён (хранится ограниченное время)
};

const FINISHED_TTL_MS = 5 * 60 * 1000; // завершённые комнаты живут 5 минут
const SWEEP_INTERVAL_MS = 30 * 1000;   // периодичность уборки просроченных
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;

// heartbeat: ping всем клиентам каждые 15 с; молчание (ни pong, ни кадров)
// дольше 60 с — соединение принудительно закрывается (обычная обработка
// отключения: removePlayer → роспуск комнаты). Закрывает «зомби»-соединения
// при молчаливой потере интернета, когда TCP close/error не приходит.
const HEARTBEAT_INTERVAL_MS = 15 * 1000;
const HEARTBEAT_SILENCE_MS = 60 * 1000;

function makeRoomCode(taken) {
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    for (let i = 0; i < CODE_LENGTH; i++) {
      code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    }
    if (!taken.has(code)) return code;
  }
  throw new Error('не удалось сгенерировать код комнаты');
}

function sanitizeName(raw) {
  if (typeof raw !== 'string') return 'Игрок';
  // trim + управляющие символы в мусор (защита от подмены имени нечитаемым
  // вводом) + жёсткий лимит 16; пустое/некорректное → «Игрок»
  const name = raw.trim().replace(/[\u0000-\u001F\u007F]/g, '').slice(0, MAX_NAME);
  return name || 'Игрок';
}

export class RoomManager {
  /**
   * @param {number} finishedTtlMs — сколько хранить завершённые комнаты;
   * @param {number} sweepIntervalMs — период фоновой уборки.
   */
  constructor({
    finishedTtlMs = FINISHED_TTL_MS,
    sweepIntervalMs = SWEEP_INTERVAL_MS,
    heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
    heartbeatSilenceMs = HEARTBEAT_SILENCE_MS,
    turnCheckIntervalMs = 500,
  } = {}) {
    /** все подключённые игроки: id → player */
    this.players = new Map();
    /** активные комнаты: код → room (реестр лобби; закрытые не попадают) */
    this.rooms = new Map();
    this.finishedTtlMs = finishedTtlMs;
    // фоновая уборка просроченных завершённых комнат (не держит процесс)
    this._sweepTimer = setInterval(() => this._sweepFinished(), sweepIntervalMs);
    this._sweepTimer.unref?.();
    // heartbeat: обнаружение молчаливой потери соединения
    this.heartbeatSilenceMs = heartbeatSilenceMs;
    this._heartbeatTimer = setInterval(() => this._heartbeat(), heartbeatIntervalMs);
    this._heartbeatTimer.unref?.();
    // таймеры хода: сервер — авторитет времени; периодическая проверка
    // дедлайнов всех живых партий (истечение → ровно один переход хода)
    this._turnCheckTimer = setInterval(() => this._checkTurnTimeouts(), turnCheckIntervalMs);
    this._turnCheckTimer.unref?.();
  }

  /** Остановить фоновые таймеры (для тестов и корректного закрытия). */
  dispose() {
    if (this._sweepTimer) clearInterval(this._sweepTimer);
    this._sweepTimer = null;
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = null;
    if (this._turnCheckTimer) clearInterval(this._turnCheckTimer);
    this._turnCheckTimer = null;
  }

  /**
   * Один проход проверки таймеров хода: для каждой живой партии —
   * applyTurnTimeout() сессии (one-shot внутри); при истечении обоим
   * игрокам уходит авторитетный state:sync с пометкой turnTimeout.
   */
  _checkTurnTimeouts() {
    for (const room of this.rooms.values()) {
      if (room.status !== ROOM_STATUS.PLAYING || !room.session) continue;
      if (room.pause) continue; // пауза: время хода заморожено, истечение не проверяется
      // защита от «чужих»/устаревших session-объектов: одна ошибка не
      // должна убивать периодическую проверку всех комнат
      if (typeof room.session.applyTurnTimeout !== 'function') continue;
      let res;
      try {
        res = room.session.applyTurnTimeout();
      } catch {
        continue;
      }
      if (res.ok) {
        this._broadcast(room, room.session.syncPayload(null, { turnTimeout: true }));
      }
    }
  }

  /**
   * Один проход heartbeat: ping всем и закрытие молчащих соединений.
   * Молчание = с момента lastSeen() (любой входящий кадр: pong, сообщение)
   * прошло больше HEARTBEAT_SILENCE_MS. Закрытие идёт штатным close() →
   * событие 'close' → removePlayer → уведомление соперника и роспуск
   * комнаты — тот же путь, что при явном разрыве.
   */
  _heartbeat() {
    const now = Date.now();
    for (const p of [...this.players.values()]) {
      p.conn.ping?.();
      const seen = p.conn.lastSeen?.() ?? now;
      if (now - seen > this.heartbeatSilenceMs) p.conn.close();
    }
  }

  /** Публичный снапшот комнаты для лобби (без внутренних ссылок). */
  roomSummary(room) {
    return {
      roomId: room.code,
      host: room.hostName,
      players: room.players.length,
      status: room.status,
      createdAt: room.createdAt,
    };
  }

  /**
   * Push-уведомление всем hello-клиентам об изменении реестра лобби.
   * room — актуальный снапшот на момент события (устаревшее не рассылается).
   */
  _lobbyBroadcast(event, room) {
    const msg = { type: MSG.LOBBY_UPDATE, event, room: this.roomSummary(room) };
    for (const p of this.players.values()) {
      if (p.helloed) this._send(p, msg);
    }
  }

  /**
   * Пометить комнату завершённой (вызывается из _onShot при match.over;
   * публично — для тестов). Завершённые хранятся finishedTtlMs.
   */
  markFinished(room) {
    if (room.status === ROOM_STATUS.FINISHED) return;
    room.status = ROOM_STATUS.FINISHED;
    room.finishedAt = Date.now();
    this._lobbyBroadcast('finished', room);
  }

  // ── счёт серии и реванш ──────────────────────────────────────────────

  /** Счёт серии в порядке сторон стола (index 0, затем 1). */
  _seriesPayload(room) {
    return [...room.players]
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((p) => ({ index: p.index, name: p.name, score: room.series.get(p.id) ?? 0 }));
  }

  /**
   * Начислить очко победителю партии. Привязка — к стабильному player ID;
   * вызывается только из _concludeMatch (один раз на партию, см. guard).
   */
  _addSeriesPoint(room, winnerIndex) {
    const winner = room.players.find((p) => p.index === winnerIndex);
    if (!winner) return;
    room.series.set(winner.id, (room.series.get(winner.id) ?? 0) + 1);
  }

  /**
   * Завершение партии: ровно одно очко победителю (guard по статусу
   * FINISHED защищает от повторных сообщений о завершении) + match:over
   * обоим с актуальным счётом серии.
   */
  _concludeMatch(room, session, shotId = null) {
    const over = session.match.over;
    if (!over) return;
    room.pause = null; // матч завершён — пауза снята
    if (room.status !== ROOM_STATUS.FINISHED) {
      this.markFinished(room);
      this._addSeriesPoint(room, over.winner);
    }
    this._broadcast(room, {
      type: MSG.MATCH_OVER,
      shotId,
      winner: over.winner,
      reason: over.reason,
      series: this._seriesPayload(room),
    });
  }

  /** Предложить реванш (после завершённой партии). */
  _onRematchOffer(player) {
    this._room(player, (room) => {
      if (!room.session || !room.session.match.over) {
        this._sendError(player, ERR.PROTOCOL, 'реванш доступен после завершения партии');
        return;
      }
      if (room.rematch) {
        if (room.rematch.by === player.id) return; // повторное нажатие — идемпотентно
        // второй игрок тоже нажал «Сыграть ещё» — это согласие
        this._startRematch(room);
        return;
      }
      room.rematch = { by: player.id };
      this._broadcast(room, {
        type: MSG.REMATCH_REQUESTED,
        by: player.index,
        series: this._seriesPayload(room),
      });
    });
  }

  /** Принять реванш (только не тот, кто предложил). */
  _onRematchAccept(player) {
    this._room(player, (room) => {
      if (!room.rematch || room.rematch.by === player.id) {
        this._sendError(player, ERR.PROTOCOL, 'предложения реванша нет');
        return;
      }
      this._startRematch(room);
    });
  }

  /** Отказаться от реванша: отмена, уведомление обоим. */
  _onRematchDecline(player) {
    this._room(player, (room) => {
      if (!room.rematch || room.rematch.by === player.id) return; // идемпотентно
      room.rematch = null;
      this._broadcast(room, { type: MSG.REMATCH_DECLINED, by: player.index });
    });
  }

  /**
   * Взаимное согласие: новая сессия в ТОЙ ЖЕ комнате, те же игроки и
   * прежние index, новый seed, полный сброс состояния партии. Счёт серии
   * сохраняется; соединения не разрываются.
   */
  _startRematch(room) {
    room.rematch = null;
    room.status = ROOM_STATUS.PLAYING;
    room.finishedAt = null;
    this._lobbyBroadcast('started', room);
    this._startMatch(room); // новый seed + match:start + state:sync обоим
  }

  /** Удалить просроченные завершённые комнаты (и пустые — на всякий случай). */
  _sweepFinished() {
    const now = Date.now();
    for (const room of [...this.rooms.values()]) {
      const expired = room.status === ROOM_STATUS.FINISHED
        && room.finishedAt != null
        && now - room.finishedAt > this.finishedTtlMs;
      if (expired || room.players.length === 0) {
        this.rooms.delete(room.code);
        this._lobbyBroadcast('removed', room);
      }
    }
  }

  /** Новое соединение → игрок без имени (ждёт hello). */
  addPlayer(conn) {
    const player = {
      id: randomUUID(),
      name: null,
      index: null,          // 0 | 1 — назначается комнатой
      roomId: null,
      helloed: false,
      conn,
    };
    this.players.set(player.id, player);
    conn.on('message', (text) => this._onText(player, text));
    conn.on('close', () => this.removePlayer(player));
    return player;
  }

  /** Отключение игрока: уведомить соперника, разобрать комнату. */
  removePlayer(player) {
    if (!this.players.has(player.id)) return;
    this.players.delete(player.id);
    this._dissolveRoom(player);
  }

  /**
   * Явный выход из комнаты (LEAVE): игрок удаляется ИЗ КОМНАТЫ, но остаётся
   * подключённым и hello-клиентом — он возвращается в лобби по тому же
   * соединению. Соперник получает peer:left, комната покидает реестр.
   */
  leaveRoom(player) {
    this._dissolveRoom(player);
  }

  /** Уведомить соперника и убрать комнату из реестра (общая часть). */
  _dissolveRoom(player) {
    const room = this.rooms.get(player.roomId);
    player.roomId = null;
    player.index = null;
    if (!room) return;
    room.players = room.players.filter((p) => p.id !== player.id);
    // соперник получает peer:left и знает, что партия прервана
    for (const p of room.players) {
      this._send(p, { type: MSG.PEER_LEFT, roomId: room.code });
      p.roomId = null;
    }
    // пустая (или распавшаяся) комната покидает реестр лобби
    this.rooms.delete(room.code);
    this._lobbyBroadcast('removed', room);
  }

  _send(player, msg) {
    try { player.conn.send(encodeFrame(msg)); } catch { /* мертво */ }
  }

  _broadcast(room, msg) {
    for (const p of room.players) this._send(p, msg);
  }

  _sendError(player, code, message) {
    this._send(player, { type: MSG.ERROR, code, message });
  }

  /**
   * Отказ на игровое намерение (shot/cue:place/decision) в живой партии:
   * клиент откатывается к последнему авторитетному снимку (shot:rejected),
   * а не получает общий error (который «гасит» соединение).
   */
  _rejectIntent(player, reason, shotId = null) {
    const msg = { type: MSG.SHOT_REJECTED, reason };
    if (shotId != null) msg.shotId = shotId;
    this._send(player, msg);
  }

  _onText(player, text) {
    const msg = parseFrame(text);
    if (!msg) {
      this._sendError(player, ERR.PROTOCOL, 'неверный кадр протокола');
      return;
    }
    this.onMessage(player, msg);
  }

  /** Обработка одного сообщения протокола от игрока. */
  onMessage(player, msg) {
    switch (msg.type) {
      case MSG.HELLO:
        player.name = sanitizeName(msg.name);
        player.helloed = true;
        this._send(player, { type: MSG.HELLO_OK, playerId: player.id });
        return;

      case MSG.ROOM_CREATE:
        return this._roomCreate(player);
      case MSG.ROOM_JOIN:
        return this._roomJoin(player, msg.roomId);
      case MSG.LOBBY_LIST:
        return this._lobbyList(player, msg);
      case MSG.LOBBY_LOOKUP:
        return this._lobbyLookup(player, msg);
      case MSG.LEAVE:
        return this.leaveRoom(player);
      case MSG.SHOT:
        return this._onShot(player, msg);
      case MSG.CUE_PLACE:
        return this._onCuePlace(player, msg);
      case MSG.CUE_MOVE:
        return this._onCueMove(player, msg);
      case MSG.AIM:
        return this._onAim(player, msg);
      case MSG.PAUSE:
        return this._onPause(player, msg);
      case MSG.DECISION:
        return this._onDecision(player, msg);
      case MSG.REMATCH_OFFER:
        return this._onRematchOffer(player);
      case MSG.REMATCH_ACCEPT:
        return this._onRematchAccept(player);
      case MSG.REMATCH_DECLINE:
        return this._onRematchDecline(player);

      case MSG.HELLO_OK:
      case MSG.ROOM_CREATED:
      case MSG.ROOM_JOINED:
      case MSG.ROOM_FULL:
      case MSG.LOBBY_ROOMS:
      case MSG.LOBBY_FOUND:
      case MSG.LOBBY_UPDATE:
      case MSG.MATCH_START:
      case MSG.CUE_PLACED:
      case MSG.SHOT_ACCEPTED:
      case MSG.SHOT_REJECTED:
      case MSG.STATE_SYNC:
      case MSG.MATCH_RESTART:
      case MSG.MATCH_OVER:
      case MSG.PEER_LEFT:
      case MSG.REMATCH_REQUESTED:
      case MSG.REMATCH_DECLINED:
        // серверные типы: клиент не может их отправлять
        return this._sendError(player, ERR.PROTOCOL, `тип ${msg.type} — только сервер`);
      default:
        return this._sendError(player, ERR.PROTOCOL, 'неизвестный тип сообщения');
    }
  }

  _requireHello(player) {
    if (!player.helloed) {
      this._sendError(player, ERR.PROTOCOL, 'сначала hello');
      return false;
    }
    return true;
  }

  /** Игрок уже в комнате? */
  _requireFree(player) {
    if (player.roomId) {
      this._sendError(player, ERR.PROTOCOL, 'уже в комнате');
      return false;
    }
    return true;
  }

  _room(player, handler) {
    if (!this._requireHello(player)) return;
    const room = this.rooms.get(player.roomId);
    if (!room || !room.session) {
      this._sendError(player, ERR.ILLEGAL_SHOT, 'матч не идёт');
      return;
    }
    handler(room);
  }

  _roomCreate(player) {
    if (!this._requireHello(player) || !this._requireFree(player)) return;
    const code = makeRoomCode(this.rooms);
    this.rooms.set(code, {
      code,
      players: [player],        // создатель — первый игрок (index 0)
      session: null,
      status: ROOM_STATUS.WAITING,
      hostName: player.name,
      createdAt: Date.now(),
      finishedAt: null,
      // счёт серии: Map<playerId, победы> — привязан к стабильным ID
      // игроков, а не к сторонам стола; реванши счёт сохраняют
      series: new Map(),
      rematch: null,            // { by: playerId } — предложение реванша
      pause: null,              // { by: playerId, at } — единая пауза матча
    });
    player.roomId = code;
    player.index = 0;
    this._send(player, { type: MSG.ROOM_CREATED, roomId: code });
    this._lobbyBroadcast('created', this.rooms.get(code));
  }

  _roomJoin(player, rawCode) {
    if (!this._requireHello(player) || !this._requireFree(player)) return;
    const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
    const room = this.rooms.get(code);
    if (!room) {
      this._sendError(player, ERR.ROOM_NOT_FOUND, `комната ${code} не найдена`);
      return;
    }
    // вход только в ожидающую комнату со свободным местом: занятая
    // (playing), завершённая (finished) или полная — отклоняются
    if (room.status !== ROOM_STATUS.WAITING || room.players.length >= 2) {
      this._send(player, { type: MSG.ROOM_FULL, roomId: code, status: room.status });
      return;
    }
    room.players.push(player);
    player.roomId = code;
    player.index = 1;
    room.status = ROOM_STATUS.PLAYING; // второй на месте — матч начинается
    const roster = room.players.map((p) => ({ id: p.id, name: p.name, index: p.index }));
    for (const p of room.players) {
      this._send(p, { type: MSG.ROOM_JOINED, roomId: code, players: roster });
    }
    this._lobbyBroadcast('started', room);
    this._startMatch(room);
  }

  /**
   * Список комнат лобби (пагинация). По умолчанию — только waiting
   * (доступные для входа); msg.all — все статусы. query — точный код
   * без учёта регистра.
   */
  _lobbyList(player, msg) {
    if (!this._requireHello(player)) return;
    const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE,
      Number.isInteger(msg.pageSize) ? msg.pageSize : DEFAULT_PAGE_SIZE));
    const page = Math.max(1, Number.isInteger(msg.page) ? msg.page : 1);
    const query = typeof msg.query === 'string' ? msg.query.trim().toUpperCase() : '';
    let list = [...this.rooms.values()];
    if (msg.all !== true) {
      list = list.filter((r) => r.status === ROOM_STATUS.WAITING);
    }
    if (query) list = list.filter((r) => r.code === query);
    list.sort((a, b) => a.createdAt - b.createdAt);
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const rooms = list
      .slice((safePage - 1) * pageSize, safePage * pageSize)
      .map((r) => this.roomSummary(r));
    this._send(player, {
      type: MSG.LOBBY_ROOMS,
      rooms, page: safePage, pageSize, total, totalPages,
    });
  }

  /** Точный поиск комнаты по коду (без учёта регистра). */
  _lobbyLookup(player, msg) {
    if (!this._requireHello(player)) return;
    const code = typeof msg.roomId === 'string' ? msg.roomId.trim().toUpperCase() : '';
    const room = this.rooms.get(code) ?? null;
    this._send(player, {
      type: MSG.LOBBY_FOUND,
      room: room ? this.roomSummary(room) : null,
    });
  }

  /**
   * Старт матча: сервер создаёт seed и АВТОРИТЕТНУЮ сессию (мир + матч),
   * рассылает match:start (seed, состав) и полный снапшот state:sync.
   */
  _startMatch(room) {
    const seed = randomInt(0x100000000); // uint32 — как startMatch(seed) клиента
    room.session = new RoomSession(seed);
    room.pause = null; // новая партия — пауза не наследуется
    const roster = room.players.map((p) => ({ id: p.id, name: p.name, index: p.index }));
    this._broadcast(room, {
      type: MSG.MATCH_START,
      seed,
      players: roster,
      series: this._seriesPayload(room), // счёт серии (0:0 при первой партии)
    });
    this._broadcast(room, room.session.syncPayload());
  }

  /**
   * Удар: клиент шлёт НАМЕРЕНИЕ { angle, power, call }. Сервер проверяет
   * подключение, ход, параметры, завершённость предыдущего удара,
   * затем сам симулирует и рассылает авторитетное состояние.
   */
  _onShot(player, msg) {
    this._room(player, (room) => {
      const { angle, power } = msg;
      const call = msg.call ?? null;
      const session = room.session;
      // пред-проверки: мгновенный отказ без ожидания симуляции. Отказы
      // в живой партии — shot:rejected (клиент откатывается к снимку),
      // а не общий error (который «гасит» соединение).
      if (typeof angle !== 'number' || !Number.isFinite(angle)
          || typeof power !== 'number' || !Number.isFinite(power) || power <= 0) {
        this._rejectIntent(player, 'некорректные параметры удара');
        return;
      }
      if (session.match.currentPlayer !== player.index) {
        this._rejectIntent(player, 'not-your-turn');
        return;
      }
      if (session.match.pending || session.match.over) {
        this._rejectIntent(player, 'матч ждёт решения/завершён');
        return;
      }

      // сопернику — немедленная трансляция намерения (предсказание)
      const opponent = room.players.find((p) => p.id !== player.id);
      if (opponent) this._send(opponent, { type: MSG.SHOT, angle, power, call });

      // Синхронная фаза: проверки, shotId, авторитетные начальные скорости.
      // vx0/vy0 уезжают ОБОИМ клиентам — каждый детерминированно воспроизводит
      // удар локально (визуализация/звуки), сервер остаётся источником истины.
      const pre = session.prepareShot(player.index, angle, power, call);
      if (!pre.ok) {
        this._rejectIntent(player, pre.reason);
        return;
      }
      this._send(player, {
        type: MSG.SHOT_ACCEPTED, shotId: pre.shotId, vx0: pre.vx0, vy0: pre.vy0,
      });
      if (opponent) {
        this._send(opponent, {
          type: MSG.SHOT, shotId: pre.shotId, angle, power, call,
          vx0: pre.vx0, vy0: pre.vy0,
        });
      }

      // авторитетная симуляция (асинхронная, не блокирует event loop)
      session.completeShot().then((res) => {
        if (!res.ok) {
          this._rejectIntent(player, res.reason, pre.shotId);
          return;
        }
        // комната могла распасться, пока шла симуляция (отключение игрока):
        // рассылка и завершение матча недействительны — ни state:sync, ни
        // match:over, ни очко серии прерванной партии не покидают сервер
        if (this.rooms.get(room.code) !== room) return;
        // авторитетное состояние обоим + итог удара; shotId связывает sync
        // с реплеем конкретного удара (клиент применяет его после реплея)
        this._broadcast(room, session.syncPayload(pre.shotId, {
          foul: res.result.foul,
          foulReason: res.result.foulReason,
          legalPot: res.result.legalPot,
          pocketed: res.result.pocketed,
          continues: res.result.continues,
        }));
        if (session.match.over) {
          this._concludeMatch(room, session, pre.shotId);
        }
      }).catch(() => {
        this._sendError(player, ERR.ILLEGAL_SHOT, 'внутренняя ошибка симуляции');
      });
    });
  }

  /**
   * Ball in hand: клиент присылает координаты, сервер проверяет границы,
   * столкновения и зоны луз; неверное размещение отклоняется.
   */
  _onCuePlace(player, msg) {
    this._room(player, (room) => {
      const session = room.session;
      const res = session.placeCue(player.index, msg.x, msg.y);
      if (!res.ok) {
        this._rejectIntent(player, `размещение отклонено: ${res.reason}`);
        return;
      }
      // подтверждённая позиция — обоим игрокам + обновлённый матч
      this._broadcast(room, { type: MSG.CUE_PLACED, x: msg.x, y: msg.y });
      this._broadcast(room, session.syncPayload());
    });
  }

  /**
   * Прицеливание игрока на ходу (aim): сервер проверяет принадлежность
   * данных игровой сессии и игроку (матч идёт, sender — текущий игрок),
   * нормализует значения и релеит только сопернику. Сообщения частые
   * (~20 Гц, throttle на клиенте): некорректные/несвоевременные тихо
   * игнорируются — без error, «гасящего» соединение.
   */
  /**
   * Перетаскивание битка (ball in hand): релей живой позиции курсора
   * сопернику. Шлёт только игрок на ходу в живой партии с активным
   * ball in hand; координаты валидируются и клампятся в пределы стола.
   * Частоту ограничивает клиент (throttle ~20 Гц), некорректные кадры
   * тихо игнорируются — как у aim.
   */
  _onCueMove(player, msg) {
    this._room(player, (room) => {
      const session = room.session;
      if (room.status !== ROOM_STATUS.PLAYING || !session?.match) return;
      const { match } = session;
      if (match.over || match.pending) return;
      // позицию курсора шлёт только игрок, чей сейчас ход, с активным ball in hand
      if (match.currentPlayer !== player.index) return;
      if (match.ballInHand == null) return;
      const opponent = room.players.find((p) => p.id !== player.id);
      if (!opponent) return;
      const x = msg.x, y = msg.y;
      if (typeof x !== 'number' || typeof y !== 'number'
          || !Number.isFinite(x) || !Number.isFinite(y)) return;
      this._send(opponent, {
        type: MSG.CUE_MOVE,
        // sanity-кламп в design-канву 1280×720 (стол 240..1040 × 160..560):
        // мусор не пропускаем, точную валидацию делает canPlaceCue при
        // подтверждении позиции
        x: Math.max(0, Math.min(1280, x)),
        y: Math.max(0, Math.min(720, y)),
      });
    });
  }

  _onAim(player, msg) {
    this._room(player, (room) => {
      const session = room.session;
      if (room.status !== ROOM_STATUS.PLAYING || !session?.match) return;
      const { match } = session;
      if (match.over || match.pending) return;
      // прицеливание шлёт только игрок, чей сейчас ход
      if (match.currentPlayer !== player.index) return;
      const opponent = room.players.find((p) => p.id !== player.id);
      if (!opponent) return;
      if (msg.active === false) {
        this._send(opponent, { type: MSG.AIM, active: false });
        return;
      }
      const angle = msg.angle;
      if (typeof angle !== 'number' || !Number.isFinite(angle)) return;
      let power = msg.power;
      if (typeof power !== 'number' || !Number.isFinite(power)) power = 0;
      power = Math.max(0, Math.min(1, power));
      this._send(opponent, { type: MSG.AIM, angle, power, active: true });
    });
  }

  /**
   * Пауза матча (pause/resume): сервер — источник истины, состояние паузы
   * ЕДИНОЕ для обеих сторон. Идемпотентно: повторные и одновременные
   * запросы не меняют состояние и не рассылаются повторно — рассинхронизация
   * исключена. На паузе дедлайн хода «заморожен» (проверка истечения
   * пропускается), на возобновлении сдвигается на длительность паузы —
   * оставшееся время хода сохраняется. Пауза во время удара (шары в
   * движении) игнорируется: реплей должен доиграться у обоих.
   */
  _onPause(player, msg) {
    this._room(player, (room) => {
      const session = room.session;
      if (!session?.match || session.match.over) return;
      if (session.shotInProgress) return; // шары в движении — пауза неприменима
      const action = msg.action;
      const now = Date.now();
      const turnPayload = () => {
        const live = session.turnDeadline != null
          && !session.match.pending && !session.match.over;
        return live
          ? { remainingMs: Math.max(0, session.turnDeadline - now) }
          : null;
      };
      if (action === 'pause') {
        if (room.pause) return; // уже на паузе — идемпотентно
        room.pause = { by: player.id, at: now };
        this._broadcast(room, {
          type: MSG.PAUSE, paused: true, by: player.index, turn: turnPayload(),
        });
        return;
      }
      if (action === 'resume') {
        if (!room.pause) return; // паузы нет — идемпотентно
        // оставшееся время хода сохраняется: дедлайн сдвигается на паузу
        session.turnDeadline += now - room.pause.at;
        room.pause = null;
        this._broadcast(room, {
          type: MSG.PAUSE, paused: false, by: player.index, turn: turnPayload(),
        });
        return;
      }
    });
  }

  /**
   * Решение pending-ситуации (8-я на разбое, фол разбоя, выбор группы).
   * 'rerack' — полная новая расстановка (новый seed, match:restart).
   */
  _onDecision(player, msg) {
    this._room(player, (room) => {
      const session = room.session;
      const action = msg.action;
      if (typeof action !== 'string') {
        this._sendError(player, ERR.PROTOCOL, 'некорректное решение');
        return;
      }
      const res = session.resolveDecision(player.index, action);
      if (!res.ok) {
        this._rejectIntent(player, `решение отклонено: ${res.reason}`);
        return;
      }
      if (res.rerack) {
        // переигровка разбоя: новая сессия с новым seed
        room.session = new RoomSession(randomInt(0x100000000));
        room.pause = null; // новая партия — пауза не наследуется
        this._broadcast(room, { type: MSG.MATCH_RESTART, seed: room.session.seed });
        this._broadcast(room, room.session.syncPayload());
        return;
      }
      this._broadcast(room, session.syncPayload());
    });
  }

  /** Статистика для мониторинга (логи, health-check) + срез реестра лобби. */
  stats() {
    let waiting = 0, playing = 0, finished = 0;
    for (const r of this.rooms.values()) {
      if (r.status === ROOM_STATUS.WAITING) waiting++;
      else if (r.status === ROOM_STATUS.PLAYING) playing++;
      else if (r.status === ROOM_STATUS.FINISHED) finished++;
    }
    return { players: this.players.size, rooms: this.rooms.size, waiting, playing, finished };
  }
}
