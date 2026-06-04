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
deploy/   Caddyfile, coturn turnserver.conf, systemd unit, certbot deploy hook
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

Companion guides:

- `DEPLOY.md` is the provider-neutral, agent-executable runbook (verification at
  each step, what an agent can and cannot confirm).
- `DEPLOY-HETZNER.md` is the Redclaw fleet overlay: provision on Hetzner `hel1`,
  map Cloudflare DNS for `redclaw.dev`, reuse `redclaw-web-01` (nginx) as the
  event host with a dedicated coturn node.

The generic two-node model follows. LiveCast deploys across two nodes:

- **event node** (`event.redclaw.dev`): Caddy (TLS, static SPA, reverse proxy)
  and the Node signaling server.
- **turn node** (`turn.redclaw.dev`): coturn only.

Giving coturn its own node lets it own TCP 443 for TURN-over-TLS (the path that
defeats firewalls allowing only 443) without colliding with Caddy's HTTPS.
Commands assume fresh Ubuntu 22.04/24.04 hosts with `sudo`. Replace the
`redclaw.dev` hosts and the certbot email if they differ.

### Phase 0, DNS and provisioning

DNS first, so cert issuance works: `event.redclaw.dev` A record to the event
node IP, `turn.redclaw.dev` A record to the turn node IP.

**Turn node** (coturn + certbot):

```
sudo apt-get update
sudo apt-get install -y coturn certbot git
sudo git clone https://git.redclaw.dev/clawverse/livecast.git /opt/livecast

sudo ufw allow 80/tcp            # ACME cert issuance and renewal (certbot)
sudo ufw allow 443               # TURN over TLS
sudo ufw allow 3478              # STUN/TURN (UDP + TCP)
sudo ufw allow 5349              # TURN over TLS (standard port)
sudo ufw allow 49152:65535/udp   # TURN relay range
sudo ufw enable
```

**Event node** (Node + Caddy):

```
# Node LTS (NodeSource)
curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -
sudo apt-get install -y nodejs

# Caddy (official apt repo)
sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
  | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
  | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt-get update
sudo apt-get install -y caddy git
sudo git clone https://git.redclaw.dev/clawverse/livecast.git /opt/livecast

sudo ufw allow 80/tcp            # HTTP (Let's Encrypt, redirect to HTTPS)
sudo ufw allow 443               # HTTPS (Caddy)
sudo ufw enable
```

### Phase 1, turn node (coturn)

Generate the shared secret, install the config, and inject the secret into the
live config (not the repo copy). **Save the printed secret** for the event
node's `.env` in Phase 2; the two must match.

```
SECRET=$(openssl rand -hex 32)
sudo cp /opt/livecast/deploy/turnserver.conf /etc/turnserver.conf
sudo sed -i "s/REPLACE_WITH_LONG_RANDOM_SECRET/$SECRET/" /etc/turnserver.conf
echo "TURN_SECRET=$SECRET"       # copy this into the event node's server/.env

# coturn ships disabled on Ubuntu; enable the daemon
sudo sed -i 's/^#TURNSERVER_ENABLED/TURNSERVER_ENABLED/' /etc/default/coturn
```

Obtain the TURN certificate. coturn owns this node (no Caddy to stop), so
certbot standalone can use port 80 directly. The deploy hook copies the cert
into `/etc/coturn` so the unprivileged coturn user can read it, and restarts
coturn now and on every future renewal:

```
sudo chmod +x /opt/livecast/deploy/coturn-cert-deploy-hook.sh
sudo certbot certonly --standalone -d turn.redclaw.dev \
  --non-interactive --agree-tos -m admin@redclaw.dev \
  --deploy-hook /opt/livecast/deploy/coturn-cert-deploy-hook.sh
sudo systemctl enable --now coturn
```

`alt-tls-listening-port=443` stays enabled in `turnserver.conf`: with coturn
alone on this node there is no conflict, so TURN-over-TLS is reachable on 443.

Verify with a Trickle ICE test against `turn.redclaw.dev` that both `srflx`
(STUN) and `relay` (TURN) candidates appear (AC-10), then confirm TURN-over-TLS
on 443 works from a locked-down network.

### Phase 2, event node (signaling)

```
cd /opt/livecast/server
sudo npm install --omit=dev
sudo cp .env.example .env
sudo nano .env        # set TURN_SECRET (the value from Phase 1),
                      # TURN_HOST=turn.redclaw.dev, TURN_REALM=turn.redclaw.dev.
                      # Leave PORT=8080.

sudo cp /opt/livecast/deploy/livecast-signaling.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now livecast-signaling

curl localhost:8080/health     # expect 200 with status JSON (AC-7)
```

### Phase 3, event node (web app + Caddy)

Build on the box (Node is installed) and let Caddy serve the static output.
`VITE_SIGNAL_URL` is left blank so the client derives `wss://event.redclaw.dev/ws`
from the origin, which is correct behind the proxy.

```
cd /opt/livecast/web
npm install
npm run build
sudo mkdir -p /var/www/livecast
sudo cp -r dist/* /var/www/livecast/

sudo cp /opt/livecast/deploy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy     # Caddy auto-provisions TLS for event.redclaw.dev
```

Load `https://event.redclaw.dev/listen` and `/broadcast`; confirm valid TLS and
no mixed-content or insecure-WebSocket warnings (AC-9).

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
- Certificate renewal is automatic: certbot's systemd timer renews the
  `turn.redclaw.dev` cert and the deploy hook restarts coturn; Caddy renews its
  own cert. Verify the timer is active with `systemctl status certbot.timer`.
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
