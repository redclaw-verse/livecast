#!/bin/sh
# certbot deploy hook for coturn.
#
# Runs as root after every successful certificate issuance or renewal for
# turn.redclaw.dev. coturn runs as the unprivileged "turnserver" user and
# cannot read the root-only privkey under /etc/letsencrypt, so this copies the
# cert and key into /etc/coturn, hands them to turnserver, and restarts coturn
# so it picks up the fresh certificate.
#
# Wired up via:  certbot certonly ... --deploy-hook /opt/livecast/deploy/coturn-cert-deploy-hook.sh
set -eu

LINEAGE="${RENEWED_LINEAGE:-/etc/letsencrypt/live/turn.redclaw.dev}"
DEST=/etc/coturn

mkdir -p "$DEST"
cp "$LINEAGE/fullchain.pem" "$DEST/fullchain.pem"
cp "$LINEAGE/privkey.pem" "$DEST/privkey.pem"
chown turnserver:turnserver "$DEST/fullchain.pem" "$DEST/privkey.pem"
chmod 640 "$DEST/privkey.pem"

systemctl restart coturn
