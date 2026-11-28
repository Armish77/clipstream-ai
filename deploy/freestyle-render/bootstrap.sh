#!/usr/bin/env bash
# ViraCut remote HD render worker — in-VM bootstrap.
#
# Runs INSIDE the existing acquisition VM (viracut-acquisition). Installs the
# render microservice next to the acquisition service: separate directory,
# separate systemd unit, separate port (8081), separate token. The
# acquisition service is not touched.
#
# Expects these files already copied into place:
#   /opt/viracut-render/scripts/render-service.mjs   (scripts/render-service.mjs)
#   /opt/viracut-render/package.json                 ({"type":"module"})
# and the token in /etc/viracut-render.env (mode 0600) with at least:
#   PORT=8081
#   RENDER_SERVICE_TOKEN=<64-char token>
#   RENDER_TMP_DIR=/var/tmp/viracut-render
#   RENDER_LEDGER_PATH=/var/lib/viracut-render/ledger.json
#   RENDER_FONTSDIR=/opt/viracut-render/fonts
#   RENDER_VM_CPUS=2
#   RENDER_VM_MEM_GIB=4
#
# Idempotent: safe to re-run. The quota ledger is only created by the service
# itself on first boot; re-running this script never resets it.

set -euo pipefail

APP_DIR=/opt/viracut-render
ENV_FILE=/etc/viracut-render.env

log() { printf '[render-bootstrap] %s\n' "$*"; }

mkdir -p "$APP_DIR/scripts" "$APP_DIR/fonts" /var/lib/viracut-render /var/tmp/viracut-render

if [ ! -s "$ENV_FILE" ]; then
  log "FATAL: $ENV_FILE missing — write it (mode 0600) before running bootstrap"
  exit 1
fi
chmod 0600 "$ENV_FILE"

# Caption fonts: the same two families the app bundles in server/fonts.
# libass matches by the family name inside the file, so the Google Fonts
# statics are drop-in equivalents.
if [ ! -s "$APP_DIR/fonts/Anton-Regular.ttf" ]; then
  log "fonts: Anton"
  curl -s -A "Mozilla/5.0" "https://fonts.googleapis.com/css2?family=Anton&display=swap" \
    | grep -o "https://[^)]*" | head -1 | xargs -I{} curl -s -o "$APP_DIR/fonts/Anton-Regular.ttf" {}
fi
if [ ! -s "$APP_DIR/fonts/Poppins-ExtraBold.ttf" ]; then
  log "fonts: Poppins ExtraBold"
  curl -s -A "Mozilla/5.0" "https://fonts.googleapis.com/css2?family=Poppins:wght@800&display=swap" \
    | grep -o "https://[^)]*" | head -1 | xargs -I{} curl -s -o "$APP_DIR/fonts/Poppins-ExtraBold.ttf" {}
fi

log "smoke: render-service.mjs parses"
node --check "$APP_DIR/scripts/render-service.mjs"

log "systemd: viracut-render.service"
cat >/etc/systemd/system/viracut-render.service <<'UNIT'
[Unit]
Description=ViraCut remote HD render microservice
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/viracut-render.env
ExecStart=/usr/bin/node /opt/viracut-render/scripts/render-service.mjs
Restart=always
RestartSec=2
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now viracut-render.service
systemctl restart viracut-render.service

sleep 2
log "local health check"
curl -fsS "http://127.0.0.1:8081/healthz" || {
  log "health check FAILED; recent logs:"
  journalctl -u viracut-render.service -n 40 --no-pager || true
  exit 1
}
log "ready"
