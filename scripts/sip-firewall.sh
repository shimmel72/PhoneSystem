#!/usr/bin/env bash
#
# Close 5060 to everybody but the carrier.
#
# This is the step that makes the continuous SIP scanning stop, and it is also
# the step that takes every inbound call down if it is wrong. The guide used
# to say
#
#     firewall-cmd --permanent --zone=carrier --add-source=<telnyx range>
#
# and leave you to work out the range, apply it, and find out whether you got
# it right when a customer says nobody can reach them. That is the wrong order
# to discover it in, so this script checks first and applies second.
#
# It refuses to do the damaging thing in three cases:
#
#   1. No carrier sources given. An empty allow-list plus a closed port is a
#      switch with no carrier.
#   2. A handset is still on a plaintext transport. Those register from
#      arbitrary addresses -- a home broadband connection, a hotel, a phone on
#      4G -- so restricting 5060 locks out your own phones. Move them to TLS
#      first; that is the whole argument for doing this in the documented
#      order.
#   3. The trunk the switch is actually talking to is not inside the sources
#      you gave. This is the one that catches a wrong or stale carrier range,
#      and it asks Asterisk rather than trusting the list.
#
# Usage:
#   scripts/sip-firewall.sh --check                 what it would do, and why
#   scripts/sip-firewall.sh --apply                 do it
#   scripts/sip-firewall.sh --apply --force         skip check 3 (see below)
#   scripts/sip-firewall.sh --open                  undo: 5060 public again
#
# Carrier sources come from, in order:
#   CARRIER_SIP_SOURCES="1.2.3.0/24 sip.telnyx.com"   (env)
#   /etc/phonesystem/carrier-sip-sources              (one per line, # comments)
#
# Names are resolved at apply time. A name is convenient and is not a
# substitute for the carrier's published ranges: sip.telnyx.com resolves to
# the addresses you *send* to, and a carrier may send from more than it
# receives on. Get the ranges from the carrier's own documentation -- this
# script deliberately ships no default list, because a wrong list baked into
# a tool is worse than no list at all.
#
set -euo pipefail

MODE=""
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --check) MODE=check ;;
    --apply) MODE=apply ;;
    --open) MODE=open ;;
    --force) FORCE=1 ;;
    -h|--help) sed -n '2,45p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done
[ -n "$MODE" ] || { echo "one of --check, --apply or --open is required" >&2; exit 2; }

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCES_FILE="${CARRIER_SOURCES_FILE:-/etc/phonesystem/carrier-sip-sources}"
SIP_PORT_UDP="${SIP_PORT_UDP:-5060}"
SIP_PORT_TLS="${SIP_PORT_TLS:-5061}"
RTP_RANGE="${RTP_RANGE:-10000-20000}"
ZONE="${CARRIER_ZONE:-carrier}"

red() { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
yellow() { printf '\033[33m%s\033[0m\n' "$*"; }
say() { printf '  %s\n' "$*"; }

fail() { red "REFUSED: $*"; exit 1; }

# ---------------------------------------------------------------- the sources
collect_sources() {
  local raw=""
  if [ -n "${CARRIER_SIP_SOURCES:-}" ]; then
    raw="$CARRIER_SIP_SOURCES"
  elif [ -r "$SOURCES_FILE" ]; then
    raw="$(sed -e 's/#.*//' "$SOURCES_FILE")"
  fi
  echo "$raw" | tr ' \t,' '\n' | sed '/^$/d'
}

# A name becomes the addresses it resolves to; an address or CIDR passes
# through. Resolution happens here so the reason for a rule is visible in
# --check rather than only in the firewall afterwards.
resolve_source() {
  local s="$1"
  if [[ "$s" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+(/[0-9]+)?$ ]] || [[ "$s" == *:* ]]; then
    echo "$s"
    return
  fi
  # `|| true` is load-bearing: getent exits 2 for a name that does not
  # resolve, and under `set -e` that took the whole script down with exit 2
  # and no message -- the one outcome this script exists to avoid. A name that
  # does not resolve has to reach the check below and be reported.
  if command -v getent >/dev/null 2>&1; then
    { getent ahostsv4 "$s" 2>/dev/null || true; } | awk '{print $1}' | sort -u
  else
    echo ""
  fi
}

# ------------------------------------------------------------- the three guards
guard_sources_present() {
  [ -n "$1" ] || fail \
"no carrier sources were given, so closing 5060 would leave the switch with no
  carrier at all. Set CARRIER_SIP_SOURCES, or list the carrier's published
  signalling ranges in $SOURCES_FILE (one per line)."
}

# Handsets on UDP register from wherever they happen to be. Restricting 5060
# while any of them are there locks the customer out of their own phones, and
# they will not all fail at once -- they fail as each registration expires,
# over the following minute or hour, which makes it look like something else.
guard_no_plaintext_handsets() {
  local out
  out="$(cd "$ROOT/server" && node --input-type=module -e "
    const { db } = await import('./src/db/index.js');
    const rows = db.prepare(\"SELECT transport, count(*) n FROM devices WHERE status='active' GROUP BY transport\").all();
    const plain = rows.filter(r => !/tls|wss/.test(r.transport || ''));
    console.log(JSON.stringify({
      plain: plain.reduce((s, r) => s + r.n, 0),
      total: rows.reduce((s, r) => s + r.n, 0),
    }));
  " 2>/dev/null | tail -1)" || out=""

  if [ -z "$out" ]; then
    yellow "  could not read the device list, so the handset check was skipped"
    return
  fi
  local plain total
  plain="$(echo "$out" | sed -n 's/.*"plain":\([0-9]*\).*/\1/p')"
  total="$(echo "$out" | sed -n 's/.*"total":\([0-9]*\).*/\1/p')"
  if [ "${plain:-0}" -gt 0 ]; then
    fail \
"$plain of $total active handset(s) are still on a plaintext transport, and they
  register to $SIP_PORT_UDP from arbitrary addresses. Closing that port would
  lock them out as each registration expires.
  Set SIP_DEFAULT_TRANSPORT=transport-tls, move the handsets, then run this."
  fi
  say "handsets: all $total active device(s) on an encrypted transport"
}

# The check that catches a wrong carrier range: ask the switch which address
# the trunk is actually in contact with, and confirm the rules would still
# admit it. A list copied from documentation that has moved on looks exactly
# like a correct one until inbound calls stop.
trunk_peers() {
  command -v asterisk >/dev/null 2>&1 || return 0
  {
    asterisk -rx "pjsip show registrations" 2>/dev/null
    asterisk -rx "pjsip show contacts" 2>/dev/null
    asterisk -rx "pjsip show identifies" 2>/dev/null
  } | grep -oE '[0-9]{1,3}(\.[0-9]{1,3}){3}' | sort -u
}

in_sources() {
  local ip="$1"; shift
  local s
  for s in "$@"; do
    # An exact address, or a /24-or-larger prefix match done the cheap way:
    # comparing the leading octets that the mask covers.
    case "$s" in
      "$ip"|"$ip"/*) return 0 ;;
      */8)  [ "${ip%%.*}" = "${s%%.*}" ] && return 0 ;;
      */16) [ "$(echo "$ip" | cut -d. -f1,2)" = "$(echo "${s%/*}" | cut -d. -f1,2)" ] && return 0 ;;
      */24) [ "$(echo "$ip" | cut -d. -f1,2,3)" = "$(echo "${s%/*}" | cut -d. -f1,2,3)" ] && return 0 ;;
      */32) [ "$ip" = "${s%/*}" ] && return 0 ;;
    esac
  done
  return 1
}

guard_trunk_reachable() {
  local resolved="$1"
  local peers missing=""
  peers="$(trunk_peers)"
  if [ -z "$peers" ]; then
    yellow "  the switch reported no carrier addresses, so that check was skipped"
    yellow "  (no trunk configured yet, or asterisk is not running here)"
    return
  fi
  local p
  for p in $peers; do
    case "$p" in 127.*|0.0.0.0) continue ;; esac
    in_sources "$p" $resolved || missing="$missing $p"
  done
  if [ -n "$missing" ]; then
    if [ "$FORCE" = "1" ]; then
      yellow "  --force: applying anyway, though the switch is talking to$missing"
      return
    fi
    fail \
"the switch is in contact with$missing, which your carrier sources do not
  cover. Applying this would cut the trunk.
  Either add those addresses, or re-run with --force if you know they are
  something else (a monitoring host, an old trunk you have retired)."
  fi
  say "carrier: every address the switch is talking to is covered"
}

# --------------------------------------------------------------------- firewalld
need_firewalld() {
  command -v firewall-cmd >/dev/null 2>&1 || fail \
"firewall-cmd was not found. This script drives firewalld, which is what the
  CentOS deployment guide uses. On another firewall, apply the same policy by
  hand: $SIP_PORT_TLS open, $SIP_PORT_UDP restricted to the carrier, RTP
  $RTP_RANGE/udp open."
  firewall-cmd --state >/dev/null 2>&1 || fail "firewalld is installed but not running."
}

plan() {
  local resolved="$1"
  echo
  echo "Plan"
  say "zone '$ZONE'      <- $(echo "$resolved" | tr '\n' ' ')"
  say "  port $SIP_PORT_UDP/udp   carrier only"
  say "public zone"
  say "  port $SIP_PORT_TLS/tcp   handsets, open (TLS, and fail2ban watches it)"
  say "  ports $RTP_RANGE/udp  media, open"
  say "  port $SIP_PORT_UDP/udp   REMOVED"
  echo
}

apply() {
  local resolved="$1"
  need_firewalld
  firewall-cmd --permanent --new-zone="$ZONE" 2>/dev/null || true
  local s
  for s in $resolved; do
    firewall-cmd --permanent --zone="$ZONE" --add-source="$s" >/dev/null
  done
  firewall-cmd --permanent --zone="$ZONE" --add-port="$SIP_PORT_UDP/udp" >/dev/null
  firewall-cmd --permanent --zone="$ZONE" --add-port="$RTP_RANGE/udp" >/dev/null

  firewall-cmd --permanent --add-port="$SIP_PORT_TLS/tcp" >/dev/null
  firewall-cmd --permanent --add-port="$RTP_RANGE/udp" >/dev/null
  # Last, and only now that the carrier zone exists and admits them.
  firewall-cmd --permanent --remove-port="$SIP_PORT_UDP/udp" >/dev/null 2>&1 || true

  firewall-cmd --reload >/dev/null
  green "Applied. $SIP_PORT_UDP/udp is now carrier-only."
  say "Verify from somewhere else:  nmap -sU -p $SIP_PORT_UDP <your address>"
  say "And that calls still work, both ways, before you walk away from it."
}

open_up() {
  need_firewalld
  firewall-cmd --permanent --add-port="$SIP_PORT_UDP/udp" >/dev/null
  firewall-cmd --reload >/dev/null
  yellow "$SIP_PORT_UDP/udp is open to the internet again."
  say "The carrier zone is left in place; --apply puts the restriction back."
}

# -------------------------------------------------------------------------- run
if [ "$MODE" = "open" ]; then
  open_up
  exit 0
fi

echo "SIP exposure"
RAW="$(collect_sources)"
guard_sources_present "$RAW"

RESOLVED=""
for s in $RAW; do
  r="$(resolve_source "$s")"
  [ -n "$r" ] || fail "'$s' did not resolve to any address, so it cannot become a rule."
  [ "$r" = "$s" ] || say "$s -> $(echo "$r" | tr '\n' ' ')"
  RESOLVED="$RESOLVED $r"
done
RESOLVED="$(echo "$RESOLVED" | tr ' ' '\n' | sed '/^$/d' | sort -u)"

guard_no_plaintext_handsets
guard_trunk_reachable "$RESOLVED"
plan "$RESOLVED"

if [ "$MODE" = "check" ]; then
  green "Checks passed. Re-run with --apply to make the change."
  exit 0
fi
apply "$RESOLVED"
