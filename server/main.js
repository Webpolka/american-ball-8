/**
 * server/main.js — точка входа авторитетного сервера American 8-Ball v2.
 *
 * HTTP + WebSocket (без внешних зависимостей, см. server/ws.js).
 * Запуск:
 *   node server/main.js              # порт 8081
 *   PORT=9000 node server/main.js    # свой порт
 *
 * Клиенты подключаются на ws://<host>:<port>/ws
 * В браузере: index.html?server=ws://localhost:8081/ws
 *
 * Сервер — единственный источник истины: расстановка и правила создаются
 * только здесь (js/eightball/rules.js, table.js, js/physics.js — те же
 * модули, что у клиента). Этап 1: комнаты и старт матча.
 */

import http from 'node:http';
import { attachWebSocket } from './ws.js';
import { RoomManager } from './rooms.js';

const DEFAULT_PORT = 8081;

/**
 * Запустить сервер. Резолвится, когда порт открыт (удобно для тестов:
 * port 0 → фактический порт в результате).
 */
export function startServer({ port = DEFAULT_PORT, host = '127.0.0.1', manager: managerArg = null } = {}) {
  const manager = managerArg ?? new RoomManager();
  const httpServer = http.createServer((req, res) => {
    // health-check
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name: 'american-8-ball-server', ...manager.stats() }));
  });
  attachWebSocket(httpServer, { path: '/ws', onConnection: (conn) => manager.addPlayer(conn) });
  return new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      resolve({ httpServer, manager, port: httpServer.address().port });
    });
  });
}

// прямой запуск: node server/main.js
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  const { port: actual } = await startServer({ port });
  console.log(`[American 8-Ball server] слушает ws://127.0.0.1:${actual}/ws`);
}
