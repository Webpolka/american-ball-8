/**
 * server/ws.js — минимальный WebSocket-сервер (RFC 6455) без внешних
 * зависимостей. Подключается к node:http-серверу по пути /ws и даёт
 * простую обёртку соединения:
 *
 *   const ws = attachWebSocket(httpServer, {
 *     path: '/ws',
 *     onConnection(conn) { conn.on('message', (text) => ...); },
 *   });
 *
 * conn: { send(text), close(code), on(event, fn), id }
 * events: 'message' (string), 'close', 'error'
 *
 * Реализовано: рукопожатие, текстовые кадры, фрагментация, ping/pong,
 * закрытие. Максимальный размер сообщения — 1 МБ.
 */

import crypto from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 1024 * 1024; // 1 МБ — сообщения протокола на порядки меньше

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

/** Обёртка одного соединения. */
class WsConnection {
  constructor(socket) {
    this.socket = socket;
    this.id = crypto.randomUUID();
    this._handlers = { message: [], close: [], error: [] };
    this._buf = Buffer.alloc(0);
    this._fragments = null; // сборка фрагментированных сообщений
    this._closed = false;
    this._lastSeen = Date.now(); // heartbeat: последний входящий кадр (pong/сообщение)

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._onClose());
    socket.on('error', (e) => {
      for (const fn of this._handlers.error) fn(e);
      this._onClose();
    });
  }

  on(event, fn) {
    (this._handlers[event] ??= []).push(fn);
  }

  /** Время последнего признака жизни (любой входящий кадр: pong, сообщение). */
  lastSeen() {
    return this._lastSeen;
  }

  /** Отправить текстовый кадр. */
  send(text) {
    if (this._closed) return false;
    try {
      this.socket.write(this._encodeFrame(0x1, Buffer.from(text, 'utf8')));
      return true;
    } catch {
      return false;
    }
  }

  /** Отправить ping (keepalive). */
  ping() {
    if (!this._closed) {
      try { this.socket.write(this._encodeFrame(0x9, Buffer.alloc(0))); } catch { /* мертво */ }
    }
  }

  /** Закрыть соединение с handshake. */
  close(code = 1000) {
    if (this._closed) return;
    try {
      const body = Buffer.alloc(2);
      body.writeUInt16BE(code, 0);
      this.socket.write(this._encodeFrame(0x8, body));
    } catch { /* уже мертво */ }
    this._onClose();
    try { this.socket.end(); } catch { /* уже мертво */ }
  }

  _emit(event, arg) {
    for (const fn of this._handlers[event] ?? []) fn(arg);
  }

  _onClose() {
    if (this._closed) return;
    this._closed = true;
    this._emit('close');
  }

  /** Инкрементальный разбор кадров из потока байтов. */
  _onData(chunk) {
    this._lastSeen = Date.now(); // любой входящий кадр — признак жизни
    this._buf = Buffer.concat([this._buf, chunk]);
    while (true) {
      const parsed = this._parseFrame(this._buf);
      if (!parsed) break;
      this._buf = parsed.rest;
      this._handleFrame(parsed.frame);
      if (this._closed) break;
    }
  }

  _parseFrame(buf) {
    if (buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < offset + 2) return null;
      len = buf.readUInt16BE(offset);
      offset += 2;
    } else if (len === 127) {
      if (buf.length < offset + 8) return null;
      const big = buf.readBigUInt64BE(offset);
      if (big > BigInt(MAX_PAYLOAD)) return null;
      len = Number(big);
      offset += 8;
    }
    if (len > MAX_PAYLOAD) {
      this.close(1009); // message too big
      return null;
    }
    let mask = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      mask = buf.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + len) return null;
    const payload = Buffer.from(buf.subarray(offset, offset + len));
    if (mask) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    return { frame: { fin, opcode, payload }, rest: buf.subarray(offset + len) };
  }

  _handleFrame({ fin, opcode, payload }) {
    switch (opcode) {
      case 0x0: { // continuation
        if (!this._fragments) { this.close(1002); return; }
        this._fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragments);
          this._fragments = null;
          this._emit('message', full.toString('utf8'));
        }
        break;
      }
      case 0x1: // text
      case 0x2: { // binary — протокол текстовый, но принимаем как текст
        if (!fin) { this._fragments = [payload]; break; }
        this._emit('message', payload.toString('utf8'));
        break;
      }
      case 0x8: // close
        this.close();
        break;
      case 0x9: // ping → pong
        if (!this._closed) {
          try { this.socket.write(this._encodeFrame(0xA, payload)); } catch { /* мертво */ }
        }
        break;
      case 0xA: // pong
        break;
      default:
        this.close(1002);
    }
  }

  /** Кодировка исходящего кадра (сервер не маскирует). */
  _encodeFrame(opcode, payload) {
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    return Buffer.concat([header, payload]);
  }
}

/**
 * Подключить WebSocket-приём к http-серверу.
 * Возвращает функцию отсоединения.
 */
export function attachWebSocket(httpServer, { path = '/ws', onConnection }) {
  const listener = (req, socket) => {
    const url = (req.url ?? '').split('?')[0];
    const key = req.headers['sec-websocket-key'];
    const upgrade = (req.headers.upgrade ?? '').toLowerCase();
    if (url !== path || upgrade !== 'websocket' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = acceptKey(key);
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n');
    socket.write(headers);
    socket.setNoDelay(true);
    onConnection(new WsConnection(socket));
  };
  httpServer.on('upgrade', listener);
  return () => httpServer.off('upgrade', listener);
}
