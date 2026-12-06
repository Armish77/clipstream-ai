#!/usr/bin/env bash
# Rehearse the Dockerfile's WORKDIR steps on the host: prod-only install,
# `npm run build`, start, health check, memory, shutdown. This is NOT an image
# build — it reproduces the steps that run INSIDE the image, on Windows/Node 22.
set -u
SRC=/c/Users/armis/.gemini/antigravity/scratch/clipstream-ai/scratch/clipvoro-v2-final
cd /tmp/cv2-dockerstep || exit 1
rm -rf server public styles scripts tailwind.config.cjs dist data downloads
cp -r "$SRC/server" "$SRC/public" "$SRC/styles" "$SRC/scripts" "$SRC/tailwind.config.cjs" .
mkdir -p data dist downloads public/exports
echo "=== app source copied $(date +%T) ==="
echo "=== npm run build (prod deps only) ==="
npm run build
echo "BUILD_EXIT:$?"
echo "=== start (render.yaml env) ==="
PORT=7861 \
CLIPVORO_WALLET_READ_ONLY=1 \
CLIPVORO_TRANSACTIONAL_WALLETS=0 \
VIRACUT_LIVE_MODE=off \
LOW_MEMORY=1 \
VIRACUT_EGRESS_GUARD=off \
CLIPSTREAM_PYTHON="C:/clipper/.venv/Scripts/python.exe" \
node server/index.js > server.log 2>&1 &
PID=$!
CODE=000
for _ in $(seq 1 60); do
  CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:7861/healthz || true)
  [ "$CODE" = "200" ] && break
  sleep 1
done
echo "HEALTH_STATUS:$CODE"
echo "--- healthz body ---"
curl -s --max-time 5 http://127.0.0.1:7861/healthz; echo
echo "--- index.html ---"
curl -s -o /dev/null -w 'index:%{http_code} bytes:%{size_download}\n' --max-time 5 http://127.0.0.1:7861/
echo "--- memory (working set) ---"
tasklist //FI "PID eq $PID" //FO CSV //NH 2>/dev/null | head -1
echo "--- server.log tail ---"
tail -12 server.log
echo "--- shutdown ---"
kill $PID 2>/dev/null
sleep 3
if kill -0 $PID 2>/dev/null; then echo "SHUTDOWN:still-running"; kill -9 $PID 2>/dev/null; else echo "SHUTDOWN:stopped"; fi
