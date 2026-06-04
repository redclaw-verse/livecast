# LiveCast

Real-time one-to-many audio broadcast. A single broadcaster streams live
microphone audio from a phone browser to many listeners over WebRTC, with
sub-second latency and no app install. A lightweight Node signaling server
brokers the WebRTC handshake and tracks live state; coturn provides STUN and
TURN so connections succeed across NAT, firewalls, and cellular networks.

Built for RedClaw Systems LLC. Target deployment: `event.redclaw.dev`.

## How it works

```
Broadcaster phone        Signaling (WSS)         Listener browser
     |                        |                         |
     |-- register ----------->|<------- register -------|
     |<-- listener-wants-offer-|                         |
     |-- offer (SDP) -------->|-- offer --------------->|
     |<-- answer -------------|<------- answer ----------|
     |-- ICE <----------------+----------------> ICE ----|
     |======== peer-to-peer audio (SRTP), via TURN if needed ========|
```

Audio never passes through the signaling server. It flows peer-to-peer, or
through the TURN relay only when a direct path cannot be established.

## Project layout

```
server/   Node + ws signaling server (/ws, /ice, /health)
web/      React + Vite SPA (/broadcast, /listen)
deploy/   Caddyfile, coturn turnserver.conf, systemd unit
```

## Quick start (local)

No TURN server is required for local testing. With `TURN_SECRET` unset the
`/ice` endpoint serves a public STUN server only, which is enough for two
devices on the same LAN.

Terminal 1, signaling server:

```
cd server
npm install
npm run dev          # listens on :8080
```

Terminal 2, web app:

```
cd web
npm install
npm run dev          # Vite on :5173, proxies /ws and /ice to :8080
```

Then, on two devices on the same network (or two browser tabs):

- Open `http://<your-lan-ip>:5173/broadcast`, tap **Go Live**, grant the mic.
- Open `http://<your-lan-ip>:5173/listen`, tap **Connect & Enable Audio**.

Check the server directly:

```
curl localhost:8080/health     # {"status":"ok","broadcasterOnline":false,...}
curl localhost:8080/ice        # STUN-only iceServers in local-dev mode
```

## Environment

Server (`server/.env`, see `.env.example`):

| Variable | Purpose |
| --- | --- |
| `PORT` | Internal listen port (default 8080) |
| `TURN_HOST` | coturn host, used to build STUN/TURN URLs |
| `STUN_HOST` | Public STUN used as the local-dev fallback |
| `TURN_SECRET` | Shared secret for ephemeral TURN creds. Leave blank locally. |
| `TURN_REALM` | coturn realm |
| `TURN_TTL_SECONDS` | TURN credential lifetime (default 43200 = 12h) |

Web (`web/.env`, see `.env.example`):

| Variable | Purpose |
| --- | --- |
| `VITE_SIGNAL_URL` | WSS signaling URL. Blank derives it from the origin. |

## Production deployment runbook

All on a single small VPS (Hetzner or Vultr). Follow the PRD roadmap phases.

### Phase 0, provisioning

- Provision the VPS. Install Caddy, Node LTS, and coturn.
- DNS: `event.redclaw.dev` and `turn.redclaw.dev` A records to the host.
- Open firewall ports: TCP 80, 443; TCP/UDP 3478, 5349, 443 (TURN); UDP 49152-65535 (relay range).

### Phase 1, TURN/STUN

- Generate the shared secret: `openssl rand -hex 32`.
- Put it in `deploy/turnserver.conf` (`static-auth-secret`) and in `server/.env` (`TURN_SECRET`). The two must match.
- Install the config: `sudo cp deploy/turnserver.conf /etc/turnserver.conf`, then start coturn.
- Verify with a Trickle ICE test against `turn.redclaw.dev` that both `srflx` (STUN) and `relay` (TURN) candidates appear (AC-10).
- Confirm TURN-over-TLS on 443 works from a locked-down network.

### Phase 2, signaling

- Copy `server/` to `/opt/livecast/server`, run `npm install --omit=dev`.
- Create `/opt/livecast/server/.env` from `.env.example` with the production values.
- Install the systemd unit: `sudo cp deploy/livecast-signaling.service /etc/systemd/system/`, then `sudo systemctl enable --now livecast-signaling`.
- Verify `/health` returns 200 (AC-7).

### Phase 3, web app

- Build: `cd web && VITE_SIGNAL_URL=wss://event.redclaw.dev/ws npm run build` (or leave it blank to derive from the origin, which also works behind the proxy).
- Copy `web/dist` to `/var/www/livecast`.
- Install `deploy/Caddyfile` at `/etc/caddy/Caddyfile`, then `sudo systemctl reload caddy`. Caddy auto-provisions TLS.
- Verify HTTPS loads with no mixed-content or insecure-WebSocket warnings (AC-9).

### Phase 4, cross-network validation

- Test matrix: iOS Safari, Android Chrome, desktop, across Wi-Fi and cellular, broadcaster and listener on different networks (AC-1).
- Latency under 1 second listener-side (AC-2).
- Force-relay test: temporarily set `iceTransportPolicy: "relay"` in the client and confirm audio still flows through TURN (AC-3).
- Notification and live-state timing within 2 seconds of go-live and of stop (AC-4, AC-5).
- Broadcaster reconnect after a brief drop restores audio without a page reload (AC-6).

### Phase 5, hardening and handoff

- Confirm systemd restart policy and add log rotation.
- Add health monitoring on `/health` and on coturn.
- Confirm TURN credentials delivered to the browser are time-limited and expire (AC-8).
- Sign off against the acceptance criteria.

## Acceptance criteria checklist

- [ ] AC-1: Go live from iOS Safari and Android Chrome over cellular and Wi-Fi.
- [ ] AC-2: Listener on a different network hears audio under 1 second latency.
- [ ] AC-3: Connection succeeds forced through TURN (`iceTransportPolicy: "relay"`).
- [ ] AC-4: On-page LIVE indicator and browser notification within 2 seconds of start.
- [ ] AC-5: Stopping flips all listeners to offline within 2 seconds.
- [ ] AC-6: Broadcaster reconnect restores audio without a page reload.
- [ ] AC-7: `/health` returns 200 with status JSON.
- [ ] AC-8: TURN credentials delivered to the browser are time-limited.
- [ ] AC-9: All endpoints serve over valid TLS, no mixed content.
- [ ] AC-10: Trickle ICE test returns both `srflx` and `relay` candidates.

## Scope

v1 is a single channel: one broadcaster, many listeners, audio only. No auth,
no recording, no multi-channel, no two-way audio, no video.

### Future (v2+, not scheduled)

- Access control: token or shared secret in the URL to gate broadcast and listen.
- Multi-channel support (multiple simultaneous rooms).
- Optional recording to Cloudflare R2.
- Listener presence list and reactions.
