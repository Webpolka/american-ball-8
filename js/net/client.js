/**
 * net/client.js — транспорт онлайн-режима: WebSocket-клиент.
 *
 * Единая точка подключения к авторитетному серверу. Транспорт
 * инъектируется (wsFactory) — тесты подставляют заглушку, продакшен
 * использует глобальный WebSocket. Пока сервер не развёрнут, клиент
 * честно сообщает о недоступности (status 'error', код UNAVAILABLE) —
 * имитация онлайн-игры локальным игроком исключена по дизайну.
 *
 * Использование:
 *   const c = new NetClient({ url: 'wss://...' });
 *   c.onMessage((msg) => { ... });   // разобранные сообщения протокола
 *   c.onStatus((st) => { ... });     // 'idle'|'connecting'|'open'|'closed'|'error'
 *   await c.connect();
 *   c.send({ type: MSG.ROOM_CREATE });
 */

import { MSG, ERR, parseFrame, encodeFrame, isValidMessage } from './protocol.js';
import { t } from '../i18n.js';

/** URL сервера по умолчанию: сервер ещё не развёрнут. */
export const DEFAULT_SERVER_URL = null;

/** Доступен ли WebSocket в среде (в Node-тестах может отсутствовать). */
export function isWebSocketAvailable() {
  return typeof WebSocket === 'function';
}

export class NetClient {
  /**
   * @param {object} opts
   * @param {string|null} opts.url        — ws(s):// URL сервера
   * @param {function} [opts.wsFactory]   — (url) => ws-подобный объект (тесты)
   * @param {number} [opts.connectTimeoutMs] — таймаут подключения (10000)
   */
  constructor({ url = DEFAULT_SERVER_URL, wsFactory = null, connectTimeoutMs = 10000 } = {}) {
    this.url = url;
    this.wsFactory = wsFactory;
    this.connectTimeoutMs = connectTimeoutMs;
    this.ws = null;
    this.status = 'idle'; // idle | connecting | open | closed | error
    this.error = null;    // { code, message }
    this._msgHandlers = [];
    this._statusHandlers = [];
    this._queue = [];     // кадры, отправленные до открытия соединения
    this._connecting = null; // promise текущего подключения (защита от дублей)
  }

  onMessage(fn) { this._msgHandlers.push(fn); }
  onStatus(fn) { this._statusHandlers.push(fn); }

  _setStatus(status, error = null) {
    this.status = status;
    this.error = error;
    for (const fn of this._statusHandlers) fn(status, error);
  }

  /** Сервер не настроен / WebSocket недоступен — подключение невозможно. */
  get unavailable() {
    return !this.url || (!this.wsFactory && !isWebSocketAvailable());
  }

  /** Подключиться. Rejects: { code, message } при невозможности. */
  connect() {
    if (this.unavailable) {
      const err = {
        code: ERR.UNAVAILABLE,
        message: t('connection.clientNotConfigured'),
      };
      this._setStatus('error', err);
      return Promise.reject(err);
    }
    // повторный connect при живом соединении не создаёт второе: иначе
    // старый сокет остаётся открытым, и сервер видит «зомби»-игрока
    if (this.status === 'open') return Promise.resolve();
    if (this.status === 'connecting' && this._connecting) return this._connecting;
    const promise = new Promise((resolve, reject) => {
      this._setStatus('connecting');
      const CONNECT_TIMEOUT_MS = this.connectTimeoutMs;
      let ws;
      let settled = false;
      let timer = null;
      const settle = (fn, err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (this._connecting === promise) this._connecting = null;
        fn(err);
      };
      try {
        ws = this.wsFactory
          ? this.wsFactory(this.url)
          : new WebSocket(this.url);
      } catch (e) {
        const err = { code: ERR.UNAVAILABLE, message: String(e?.message ?? e) };
        this._setStatus('error', err);
        reject(err);
        return;
      }
      this.ws = ws;
      // все обработчики вешаем с проверкой «сокет ещё текущий»: события
      // старого сокета (закрытого ради переподключения) не должны менять
      // статус клиента и доставлять кадры
      ws.addEventListener?.('open', () => {
        if (this.ws !== ws) return;
        this._setStatus('open');
        // дослав очередь, накопленную до открытия
        for (const m of this._queue) this._rawSend(m);
        this._queue.length = 0;
        settle(resolve);
      });
      ws.addEventListener?.('message', (ev) => {
        if (this.ws !== ws) return;
        const msg = parseFrame(typeof ev.data === 'string' ? ev.data : '');
        if (msg) for (const fn of this._msgHandlers) fn(msg);
      });
      const fail = (err) => {
        this._setStatus('error', err);
        this._queue.length = 0;      // очередь мертва вместе с соединением
        settle(reject, err);
      };
      ws.addEventListener?.('close', () => {
        if (this.ws !== ws) return;
        if (this.status !== 'error') this._setStatus('closed');
        // соединение закрылось до открытия — подключение не состоялось
        if (!settled) {
          this._queue.length = 0;
          settle(reject, { code: ERR.UNAVAILABLE, message: t('connection.closedBeforeOpen') });
        }
      });
      ws.addEventListener?.('error', () => {
        if (this.ws !== ws) return;
        if (this.status !== 'open') {
          fail({ code: ERR.UNAVAILABLE, message: t('connection.serverUnavailable') });
        }
      });
      // таймаут: зависшее соединение не должно оставлять вечный 'connecting'
      timer = setTimeout(() => {
        if (!settled) {
          try { ws.close?.(); } catch { /* уже закрыт */ }
          fail({ code: ERR.UNAVAILABLE, message: t('connection.connectTimeout') });
        }
      }, CONNECT_TIMEOUT_MS);
      // заглушки без addEventListener (тесты) имитируют вручную
      if (!ws.addEventListener) {
        this._setStatus('open');
        settle(resolve);
      }
    });
    this._connecting = promise;
    return promise;
  }

  _rawSend(msg) {
    try {
      const text = encodeFrame(msg);
      if (this.ws?.send) this.ws.send(text);
    } catch {
      // упавшая отправка не должна ронять игру: соединение мертво,
      // обработчик close/status сообщит об этом
    }
  }

  /** Отправить сообщение протокола (кадр ставится в очередь до открытия). */
  send(msg) {
    if (!isValidMessage(msg)) return false;
    if (this.status === 'open') { this._rawSend(msg); return true; }
    if (this.status === 'connecting' || this.status === 'idle') {
      this._queue.push(msg);
      return true;
    }
    return false;
  }

  close() {
    this.ws?.close?.();
    this.ws = null;
    this._connecting = null;
    this._queue.length = 0; // закрытое соединение очередь не досылает
    if (this.status === 'open' || this.status === 'connecting') this._setStatus('closed');
  }
}
