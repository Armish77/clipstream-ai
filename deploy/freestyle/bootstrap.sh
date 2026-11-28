#!/usr/bin/env bash
# ViraCut acquisition worker — in-VM bootstrap.
#
# Runs ONCE inside a fresh Freestyle Ubuntu VM. Installs the only three things the
# microservice needs (node, ffmpeg, yt-dlp), drops the two source files in place,
# and registers it under systemd so it survives pause/resume and reboots.
#
# Idempotent: safe to re-run after an image refresh or a yt-dlp breakage.
#
# Expects the two source files already copied to /root/bundle/ by deploy.mjs:
#   /root/bundle/acquisition-service.mjs   (was scripts/acquisition-service.mjs)
#   /root/bundle/acquisition.js            (was server/acquisition.js)
# and the token in /etc/viracut-acquisition.env (written by deploy.mjs, mode 0600).

set -euo pipefail

APP_DIR=/opt/viracut-acquisition
ENV_FILE=/etc/viracut-acquisition.env
TMP_DIR=/var/tmp/viracut-acq
MARKER=/root/bootstrap.done

log() { printf '[bootstrap] %s\n' "$*"; }

export DEBIAN_FRONTEND=noninteractive

log "apt: node, ffmpeg, curl"
apt-get update -qq
apt-get install -y -qq nodejs ffmpeg curl ca-certificates >/dev/null

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "${NODE_MAJOR:-0}" -lt 18 ]; then
  log "node ${NODE_MAJOR} is too old for the service (needs >= 18); installing Node 22 from NodeSource"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
log "node $(node -v)"

# yt-dlp standalone binary: no Python site-packages to break, and it self-updates.
log "yt-dlp: latest standalone binary"
curl -fsSL -o /usr/local/bin/yt-dlp \
  https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux
chmod +x /usr/local/bin/yt-dlp
log "yt-dlp $(/usr/local/bin/yt-dlp --version)"

mkdir -p "$APP_DIR/scripts" "$APP_DIR/server" "$TMP_DIR"
install -m 0644 /root/bundle/acquisition-service.mjs "$APP_DIR/scripts/acquisition-service.mjs"
install -m 0644 /root/bundle/acquisition.js "$APP_DIR/server/acquisition.js"

# Both files are ES modules. Node decides that from the nearest package.json, so
# without this one a bare .js under /opt is parsed as CommonJS and the service
# dies on `SyntaxError: Named export 'ERROR_CODES' not found`. In the repo this
# file exists at the root; /opt needs its own.
cat > "$APP_DIR/package.json" <<'PKG'
{
  "name": "viracut-acquisition",
  "private": true,
  "type": "module"
}
PKG

# Catch a broken module graph here, with a readable message, instead of in a
# systemd restart loop that says nothing useful.
log "smoke: acquisition.js loads as ESM"
if ! node --input-type=module -e "await import('$APP_DIR/server/acquisition.js')" 2>/tmp/module-error; then
  log "FATAL: server/acquisition.js does not load:"
  cat /tmp/module-error
  exit 1
fi

if [ ! -s "$ENV_FILE" ]; then
  log "FATAL: $ENV_FILE missing — deploy.mjs should have written it"
  exit 1
fi
chmod 0600 "$ENV_FILE"

log "node $(command -v node) ($(node -v)) / ffmpeg $(ffmpeg -version 2>/dev/null | head -1 | awk '{print $3}')"

log "systemd: viracut-acquisition.service"
cat >/etc/systemd/system/viracut-acquisition.service <<'UNIT'
[Unit]
Description=ViraCut remote acquisition microservice
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/viracut-acquisition.env
ExecStart=/usr/bin/node /opt/viracut-acquisition/scripts/acquisition-service.mjs
Restart=always
RestartSec=2
# Pause/resume preserves the process, so the restart policy only matters after a
# platform maintenance reboot or a crash.
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
UNIT

# yt-dlp breaks when YouTube changes; a stale extractor is the single most common
# cause of a worker that "worked last month". Weekly, and caught up on resume
# because Persistent=true replays a missed run.
log "systemd: weekly yt-dlp self-update timer"
cat >/etc/systemd/system/viracut-ytdlp-update.service <<'UNIT'
[Unit]
Description=Update yt-dlp and restart the acquisition worker if it changed

[Service]
Type=oneshot
ExecStart=/bin/bash -lc 'before=$(/usr/local/bin/yt-dlp --version); /usr/local/bin/yt-dlp -U || true; after=$(/usr/local/bin/yt-dlp --version); echo "$before -> $after"; [ "$before" = "$after" ] || systemctl restart viracut-acquisition.service'
UNIT
cat >/etc/systemd/system/viracut-ytdlp-update.timer <<'UNIT'
[Unit]
Description=Weekly yt-dlp update for the ViraCut acquisition worker

[Timer]
OnCalendar=weekly
Persistent=true
RandomizedDelaySec=1h

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable --now viracut-acquisition.service
systemctl enable --now viracut-ytdlp-update.timer
systemctl restart viracut-acquisition.service

sleep 2
log "local health check"
curl -fsS "http://127.0.0.1:${ACQ_PORT:-8080}/healthz" || {
  log "health check FAILED; recent logs:"
  journalctl -u viracut-acquisition.service -n 40 --no-pager || true
  exit 1
}
log "ready"
touch "$MARKER"
