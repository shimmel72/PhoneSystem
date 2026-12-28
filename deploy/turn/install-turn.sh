#!/usr/bin/env bash
#
# Sets up a media relay (TURN) for browser phones and meetings.
#
#   sudo ./install-turn.sh --check
#   sudo ./install-turn.sh --name turn.example.com --media 203.0.113.10
#   sudo ./install-turn.sh --remove
#
#   --name    the relay's own name in DNS, which points at this machine
#   --media   the public address the phone system sends sound from. The relay
#             will send to this address and to no other
#   --listen  the address of this machine to answer on (default: the one its
#             own traffic leaves from)
#   --public  what that address is seen as from outside, when this machine is
#             behind a cloud provider's address translation
#   --port-443  answer on 443 as well, for guest networks that let nothing
#             else out. Needs an address where nothing answers on 443 yet
#
# These three files are all it needs, so the directory can be copied to a
# machine that has nothing else of the phone system on it. That is the better
# place for a relay: see "A media relay" in docs/browser-phone.md.
#
# ---------------------------------------------------------------------------
# What it does not do
# ---------------------------------------------------------------------------
#
# It opens no firewall, asks for no certificate, and changes nothing that
# belongs to the web server or to the phone system. If something answers on
# port 443 already it says so and stops, before anything is changed. What is
# left for you is printed at the end.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIR=/etc/phonesystem-turn
UNIT=/etc/systemd/system/phonesystem-turn.service
HOOK=/etc/letsencrypt/renewal-hooks/deploy/phonesystem-turn.sh
MASK=/etc/systemd/system/coturn.service
WHO=phonesystem-turn
LIVE=/etc/letsencrypt/live

say()  { printf '  %s\n' "$*"; }
ok()   { printf '  [  ok  ] %s\n' "$*"; }
warn() { printf '  [ warn ] %s\n' "$*"; }
die()  { printf '  [ FAIL ] %s\n' "$1"; shift; for l in "$@"; do printf '           %s\n' "$l"; done; printf '\n'; exit 1; }
usage() { sed -n '3,22s/^# \{0,1\}//p' "${BASH_SOURCE[0]}"; exit 1; }

MODE=install NAME="" MEDIA="" LISTEN="" PUBLIC="" P443=""
[ $# -gt 0 ] || usage
while [ $# -gt 0 ]; do
  case "$1" in
    --check|--remove) MODE="${1#--}" ;;
    --port-443) P443=yes ;;
    --name|--media|--listen|--public)
      [ $# -ge 2 ] || die "$1 needs a value"
      case "$1" in --name) NAME="$2" ;; --media) MEDIA="$2" ;; --listen) LISTEN="$2" ;; --public) PUBLIC="$2" ;; esac
      shift ;;
    *) usage ;;
  esac
  shift
done
printf '\n  Media relay (%s)\n\n' "$MODE"

# Every one of these is written into a file, so they are held to what they
# can be and not merely quoted.
ipv4() { [[ "$1" =~ ^(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])){3}$ ]]; }
private() {
  [[ "$1" =~ ^(0|10|127)\. ]] || [[ "$1" =~ ^192\.168\. ]] || [[ "$1" =~ ^169\.254\. ]] ||
    [[ "$1" =~ ^172\.(1[6-9]|2[0-9]|3[01])\. ]] || [[ "$1" =~ ^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\. ]] || [[ "$1" =~ ^(22[4-9]|2[3-5][0-9])\. ]]
}
running() { systemctl is-active --quiet "$1" 2>/dev/null; }

# Who answers on a port already, on this address or on all of them at once.
# A web server usually listens on all of them, which takes a second address
# as well, however free it looks.
taken() { # <port> <tcp|udp> <address>
  local flag=-Hlnt
  [ "$2" = udp ] && flag=-Hlnu
  ss "$flag" 2>/dev/null | awk '{print $4}' | sed 's/%[^:]*//' |
    grep -Fx -e "$3:$1" -e "0.0.0.0:$1" -e "*:$1" -e "[::]:$1" | head -1 || true
}

if [ "$MODE" = check ]; then
  if command -v turnserver >/dev/null 2>&1; then ok "coturn is installed: $(turnserver --version 2>/dev/null | tail -1)"; else say "coturn is not installed yet"; fi
  if [ -f "$DIR/turnserver.conf" ]; then
    ok "set up as $(sed -n 's/^realm=//p' "$DIR/turnserver.conf"), sending only to $(sed -n 's/^allowed-peer-ip=//p' "$DIR/turnserver.conf" | paste -sd' ')"
    if running phonesystem-turn; then ok "it is running"; else warn "it is not running:  journalctl -u phonesystem-turn -n 20"; fi
    if [ -f "$DIR/fullchain.pem" ]; then
      if openssl x509 -checkend 864000 -noout -in "$DIR/fullchain.pem" >/dev/null 2>&1; then
        ok "its certificate is good until $(openssl x509 -enddate -noout -in "$DIR/fullchain.pem" | cut -d= -f2)"
      else
        warn "its certificate runs out within ten days, or already has:  sudo certbot renew"
      fi
    else
      say "it has no certificate, so it answers on 3478 only"
    fi
  else
    say "no relay is set up here"
  fi
  holder="$(taken 443 tcp "${LISTEN:-0.0.0.0}")"
  if [ -n "$holder" ] && ! grep -qs '^tls-listening-port=443$' "$DIR/turnserver.conf"; then
    say "port 443 is taken here ($holder), so --port-443 needs another address or another machine"
  fi
  printf '\n  Nothing was changed.\n\n'
  exit 0
fi

[ "$(id -u)" -eq 0 ] || die "This needs root. Run it again with sudo."

if [ "$MODE" = remove ]; then
  systemctl disable --now phonesystem-turn >/dev/null 2>&1 || true
  rm -f "$UNIT" "$HOOK"
  rm -rf "$DIR"
  systemctl daemon-reload || true
  ok "the relay is stopped and its settings are gone. coturn itself is still installed."
  if [ "$(readlink "$MASK" 2>/dev/null)" = /dev/null ]; then
    # Its package's own service would come up at the next start, asking nobody
    # for a password.
    say "Its package's own service (coturn.service) stays masked, so that it cannot start by itself."
  fi
  say "Take TURN_URL and TURN_SECRET out of server/.env on the phone server, and restart the portal."
  printf '\n'
  exit 0
fi

# ------------------------------------------------------------ what was asked
[[ "$NAME" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]] || die "--name must be the relay's name in DNS, like turn.example.com"
ipv4 "$MEDIA" || die "--media must be the phone system's public address, like 203.0.113.10"
if private "$MEDIA"; then
  die "$MEDIA is a private address." \
    "Phones outside are told the phone system's public address, and that is the one the relay must send to." \
    "It is external_media_address in /etc/asterisk/pjsip.d/00-transports.conf on the phone server."
fi
command -v ss >/dev/null 2>&1 || die "This needs the ss command, to see which ports are taken (package iproute, or iproute2)."
[ -d /run/systemd/system ] || die "This machine does not run systemd, so there would be nothing to keep the relay running."

if [ -z "$LISTEN" ]; then
  LISTEN="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -1 || true)"
fi
ipv4 "$LISTEN" || die "Could not work out which address to answer on. Say so with --listen."
hostname -I 2>/dev/null | tr ' ' '\n' | grep -Fxq "$LISTEN" || die "$LISTEN is not an address of this machine. It has: $(hostname -I 2>/dev/null)"
if [ -n "$PUBLIC" ]; then
  ipv4 "$PUBLIC" && ! private "$PUBLIC" || die "--public must be a public address"
elif private "$LISTEN"; then
  die "This machine's own address, $LISTEN, is a private one." \
    "Say what it is seen as from outside:  --public <address>"
fi
SEEN="${PUBLIC:-$LISTEN}"

# ------------------------------------------------- is there room for it here
if running coturn || { command -v turnserver >/dev/null 2>&1 && [ ! -f "$DIR/turnserver.conf" ] && systemctl is-enabled --quiet coturn 2>/dev/null; }; then
  die "There is a relay here already (coturn.service), which this script did not set up." \
    "Two cannot answer on the same port. Turn that one off first, or keep it and use it as it is."
fi
CERT="$LIVE/$NAME"
[ -f "$CERT/fullchain.pem" ] && [ -f "$CERT/privkey.pem" ] || CERT=""
TLSPORT=5349
[ -n "$P443" ] && TLSPORT=443
if [ -n "$P443" ] && [ -z "$CERT" ]; then
  die "Port 443 needs a certificate, and there is none in $LIVE/$NAME." \
    "Get one first:  sudo certbot certonly --standalone -d $NAME"
fi
if ! running phonesystem-turn; then
  for p in "3478 udp" "3478 tcp" ${CERT:+"$TLSPORT tcp"}; do
    # shellcheck disable=SC2086
    set -- $p
    holder="$(taken "$1" "$2" "$LISTEN")"
    [ -z "$holder" ] && continue
    if [ "$1" = 443 ]; then
      die "Something answers on port 443 here already ($holder), most likely the web server. Nothing was changed." \
        "The relay needs an address of its own for 443: a second small machine, or a second address on this one" \
        "with the web server told to listen on the first one only (listen 203.0.113.10:443 in nginx, not listen 443)." \
        "Without --port-443 the relay answers on 3478 and 5349, which is enough for homes, hotels and mobile networks."
    fi
    die "Something answers on port $1/$2 here already ($holder). Nothing was changed."
  done
elif [ -n "$P443" ] && ! grep -qs '^tls-listening-port=443$' "$DIR/turnserver.conf"; then
  holder="$(taken 443 tcp "$LISTEN")"
  [ -z "$holder" ] || die "Something answers on port 443 here already ($holder). Nothing was changed."
fi

if [ "$SEEN" = "$MEDIA" ] || command -v asterisk >/dev/null 2>&1; then
  warn "This looks like the phone server itself. It works, and a small machine of its own is better:"
  say "         what the relay passes on reaches the phone system from the server's own address,"
  say "         so the firewall in front of the phone system does not see it."
fi

# ---------------------------------------------------------------- the program
if ! command -v turnserver >/dev/null 2>&1; then
  say "installing coturn"
  # Its package starts it at once on Debian and Ubuntu, with settings that are
  # not these. Masked, it cannot, now or after an update.
  [ -e "$MASK" ] || ln -s /dev/null "$MASK"
  if command -v dnf >/dev/null 2>&1; then
    rpm -q epel-release >/dev/null 2>&1 || dnf install -y epel-release >/dev/null || die "Could not turn on EPEL, where coturn is packaged."
    dnf install -y coturn >/dev/null || die "Could not install coturn."
  elif command -v apt-get >/dev/null 2>&1; then
    { apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y coturn; } >/dev/null || die "Could not install coturn."
  else
    die "No dnf or apt-get here. Install coturn by hand, then run this again."
  fi
  command -v turnserver >/dev/null 2>&1 || die "coturn was installed and there is no turnserver program."
fi
PROGRAM="$(command -v turnserver)"
VERSION="$(turnserver --version 2>/dev/null | grep -Eo '[0-9]+\.[0-9]+(\.[0-9]+)?' | tail -1 || true)"
ok "coturn ${VERSION:-(version not known)}"
if [ -n "$VERSION" ] && [ "$(printf '%s\n4.17.0\n' "$VERSION" | sort -V | head -1)" != 4.17.0 ]; then
  warn "coturn before 4.17.0 has a fault with which somebody who holds a password can use up its ports (CVE-2026-73215)."
  say "         Debian and Ubuntu may have repaired it without changing the number. Keep this machine updated."
fi

id "$WHO" >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell "$(command -v nologin || echo /usr/sbin/nologin)" "$WHO"

# --------------------------------------------------------------- the settings
install -d -m 0750 -o root -g "$WHO" "$DIR"
SECRET="$(sed -n 's/^static-auth-secret=\([0-9a-f]\{64\}\)$/\1/p' "$DIR/turnserver.conf" 2>/dev/null || true)"
if [ -n "$SECRET" ]; then ok "kept the secret it already had"; else SECRET="$(openssl rand -hex 32)"; fi

EXTERNAL=""
[ -n "$PUBLIC" ] && [ "$PUBLIC" != "$LISTEN" ] && EXTERNAL="external-ip=$PUBLIC/$LISTEN"
if [ -n "$CERT" ]; then
  # A copy, because the relay's user cannot read /etc/letsencrypt, and should
  # not be able to. The hook makes the copy again after each renewal.
  mkdir -p "$(dirname "$HOOK")"
  cat > "$HOOK" <<HOOK
#!/bin/sh
# Gives the media relay its renewed certificate. Written by install-turn.sh.
# certbot runs this after every renewal, whichever certificate it was for.
set -eu
[ -z "\${RENEWED_LINEAGE:-}" ] || [ "\$RENEWED_LINEAGE" = "$CERT" ] || exit 0
install -m 0640 -o root -g $WHO "$CERT/fullchain.pem" "$DIR/fullchain.pem"
install -m 0640 -o root -g $WHO "$CERT/privkey.pem" "$DIR/privkey.pem"
systemctl reload phonesystem-turn 2>/dev/null || true
HOOK
  chmod 0755 "$HOOK"
  sh "$HOOK"
  TLS="tls-listening-port=$TLSPORT\ncert=$DIR/fullchain.pem\npkey=$DIR/privkey.pem"
  ok "certificate for $NAME, copied again whenever certbot renews it"
else
  TLS="no-tls"
fi
# Two lines that newer versions have dropped, because what they switch off is
# off there already.
OLD="$(turnserver --help 2>&1 || true)"
tmp="$(mktemp "$DIR/new.XXXXXX")"
sed -e "s|@LISTEN@|$LISTEN|g" -e "s|@EXTERNAL@|$EXTERNAL|" -e "s|@TLS@|$TLS|" -e "s|@SECRET@|$SECRET|" \
    -e "s|@NAME@|$NAME|" -e "s|@MEDIA@|$MEDIA|" "$HERE/turnserver.conf" |
  { if grep -q -- '--no-dtls' <<<"$OLD"; then cat; else grep -v '^no-dtls$'; fi; } |
  { if grep -q -- '--no-cli' <<<"$OLD"; then cat; else grep -v '^no-cli$'; fi; } > "$tmp"
if grep -Eq '^[^#]*@[A-Z]+@' "$tmp"; then rm -f "$tmp"; die "turnserver.conf beside this script has a word it does not know."; fi
chown root:"$WHO" "$tmp"
chmod 0640 "$tmp"
mv "$tmp" "$DIR/turnserver.conf"

URLS="turn:$NAME:3478,turn:$NAME:3478?transport=tcp"
[ -n "$CERT" ] && URLS="$URLS,turns:$NAME:$TLSPORT?transport=tcp"
( umask 077; printf 'TURN_URL=%s\nTURN_SECRET=%s\n' "$URLS" "$SECRET" > "$DIR/portal.env" )
chown root:root "$DIR/portal.env"

sed -e "s|/usr/bin/turnserver|$PROGRAM|" "$HERE/phonesystem-turn.service" > "$UNIT"
chmod 0644 "$UNIT"
command -v restorecon >/dev/null 2>&1 && restorecon -RF "$DIR" "$UNIT" 2>/dev/null || true

# ------------------------------------------------------------------ start it
systemctl daemon-reload
systemctl enable phonesystem-turn >/dev/null 2>&1 || true
systemctl restart phonesystem-turn || true
# Started is not running: a port in use or a certificate it cannot read ends
# it a moment later.
sleep 3
if ! running phonesystem-turn || [ -z "$(taken 3478 udp "$LISTEN")" ]; then
  printf '  [ FAIL ] the relay did not stay up:\n'
  journalctl -u phonesystem-turn -n 8 --no-pager -o cat 2>/dev/null | sed 's/^/             /' || true
  systemctl disable --now phonesystem-turn >/dev/null 2>&1 || true
  printf '\n  It is switched off again. The phone system was not touched.\n\n'
  exit 1
fi
ok "the relay is running and starts with the machine. It sends to $MEDIA and to nothing else."

getent ahostsv4 "$NAME" 2>/dev/null | awk '{print $1}' | grep -Fxq "$SEEN" ||
  warn "$NAME does not point at $SEEN in DNS yet. No phone finds the relay until it does."

# ------------------------------------------------------------- what is left
printf '\n  What is left for you\n\n'
say "1. Let phones in, here and at any firewall of your hosting provider:"
if command -v ufw >/dev/null 2>&1 && ! command -v firewall-cmd >/dev/null 2>&1; then
  say "     sudo ufw allow 3478"
  [ -n "$CERT" ] && say "     sudo ufw allow $TLSPORT/tcp"
  say "     sudo ufw allow proto udp from $MEDIA to any port 49152:65535"
else
  say "     sudo firewall-cmd --permanent --add-port=3478/udp --add-port=3478/tcp${CERT:+ --add-port=$TLSPORT/tcp}"
  say "     sudo firewall-cmd --permanent --add-rich-rule='rule family=ipv4 source address=$MEDIA/32 port port=49152-65535 protocol=udp accept'"
  say "     sudo firewall-cmd --reload"
fi
say "   The second range is for the phone system alone, so nobody else needs it."
say "2. Put the two lines of $DIR/portal.env into server/.env on the phone server,"
say "   in place of any TURN_URL, TURN_USERNAME and TURN_PASSWORD there, and restart the portal."
say "   TURN_SECRET is a password. Do not send it by email or chat."
say "3. On the phone server, ask the relay whether it works and what it refuses:"
say "     npm run turn-check"
if [ -z "$CERT" ]; then
  say ""
  say "It has no certificate, so it cannot answer on an encrypted port, which some networks insist on."
  say "Get one with  sudo certbot certonly --standalone -d $NAME  and run this again."
fi
printf '\n'
