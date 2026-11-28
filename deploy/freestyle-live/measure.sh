#!/usr/bin/env bash
# Resource sampler for bounded-live staging validation.
#
# Appends one JSON line per sample with the numbers the status doc requires
# before rollout: process-tree RSS (node + ffmpeg + python workers), system
# memory, load, the app filesystem's disk use, and the interface counters
# (the same counters the app's transfer cap reads).
#
# Usage (on the worker VM):
#   bash measure.sh <iface> <appDir> <outFile> [intervalSec] [samples]
# Example:
#   bash measure.sh eth0 /opt/viracut-live /var/log/viracut-measure.jsonl 10 60
set -u

IFACE="${1:?usage: measure.sh <iface> <appDir> <outFile> [intervalSec] [samples]}"
APP_DIR="${2:?app dir required}"
OUT="${3:?output file required}"
INTERVAL="${4:-10}"
SAMPLES="${5:-60}"

for i in $(seq 1 "$SAMPLES"); do
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  load1="$(awk '{print $1}' /proc/loadavg)"
  mem="$(awk '/MemTotal:/{t=$2} /MemAvailable:/{a=$2} END {printf "%d %d", (t-a)*1024, t*1024}' /proc/meminfo)"
  mem_used="${mem% *}"; mem_total="${mem#* }"
  disk_used="$(df -B1 --output=used "$APP_DIR" | tail -1 | tr -d ' ')"
  disk_avail="$(df -B1 --output=avail "$APP_DIR" | tail -1 | tr -d ' ')"
  rx="$(cat "/sys/class/net/$IFACE/statistics/rx_bytes" 2>/dev/null || echo -1)"
  tx="$(cat "/sys/class/net/$IFACE/statistics/tx_bytes" 2>/dev/null || echo -1)"
  rss_kb="$(ps -eo rss,comm | awk '$2=="node" || $2=="ffmpeg" || $2 ~ /^python/ {s+=$1} END {print s+0}')"
  rss_bytes=$(( rss_kb * 1024 ))
  printf '{"ts":"%s","load1":%s,"memUsedBytes":%s,"memTotalBytes":%s,"appDiskUsedBytes":%s,"appDiskAvailBytes":%s,"ifaceRxBytes":%s,"ifaceTxBytes":%s,"workerRssBytes":%s}\n' \
    "$ts" "$load1" "$mem_used" "$mem_total" "$disk_used" "$disk_avail" "$rx" "$tx" "$rss_bytes" >> "$OUT"
  [ "$i" -lt "$SAMPLES" ] && sleep "$INTERVAL"
done
echo "wrote $SAMPLES samples to $OUT"
