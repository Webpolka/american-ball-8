# Руководство по развёртыванию — American 8-Ball (Lunar Ball HD v2)

Это **инструкция на будущее**: в документе ничего не размещено и не
настроено. Всё, что относится к фактически реализованному в проекте,
помечено «в проекте»; остальное — примеры для типичного VPS с Ubuntu
и Nginx. Если у вас ещё нет домена или хостинга, нужные шаги отмечены.

## Итоговая архитектура (пример)

```
Игрок 1 (браузер) ─┐                        ┌─ статика: index.html, js/, css/, assets/
                   ├─ HTTPS/WSS ─ Nginx ─┬───┤   (отдаёт Nginx из каталога проекта)
Игрок 2 (браузер) ─┘   :443 (TLS)         │   └─ proxy /ws → 127.0.0.1:8081
                                          │
                                          └─ Node.js: node server/main.js
                                             (systemd-сервис, порт 8081, loopback)
```

- Игровой клиент — набор статических файлов, его отдаёт любой
  веб-сервер или статический хостинг.
- WebSocket-сервер — один процесс Node.js, состояние (комнаты, партии,
  счёт серии) полностью **в памяти**; базы данных нет.
- Для страницы по HTTPS WebSocket обязан работать через **WSS** —
  отсюда TLS и обратный прокси.

## 1. Что нужно (если ничего ещё нет)

- VPS или любой сервер с Linux: 1 vCPU / 1 ГБ RAM достаточно
  (сервер лёгкий, внешних зависимостей нет).
- Домен (например, `pool.example.com`) + доступ к управлению DNS.
- Node.js 18+ на сервере (проверено на 24).

## 2. Размещение статического клиента

Вариант A — тот же VPS (используется в примерах ниже): каталог
проекта копируется на сервер, Nginx отдаёт файлы.

Вариант B — любой статический хостинг/CDN (GitHub Pages, Netlify и т.п.):
подходит, так как клиент — чистая статика. Единственное требование —
игроки должны открывать игру с параметром `?server=wss://…` (см. раздел 7).

Важно: клиент состоит из ES-модулей — он должен открываться по HTTP(S),
не `file://` (на хостинге это выполняется автоматически).

## 3. Установка и запуск сервера

```bash
# Node.js 20+ LTS (пример для Ubuntu; проверено на Node 24)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

# код проекта
sudo mkdir -p /opt/american-8-ball
sudo rsync -a /path/to/lunar-ball-hd/ /opt/american-8-ball/
```

Пробный запуск руками:

```bash
cd /opt/american-8-ball
PORT=8081 node server/main.js
# [American 8-Ball server] слушает ws://127.0.0.1:8081/ws
```

Health-check (в проекте): `curl http://127.0.0.1:8081/` возвращает JSON
со статистикой (`players`, `rooms`, `waiting`, `playing`, `finished`).

### systemd — постоянный процесс и автоперезапуск

`/etc/systemd/system/american-8-ball.service` (пример):

```ini
[Unit]
Description=American 8-Ball WebSocket server
After=network-online.target

[Service]
Type=simple
User=www-data
WorkingDirectory=/opt/american-8-ball
Environment=PORT=8081
ExecStart=/usr/bin/node server/main.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now american-8-ball
systemctl status american-8-ball
```

Не запускайте сервер от root. В проекте единственная переменная
окружения — `PORT` (по умолчанию 8081); порт лучше оставить loopback
(127.0.0.1) и наружу выпускать только Nginx.

## 4. Nginx: статика + обратный прокси WSS

`/etc/nginx/sites-available/pool.example.com` (пример):

```nginx
server {
    listen 80;
    server_name pool.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name pool.example.com;

    # сертификаты (см. раздел 5)
    ssl_certificate     /etc/letsencrypt/live/pool.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/pool.example.com/privkey.pem;

    # статический игровой клиент
    root /opt/american-8-ball;
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }

    # WebSocket → Node-сервер
    location /ws {
        proxy_pass http://127.0.0.1:8081;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 90s;   # > серверного heartbeat-молчания (60 с)
        proxy_send_timeout 90s;
    }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/pool.example.com /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

Примечания:
- `proxy_read_timeout` должен быть больше 60 с — иначе Nginx разорвёт
  «молчащее» соединение раньше серверного heartbeat (ping каждые 15 с
  держит соединение живым, но запас нужен).
- Если клиент размещён на другом домене (вариант B раздела 2), добавьте
  в `location /ws` заголовки CORS не требуется — WebSocket не подчиняется
  CORS, но убедитесь, что параметр `?server=` указывает на ваш WSS-адрес.
- Игровой порт 8081 наружу открывать не нужно: `sudo ufw allow 80,443/tcp`.

## 5. HTTPS и WSS (Let's Encrypt)

```bash
sudo apt-get install -y certbot python3-certbot-nginx
sudo certbot --nginx -d pool.example.com
```

Certbot обновит конфиг Nginx и настроит автообновление
(`systemctl list-timers | grep certbot`). После этого:
- сайт — `https://pool.example.com`;
- WebSocket — `wss://pool.example.com/ws` (тот же путь `/ws`, что в проекте).

## 6. Домен и DNS

У регистратора домена (если домена нет — сначала зарегистрируйте):

| Тип | Имя | Значение |
|---|---|---|
| A | `pool.example.com` | IPv4-адрес VPS |
| AAAA | `pool.example.com` | IPv6-адрес (если есть) |

Проверка: `dig +short pool.example.com A` → адрес сервера.
Поддомен создавать не обязательно; имя может быть любым.

## 7. Адрес WebSocket в игре

В проекте адрес сервера задаётся **только URL-параметром** `?server=`
(жёстко зашитого адреса нет — `DEFAULT_SERVER_URL = null` в
`js/net/client.js`):

```
https://pool.example.com/?server=wss://pool.example.com/ws
```

Именно эту ссылку давайте игрокам. Параметр принимается только `ws://`
или `wss://`. Ссылку можно распространять в любом виде (QR-код, чат).
Если захотите зашить адрес по умолчанию — это одна строка в
`js/net/client.js` (`DEFAULT_SERVER_URL`), но в текущей версии этого
не сделано.

## 8. Логи и диагностика

```bash
journalctl -u american-8-ball -f          # логи сервера в реальном времени
journalctl -u american-8-ball --since today
sudo tail -f /var/log/nginx/error.log     # ошибки прокси/TLS
curl https://pool.example.com/            # health-check сервера (через Nginx)
```

Сервер пишет только одну строку при старте; ошибок соединений в stderr
нет (их видно через journalctl как необработанные исключения, если
появятся).

## 9. Проверка из двух сетей

1. Игрок 1 открывает `https://…/?server=wss://…` со своего интернета
   (не из той же Wi-Fi-сети, что сервер).
2. Игрок 2 — из другой сети (удобно: мобильный интернет телефона).
3. Оба: ONLINE MULTIPLAYER → в лобби виден один и тот же список комнат.
4. Игрок 1: «СОЗДАТЬ КОМНАТУ», игрок 2: «ВОЙТИ» (или поиск по коду).
5. Проверить: разбой, ход удара, звуки у обоих, тост при выходе
   соперника (пауза → «ПОКИНУТЬ КОМНАТУ»).
6. Отключить интернет у одного игрока: второй должен увидеть
   «СОЕДИНЕНИЕ ПОТЕРЯНО» и через ~3 с вернуться в лобби (сервер
   отсекает молчание через 60 с — это ожидаемо, не мгновенно).

## 10. Безопасность и резервное копирование

Реализовано в проекте:
- Сообщения протокола проверяются на форму (`isValidMessage`), лимит
  кадра — 1 МБ; от клиентов не принимаются координаты шаров и готовые
  состояния.
- Имена игроков обрезаются до 32 символов.
- Heartbeat отсекает «зомби»-соединения (молчание > 60 с).

Минимальные меры на стороне инфраструктуры (пример):
- TLS (раздел 5), firewall с закрытым игровым портом, не-root сервис.
- Обновления ОС: `sudo apt update && sudo apt upgrade`.

Резервное копирование:
- Базы данных нет — состояние только в памяти; **перезапуск сервера
  сбрасывает все комнаты, партии и счёт серий** (активные клиенты
  получат «СОЕДИНЕНИЕ ПОТЕРЯНО» и вернутся в лобби). Это ожидаемое
  поведение, а не сбой.
- Резервировать стоит только код проекта: `rsync`/git-репозиторий с
  `/opt/american-8-ball`. Данных, требующих бэкапа, сервер не создаёт.

## 11. Ограничения текущей версии (не считать готовым)

- Нет автоматического переподключения в прерванную партию и
  grace-хранения комнат: после потери связи игрок возвращается в лобби.
- Одна инстанс сервера — в памяти одного процесса; горизонтальное
  масштабирование не предусмотрено (и для 2 игроков в комнате не нужно).
- Автоматические таймеры ходов отсутствуют (ход не ограничен по времени).
