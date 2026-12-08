#!/bin/sh
#
# Give Asterisk a copy of the Let's Encrypt certificate.
#
# Installed as /etc/letsencrypt/renewal-hooks/deploy/asterisk-keys.sh, mode
# 0755, by scripts/update.sh on every update of a host with Asterisk on it.
# certbot runs every executable in that directory after a successful renewal,
# with RENEWED_LINEAGE pointing at the certificate that just changed.
#
# By hand, to copy the current certificate now:
#   sudo /etc/letsencrypt/renewal-hooks/deploy/asterisk-keys.sh
# and to see which certificate it would copy, copying nothing:
#   sudo /etc/letsencrypt/renewal-hooks/deploy/asterisk-keys.sh --lineage
#
# ---------------------------------------------------------------------------
# Why this exists
#
# Asterisk runs as the `asterisk` user and cannot read /etc/letsencrypt: the
# archive and live directories are 0700 root. Pointing tlscertfile straight at
# /etc/letsencrypt/live/... therefore works for exactly as long as somebody is
# testing as root, and fails silently in service -- the TLS listener does not
# come up and the log says nothing useful.
#
# Chmod'ing /etc/letsencrypt is the tempting fix and the wrong one: it opens
# every private key on the host, including the portal's, to any process running
# as asterisk. Copying one certificate to one place with one group is smaller.
#
# The second failure this prevents is the ninety-day one. A certificate copied
# by hand works until it renews, and then the app stops connecting on a morning
# nobody changed anything. That is what makes this a hook rather than a note in
# a runbook.
#
# The third is this hook not knowing which certificate is Asterisk's. certbot
# says which certificate renewed and nothing about what it is for, and the
# host this compared it with defaulted to sip.example.com -- so on every
# renewal it found the certificate did not cover sip.example.com, exited 0
# having copied nothing, and certbot recorded a success. Asterisk went on
# serving the old copy until the day it expired, and every app sat on
# "Registering..." with nothing in any log to say why. It now works the host
# out for itself (below), and fails out loud when it cannot.
# ---------------------------------------------------------------------------

set -eu

# Where things are. Overridable so the hook can be tried against fixture
# directories; on a server nothing sets them.
LIVE="${LETSENCRYPT_LIVE:-/etc/letsencrypt/live}"
DEST="${ASTERISK_KEYS:-/etc/asterisk/keys}"
# The portal's settings, for SIP_REGISTRAR_HOST. update.sh writes the path of
# its own checkout's server/.env into this line when it installs the hook;
# the default is where docs/deploy-centos10.md puts it.
PORTAL_ENV="${PORTAL_ENV:-/opt/phonesystem/app/server/.env}"

say() { printf 'asterisk-keys: %s\n' "$*"; }
fail() { printf 'asterisk-keys: %s\n' "$*" >&2; exit 1; }

# Nothing to do on a host with no Asterisk. update.sh installs this only
# where there is one, but a copy put here by hand on a portal-only host is run
# after every renewal of the portal's own certificate, and would fail each
# time: with no SIP host to look for, or, given one the portal's certificate
# covers, with no asterisk group to give the copy to.
if [ ! -d "$(dirname "$DEST")" ]; then
  say "no Asterisk on this host ($(dirname "$DEST") is missing); nothing to do"
  [ "${1:-}" != "--lineage" ] || exit 1
  exit 0
fi

# One setting's value from a .env file, the last one if it is set twice, as
# dotenv reads it. Read, never sourced: the file is the portal's, written by
# whoever administers it, and this runs as root. Quotes around the value are
# taken off, and a comment after an unquoted one.
env_value() {
  [ -r "$2" ] || return 0
  awk -v key="$1" '
    { sub(/\r$/, "") }
    /^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_.-]*[[:space:]]*=/ {
      line = $0
      sub(/^[[:space:]]*(export[[:space:]]+)?/, "", line)
      name = line
      sub(/[[:space:]]*=.*$/, "", name)
      if (name != key) next
      value = line
      sub(/^[^=]*=[[:space:]]*/, "", value)
      q = substr(value, 1, 1)
      if (q == "\"" || q == "\047" || q == "`") {
        value = substr(value, 2)
        end = index(value, q)
        if (end) value = substr(value, 1, end - 1)
      } else {
        sub(/#.*$/, "", value)
        sub(/[[:space:]]+$/, "", value)
      }
      found = value
    }
    END { print found }
  ' "$2"
}

# The host in a registrar setting, read the way the portal reads one: a
# scheme, a user part, anything after a path or a parameter, and a port are
# not part of it. Printed only if what is left is a host name -- letters,
# digits, dots and hyphens, with a letter somewhere -- because an address is
# not what a certificate from Let's Encrypt names.
host_of() {
  h=$(printf '%s' "$1" | sed -e 's|^[A-Za-z][A-Za-z0-9+.-]*://||' -e 's|^sips\{0,1\}:||' \
        -e 's|^.*@||' -e 's|[/;?].*$||' -e 's|:[0-9]*$||' -e 's|\.$||')
  case $h in
    '' | .* | *[!A-Za-z0-9.-]*) return 0 ;;
    *[A-Za-z]*) printf '%s\n' "$h" ;;
  esac
}

# The DNS names a certificate is for, one a line.
names_in() {
  openssl x509 -in "$1" -noout -ext subjectAltName 2>/dev/null \
    | tr ',' '\n' | sed -n 's/^[[:space:]]*DNS:\([^[:space:]]*\).*$/\1/p'
}

# Whether the certificate in $1 covers the name $2.
#
# -checkhost applies the real matching rules, which is the point: it accepts a
# wildcard, it accepts a SAN that is not the common name, and it rejects a
# certificate for cloudpathway.org being used for sip.cloudpathway.org -- which
# is the mistake worth catching, because TLS name matching has never had any
# notion of a parent domain covering its children.
#
# Read on stdout rather than by exit status: `openssl x509 -checkhost` exits 0
# whether or not the name matches and reports the answer in its output, so
# testing $? silently accepts every certificate on the host.
#
# A wildcard name itself, taken from Asterisk's current certificate below, is
# not a host -checkhost can be asked about, so it is looked for as written
# among the certificate's names.
covers() {
  case $2 in
    '*.'*) names_in "$1" | grep -qixF -- "$2" ;;
    *) openssl x509 -in "$1" -noout -checkhost "$2" 2>/dev/null | grep -q 'does match' ;;
  esac
}

# Whether it covers every one of $HOSTS.
covers_all() {
  printf '%s\n' "$HOSTS" | while IFS= read -r h; do
    [ -n "$h" ] || continue
    covers "$1" "$h" || exit 1
  done
}

# When a certificate expires, in seconds since the epoch, or 0 when that
# cannot be read (GNU date reads openssl's spelling of it).
expiry() {
  end=$(openssl x509 -in "$1" -noout -enddate 2>/dev/null | sed -n 's/^notAfter=//p')
  date -d "$end" +%s 2>/dev/null || echo 0
}

# ---- which host
#
# The certificate to copy is the one for the host the app opens its WebSocket
# to, taken from the first of these that gives one:
#
#   SIP_HOST, set by whoever runs this by hand;
#   SIP_REGISTRAR_HOST in the portal's .env, which is the name the portal
#     tells every phone and app to connect to. Not necessarily the
#     certificate's own name: a wildcard covers it without being called it,
#     which is why the certificate is asked rather than the strings compared;
#   every name in the certificate Asterisk has now. That was the right one
#     when it was copied, and a renewal of it carries the same names. All of
#     them rather than any, so that another certificate on the host sharing
#     one name with it -- the portal's, say -- is never copied over it.
#
# With none of them there is nothing to go on, and that is said out loud:
# certbot logs a hook that fails, where one that exits 0 having done nothing
# is a renewal that reached nobody and a success in every log.
HOSTS=""
FROM=""
if [ -n "${SIP_HOST:-}" ]; then
  HOSTS=$(host_of "$SIP_HOST")
  [ -n "$HOSTS" ] || fail "SIP_HOST is \"$SIP_HOST\", which is not a host name"
  FROM="SIP_HOST"
fi
if [ -z "$HOSTS" ]; then
  HOSTS=$(host_of "$(env_value SIP_REGISTRAR_HOST "$PORTAL_ENV")")
  FROM="SIP_REGISTRAR_HOST in $PORTAL_ENV"
fi
if [ -z "$HOSTS" ] && [ -r "$DEST/fullchain.pem" ]; then
  HOSTS=$(names_in "$DEST/fullchain.pem")
  FROM="the names in $DEST/fullchain.pem"
fi
if [ -z "$HOSTS" ]; then
  if [ -e "$PORTAL_ENV" ] && [ ! -r "$PORTAL_ENV" ]; then
    printf 'asterisk-keys: cannot read %s\n' "$PORTAL_ENV" >&2
  fi
  fail "no SIP host to find a certificate for: SIP_REGISTRAR_HOST is not set in $PORTAL_ENV" \
    "and there is no certificate in $DEST to go by. Set SIP_REGISTRAR_HOST there (the" \
    "portal needs it too), or run this as: sudo SIP_HOST=<the app's SIP host> $0"
fi
HOST_LIST=$(printf '%s\n' "$HOSTS" | paste -sd ' ' -)

# ---- which certificate
#
# certbot sets RENEWED_LINEAGE when it runs this. Run by hand it is unset, and
# guessing $LIVE/<host> is wrong more often than not: the lineage directory is
# named for whichever domain was first on the certbot command line, usually the
# apex, and a wildcard covers the SIP host without being named for it at all.
#
# So find the certificate rather than make somebody look up a name: of those
# that cover the host, the one that expires last, because a lineage certbot no
# longer renews can still be lying there beside the one it does. The glob's
# trailing slash skips $LIVE/README, which is a file.
LINEAGE="${RENEWED_LINEAGE:-}"
if [ -n "$LINEAGE" ]; then
  LINEAGE="${LINEAGE%/}"
  [ -r "$LINEAGE/fullchain.pem" ] || fail "no certificate at $LINEAGE"
  # A host renewing several certificates runs this hook once per lineage, so
  # most invocations are about somebody else's certificate and do nothing.
  if ! covers_all "$LINEAGE/fullchain.pem"; then
    say "$LINEAGE is not for $HOST_LIST ($FROM); nothing to do"
    [ "${1:-}" != "--lineage" ] || exit 1
    exit 0
  fi
else
  BEST=0
  for candidate in "$LIVE"/*/; do
    [ -r "$candidate/fullchain.pem" ] || continue
    covers_all "$candidate/fullchain.pem" || continue
    ENDS=$(expiry "$candidate/fullchain.pem")
    if [ -z "$LINEAGE" ] || [ "$ENDS" -gt "$BEST" ]; then
      LINEAGE="${candidate%/}"
      BEST="$ENDS"
    fi
  done
  if [ -z "$LINEAGE" ]; then
    printf 'asterisk-keys: no certificate under %s covers %s (%s)\n' "$LIVE" "$HOST_LIST" "$FROM" >&2
    fail "certbot --expand -d <your other domains> -d $(printf '%s\n' "$HOSTS" | head -n 1)"
  fi
fi

if [ "${1:-}" = "--lineage" ]; then
  printf '%s\n' "$LINEAGE"
  exit 0
fi

install -d -m 0750 -o root -g asterisk "$DEST"
install -m 0640 -o root -g asterisk "$LINEAGE/fullchain.pem" "$DEST/fullchain.pem"
install -m 0640 -o root -g asterisk "$LINEAGE/privkey.pem" "$DEST/privkey.pem"

# A file copied out of /etc/letsencrypt carries cert_t, and SELinux will deny
# asterisk_t reading it under that label even though the mode bits allow it.
# Relabelling to whatever /etc/asterisk is supposed to be is the fix; the
# denial otherwise looks exactly like a permissions problem that isn't one.
if command -v restorecon >/dev/null 2>&1; then
  restorecon -R "$DEST" || true
fi

# Reloads the HTTP server, which is what holds the certificate open for the
# app's WebSocket on 8089. Reloading pjsip is not enough and neither is
# `core reload` on every version. If the TLS listener does not come back,
# restart Asterisk -- some releases only re-read the certificate at startup.
if command -v asterisk >/dev/null 2>&1; then
  asterisk -rx 'module reload http' >/dev/null 2>&1 || true
fi

say "installed $LINEAGE into $DEST for $HOST_LIST"
# Not done here: a restart drops every call in progress, and certbot runs this
# whenever it likes. The TLS transport on 5061 (transport-tls in
# pjsip-transports.conf, which names the same two files) reads them only when
# Asterisk starts.
say "desk phones on TLS (5061) get it when Asterisk restarts: sudo systemctl restart asterisk, at a quiet moment"
