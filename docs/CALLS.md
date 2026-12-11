# Звонки: P2P (WebRTC)

Звонки в Шаре — **прямой WebRTC между участниками** (mesh), без SFU: сервер не
пропускает через себя звук и видео. Он делает три вещи:

1. **Сигнализация** — передаёт `join`/`leave`/`offer`/`answer`/`ice-candidate`
   между участниками чата через их WebSocket.
2. **Состояние комнаты** — кто в звонке, кто кому звонит, что показать после
   переподключения.
3. **ICE-конфиг** — выдаёт браузеру STUN/TURN с короткоживущими кредами.

## Эндпоинты

| Метод | Путь | Что делает |
|---|---|---|
| POST | `/api/calls/signal` | Сигнализация и состав комнаты. `join`, `leave`, `participant_joined`, `participant_left`, `offer`, `answer`, `ice-candidate`. |
| GET | `/api/calls/status?callId=` | Состояние звонка после обрыва связи. |
| GET | `/api/calls/active?chatId=` | Есть ли уже комната в этом чате. |
| GET | `/api/calls/active-rooms` | Комнаты, видимые этому человеку. |
| GET | `/api/calls/incoming` | Входящий звонок (запасной путь, если пуш потерялся). |
| GET | `/api/calls/rejoin` | В какой звонок вернуть человека после перезагрузки. |
| GET | `/api/calls/ice` | **ICE-серверы для `RTCPeerConnection`.** |
| POST | `/api/calls/log` | Системное сообщение «Звонок 3:12» / «Пропущенный звонок». |

Все маршруты требуют сессию. Сигнализация проверяет, что отправитель и
получатели — участники одного чата: позвонить постороннему нельзя.

## `GET /api/calls/ice`

Ответ (кэшировать нельзя — `Cache-Control: no-store`):

```json
{
  "iceServers": [
    { "urls": ["stun:81.90.31.129:3478"] },
    {
      "urls": ["turn:81.90.31.129:3478?transport=udp", "turn:81.90.31.129:3478?transport=tcp"],
      "username": "1796984017:user_001",
      "credential": "Base64HMAC…"
    }
  ],
  "policy": "all",
  "turn": true,
  "ephemeral": true,
  "ttl": 3600
}
```

* `username` = `<unix-время истечения>:<id пользователя>`;
* `credential` = `base64(HMAC-SHA1(secret, username))` — стандартный TURN REST
  API, ровно так его проверяет coturn с `use-auth-secret`;
* пара живёт `ttl` секунд и выписана на одного человека; перед новым звонком
  (или после истечения) клиент запрашивает конфиг заново;
* если TURN не настроен — вернутся только STUN и `"turn": false`. Звонки
  сработают в простых сетях, но не за симметричным NAT.

### Фронтенду (когда дойдёт очередь)

```js
const cfg = await (await fetch('/api/calls/ice', { credentials: 'include' })).json();
const pc = new RTCPeerConnection({ iceServers: cfg.iceServers, iceTransportPolicy: cfg.policy });
```

`offer`/`answer`/`ice-candidate` отправлять в `POST /api/calls/signal` с теми же
`callId`, `chatId` и `toUserIds`, что и `join`; `payload` — SDP или candidate
как есть. Сервер их не разбирает, только пересылает.

## TURN (coturn)

На сервере стоит coturn на том же хосте:

```
listening-port=3478          # UDP и TCP
external-ip=81.90.31.129
realm=vokrug-sveta.shar-os.ru
use-auth-secret
static-auth-secret=<секрет>  # тот же, что SHAR_TURN_SECRET в API
min-port=49152
max-port=65535
```

Порты в firewall: `3478/udp`, `3478/tcp`, `49152:65535/udp` (и `5349` — если
когда-нибудь включим TURN over TLS).

Секрет знают только API и coturn. В браузер уходит временная пара, а не общий
пароль.

### Проверка TURN

На сервере:

```bash
# STUN отвечает
turnutils_stunclient -p 3478 81.90.31.129

# Временные креды (как их считает API) и реальная ретрансляция
SECRET=$(grep '^static-auth-secret=' /etc/turnserver.conf | cut -d= -f2-)
USER="$(( $(date +%s) + 3600 )):test"
CRED=$(printf '%s' "$USER" | openssl dgst -sha1 -hmac "$SECRET" -binary | base64 | tr -d '\n')
turnutils_uclient -u "$USER" -w "$CRED" -p 3478 -y 81.90.31.129
```

В конце — `Total lost packets 0`.

## Настройки API

| Переменная | Пример | Смысл |
|---|---|---|
| `SHAR_STUN_URLS` | `stun:81.90.31.129:3478` | Список STUN через запятую. |
| `SHAR_TURN_URLS` | `turn:81.90.31.129:3478?transport=udp,turn:…?transport=tcp` | TURN-адреса. UDP первым, TCP — запасной. |
| `SHAR_TURN_SECRET` | случайные 32 байта hex | Общий секрет с coturn (`static-auth-secret`). |
| `SHAR_TURN_TTL` | `3600` | Срок жизни кред, секунды (60…86400). |
| `SHAR_TURN_USER` / `SHAR_TURN_PASSWORD` | — | Запасной статический пользователь, если секрета нет. Не используется, когда задан секрет. |

Если `SHAR_TURN_SECRET` задан, статическая пара в ответ не попадает.

## Интерфейс

* В браузере звонок — карточка поверх приложения: входящий, разговор и
  свёрнутая полоска. Карточку можно перетащить за заголовок.
* В Shar OS звук идёт в отдельном окне (`desktop/electron/call.html`,
  340×560, всегда сверху). Свернул окно — звонок остаётся островком в главном
  окне: имя, таймер, принять/отклонить или завершить.
* Видеозвонки пока живут в карточке приложения: отдельное окно не умеет
  показывать удалённое видео, медиа остаётся в главном окне.
* Аватарка звонка — canvas-пульс из `SHAR-call-pulse-demo` (`pulse.ts` и
  `avatar-pulse` в `call.html`). `prefers-reduced-motion` уважается.
* Звук звонка живёт только в `features/calls/ringtone.ts`. Он глохнет при
  ответе, входе в комнату, первом удалённом треке и при переходе фазы в
  `connecting`/`active`/`ended` — страховка в store не даёт рингтону звучать
  поверх разговора. Сервер шлёт `call_join` и самому вошедшему, поэтому при
  ответе на телефоне или в другой вкладке остальные сессии перестают звонить
  («принято на другом устройстве»).

## Что осталось для полного запуска

* **Видео в отдельном окне** Shar OS (сейчас — карточка в приложении).
* **Mesh на несколько участников**, демонстрация экрана.
* **TURN over TLS** (`turns:…:5349`) — для сетей, где UDP и 3478 закрыты.
  Нужен сертификат для coturn и `tls-listening-port=5349`.
* Проверка на реальных сетях: мобильный интернет, офисный NAT, корпоративный
  прокси.
