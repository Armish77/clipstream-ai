#!/usr/bin/env bash
# Bootstrap the bounded live worker on a fresh Freestyle Ubuntu VM.
# Runs detached (apt + npm exceed the exec timeout); writes a ready marker.
# Mirrors deploy/freestyle/bootstrap.sh's pattern for the acquisition worker.
set -u
exec > /var/log/viracut-live-bootstrap.log 2>&1
echo "bootstrap started $(date -u +%FT%TZ)"

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y nodejs npm ffmpeg iproute2 nftables curl python3 python3-pip fonts-dejavu-core

# yt-dlp standalone binary (the app shells out to it; a stale extractor is
# the most common reason a worker "worked last month").
curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp
chmod a+rx /usr/local/bin/yt-dlp

cd /opt/viracut-live
npm ci --omit=dev

# Groq runs through Python's standard library and FFmpeg. The framing code
# already falls back to a center crop when its optional OpenCV worker is absent.
if ! grep -q '^CLIPSTREAM_ASR_BACKEND=groq$' /etc/viracut-live.env; then
  pip install --break-system-packages -r server/asr-requirements.txt \
    || echo 'WARNING: local ASR dependencies could not be installed.'
else
  # The isolated worker has public IPv4 egress only. Prefer it for dual-stack APIs.
  grep -qxF 'precedence ::ffff:0:0/96  100' /etc/gai.conf \
    || printf '\nprecedence ::ffff:0:0/96  100\n' >> /etc/gai.conf
fi

cat > /etc/systemd/system/viracut-live.service <<'UNIT'
[Unit]
Description=ViraCut bounded live worker (staging)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/viracut-live
EnvironmentFile=/etc/viracut-live.env
ExecStart=/usr/bin/node /opt/viracut-live/server/index.js
Restart=on-failure
# Service stop terminates the whole control group: node, ffmpeg and the
# python workers die together. This is the process-group termination the
# bounded-live status doc requires for staging.
KillMode=control-group
TimeoutStopSec=10

[Install]
WantedBy=multi-user.target
UNIT

# The Freestyle ubuntu image ships node under /usr/local/bin (nvm), not
# /usr/bin — point the unit at the node that actually exists on this guest.
# (Verified 2026-11-28: /usr/bin/node made the service fail 203/EXEC.)
NODE_BIN="$(command -v node || true)"
if [ -n "$NODE_BIN" ] && [ "$NODE_BIN" != "/usr/bin/node" ]; then
  sed -i "s|ExecStart=/usr/bin/node|ExecStart=$NODE_BIN|" /etc/systemd/system/viracut-live.service
fi

systemctl daemon-reload
systemctl enable viracut-live.service

touch /root/bootstrap-live.done
echo "bootstrap done $(date -u +%FT%TZ)"
