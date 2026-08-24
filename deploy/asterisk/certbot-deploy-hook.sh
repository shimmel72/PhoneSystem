#!/bin/sh
#
# Give Asterisk a copy of the Let's Encrypt certificate.
#
# Install as /etc/letsencrypt/renewal-hooks/deploy/asterisk-keys.sh, chmod 755.
# certbot runs every executable in that directory after a successful renewal,
# with RENEWED_LINEAGE pointing at the certificate that just changed.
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
# ---------------------------------------------------------------------------

set -eu

# The hostname the app opens a WebSocket to -- SIP_REGISTRAR_HOST in the
# portal's .env. Not necessarily the certificate's name: a wildcard covers it
# without being called it, which is why the check below asks the certificate
# rather than comparing strings.
SIP_HOST="${SIP_HOST:-sip.example.com}"

DEST=/etc/asterisk/keys

# certbot sets RENEWED_LINEAGE when it runs this. Run by hand it is unset, and
# guessing /etc/letsencrypt/live/$SIP_HOST is wrong more often than not: the
# lineage directory is named for whichever domain was first on the certbot
# command line, usually the apex, and a wildcard covers the SIP host without
# being named for it at all.
#
# So find the certificate rather than make somebody look up a name. The glob's
# trailing slash skips /etc/letsencrypt/live/README, which is a file.
LINEAGE="${RENEWED_LINEAGE:-}"
if [ -z "$LINEAGE" ]; then
  for candidate in /etc/letsencrypt/live/*/; do
    [ -r "$candidate/fullchain.pem" ] || continue
    if openssl x509 -in "$candidate/fullchain.pem" -noout -checkhost "$SIP_HOST" 2>/dev/null \
       | grep -q 'does match'; then
      LINEAGE="${candidate%/}"
      break
    fi
  done
fi

if [ -z "$LINEAGE" ]; then
  echo "asterisk-keys: no certificate under /etc/letsencrypt/live covers $SIP_HOST" >&2
  echo "asterisk-keys: certbot --expand -d <your other domains> -d $SIP_HOST" >&2
  exit 1
fi

if [ ! -r "$LINEAGE/fullchain.pem" ]; then
  echo "asterisk-keys: no certificate at $LINEAGE" >&2
  exit 1
fi

# A host renewing several certificates runs this hook once per lineage, so most
# invocations are about somebody else's certificate and should do nothing.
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
if ! openssl x509 -in "$LINEAGE/fullchain.pem" -noout -checkhost "$SIP_HOST" 2>/dev/null \
     | grep -q 'does match'; then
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

# Reloads the HTTP server, which is what actually holds the certificate open.
# Reloading pjsip is not enough and neither is `core reload` on every version.
# If the TLS listener does not come back, restart Asterisk -- some releases only
# re-read the certificate at startup.
if command -v asterisk >/dev/null 2>&1; then
  asterisk -rx 'module reload http' >/dev/null 2>&1 || true
fi

echo "asterisk-keys: installed $LINEAGE into $DEST for $SIP_HOST"
