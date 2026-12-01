/**
 * net/online.js — режим онлайн-мультиплеера (архитектурная основа v2).
 *
 * Два реальных игрока через интернет по правилам American 8-Ball.
 * Архитектура «сервер-рефери + детерминированный локальный реплей»:
 *  - сервер — ЕДИНСТВЕННЫЙ источник истины по физике, правилам и матчу;
 *  - клиент шлёт НАМЕРЕНИЕ удара (shot: angle, power, call);
 *  - сервер подтверждает (shot:accepted {shotId, vx0, vy0}) или отклоняет
 *    (shot:rejected) и рассылает авторитетный state:sync {shotId, ...};
 *  - ОБА клиента локально воспроизводят движение шаров той же физикой
 *    (physics.js) от одного подтверждённого состояния и ОДИНАКОВЫХ
 *    начальных скоростей vx0/vy0 — серверных, а не локальных cos/sin:
 *    в физике нет трансцендентных функций, поэтому последовательность
 *    фиксированных шагов даёт побитово одинаковый результат у обоих
 *    игроков независимо от задержки сети и частоты кадров;
 *  - state:sync применяется ПОСЛЕ завершения локального реплея того же
 *    shotId (отложенное применение) — со страховым таймаутом: если
 *    локальная симуляция не завершилась или разошлась, серверный
 *    снапшот применяется принудительно и восстанавливает истину;
 *  - локальная симуляция нужна ИСКЛЮЧИТЕЛЬНО для визуализации и звуков
 *    — правила и расклад шаров берутся только из state:sync.
 *
 * Жизненный цикл: offline → connecting → lobby (комната создана/найдена)
 * → playing (match:start от сервера) → match-over / offline.
 */

import { EightBallGame } from '../eightball/game.js';
import { NetClient, DEFAULT_SERVER_URL } from './client.js';
import { MSG } from './protocol.js';
import { PHYSICS_DT, MAX_SPEED, updateWorld, isSettled } from '../physics.js';

export const ONLINE_STATUS = {
  OFFLINE: 'offline',       // не подключён
  CONNECTING: 'connecting', // установка соединения
  LOBBY: 'lobby',           // в комнате, ждём соперника
  PLAYING: 'playing',       // партия идёт
  ERROR: 'error',           // недоступно/ошибка
};

const REPLAY_BUDGET = 16;     // макс. шагов физики за один кадр (медленные устройства)
const REPLAY_MAX_STEPS = 60 * 60 * 2; // предохранитель: 2 минуты игрового времени

// IEEE-точно (см. physics.js)
const hyp2 = (x, y) => Math.sqrt(x * x + y * y);

export class OnlineGame extends EightBallGame {
  constructor({ client = null, url = DEFAULT_SERVER_URL, playerName = 'Игрок' } = {}) {
    super({ callShot: true, players: ['human', 'remote'] });
    this.mode = 'online';
    this.client = client ?? new NetClient({ url });
    this.net = {
      status: ONLINE_STATUS.OFFLINE,
      roomId: null,
      playerId: null,      // стабильный id от сервера (hello:ok) — НЕ имя
      myIndex: null,       // мой номер игрока (0/1) — от сервера
      error: null,
      playerName,
      peerName: null,
    };
    // ── состояние реплея удара (детерминированная локальная визуализация) ──
    this._replay = null;          // { shotId, elapsed, steps, done, age, pendingAt, pendingSync, pendingOver }
    this._awaitingShot = false;   // намерение отправлено, ждём shot:accepted
    this._inFlightShotId = null;  // shotId, чей state:sync ещё не применён
    this._appliedShotId = 0;      // последний ПРИМЕНЁННЫЙ shotId (защита от дублей)
    this._syncTimeoutSec = 8;     // страховой таймаут отложенного state:sync
    // ── лобби: локальное отображение реестра комнат (данные — только
    //    с сервера: lobby:list / lobby:lookup / lobby:update) ──
    this.lobby = {
      rooms: [],        // снапшот текущей страницы/результата поиска
      page: 1,
      totalPages: 1,
      total: 0,
      pageSize: 20,
      query: '',        // непустой → режим поиска по точному коду
    };
    this.onLobbyChange = null;    // UI-подписка: (lobby) => {}
    this.onNotice = null;         // UI-подписка: временные сообщения (тост)
    this.onRematch = null;        // UI-подписка: предложение реванша (offer|null)
    this.peerLeftDelayMs = 3000;  // пауза перед авто-возвратом в меню онлайн
    this._peerLeftTimer = null;
    // ── серия и реванш (счёт ведёт ТОЛЬКО сервер) ──
    this.series = null;        // [{ index, name, score }] — счёт по сторонам
    this.rematchOffer = null;  // { by, fromMe, series } — активное предложение
    this._rematchSent = false; // своё предложение отправлено (защита от дублей)
    this._lobbyBusy = false;      // защита от двойного create/join
    this._wireClient();
  }

  /** Пока намерение удара в пути — прицеливание заблокировано. */
  get isAiming() {
    return !this._awaitingShot && super.isAiming;
  }

  /**
   * Вход на экран онлайн-режима — единственный момент авто-открытия лобби.
   * Навигация пользователя (setState из main.js), а не смены сетевого
   * статуса: иначе «ОТКЛЮЧИТЬСЯ» (offline) сразу переподключал бы клиента.
   */
  setState(s) {
    super.setState(s);
    if (s === 'online') this.openLobby?.();
  }

  /** Экран онлайн-режима: доступно ли подключение прямо сейчас. */
  get connectionAvailable() {
    return !this.client.unavailable;
  }

  _setStatus(status, error = null) {
    this.net.status = status;
    this.net.error = error;
    this.onStateChange?.(this.state);
  }

  _wireClient() {
    this.client.onStatus((st, err) => {
      if (st === 'error') {
        // потеря соединения в комнате/партии (сервер недоступен): честное
        // уведомление и возврат в лобби вместо замороженного экрана
        if (this.net.status !== ONLINE_STATUS.OFFLINE
            && (this.net.roomId || this.net.status === ONLINE_STATUS.PLAYING)) {
          this._connectionLost(err);
        } else if (this.net.status !== ONLINE_STATUS.OFFLINE) {
          // ошибка до комнаты (подключение/лобби) — как прежде
          this._setStatus(ONLINE_STATUS.ERROR, err);
        }
        return;
      }
      if (st === 'closed' && this.net.status !== ONLINE_STATUS.OFFLINE) {
        if (this.net.roomId || this.net.status === ONLINE_STATUS.PLAYING) {
          this._connectionLost(null);
        } else {
          this._setStatus(ONLINE_STATUS.OFFLINE);
          this.net.roomId = null;
        }
      }
    });
    this.client.onMessage((msg) => this._onServerMessage(msg));
  }

  /**
   * Потеря соединения во время комнаты/партии (закрытие сокета, ошибка,
   * падение сервера). Немедленное уведомление «СОЕДИНЕНИЕ ПОТЕРЯНО»,
   * сброс временных состояний текущего удара и возврат в онлайн-лобби
   * через peerLeftDelayMs (тот же таймер, что при уходе соперника).
   * Автопереподключение и восстановление партии не выполняются —
   * игрок возвращается в лобби и действует вручную.
   */
  _connectionLost() {
    if (this._peerLeftTimer) return; // возврат уже запланирован
    this._setStatus(ONLINE_STATUS.OFFLINE); // canAct() = false сразу
    this.net.roomId = null;
    this.net.peerName = null;
    this.onNotice?.('СОЕДИНЕНИЕ ПОТЕРЯНО');
    // временные состояния текущего удара: без сброса isAiming остаётся
    // заблокированным (_awaitingShot) и реплей зависает
    this._replay = null;
    this._awaitingShot = false;
    this._inFlightShotId = null;
    this.cancelCharge();
    this.world && (this.world.trace = null);
    this._peerLeftTimer = setTimeout(() => {
      this._peerLeftTimer = null;
      this.leaveRoom();
    }, this.peerLeftDelayMs);
  }

  _onServerMessage(msg) {
    switch (msg.type) {
      case MSG.HELLO_OK:
        // стабильный идентификатор сессии: индекс игрока определяется по нему
        this.net.playerId = msg.playerId ?? null;
        // просмотр лобби без комнаты: соединение установлено
        if (this.net.status === ONLINE_STATUS.CONNECTING && !this.net.roomId) {
          this._setStatus(ONLINE_STATUS.LOBBY);
        }
        break;
      case MSG.ROOM_CREATED:
        this.net.roomId = msg.roomId;
        this.net.myIndex = 0;
        this._setStatus(ONLINE_STATUS.LOBBY);
        break;
      case MSG.ROOM_JOINED:
        this.net.roomId = msg.roomId;
        this.net.myIndex = 1;
        this.net.peerName = msg.players?.[0]?.name ?? null;
        this._setStatus(ONLINE_STATUS.LOBBY);
        break;
      case MSG.MATCH_START: {
        // идентификация ТОЛЬКО по playerId (имена могут совпадать);
        // fallback — индекс из room:created/joined
        const players = msg.players ?? [];
        const byId = players.findIndex((p) => p.id != null && p.id === this.net.playerId);
        const pos = byId >= 0 ? byId : (this.net.myIndex ?? 0);
        this.net.myIndex = players[pos]?.index ?? pos;
        this.net.peerName = players[1 - this.net.myIndex]?.name ?? this.net.peerName;
        // счёт серии приходит с каждым стартом партии (сохраняется при реванше)
        this.series = Array.isArray(msg.series) ? msg.series : this.series;
        this.rematchOffer = null; // новая партия — предложение реванша закрыто
        this._rematchSent = false;
        this.onRematch?.(null);
        this._startOnlineMatch(msg.seed);
        break;
      }
      case MSG.STATE_SYNC: {
        // отложенное применение: если реплей этого shotId ещё идёт —
        // применяем снапшот только ПОСЛЕ локального воспроизведения
        // (иначе шары телепортируются в финальные позиции)
        const sid = msg.shotId ?? null;
        if (sid != null && this._replay && !this._replay.done
            && sid === this._inFlightShotId) {
          this._replay.pendingSync = msg;
          this._replay.pendingAt = this._replay.age;
          break;
        }
        if (sid != null && sid <= this._appliedShotId) break; // дубль/устаревший
        this._applyServerState(msg);
        break;
      }
      case MSG.MATCH_RESTART:
        // сервер переиграл разбой (решение rerack): полная новая
        // расстановка по seed сервера
        this._startOnlineMatch(msg.seed);
        break;
      case MSG.REMATCH_REQUESTED:
        // соперник предложил реванш (или наше предложение дошло): сервер
        // рассылает обоим; UI показывает статус/окно согласия
        this._rematchSent = msg.by === this.net.myIndex;
        this.rematchOffer = {
          by: msg.by,
          fromMe: msg.by === this.net.myIndex,
          series: msg.series ?? this.series,
        };
        this.onRematch?.(this.rematchOffer);
        break;
      case MSG.REMATCH_DECLINED:
        // соперник отказался (или наш отказ подтверждён): отмена реванша
        this.rematchOffer = null;
        this._rematchSent = false;
        if (msg.by !== this.net.myIndex) {
          this.onNotice?.('СОПЕРНИК ОТКАЗАЛСЯ ОТ РЕВАНША');
        }
        this.onRematch?.(null);
        break;
      case MSG.SHOT_ACCEPTED:
        // сервер подтвердил удар и выдал авторитетные начальные скорости:
        // начинаем детерминированный реплей (стрелок ждёт подтверждения —
        // оба клиента стартуют строго от одинакового состояния)
        this._beginReplay(msg.shotId, msg.vx0, msg.vy0);
        break;
      case MSG.SHOT: {
        // удар соперника: детерминированный реплей от авторитетных
        // начальных скоростей сервера. Некорректный кадр отбрасывается —
        // финальный судья всё равно сервер.
        const a = msg.angle, p = msg.power;
        if (typeof a !== 'number' || !Number.isFinite(a)) break;
        if (typeof p !== 'number' || !Number.isFinite(p) || p <= 0) break;
        const call = msg.call ?? null;
        if (call != null
            && (typeof call.ball !== 'number' || typeof call.pocketIndex !== 'number')) {
          break;
        }
        this._beginReplay(msg.shotId, msg.vx0, msg.vy0, a, p);
        break;
      }
      case MSG.SHOT_REJECTED:
        // сервер отклонил удар: откат к последнему авторитетному состоянию
        this._rollbackShot(msg.reason ?? null, msg.shotId);
        break;
      case MSG.CUE_PLACED:
        if (this.world && Number.isFinite(msg.x) && Number.isFinite(msg.y)) {
          this.world.balls[0].x = msg.x;
          this.world.balls[0].y = msg.y;
        }
        break;
      case MSG.MATCH_OVER:
        // victory конкретного удара: буферизуется до конца реплея,
        // чтобы экран победы не появился раньше остановки шаров
        if (msg.shotId != null && this._replay && !this._replay.done
            && msg.shotId === this._inFlightShotId) {
          this._replay.pendingOver = msg;
          break;
        }
        this._applyMatchOver(msg);
        break;
      case MSG.PEER_LEFT: {
        // соперник ушёл (явный LEAVE или разрыв): заморозка ввода и
        // НЕМЕДЛЕННОЕ уведомление — тост живёт свой срок и не гасится
        // переходами экранов (ui.js хранит _toastUntil)
        this._setStatus(ONLINE_STATUS.OFFLINE); // canAct() = false сразу
        const who = this.net.peerName ?? 'Соперник';
        this.net.peerName = null;
        this.onNotice?.(`${who.toUpperCase()} ПОКИНУЛ КОМНАТУ`);
        if (this._peerLeftTimer) clearTimeout(this._peerLeftTimer);
        if (this.state === 'play') {
          // соперник ушёл из матча: партия заморожена (canAct требует
          // PLAYING); через паузу — возврат в меню онлайн, не разрывая
          // соединение (лобби на том же сокете)
          this._peerLeftTimer = setTimeout(() => {
            this._peerLeftTimer = null;
            this.leaveRoom();
          }, this.peerLeftDelayMs);
        } else {
          // соперник вышел из комнаты ожидания: комната распалась —
          // сразу к свежему списку лобби
          this.leaveRoom();
        }
        break;
      }
      case MSG.ROOM_FULL:
        // понятная причина вместо зависшего интерфейса: комната занята
        // (playing), завершена (finished) или заполнена
        this._setStatus(ONLINE_STATUS.ERROR, {
          code: 'room-full',
          message: 'Комната занята или недоступна для входа',
        });
        break;
      case MSG.LOBBY_ROOMS:
        // авторитетный снапшот страницы реестра; при активном поиске
        // игнорируем — список вернётся после очистки поля
        if (this.lobby.query) break;
        this.lobby.rooms = Array.isArray(msg.rooms)
          ? msg.rooms.filter((r) => r && r.roomId) : [];
        this.lobby.page = Number.isInteger(msg.page) ? msg.page : 1;
        this.lobby.totalPages = Number.isInteger(msg.totalPages) ? msg.totalPages : 1;
        this.lobby.total = Number.isInteger(msg.total) ? msg.total : this.lobby.rooms.length;
        this._notifyLobby();
        break;
      case MSG.LOBBY_FOUND: {
        // результат точного поиска; устаревший ответ (поле уже очищено/
        // изменено) не показываем
        if (!this.lobby.query) break;
        const room = msg.room ?? null;
        this.lobby.rooms = room && room.roomId === this.lobby.query ? [room] : [];
        this._notifyLobby();
        break;
      }
      case MSG.LOBBY_UPDATE:
        // push сервера: актуализация списка без перезагрузки экрана;
        // upsert по коду — дубликаты исключены
        if (msg.event === 'removed') this._lobbyRemove(msg.room?.roomId);
        else this._lobbyUpsert(msg.room);
        break;
      case MSG.ERROR:
        this._setStatus(ONLINE_STATUS.ERROR, { code: msg.code, message: msg.message });
        break;
      default:
        break;
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  //  Лобби: данные для экрана Online Multiplayer. Сервер — единственный
  //  источник истины о комнатах; клиент только отображает снапшоты.
  // ─────────────────────────────────────────────────────────────────────

  _notifyLobby() {
    this.onLobbyChange?.(this.lobby);
  }

  /** Upsert комнаты в текущем списке (без дублей по коду). */
  _lobbyUpsert(summary) {
    if (!summary || !summary.roomId) return;
    // в режиме поиска показываем только совпадение с запросом
    if (this.lobby.query && summary.roomId !== this.lobby.query) return;
    const i = this.lobby.rooms.findIndex((r) => r.roomId === summary.roomId);
    if (i >= 0) this.lobby.rooms[i] = summary;
    else this.lobby.rooms.push(summary);
    this._notifyLobby();
  }

  /** Удалить комнату из списка (lobby:update removed). */
  _lobbyRemove(roomId) {
    if (!roomId) return;
    const before = this.lobby.rooms.length;
    this.lobby.rooms = this.lobby.rooms.filter((r) => r.roomId !== roomId);
    if (this.lobby.rooms.length !== before) this._notifyLobby();
  }

  /**
   * Открыть лобби: подключиться (если ещё нет), представиться и запросить
   * список. Повторные вызовы безопасны (не дублируют соединение/запросы).
   */
  async openLobby() {
    if (!this.connectionAvailable) return false;
    if (this.client.status === 'open') {
      this.requestLobbyRooms(1);
      return true;
    }
    if (this.client.status === 'connecting') return false;
    try {
      this._setStatus(ONLINE_STATUS.CONNECTING);
      await this.client.connect();
      this.client.send({ type: MSG.HELLO, name: this.net.playerName });
      this.requestLobbyRooms(1);
      return true;
    } catch (e) {
      this._setStatus(ONLINE_STATUS.ERROR, e);
      return false;
    }
  }

  /** Запросить страницу реестра (все статусы — all: true). */
  requestLobbyRooms(page = 1) {
    if (this.client.status !== 'open') return false;
    this.client.send({
      type: MSG.LOBBY_LIST,
      page,
      pageSize: this.lobby.pageSize,
      all: true,
    });
    return true;
  }

  /**
   * Реактивный поиск по точному коду (вызывается на каждый ввод;
   * дебаунс — на стороне UI). Пустое поле возвращает обычный список.
   */
  searchRooms(raw) {
    const q = typeof raw === 'string' ? raw.trim().toUpperCase().slice(0, 4) : '';
    this.lobby.query = q;
    if (!q) {
      this.lobby.totalPages = 1;
      this.requestLobbyRooms(1); // пустое поле — обычный список заново
      this._notifyLobby();
      return true;
    }
    if (this.client.status !== 'open') return false;
    this.client.send({ type: MSG.LOBBY_LOOKUP, roomId: q });
    return true;
  }

  /** Создать комнату. false — недоступно или запрос уже выполняется. */
  async createRoom() {
    if (!this.connectionAvailable) {
      this._setStatus(ONLINE_STATUS.ERROR, {
        code: 'unavailable',
        message: 'Онлайн-сервер ещё не реализован — подключение недоступно',
      });
      return false;
    }
    if (this._lobbyBusy) return false; // двойное нажатие — один запрос
    this._lobbyBusy = true;
    try {
      this._setStatus(ONLINE_STATUS.CONNECTING);
      await this.client.connect();
      this.client.send({ type: MSG.HELLO, name: this.net.playerName });
      this.client.send({ type: MSG.ROOM_CREATE });
      return true;
    } catch (e) {
      this._setStatus(ONLINE_STATUS.ERROR, e);
      return false;
    } finally {
      this._lobbyBusy = false;
    }
  }

  /** Подключиться к комнате по коду. false — недоступно/уже отправлено. */
  async joinRoom(roomId) {
    if (!this.connectionAvailable) {
      this._setStatus(ONLINE_STATUS.ERROR, {
        code: 'unavailable',
        message: 'Онлайн-сервер ещё не реализован — подключение недоступно',
      });
      return false;
    }
    if (this._lobbyBusy) return false; // двойное нажатие — один запрос
    this._lobbyBusy = true;
    try {
      this._setStatus(ONLINE_STATUS.CONNECTING);
      await this.client.connect();
      this.client.send({ type: MSG.HELLO, name: this.net.playerName });
      this.client.send({ type: MSG.ROOM_JOIN, roomId });
      return true;
    } catch (e) {
      this._setStatus(ONLINE_STATUS.ERROR, e);
      return false;
    } finally {
      this._lobbyBusy = false;
    }
  }

  /**
   * Выйти из комнаты, ОСТАВАЯСЬ подключённым: сервер (leaveRoom) удаляет
   * игрока из комнаты и уведомляет соперника, клиент возвращается в лобби
   * по тому же WebSocket — новое соединение не создаётся.
   */
  leaveRoom() {
    if (this._peerLeftTimer) { // ручной выход отменяет авто-возврат
      clearTimeout(this._peerLeftTimer);
      this._peerLeftTimer = null;
    }
    this.client.send({ type: MSG.LEAVE });
    this.net.roomId = null;
    this.net.peerName = null;
    this._replay = null;
    this._awaitingShot = false;
    this._inFlightShotId = null;
    // серия закончилась (комната распалась); реванш отменён
    this.series = null;
    this.rematchOffer = null;
    this._rematchSent = false;
    this.onRematch?.(null);
    this._setStatus(ONLINE_STATUS.LOBBY);
    this.requestLobbyRooms(1); // свежий список (снятая комната уйдёт и по update)
    if (this.state !== 'online') this.setState('online');
  }

  /** Покинуть комнату/сеанс (полный разрыв — уход из онлайн-режима). */
  leave() {
    if (this._peerLeftTimer) { // ручной выход отменяет авто-возврат
      clearTimeout(this._peerLeftTimer);
      this._peerLeftTimer = null;
    }
    // осознанный выход: статус OFFLINE ДО закрытия сокета — иначе событие
    // 'closed' проходит по пути «потери связи» и планирует фантомный
    // авто-возврат в лобби поверх намеренного ухода
    this._setStatus(ONLINE_STATUS.OFFLINE);
    this.client.send({ type: MSG.LEAVE });
    this.client.close();
    this.net.roomId = null;
    this.net.peerName = null;
    // реестр лобби устарел (соединение закрыто) — чистое состояние
    this.lobby = {
      rooms: [], page: 1, totalPages: 1, total: 0,
      pageSize: this.lobby.pageSize, query: '',
    };
    this._replay = null;
    this._awaitingShot = false;
    this._inFlightShotId = null;
    this._setStatus(ONLINE_STATUS.OFFLINE);
    if (this.state === 'play' || this.state === 'match-over') this.setState('menu');
  }

  /** Старт партии по команде сервера (seed даёт сервер — расстановка общая). */
  _startOnlineMatch(seed) {
    this.startMatch(seed);
    // новая партия — сброс реплей-состояния предыдущей
    this._replay = null;
    this._awaitingShot = false;
    this._inFlightShotId = null;
    this._appliedShotId = 0;
    this._saveSnapshot(); // начальная расстановка — первый откат при отказе
    this._setStatus(ONLINE_STATUS.PLAYING);
  }

  /**
   * Локальный игрок может действовать на СВОЁМ ходу (myIndex от сервера),
   * а не там, где в массиве players стоит 'human'. Без проверки pending:
   * решения (панель решений) принимаются именно в pending-состоянии —
   * pending/over проверяют placing и isAiming отдельно.
   */
  canAct() {
    // играть можно только при живой сетевой партии: после ухода соперника
    // (peer:left) и вне сеанса ввод заблокирован
    if (this.net.status !== ONLINE_STATUS.PLAYING) return false;
    if (!this.match || this.match.over) return false;
    return this.match.currentPlayer === this.net.myIndex;
  }

  /**
   * Ball in hand: после подтверждения позиции сообщаем серверу (cue:place).
   * Сервер проверит canPlaceCue и разошлёт cue:placed.
   */
  confirmCue() {
    const ok = super.confirmCue();
    if (ok && this.net.status === ONLINE_STATUS.PLAYING && this.client.status === 'open') {
      const cue = this.world?.balls[0];
      if (cue) this.client.send({ type: MSG.CUE_PLACE, x: cue.x, y: cue.y });
    }
    return ok;
  }

  /**
   * Последний авторитетный снимок (match + позиции шаров) — для отката
   * при shot:rejected. Обновляется на match:start и каждом state:sync.
   */
  _saveSnapshot() {
    if (!this.world || !this.match) return;
    this._lastSync = {
      match: structuredClone(this.match),
      balls: this.world.balls.map((b) => ({ num: b.num, x: b.x, y: b.y, active: b.active })),
    };
  }

  /**
   * Авторитетное состояние после удара (state:sync). Локальная симуляция
   * — только предсказание: правила и расклад шаров берутся от сервера.
   */
  _applyServerState(msg) {
    if (!this.match || !this.world || !msg.match) return;
    // партия распущена/соединение потеряно — запоздалый sync прерванной
    // комнаты не должен менять состояние клиента, вышедшего из партии
    if (this.net.status !== ONLINE_STATUS.PLAYING) return;
    // dedupe по shotId: дубликаты и устаревшие sync не применяются
    if (msg.shotId != null) {
      if (msg.shotId <= this._appliedShotId) return;
      this._appliedShotId = msg.shotId;
      if (this._inFlightShotId === msg.shotId) this._inFlightShotId = null;
      this._replay = null; // авторитетный снапшот завершает любой реплей
    }
    this.match = msg.match;
    this.strokes = msg.match.shotCount ?? this.strokes;
    // причина фола последнего удара — для HUD (из авторитетного отчёта)
    if (msg.lastResult !== undefined) {
      this.lastFoul = msg.lastResult?.foul ? msg.lastResult.foulReason : null;
    }
    if (msg.balls) {
      for (const b of msg.balls) {
        const local = this.world.balls[b.num];
        if (!local) continue;
        local.x = b.x; local.y = b.y; local.active = b.active;
        // сервер шлёт осевшие шары; скорости — из снапшота (контракт)
        local.vx = b.vx ?? 0; local.vy = b.vy ?? 0;
        local.sinking = null;
      }
      // авторитетный снимок останавливает локальное предсказание
      this.shotInProgress = false;
      this.world.trace = null;
      this.world.sleeping = true;
    }
    this._saveSnapshot();
    if (msg.match.eightSpotted) this._respotEight();
    if (msg.match.over) {
      this.matchResult = { ...msg.match.over };
      this.setState('match-over');
      return;
    }
    if (msg.match.ballInHand != null) this._reviveCueForPlacement();
  }

  /** Экран победы/поражения по вердикту сервера. */
  _applyMatchOver(msg) {
    // прерванная партия (потеря соединения/роспуск комнаты) не показывает
    // запоздалый вердикт: правила и серия — только живой партии
    if (this.net.status !== ONLINE_STATUS.PLAYING) return;
    // счёт серии — из сообщения сервера (начислено ровно один раз)
    if (Array.isArray(msg.series)) this.series = msg.series;
    if (msg.winner === 0 || msg.winner === 1) {
      this.matchResult = { winner: msg.winner, reason: msg.reason };
      if (this.match) {
        this.match.over = this.matchResult;
        this.match.phase = 'over';
      }
      this.setState('match-over');
    }
  }

  // ─────────────────────────────────────────────────────────────────────
  //  Реванш (Rematch): согласие ОБОИХ игроков; партию запускает сервер.
  // ─────────────────────────────────────────────────────────────────────

  /** «СЫГРАТЬ ЕЩЁ»: предложить реванш. Повторные нажатия защищены. */
  requestRematch() {
    if (this.net.status !== ONLINE_STATUS.PLAYING || !this.matchResult) return false;
    if (this._rematchSent) return true; // уже предложили — ждём соперника
    this._rematchSent = true;
    this.client.send({ type: MSG.REMATCH_OFFER });
    return true;
  }

  /** Согласиться на реванш (только на чужое предложение). */
  acceptRematch() {
    if (!this.rematchOffer || this.rematchOffer.fromMe) return false;
    this.client.send({ type: MSG.REMATCH_ACCEPT });
    return true;
  }

  /** Отказаться от реванша. */
  declineRematch() {
    if (!this.rematchOffer || this.rematchOffer.fromMe) return false;
    this.client.send({ type: MSG.REMATCH_DECLINE });
    return true;
  }

  // ─────────────────────────────────────────────────────────────────────
  //  Детерминированный локальный реплей удара (только визуализация и
  //  звуки; правила и расклад — только из авторитетного state:sync).
  // ─────────────────────────────────────────────────────────────────────

  /**
   * Начать реплей удара: apply vx0/vy0 от сервера и продвигать физику
   * фиксированными шагами PHYSICS_DT. Одинаковые начальное состояние +
   * начальные скорости + одинаковая последовательность шагов → у обоих
   * клиентов побитово одинаковый результат. Вне PLAYING — игнор.
   */
  _beginReplay(shotId, vx0, vy0, fallbackAngle = null, fallbackPower = null) {
    if (this.net.status !== ONLINE_STATUS.PLAYING) return;
    if (!Number.isFinite(shotId) || shotId <= this._appliedShotId) return; // дубль
    if (this._replay && !this._replay.done) return; // уже воспроизводится
    const cue = this.world?.balls[0];
    if (!cue || !cue.active || cue.sinking) return;
    // начальные скорости — ТОЛЬКО серверные; fallback (старые серверы/моки,
    // без vx0/vy0): локальный расчёт из angle/power
    if (!Number.isFinite(vx0) || !Number.isFinite(vy0)) {
      if (!Number.isFinite(fallbackAngle) || !Number.isFinite(fallbackPower)) return;
      const p = Math.max(0.02, Math.min(1, fallbackPower));
      vx0 = Math.cos(fallbackAngle) * MAX_SPEED * p;
      vy0 = Math.sin(fallbackAngle) * MAX_SPEED * p;
    }
    this._awaitingShot = false;
    this.cancelCharge();
    this.callPick = null;
    this.manualCall = null;
    cue.vx = vx0; cue.vy = vy0;
    cue.sinking = null; cue.active = true;
    this.world.sleeping = false;
    this.world.trace = null; // локальный реплей не трассируется — судит сервер
    this.strokes = (this.strokes ?? 0) + 1;
    this.shotInProgress = true;
    this._inFlightShotId = shotId;
    this._replay = {
      shotId, elapsed: 0, steps: 0, done: false, age: 0,
      pendingAt: 0, pendingSync: null, pendingOver: null,
    };
    // событие удара кием — звук с обеих сторон (event-поток main.js)
    if (this.world.events.length < 64) {
      this.world.events.push({
        type: 'strike', x: cue.x, y: cue.y,
        strength: Math.min(1, hyp2(vx0, vy0) / MAX_SPEED),
      });
    }
  }

  /**
   * Продвижение реплея: аккумулируем dt кадра и догоняем целевое число
   * фиксированных шагов. Последовательность шагов у обоих клиентов одна
   * и та же — различается только привязка к реальному времени (доли
   * секунды), а траектория и финал совпадают побитово.
   */
  _replayTick(dt) {
    const r = this._replay;
    if (!r) return;
    r.age += dt;
    r.elapsed += Math.min(dt, 0.1); // защита от гигантского dt после лага
    const target = Math.floor(r.elapsed / PHYSICS_DT);
    let budget = REPLAY_BUDGET;
    while (r.steps < target && budget-- > 0 && !isSettled(this.world)) {
      updateWorld(this.world, PHYSICS_DT);
      r.steps++;
    }
    // страховой таймаут: серверный sync давно пришёл, а локальная
    // симуляция не завершилась (зависание/расхождение) — принудительно
    // применяем авторитетный снапшот
    if (r.pendingSync && r.age - r.pendingAt > this._syncTimeoutSec) {
      this._finishReplay();
      return;
    }
    if (isSettled(this.world) || r.steps >= REPLAY_MAX_STEPS) this._finishReplay();
  }

  /**
   * Завершение реплея: применяем буферизованные серверные вердикты
   * (state:sync и match:over этого shotId). Отсутствие sync — не беда:
   * он применится сразу по приходу (см. STATE_SYNC).
   */
  _finishReplay() {
    const r = this._replay;
    if (!r) return;
    this._replay = null;
    this.shotInProgress = false;
    this.world.trace = null;
    const { pendingSync, pendingOver } = r;
    // match:over применяется ВСЕГДА, даже если state:sync уже поставил
    // match-over (msg.match.over): только match:over несёт series — пропуск
    // оставлял в модалке устаревший счёт (0:0) до начала следующей партии.
    // Повторный setState('match-over') переотрисовывает модалку с свежим
    // счётом (звук защищён в ui.showMatchOver).
    if (pendingOver) this._applyMatchOver(pendingOver);
    if (pendingSync) this._applyServerState(pendingSync); // сбросит _inFlightShotId
  }

  /**
   * Кадр онлайн-партии: во время реплея физику продвигает ТОЛЬКО
   * реплей-контроллер (никакой двойной симуляции) — независимо от
   * сетевого статуса: потеря соединения или уход соперника ПОСЛЕ
   * реплея не переключает физику на базовый update, иначе по остановке
   * шаров локально применились бы правила сетевой партии.
   */
  update(dt, input) {
    if (this._replay && !this._replay.done) {
      this._replayTick(dt);
      return;
    }
    super.update(dt, input);
  }

  /**
   * Сервер отклонил удар (shot:rejected): прекращаем локальную симуляцию
   * и восстанавливаем последнее авторитетное состояние (снимок).
   * shotId привязывает отказ к конкретному удару (без shotId — старый
   * сервер/мок: откат безусловно).
   */
  _rollbackShot(_reason, shotId = null) {
    if (shotId != null && this._inFlightShotId != null
        && shotId !== this._inFlightShotId) return; // чужой/устаревший отказ
    if (!this._lastSync || !this.world) return;
    this._replay = null;
    this._awaitingShot = false;
    this._inFlightShotId = null;
    this.cancelCharge();
    this.shotInProgress = false;
    this.manualCall = null;
    this.callPick = null;
    this.world.trace = null;
    this.lastFoul = null;
    this.match = structuredClone(this._lastSync.match);
    this.strokes = this.match.shotCount ?? this.strokes;
    for (const b of this._lastSync.balls) {
      const local = this.world.balls[b.num];
      if (!local) continue;
      local.x = b.x; local.y = b.y; local.active = b.active;
      local.vx = 0; local.vy = 0; local.sinking = null;
    }
    this.world.sleeping = true;
    if (this.match.ballInHand != null && !this.match.pending && !this.match.over) {
      this._reviveCueForPlacement();
    }
  }

  /**
   * В сетевом матче правила применяет ТОЛЬКО сервер: локальное завершение
   * удара не вызывает applyShot — состояние придёт в state:sync.
   * Пока у сетевой партии существует состояние матча (this.match), локальное
   * применение запрещено и ПОСЛЕ потери соединения (OFFLINE): иначе
   * реплей, оборванный уходом соперника, завершался бы локальным вердиктом
   * правил и расходился с сервером. Базовая логика — только до первого
   * match:start (матча ещё нет).
   */
  finishShot() {
    if (this.net.status === ONLINE_STATUS.PLAYING || this.match) {
      this.shotInProgress = false;
      this.world.trace = null;
      this.manualCall = null;
      this.callPick = null;
      return;
    }
    super.finishShot();
  }

  /**
   * Удар локального игрока: НАМЕРЕНИЕ уходит серверу; локально физика
   * НЕ запускается — сервер ответит shot:accepted {shotId, vx0, vy0},
   * и оба клиента начнут детерминированный реплей от одинаковых
   * начальных скоростей (shot:rejected откатит состояние).
   */
  shoot(power) {
    if (this.net.status !== ONLINE_STATUS.PLAYING) return super.shoot(power);
    if (this.client.status !== 'open') return false;
    if (!this.isAiming || !this.world) return false;
    if (typeof power !== 'number' || !Number.isFinite(power)
        || power <= 0.02 || power > 1) return false;
    this.callPick = null;
    this.client.send({
      type: MSG.SHOT,
      angle: this.aim.angle,
      power,
      call: this.manualCall,
    });
    this.clearManualCall();
    this.aim.power = 0;
    this._awaitingShot = true;
    return true;
  }

  /** Перезапуск партии (KeyR): в сетевом матче запрещён — расстановка
   *  общая, пересоздать её может только сервер (match:restart). */
  restartLevel() {
    if (this.net.status === ONLINE_STATUS.PLAYING) return;
    super.restartLevel();
  }

  /** Ответ на pending-ситуацию: решение уходит серверу. */
  resolveDecision(action) {
    // в сетевой партии правила применяет ТОЛЬКО сервер: локально решение
    // не применяем (иначе расхождения с авторитетным состоянием) —
    // сервер ответит state:sync или match:restart
    if (this.net.status === ONLINE_STATUS.PLAYING) {
      if (this.client.status !== 'open') return false;
      this.client.send({ type: MSG.DECISION, action });
      return true;
    }
    return super.resolveDecision(action);
  }

  /** Имена игроков для HUD. */
  playerName(idx) {
    if (idx === this.net.myIndex) return 'Вы';
    return this.net.peerName ?? 'Соперник';
  }
}
