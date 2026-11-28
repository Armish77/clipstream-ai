#!/usr/bin/env bash
# Rate-and-time transfer fallback for the bounded live worker VM.
#
# Background: the staging kernel rejected combined byte-quota rules, so a
# hard byte ceiling cannot be enforced in the kernel. The fallback that CAN
# be enforced is rate x time:
#   rate  — this script caps the interface with tc/tbf at the session bitrate
#   time  — the app stops the session at VIRACUT_LIVE_SECONDS (deadline timer)
#   bytes — the app ALSO watches the interface counters every poll and stops
#           the session at kbps x seconds x 1.25 (server/live.js poll())
# Rate x time bounds the worst case even if every other layer failed.
#
# Usage (as root, on the worker VM):
#   IFACE=eth0 KBPS=1500 bash rate-limit.sh apply
#   bash rate-limit.sh check
#   IFACE=eth0 bash rate-limit.sh clear
set -u

IFACE="${IFACE:-${VIRACUT_LIVE_NETWORK_INTERFACE:-}}"
KBPS="${KBPS:-1500}"
cmd="${1:-check}"

apply() {
  [ -n "$IFACE" ] || { echo 'IFACE is not set (pass IFACE=<iface> or set VIRACUT_LIVE_NETWORK_INTERFACE).'; exit 2; }
  command -v tc >/dev/null 2>&1 || { echo 'tc is not installed — rate cap CANNOT be applied. The app-level counter cap and deadline remain the enforcement.'; exit 3; }
  tc qdisc replace dev "$IFACE" root tbf rate "${KBPS}kbit" burst 32kbit latency 400ms \
    || { echo 'egress tc/tbf refused by the kernel — rate cap CANNOT be applied.'; exit 3; }
  echo "egress capped at ${KBPS} kbit/s on $IFACE"
  # Ingress shaping needs an ifb device; not every kernel allows it. Ingress
  # failure is reported, not hidden: the session's dominant flow is the
  # inbound stream, so say plainly which side is capped.
  if modprobe ifb 2>/dev/null && ip link set ifb0 up 2>/dev/null; then
    tc qdisc add dev "$IFACE" ingress 2>/dev/null || true
    tc filter add dev "$IFACE" parent ffff: protocol all u32 match u32 0 0 action mirred egress redirect dev ifb0 2>/dev/null || true
    if tc qdisc replace dev ifb0 root tbf rate "${KBPS}kbit" burst 32kbit latency 400ms 2>/dev/null; then
      echo "ingress capped at ${KBPS} kbit/s via ifb0"
    else
      echo 'ingress cap FAILED (ifb tbf refused) — ingress is bounded only by the app counter cap + deadline.'
    fi
  else
    echo 'ingress cap UNAVAILABLE (ifb module refused) — ingress is bounded only by the app counter cap + deadline.'
  fi
}

check() {
  [ -n "$IFACE" ] || { echo 'IFACE is not set.'; exit 2; }
  echo "egress qdisc on $IFACE:"; tc qdisc show dev "$IFACE"
  echo 'ingress qdisc on ifb0 (if present):'; tc qdisc show dev ifb0 2>/dev/null || echo '  (no ifb0)'
}

clear() {
  [ -n "$IFACE" ] || { echo 'IFACE is not set.'; exit 2; }
  tc qdisc del dev "$IFACE" root 2>/dev/null || true
  tc qdisc del dev "$IFACE" ingress 2>/dev/null || true
  tc qdisc del dev ifb0 root 2>/dev/null || true
  echo 'rate caps removed'
}

case "$cmd" in
  apply) apply ;;
  check) check ;;
  clear) clear ;;
  *) echo "usage: $0 apply|check|clear"; exit 2 ;;
esac
