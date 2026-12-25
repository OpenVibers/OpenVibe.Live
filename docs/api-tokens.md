# API Tokens

API tokens provide programmatic access to OpenVibe.Live for bots, integrations, and automation tools.

## Overview

- Tokens use the `hbt_` prefix for easy identification
- Each user can create up to **10 active tokens**
- Tokens are hashed with SHA-256 before storage — the raw token is shown only once at creation
- Tokens support scoped permissions and optional expiration
- The dashboard exposes integration presets

## Creating a Token

### Dashboard UI

1. Go to your **Dashboard**
2. Find the **API Tokens** card
3. Click **Create Token**
4. Enter a label or use a preset, select scopes, and optionally set an expiration
5. **Copy the token immediately** — it will not be shown again

### REST API

```bash
curl -X POST https://openvibe.live/api/auth/tokens \
  -H "Authorization: Bearer YOUR_JWT" \
  -H "Content-Type: application/json" \
  -d '{"label": "My Bot", "scopes": ["chat", "read"]}'
```

Response:
```json
{
  "token": "hbt_a1b2c3d4e5f6...",
  "id": 1,
  "label": "My Bot",
  "scopes": ["chat", "read"]
}
```

## Scopes

| Scope | Access |
|-------|--------|
| `chat` | Send and receive chat messages via WebSocket |
| `read` | Read streams, VODs, user info |
| `stream` | Start/stop streams, update stream info |

Any scope lets a token read (`GET`). A write needs the scope of its area (`chat` or `stream`), and money, staff and
token routes refuse API tokens. The same holds on Live's publishing sockets: broadcasting on `/ws/broadcast` and
`/ws/robotstreamer-publish` with a token needs `stream`, and watching needs none.

### Retired scopes

| Scope | What it does today |
|-------|--------------------|
| `control` | Retired on 2026-10-13, when robots moved to [OpenVibe.Bot](https://openvibe.bot/docs). No route checks it, so it lets a token read, nothing more. |
| `vibe_coding_publish` | Retired on 2026-10-24, when vibe coding feeds moved to OpenVibe.Chat (see below). It lets a token read, nothing more. |

New tokens cannot get them. A request that asks only for `control` is refused with a message that names OpenVibe.Bot. A
request that asks for it beside other scopes gets the token without it, and the reply names it in `ignored_scopes`.
Older tokens that have one keep working, and the dashboard marks the scope "retired". `GET /api/auth/tokens` lists them
as `retired_scopes`.

**Robots:** to drive a robot from code, use [OpenVibe.Bot's own API](https://openvibe.bot/docs), with its own sign-in.
On OpenVibe.Live, chat's `!forward`, `!say` and the rest reach the channel's robot through Bot, as the viewer who typed
them.

## Recommended Presets

- `Chat Bot` → `chat`, `read`
- `Stream Controller` → `read`, `stream`

## Using a Token

### REST API

Include the token in the `Authorization` header:

```bash
curl https://openvibe.live/api/streams \
  -H "Authorization: Bearer hbt_YOUR_TOKEN_HERE"
```

### Vibe Coding Publisher

Vibe coding feeds moved to OpenVibe Chat on 2026-10-24 ([docs/vibe-coding.md](vibe-coding.md)). A feed has its own key from [openvibe.chat/feeds](https://openvibe.chat/feeds), so Live API tokens no longer publish there.

### WebSocket (Chat)

Send the token in an `Authorization: Bearer` header on the upgrade request (Node's `ws`, Python's `websockets` and most server libraries can), or as the `token` of your first `join` message (browsers cannot set headers):

```
wss://openvibe.live/ws/chat?stream=123
Authorization: Bearer hbt_YOUR_TOKEN_HERE
```

```json
{ "type": "join", "streamId": 123, "token": "hbt_YOUR_TOKEN_HERE" }
```

The token works everywhere a JWT would — the server auto-detects the `hbt_` prefix and validates accordingly. A token in the WebSocket URL (`?token=`) no longer signs a socket in (removed 2026-10-10): URLs end up in proxy logs and browser history. Use the header or the `join` message.

Two frames a bot should handle (OpenVibe.Chat, 2026-10-26, from Maticus's bot):

- **`{ "type": "system", "code": "token_in_url", … }`.** You put the token in the address. The socket stays signed out,
  and this frame says how to send it instead. Before, the bot stayed anonymous with no word why.
- **`{ "type": "stream_changed", "stream_id", "previous_stream_id", "channel_user_id" }`.** The channel went live again
  on the same slot, and your socket, still joined to the ended stream, was moved to the new one. You stay in the viewer
  list, and chat voice, sounds and robot buttons keep working, with no re-join. Use the new `stream_id` from here on.

A `!word` that is not one of the channel's sounds presses the channel robot's button of that name, for a signed-in
viewer. It says nothing when the robot has no such button.

## Managing Tokens

### List tokens

```bash
curl https://openvibe.live/api/auth/tokens \
  -H "Authorization: Bearer YOUR_JWT"
```

### Revoke a token

```bash
curl -X DELETE https://openvibe.live/api/auth/tokens/TOKEN_ID \
  -H "Authorization: Bearer YOUR_JWT"
```

**Note:** Tokens cannot create or revoke other tokens (must use JWT auth for token management).

## Bot Example

A minimal Node.js chat bot:

```javascript
const WebSocket = require('ws');

const TOKEN = 'hbt_your_token_here';
const STREAM_ID = '123';

const ws = new WebSocket(`wss://openvibe.live/ws/chat?stream=${STREAM_ID}`, {
  headers: { Authorization: `Bearer ${TOKEN}` },
});

ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'join', streamId: Number(STREAM_ID) }));
  console.log('Connected to chat');
});

ws.on('message', (data) => {
  const msg = JSON.parse(data);
  if (msg.type === 'chat' && msg.message.startsWith('!hello')) {
    ws.send(JSON.stringify({
      type: 'chat',
      message: `Hello ${msg.username}!`
    }));
  }
});
```

The [Chat section of the API docs](https://openvibe.live/documentation#docs-chat) has a complete bot in Node.js and in
Python, and every message a bot sends and gets.

## Security Notes

- Treat API tokens like passwords — never commit them to source control
- Use the narrowest scope necessary for your use case
- Set an expiration for tokens used in shared environments
- Revoke tokens immediately if compromised
- The `last_used_at` field in the token list helps identify unused tokens for cleanup

## Account layout

`GET|PATCH /api/me/layout` reads or merges the signed-in person's picture-in-picture layout (`{ "pip": { "<slot>:<source>": place | null } }`: null removes a place, the 60 newest by `at` are kept); the route answers 404 until the account copy is available, so the browser keeps its own.
