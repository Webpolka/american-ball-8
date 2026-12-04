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
import { t } from '../i18n.js';
import { Storage } from '../storage.js';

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

/** Кратчайшая разница углов в (-π, π]. */
const _angleDiff = (a, b) => {
  let d = (a - b) % (2 * Math.PI);
  if (d > Math.PI) d -= 2 * Math.PI;
  if (d <= -Math.PI) d += 2 * Math.PI;
  return d;
};
/** Нормализация угла в (-π, π]. */
const _normalizeAngle = (a) => {
  let r = a % (2 * Math.PI);
  if (r > Math.PI) r -= 2 * Math.PI;
  if (r <= -Math.PI) r += 2 * Math.PI;
  return r;
};

const COARSE_POINTER = (typeof window !== 'undefined' && window.matchMedia)
  ? window.matchMedia('(pointer: coarse)').matches : false;

export class OnlineGame extends EightBallGame {
  constructor({ client = null, url = DEFAULT_SERVER_URL, playerName = null } = {}) {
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
      roster: null,        // [{ id, name, index }] — реальные имена из room:joined/match:start
    };
    // ── состояние реплея удара (детерминированная локальная визуализация) ──
    this._replay = null;          // { shotId, elapsed, steps, done, age, pendingAt, pendingSync, pendingOver }
    this._awaitingShot = false;   // намерение отправлено, ждём shot:accepted
    this._inFlightShotId = null;  // shotId, чей state:sync ещё не применён
    this._appliedShotId = 0;      // последний ПРИМЕНЁННЫЙ shotId (защита от дублей)
    this._syncTimeoutSec = 8;     // страховой таймаут отложенного state:sync
    // ── синхронизация прицеливания соперника (aim) ──
    this.peerAim = null;          // { angle, power, age, rAngle, rPower } или null
    this._aimNet = {              // исходящий throttle (см. _syncAimOut)
      lastSent: 0, lastAngle: null, lastPower: 0, active: false,
    };
    // ── рука соперника при выставлении битка (cue:move) ──
    this.peerCue = null;          // { x, y, age, rx, ry, shown } или null
    this._cueNet = {              // исходящий throttle (см. _syncCueOut)
      lastSent: 0, last: false, x: 0, y: 0,
    };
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

  /**
   * Имя для HELLO: явное (задано тестами/режимом) → сохранённое в
   * localStorage (экран настроек / одноразовое окно первого запуска) →
   * локализованное «Игрок»/«Player» НА МОМЕНТ отправки — переключение
   * языка без перезагрузки меняет и имя, которое увидит соперник в лобби.
   */
  _helloName() {
    return this.net.playerName
      ?? Storage.getPlayerName?.()
      ?? t('practice.playerName');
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
        this.net.roster = null;
    this.onNotice?.(t('connection.connLost'));
    // временные состояния текущего удара: без сброса isAiming остаётся
    // заблокированным (_awaitingShot) и реплей зависает
    this._replay = null;
    this._awaitingShot = false;
    this._inFlightShotId = null;
    this.cancelCharge();
    this._clearPeerAim(); // соединение потеряно — чужой луч недействителен
    this._clearPeerCue();  // и рука соперника тоже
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
        this.net.roster = msg.players ?? null;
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
        this.net.roster = players.length ? players : this.net.roster;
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
          this.onNotice?.(t('connection.rematchDeclined'));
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
      case MSG.AIM: {
        // прицеливание соперника (сервер релеит только от игрока на ходу
        // и только в живой партии). Некорректный кадр — тихий игнор.
        if (this.net.status !== ONLINE_STATUS.PLAYING) break;
        if (msg.active === false) { this._clearPeerAim(); this._clearPeerCue(); break; }
        const angle = msg.angle;
        if (typeof angle !== 'number' || !Number.isFinite(angle)) break;
        let power = msg.power;
        if (typeof power !== 'number' || !Number.isFinite(power)) power = 0;
        power = Math.max(0, Math.min(1, power));
        // текущие интерполированные значения сохраняем — без рывка кадра;
        // shown — монотонное «время жизни» луча (не сбрасывается пакетами,
        // чтобы прозрачность не мерцала на каждом входящем обновлении)
        const prev = this.peerAim;
        this.peerAim = {
          angle, power, age: 0,
          rAngle: prev ? prev.rAngle : angle,
          rPower: prev ? prev.rPower : 0,
          shown: prev ? prev.shown : 0,
        };
        break;
      }
      case MSG.CUE_PLACED:
        if (this.world && Number.isFinite(msg.x) && Number.isFinite(msg.y)) {
          this.world.balls[0].x = msg.x;
          this.world.balls[0].y = msg.y;
        }
        this._clearPeerCue(); // позиция подтверждена — рука соперника исчезает
        break;
      case MSG.CUE_MOVE: {
        // рука соперника при выставлении битка (сервер релеит только от
        // игрока на ходу с активным ball in hand). Некорректный кадр — тихий игнор.
        if (this.net.status !== ONLINE_STATUS.PLAYING) break;
        const cx = msg.x, cy = msg.y;
        if (typeof cx !== 'number' || typeof cy !== 'number'
            || !Number.isFinite(cx) || !Number.isFinite(cy)) break;
        const prev = this.peerCue;
        this.peerCue = {
          x: cx, y: cy, age: 0,
          rx: prev ? prev.rx : cx,   // отрисованная (интерполированная) позиция
          ry: prev ? prev.ry : cy,
          shown: prev ? prev.shown : 0, // монотонное «время жизни» — без мерцания
        };
        break;
      }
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
      case MSG.PAUSE: {
        // Единое состояние паузы от сервера: применяем у себя как есть.
        // Время хода — из payload (на паузе заморожено, на возобновлении
        // сдвинуто на длительность паузы сервером).
        if (this.net.status !== ONLINE_STATUS.PLAYING) break;
        const paused = msg.paused === true;
        if (msg.turn && Number.isFinite(msg.turn.remainingMs)) {
          this.turnTime = {
            remainingMs: Math.max(0, msg.turn.remainingMs),
            armed: !paused,
          };
        }
        if (paused && this.state !== 'pause') this.setState('pause');
        else if (!paused && this.state === 'pause') this.setState('play');
        break;
      }
      case MSG.PEER_LEFT: {
        // соперник ушёл (явный LEAVE или разрыв): заморозка ввода и
        // НЕМЕДЛЕННОЕ уведомление — тост живёт свой срок и не гасится
        // переходами экранов (ui.js хранит _toastUntil)
        this._setStatus(ONLINE_STATUS.OFFLINE); // canAct() = false сразу
        this._clearPeerAim(); // соперник ушёл — его прицеливание невалидно
        this._clearPeerCue();  // и его рука тоже
        const who = this.net.peerName ?? t('computer.remoteName');
        this.net.peerName = null;
        this.net.roster = null;
        this.onNotice?.(t('connection.peerLeft', { name: who.toUpperCase() }));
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
          message: t('connection.roomBusy'),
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
      this.client.send({ type: MSG.HELLO, name: this._helloName() });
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
        message: t('connection.offlineNotImplemented'),
      });
      return false;
    }
    if (this._lobbyBusy) return false; // двойное нажатие — один запрос
    this._lobbyBusy = true;
    try {
      this._setStatus(ONLINE_STATUS.CONNECTING);
      await this.client.connect();
      this.client.send({ type: MSG.HELLO, name: this._helloName() });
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
        message: t('connection.offlineNotImplemented'),
      });
      return false;
    }
    if (this._lobbyBusy) return false; // двойное нажатие — один запрос
    this._lobbyBusy = true;
    try {
      this._setStatus(ONLINE_STATUS.CONNECTING);
      await this.client.connect();
      this.client.send({ type: MSG.HELLO, name: this._helloName() });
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
        this.net.roster = null;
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
        this.net.roster = null;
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
    this._clearPeerAim(); // новая партия — чужой луч из прошлой не показываем
    this._clearPeerCue();  // и рука из прошлой партии тоже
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
    this._clearPeerAim(); // ход, скорее всего, сменился — устаревший луч недопустим
    this._clearPeerCue();  // рука тоже привязана к ходу выставляющего
    this.match = msg.match;
    this.strokes = msg.match.shotCount ?? this.strokes;
    // причина фола последнего удара — для HUD (из авторитетного отчёта)
    if (msg.lastResult !== undefined) {
      this.lastFoul = msg.lastResult?.foul ? msg.lastResult.foulReason : null;
    }
    // таймер хода: сервер — авторитет времени; клиенты только отображают
    // оставшееся время и дорасчитывают его локально до следующего sync
    if (msg.turn && Number.isFinite(msg.turn.remainingMs)) {
      this.turnTime = { remainingMs: msg.turn.remainingMs, armed: true };
    }
    // истечение лимита обработал сервер (ровно один переход хода) — тост
    if (msg.lastResult?.turnTimeout) {
      this.onNotice?.(t('rules.noticeTurnTimeout'));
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
      this._clearPeerAim(); // партия завершена — прицеливание не показываем
      this._clearPeerCue();  // и рука тоже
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
    this._clearPeerAim(); // удар начался — чужой/старый луч больше не показываем
    this._clearPeerCue();  // и рука тоже (биток уже подтверждён до удара)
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
      this._syncAimOut(dt, input); // удар мог прервать прицеливание — погасить луч
      return;
    }
    super.update(dt, input);
    this._syncAimOut(dt, input);   // отправка моего прицеливания (throttle)
    this._syncCueOut();            // отправка позиции битка при выставлении (throttle)
    this._peerAimTick(dt);         // интерполяция и устаревание чужого прицела
    this._peerCueTick(dt);         // интерполяция и устаревание чужой руки
  }

  // ─────────────────────────────────────────────────────────────────────
  //  Синхронизация прицеливания (aim): монохромный луч соперника.
  //  Передаются только угол и сила (расклад битка уже одинакова благодаря
  //  state:sync / cue:placed). Клиент шлёт не чаще 20 Гц и только при
  //  изменениях; принимающая сторона интерполирует угол/силу — движение
  //  плавное без рывков между пакетами.
  // ─────────────────────────────────────────────────────────────────────

  static AIM_SEND_INTERVAL_MS = 50;  // ≥20 Гц — не чаще
  static AIM_IDLE_INTERVAL_MS = 150; // keep-alive при неизменном прицеле
  static AIM_TTL_SEC = 1.5;          // чужой луч гаснет без обновлений

  static CUE_SEND_INTERVAL_MS = 50;      // перетаскивание битка: ≥20 Гц — не чаще
  static CUE_KEEPALIVE_MS = 600;         // keepalive при неподвижной мыши (~1.7 Гц)
  static CUE_TTL_SEC = 3.0;              // чужая рука гаснет без обновлений (с запасом на сеть)

  /** Активно ли прицеливание локального игрока прямо сейчас (луч виден). */
  _aimActiveNow(input) {
    if (this.net.status !== ONLINE_STATUS.PLAYING) return false;
    if (!this.isAiming || !this.world) return false;
    // тот же критерий видимости луча, что у рендера: наведение мыши,
    // джойстик поворота или заряд силы
    const ls = input?.stick?.left;
    const touchAiming = (ls && ls.id !== null) || !!input?.charging;
    return !!(input?.mouse.inside || touchAiming || (COARSE_POINTER && this.isAiming));
  }

  /** Исходящий throttle: шлём aim при изменениях, но не чаще 20 Гц. */
  _syncAimOut(dt, input) {
    void dt;
    const a = this._aimNet;
    if (this.net.status !== ONLINE_STATUS.PLAYING || this.client.status !== 'open') {
      a.active = false;
      return;
    }
    const active = this._aimActiveNow(input);
    if (!active) {
      // управление отпущено / выполнен удар / ход ушёл — одно погашение
      if (a.active) {
        a.active = false;
        a.lastAngle = null;
        this.client.send({ type: MSG.AIM, active: false });
      }
      return;
    }
    const angle = this.aim.angle;
    const power = this.charging ? Math.max(0, Math.min(1, this.aim.power)) : 0;
    const now = performance.now();
    const minGap = a.active ? OnlineGame.AIM_SEND_INTERVAL_MS : 0;
    if (now - a.lastSent < minGap) return;
    const turned = a.lastAngle == null
      || Math.abs(_angleDiff(angle, a.lastAngle)) > 0.01;   // ≈0.6°
    const powered = Math.abs(power - a.lastPower) > 0.005;
    const keepAlive = now - a.lastSent > OnlineGame.AIM_IDLE_INTERVAL_MS;
    if (!turned && !powered && !keepAlive) return;
    a.lastSent = now;
    a.lastAngle = angle;
    a.lastPower = power;
    a.active = true;
    this.client.send({ type: MSG.AIM, angle, power, active: true });
  }

  /** Приёмный тик: интерполяция угла/силы и устаревание без обновлений. */
  _peerAimTick(dt) {
    const pa = this.peerAim;
    if (!pa) return;
    pa.age += dt;
    pa.shown = (pa.shown ?? 0) + dt; // монотонно: для плавного появления луча
    // чужой ход закончился / удар начался — лучу на моём столе не место
    const myTurn = this.match?.currentPlayer === this.net.myIndex;
    if (pa.age > OnlineGame.AIM_TTL_SEC || myTurn || this.shotInProgress) {
      this.peerAim = null;
      return;
    }
    // плавная интерполяция (короткая дуга угла), без рывков между пакетами
    const k = 1 - Math.exp(-dt * 18);
    pa.rAngle = _normalizeAngle(pa.rAngle + _angleDiff(pa.angle, pa.rAngle) * k);
    pa.rPower += (pa.power - pa.rPower) * k;
  }

  /** Сброс отображения прицеливания соперника (ход/удар/уход/переподключение). */
  _clearPeerAim() {
    this.peerAim = null;
  }

  // ─────────────────────────────────────────────────────────────────────
  //  Синхронизация выставления битка (cue:move): серая рука соперника.
  //  Пока локальный игрок перетаскивает биток (ball in hand), шлём его
  //  позицию (throttle 20 Гц, только при изменении). Соперник рисует ту
  //  же руку (SVG-курсор, серая полупрозрачная) и биток на её месте.
  //  Очистку делает CUE_PLACED (подтверждение), смена хода, state:sync,
  //  удар/реплей, конец партии, уход соперника или TTL 3 с — зависших
  //  указателей не остаётся.
  // ─────────────────────────────────────────────────────────────────────

  /**
   * Исходящий throttle позиции битка при выставлении. При движении — кадры
   * изменений (≤20 Гц); при неподвижной мыши — keepalive раз в ~600 мс
   * (иначе TTL на принимающей стороне погасил бы неподвижную руку).
   * Отдельный «стоп»-кадр не нужен: placing завершается подтверждением
   * (уходит CUE_PLACED и у обоих чистится) либо сменой хода/партии
   * (общие очистки + TTL).
   */
  _syncCueOut() {
    const c = this._cueNet;
    const active = this.net.status === ONLINE_STATUS.PLAYING
      && this.client.status === 'open'
      && this.placing && this.world;
    if (!active) { c.last = false; return; }
    const cue = this.world.balls[0];
    const now = performance.now();
    if (now - c.lastSent < OnlineGame.CUE_SEND_INTERVAL_MS) return;
    const moved = !c.last || c.x !== cue.x || c.y !== cue.y;
    // без движения шлём только редкий keepalive — не каждый кадр
    if (!moved && now - c.lastSent < OnlineGame.CUE_KEEPALIVE_MS) return;
    c.lastSent = now;
    c.last = true;
    c.x = cue.x;
    c.y = cue.y;
    this.client.send({ type: MSG.CUE_MOVE, x: cue.x, y: cue.y });
  }

  /** Приёмный тик: интерполяция позиции руки и устаревание без обновлений. */
  _peerCueTick(dt) {
    const pc = this.peerCue;
    if (!pc) return;
    pc.age += dt;
    pc.shown = (pc.shown ?? 0) + dt;
    // ход вернулся ко мне / удар начался — руке на моём столе не место
    const myTurn = this.match?.currentPlayer === this.net.myIndex;
    if (pc.age > OnlineGame.CUE_TTL_SEC || myTurn || this.shotInProgress) {
      this.peerCue = null;
      return;
    }
    // плавная интерполяция позиции (как у peerAim), без рывков между пакетами
    const k = 1 - Math.exp(-dt * 18);
    pc.rx += (pc.x - pc.rx) * k;
    pc.ry += (pc.y - pc.ry) * k;
  }

  /** Сброс отображения руки соперника (подтверждение/ход/удар/уход/TTL). */
  _clearPeerCue() {
    this.peerCue = null;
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
    this._clearPeerAim(); // откат к снимку — чужой луч мог устареть
    this._clearPeerCue();  // и рука могла устареть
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

  /**
   * Пауза в сетевом матче: намерение уходит серверу, ЕДИНОЕ состояние
   * приходит в pause-рассылке (ставит/снимает паузу у ОБОИХ). Локально
   * состояние не меняем — сервер источник истины; повторные нажатия
   * идемпотентны на сервере. Вне сетевой партии — обычная локальная пауза.
   */
  pause() {
    if (this.net.status !== ONLINE_STATUS.PLAYING) return super.pause();
    if (this.client.status !== 'open' || this.match?.over) return;
    this.client.send({
      type: MSG.PAUSE,
      action: this.state === 'pause' ? 'resume' : 'pause',
    });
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

  /**
   * Имена игроков для HUD: реальные имена ОБОИХ участников из авторитетного
   * roster сервера (одинаковые разрешены). Фолбэк: своё — из хранилища,
   * чужое — peerName, затем «Игрок»/«Player». Никаких «Вы»/«Ты», когда
   * реальные имена доступны.
   */
  playerName(idx) {
    const fromRoster = this.net.roster?.find((p) => p.index === idx)?.name;
    if (fromRoster) return fromRoster;
    if (idx === this.net.myIndex) {
      return this.net.playerName
        ?? Storage.getPlayerName?.()
        ?? t('practice.playerName');
    }
    return this.net.peerName ?? t('practice.playerName');
  }
}
