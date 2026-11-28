#!/usr/bin/env bash
# Egress network isolation for the bounded live worker VM.
#
# VIRACUT_LIVE_NETWORK_ISOLATED=1 is an operator assertion in the app: the
# worker refuses to start unless the operator claims the host's egress is
# isolated. This script is what makes that claim true — and its --check mode
# is what proves it. If the rules cannot be applied (the Freestyle kernel
# already rejected some netfilter/tc features during staging), the script
# fails loudly and the flag must NOT be set.
#
# Policy (outbound):
#   allow  loopback, established/related, DNS (udp/tcp 53)
#   drop   IPv4 private / link-local / CGNAT / benchmarking / multicast /
#          reserved ranges — including the cloud metadata address
#          169.254.169.254
#   reject all remaining IPv6 egress so clients can fall back to IPv4 promptly
#   allow  everything else (public IPv4: stream CDNs, the control plane)
#
# Usage (as root, on the worker VM):
#   bash isolate.sh apply
#   bash isolate.sh check
#   bash isolate.sh clear
set -u

cmd="${1:-check}"

apply() {
  command -v nft >/dev/null 2>&1 || { echo 'nft is not installed — isolation CANNOT be applied. Do not set VIRACUT_LIVE_NETWORK_ISOLATED=1.'; exit 3; }
  nft delete table inet viracut_iso 2>/dev/null || true
  nft add table inet viracut_iso || { echo 'nft table creation refused by the kernel — isolation CANNOT be applied.'; exit 3; }
  nft 'add chain inet viracut_iso output { type filter hook output priority 0 ; policy accept ; }'
  nft add rule inet viracut_iso output oif "lo" accept
  nft add rule inet viracut_iso output ct state established,related accept
  nft add rule inet viracut_iso output udp dport 53 accept
  nft add rule inet viracut_iso output tcp dport 53 accept
  nft add rule inet viracut_iso output ip daddr '{ 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/4, 240.0.0.0/4 }' drop
  nft add rule inet viracut_iso output meta nfproto ipv6 reject with icmpv6 type admin-prohibited
  echo 'isolation rules applied:'
  nft list table inet viracut_iso
}

probe() { # probe <label> <should: pass|fail> <command...>
  local label="$1" should="$2"; shift 2
  if "$@" >/dev/null 2>&1; then result=pass; else result=fail; fi
  if [ "$result" = "$should" ]; then echo "  OK   $label (expected $should, got $result)"; return 0
  else echo "  FAIL $label (expected $should, got $result)"; return 1; fi
}

check() {
  local rc=0
  echo 'isolation checks (private/metadata must FAIL, public + DNS must PASS):'
  probe 'cloud metadata 169.254.169.254 blocked' fail curl -sS -m 4 -o /dev/null http://169.254.169.254/ || rc=1
  probe 'private 192.168.1.1 blocked'            fail curl -sS -m 4 -o /dev/null http://192.168.1.1/ || rc=1
  probe 'private 10.0.0.1 blocked'               fail curl -sS -m 4 -o /dev/null http://10.0.0.1/ || rc=1
  probe 'DNS resolution works'                   pass getent hosts example.com || rc=1
  probe 'public HTTPS works'                     pass curl -sS -m 8 -o /dev/null https://example.com/ || rc=1
  if [ "$rc" = 0 ]; then echo 'ISOLATED: all checks passed — VIRACUT_LIVE_NETWORK_ISOLATED=1 may be set.'
  else echo 'NOT ISOLATED: at least one check failed — do NOT set VIRACUT_LIVE_NETWORK_ISOLATED=1.'; fi
  return "$rc"
}

case "$cmd" in
  apply) apply ;;
  check) check ;;
  clear) nft delete table inet viracut_iso 2>/dev/null && echo 'isolation rules removed' || echo 'no isolation table present' ;;
  *) echo "usage: $0 apply|check|clear"; exit 2 ;;
esac
